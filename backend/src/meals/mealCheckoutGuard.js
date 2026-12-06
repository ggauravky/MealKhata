import { HttpError } from '../utils/HttpError.js';

const ACTIVE_STAY_STATUSES = new Set(['ACTIVE', 'CHECKOUT_REQUESTED', 'CHECKOUT_PENDING']);

export async function assertMemberNotCheckedOut(memberId, date, stays) {
  if (!stays) return;
  // One read of the member's stays answers both questions (active stay? last checkout?).
  if (typeof stays.findStaysByMember === 'function' && typeof stays.getActiveStayForMember !== 'function') {
    const memberStays = await stays.findStaysByMember(memberId) || [];
    if (memberStays.some((stay) => ACTIVE_STAY_STATUSES.has(stay.status))) return;
    const lastLeftOn = memberStays
      .filter((stay) => stay.status === 'CHECKED_OUT' && stay.actualLeftOn)
      .map((stay) => stay.actualLeftOn)
      .sort()
      .at(-1);
    if (lastLeftOn && date > lastLeftOn) {
      throw new HttpError(400, `Meal participation is blocked after hostel checkout on ${lastLeftOn}.`);
    }
    return;
  }
  const activeStay = typeof stays.getActiveStayForMember === 'function'
    ? await stays.getActiveStayForMember(memberId)
    : (typeof stays.findActiveStayForMember === 'function' ? await stays.findActiveStayForMember(memberId) : null);

  if (!activeStay) {
    const memberStays = typeof stays.listStaysForMember === 'function'
      ? await stays.listStaysForMember(memberId)
      : (typeof stays.findStaysByMember === 'function' ? await stays.findStaysByMember(memberId) : []);

    const checkedOutStays = (memberStays || []).filter((stay) => stay.status === 'CHECKED_OUT' && stay.actualLeftOn);
    if (checkedOutStays.length > 0) {
      checkedOutStays.sort((a, b) => (b.actualLeftOn || '').localeCompare(a.actualLeftOn || ''));
      const lastStay = checkedOutStays[0];
      if (date > lastStay.actualLeftOn) {
        throw new HttpError(400, `Meal participation is blocked after hostel checkout on ${lastStay.actualLeftOn}.`);
      }
    }
  }
}
