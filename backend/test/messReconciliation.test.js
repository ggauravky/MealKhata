import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import bcrypt from 'bcryptjs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { monthMealService } from '../src/calendar/monthMeal.service.js';
import { initializeApplication } from '../src/config/initialization.js';
import { dashboardService } from '../src/dashboard/dashboard.service.js';
import { financialOverviewService } from '../src/finance/financialOverview.service.js';
import { mealService } from '../src/meals/meal.service.js';
import { paymentService } from '../src/payments/payment.service.js';
import { paymentSettingsService } from '../src/payments/paymentSettings.service.js';
import { paymentSummaryService } from '../src/payments/paymentSummary.service.js';
import { reportService } from '../src/reports/report.service.js';
import { settlementService } from '../src/settlement/settlement.service.js';
import { studentService } from '../src/students/student.service.js';

/*
 * Expected amounts in this file are worked out by hand from the business rules
 * (₹50 = 5000 paise per morning plate, ₹70 = 7000 paise per night plate, shared plates split
 * by sixths, overrides replace the price, skip/not-set cost nothing). They are never taken
 * from the functions under test.
 */
const ACTOR = { authenticated: true, role: 'superadmin', userId: 'reconcile-owner' };
const MONTH = '2026-11';
let replSet;
let ids;

async function addStudent(name, order) {
  const student = await studentService.createStudent({ actor: ACTOR, reason: 'test', displayName: name,
    rosterOrder: order, mealEligibilityFrom: '2026-10-01' });
  return student.studentId;
}

const set = (date, mealType, memberId, status) => mealService.changeStatus({ date, mealType, memberId, status,
  actorRole: 'superadmin' });

function sumMembers(members, field) {
  return Object.values(members).reduce((total, member) => total + member[field], 0);
}

before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await mongoose.connect(replSet.getUri('mess-reconcile'));
  await initializeApplication({ email: 'owner.reconcile@example.test', financialStartDate: '2026-11-01',
    passwordHash: await bcrypt.hash('Owner-Reconcile!2026', 12) });
  ids = { a: await addStudent('Asha', 10), b: await addStudent('Ravi', 20), c: await addStudent('Meera', 30) };
  await paymentSettingsService.updateSettings({ receiverName: 'Mess', upiId: 'mess@upi', receiverMobile: null,
    actorRole: 'superadmin' });
});

after(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

describe('mess charges match hand-calculated amounts', { concurrency: 1 }, () => {
  test('3 morning plates at ₹50 and 2 night plates at ₹70 total exactly ₹290', async () => {
    const date = '2026-11-02';
    for (const id of [ids.a, ids.b, ids.c]) await set(date, 'morning', id, 'taking');
    await set(date, 'night', ids.a, 'taking');
    await set(date, 'night', ids.b, 'taking');
    await set(date, 'night', ids.c, 'skip');
    const day = await mealService.getDay(date);
    assert.equal(day.dailyCostSummary.room.totalAmountPaise, 29000);
    assert.equal(day.dailyCostSummary.members[ids.a].totalAmountPaise, 12000);
    assert.equal(day.dailyCostSummary.members[ids.b].totalAmountPaise, 12000);
    assert.equal(day.dailyCostSummary.members[ids.c].totalAmountPaise, 5000);
  });

  test('shared plates split the actual plate cost by sixths without losing a paisa', async () => {
    const date = '2026-11-03';
    for (const id of [ids.a, ids.b, ids.c]) {
      await set(date, 'morning', id, 'taking');
      await set(date, 'night', id, 'taking');
    }
    // Morning: Asha and Ravi share one plate, Meera has her own: 2 plates = ₹100.
    await mealService.setAllocation({ date, mealType: 'morning', actorRole: 'superadmin', allocation: {
      mode: 'custom', plates: [{ shares: { [ids.a]: 3, [ids.b]: 3 } }, { shares: { [ids.c]: 6 } }] } });
    // Night: one plate shared three ways = ₹70, i.e. 2333.33 paise each.
    await mealService.setAllocation({ date, mealType: 'night', actorRole: 'superadmin', allocation: {
      mode: 'custom', plates: [{ shares: { [ids.a]: 2, [ids.b]: 2, [ids.c]: 2 } }] } });
    const day = await mealService.getDay(date);
    const members = day.dailyCostSummary.members;
    assert.equal(members[ids.a].morningAmountPaise, 2500);
    assert.equal(members[ids.b].morningAmountPaise, 2500);
    assert.equal(members[ids.c].morningAmountPaise, 5000);
    const night = [ids.a, ids.b, ids.c].map((id) => members[id].nightAmountPaise).sort();
    assert.deepEqual(night, [2333, 2333, 2334]);
    assert.equal(day.dailyCostSummary.room.morningAmountPaise, 10000);
    assert.equal(day.dailyCostSummary.room.nightAmountPaise, 7000);
    assert.equal(sumMembers(members, 'totalAmountPaise'), 17000);
  });

  test('changing attendance keeps the shared plate count instead of resetting it', async () => {
    const date = '2026-11-06';
    // Two plates shared equally by all three: ₹100, i.e. 3333/3333/3334 paise.
    await mealService.setAllocation({ date, mealType: 'morning', actorRole: 'superadmin', allocation: {
      mode: 'custom', plates: [{ shares: { [ids.a]: 2, [ids.b]: 2, [ids.c]: 2 } }, { shares: { [ids.a]: 2, [ids.b]: 2, [ids.c]: 2 } }] } });
    // Meera stops eating: still 2 physical plates (₹100), now one each for Asha and Ravi.
    const left = await set(date, 'morning', ids.c, 'skip');
    assert.deepEqual(left.allocationAdjusted, { mealType: 'morning', previousPhysicalPlates: 2, physicalPlates: 2 });
    let day = await mealService.getDay(date);
    assert.equal(day.allocations.morning.cost.physicalPlates, 2);
    assert.equal(day.dailyCostSummary.room.morningAmountPaise, 10000);
    assert.equal(day.dailyCostSummary.members[ids.a].morningAmountPaise, 5000);
    assert.equal(day.dailyCostSummary.members[ids.c].morningAmountPaise, 0);
    // Meera starts eating again. The app cannot know whether she shared the 2 plates or had her
    // own, so nothing is guessed: the bill stays at the 2 plates and the meal needs review.
    const back = await set(date, 'morning', ids.c, 'taking');
    assert.deepEqual(back.planReviewRequired, { mealType: 'morning', reason: 'new_eater', memberIds: [ids.c] });
    day = await mealService.getDay(date);
    assert.equal(day.allocations.morning.cost.physicalPlates, 2);
    assert.equal(day.dailyCostSummary.room.morningAmountPaise, 10000);
    assert.deepEqual(day.planReview.morning.memberIds, [ids.c]);
    // The admin confirms 2 plates shared by three: ₹100 split 3333/3333/3334, review settled.
    await mealService.setAllocation({ date, mealType: 'morning', actorRole: 'superadmin', allocation: {
      mode: 'custom', plates: [{ shares: { [ids.a]: 2, [ids.b]: 2, [ids.c]: 2 } }, { shares: { [ids.a]: 2, [ids.b]: 2, [ids.c]: 2 } }] } });
    day = await mealService.getDay(date);
    assert.equal(day.planReview.morning, null);
    assert.equal(day.dailyCostSummary.room.morningAmountPaise, 10000);
    assert.deepEqual([ids.a, ids.b, ids.c].map((id) => day.dailyCostSummary.members[id].morningAmountPaise).sort(),
      [3333, 3333, 3334]);
    const history = (await mongoose.connection.db.collection('meal_days').findOne({ date })).allocationChanges;
    assert.equal(history.filter((change) => change.changeType === 'adjust_on_status_change').length, 1);
    assert.equal(history.filter((change) => change.changeType === 'review_required').length, 1);
  });

  test('when everyone on a shared plate stops eating, no plate is charged', async () => {
    const date = '2026-11-07';
    await mealService.setAllocation({ date, mealType: 'night', actorRole: 'superadmin', allocation: {
      mode: 'custom', plates: [{ shares: { [ids.b]: 3, [ids.c]: 3 } }] } });
    await set(date, 'night', ids.b, 'skip');
    let day = await mealService.getDay(date);
    assert.equal(day.dailyCostSummary.room.nightAmountPaise, 7000);
    assert.equal(day.dailyCostSummary.members[ids.c].nightAmountPaise, 7000);
    await set(date, 'night', ids.c, 'skip');
    day = await mealService.getDay(date);
    assert.equal(day.dailyCostSummary.room.nightAmountPaise, 0);
  });

  test('a day-specific price override replaces the default price', async () => {
    const date = '2026-11-04';
    for (const id of [ids.a, ids.b, ids.c]) await set(date, 'night', id, 'taking');
    await mealService.setPriceOverride({ date, mealType: 'night', pricePaise: 6000, reason: 'festival',
      actorRole: 'superadmin' });
    const day = await mealService.getDay(date);
    assert.equal(day.dailyCostSummary.room.nightAmountPaise, 18000);
    for (const id of [ids.a, ids.b, ids.c]) assert.equal(day.dailyCostSummary.members[id].nightAmountPaise, 6000);
  });

  test('skip and not-set meals cost nothing', async () => {
    const date = '2026-11-05';
    await set(date, 'morning', ids.a, 'taking');
    await set(date, 'morning', ids.b, 'skip');
    const day = await mealService.getDay(date);
    assert.equal(day.dailyCostSummary.room.totalAmountPaise, 5000);
    assert.equal(day.dailyCostSummary.members[ids.b].totalAmountPaise, 0);
    assert.equal(day.dailyCostSummary.members[ids.c].totalAmountPaise, 0);
  });

  test('meals cannot be recorded before the financial start date, so October has no bill', async () => {
    await assert.rejects(set('2026-10-31', 'morning', ids.a, 'taking'),
      (error) => error.statusCode === 409 && /historical/i.test(error.message));
    const summary = await paymentSummaryService.getSummary('2026-10');
    assert.equal(summary.room.billAmountPaise ?? 0, 0);
  });

  test('month boundary: 30 Nov is billed in November and 1 Dec in December', async () => {
    await set('2026-11-30', 'night', ids.b, 'taking');
    await set('2026-12-01', 'night', ids.b, 'taking');
    const november = await monthMealService.getMonth(MONTH);
    const december = await monthMealService.getMonth('2026-12');
    assert.equal(november.days.find((day) => day.date === '2026-11-30').dailyCostSummary.room.nightAmountPaise, 7000);
    assert.equal(december.days.find((day) => day.date === '2026-12-01').dailyCostSummary.room.nightAmountPaise, 7000);
    assert.equal(november.days.some((day) => day.date === '2026-12-01'), false);
  });

  test('November reconciles: students = plates × price = household bill = sum of days', async () => {
    // Hand total for Nov: 2 Nov 29000 + 3 Nov 17000 + 4 Nov 18000 + 5 Nov 5000 + 6 Nov 10000
    // (2 shared plates) + 7 Nov 0 + 30 Nov 7000.
    const expected = 29000 + 17000 + 18000 + 5000 + 10000 + 0 + 7000;
    const month = await monthMealService.getMonth(MONTH);
    const sumOfDays = month.days.reduce((total, day) => total + day.dailyCostSummary.room.totalAmountPaise, 0);
    const report = await reportService.getMonthlyReport(MONTH);
    const summary = await paymentSummaryService.getSummary(MONTH);
    const overview = await financialOverviewService.getHouseholdFinancialOverview({ month: MONTH, actorRole: 'superadmin' });
    assert.equal(sumOfDays, expected);
    assert.equal(report.toDate.room.amountPaise, expected);
    assert.equal(sumMembers(report.toDate.members, 'amountPaise'), expected);
    assert.equal(summary.room.billAmountPaise, expected);
    assert.equal(sumMembers(summary.members, 'billAmountPaise'), expected);
    assert.equal(overview.trackedCosts.messCostPaise, expected);
    // Physical plates × price, counted by hand: 3M+2N (2 Nov), 2M+1N (3 Nov), 3N@₹60 (4 Nov),
    // 1M (5 Nov), 1N (30 Nov).
    assert.equal(report.toDate.room.morningPhysicalPlates, 3 + 2 + 1 + 2);
    assert.equal(report.toDate.room.nightPhysicalPlates, 2 + 1 + 3 + 1);
  });

  test('archiving a student keeps their already-charged meals', async () => {
    const before = (await reportService.getMonthlyReport(MONTH)).toDate.members[ids.c].amountPaise;
    const student = (await mongoose.connection.db.collection('students').findOne({ studentId: ids.c }));
    await studentService.archiveStudent({ studentId: ids.c, reason: 'left hostel', actor: ACTOR,
      expectedUpdatedAt: student.updatedAt.toISOString() });
    const after = (await reportService.getMonthlyReport(MONTH)).toDate.members[ids.c].amountPaise;
    assert.equal(after, before);
    // A new day after archiving no longer includes her.
    const fresh = await mealService.getDay('2026-11-20');
    assert.equal(Object.hasOwn(fresh.meals.morning, ids.c), false);
  });

  test('household balance never lets one overpayment hide another student\'s debt', async () => {
    const summary = await paymentSummaryService.getSummary(MONTH);
    const billA = summary.members[ids.a].billAmountPaise;
    const billB = summary.members[ids.b].billAmountPaise;
    // Asha pays ₹500 more than she owes, Ravi pays nothing.
    await paymentService.recordPayment({ month: MONTH, memberId: ids.a, amountPaise: billA + 50000,
      idempotencyKey: randomUUID(), upiReference: 'RECON-A', actorRole: 'superadmin' });
    const after = await paymentSummaryService.getSummary(MONTH);
    assert.equal(after.members[ids.a].overpaidAmountPaise, 50000);
    assert.equal(after.members[ids.b].remainingAmountPaise, billB);
    const expectedRemaining = Object.values(after.members).reduce((total, member) => total + member.remainingAmountPaise, 0);
    assert.equal(after.room.remainingAmountPaise, expectedRemaining);
    assert.ok(after.room.remainingAmountPaise >= billB, 'Ravi\'s debt must stay visible at household level');
    assert.equal(after.room.overpaidAmountPaise, 50000);
    assert.equal(after.room.status, 'partial');
    const status = await settlementService.getSettlementStatus(MONTH);
    assert.ok(status.blockers.some((blocker) => blocker.message.startsWith('Ravi ')));
  });

  test('the dashboard today card uses the same served costs as the meal day', async () => {
    const owner = await mongoose.connection.db.collection('user_accounts').findOne({ role: 'superadmin' });
    const summary = await dashboardService.getDashboardSummary({ auth: { ...ACTOR, userId: owner.userId } });
    const day = await mealService.getDay(summary.today);
    assert.equal(summary.householdToday.totalPlates,
      (day.allocations.morning.cost.physicalPlates ?? 0) + (day.allocations.night.cost.physicalPlates ?? 0));
    for (const member of summary.householdToday.members) {
      assert.equal(member.totalCostPaise, day.dailyCostSummary.members[member.memberId]?.totalAmountPaise ?? 0);
    }
  });
});

describe('roster sizes reconcile to the paisa', { concurrency: 1 }, () => {
  for (const size of [0, 1, 3, 10, 25, 50]) {
    test(`${size} students: pairs share morning plates, every night plate is whole`, async () => {
      await mongoose.disconnect();
      await mongoose.connect(replSet.getUri(`mess-roster-${size}`));
      await initializeApplication({ email: `owner${size}@example.test`, financialStartDate: '2026-11-01',
        passwordHash: await bcrypt.hash('Owner-Reconcile!2026', 12) });
      const roster = [];
      for (let index = 0; index < size; index += 1) roster.push(await addStudent(`S${index}`, (index + 1) * 10));
      const date = '2026-11-10';
      for (const id of roster) {
        await set(date, 'morning', id, 'taking');
        await set(date, 'night', id, 'taking');
      }
      const plates = [];
      for (let index = 0; index < roster.length; index += 2) {
        plates.push({ shares: roster[index + 1] ? { [roster[index]]: 3, [roster[index + 1]]: 3 } : { [roster[index]]: 6 } });
      }
      if (plates.length) {
        await mealService.setAllocation({ date, mealType: 'morning', actorRole: 'superadmin',
          allocation: { mode: 'custom', plates } });
      }
      const morningPlates = Math.ceil(size / 2);
      const expected = morningPlates * 5000 + size * 7000;
      const report = await reportService.getMonthlyReport(MONTH);
      const summary = await paymentSummaryService.getSummary(MONTH);
      assert.equal(report.toDate.room.amountPaise, expected);
      assert.equal(sumMembers(report.toDate.members, 'amountPaise'), expected);
      assert.equal(summary.room.billAmountPaise, expected);
      assert.equal(sumMembers(summary.members, 'billAmountPaise'), expected);
      for (const id of roster) {
        const member = report.toDate.members[id];
        const sharedMorning = size % 2 === 1 && id === roster[size - 1] ? 5000 : 2500;
        assert.equal(member.amountPaise, sharedMorning + 7000);
      }
    });
  }
});
