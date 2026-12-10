import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import bcrypt from 'bcryptjs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { initializeApplication } from '../src/config/initialization.js';
import { mealRepository } from '../src/meals/meal.repository.js';
import { mealService } from '../src/meals/meal.service.js';
import { createSettlementService } from '../src/settlement/settlement.service.js';
import { studentService } from '../src/students/student.service.js';

/*
 * Plate-plan workflow rules. Expected amounts are worked out by hand:
 * ₹50 = 5000 paise per morning plate, ₹70 = 7000 paise per night plate, shared plates split by sixths.
 */
const ACTOR = { authenticated: true, role: 'superadmin', userId: 'plate-workflow-owner' };
let replSet;
let ids;

const set = (date, mealType, memberId, status) => mealService.changeStatus({ date, mealType, memberId, status,
  actorRole: 'superadmin' });
const plan = (date, mealType, allocation) => mealService.setAllocation({ date, mealType, allocation,
  actorRole: 'superadmin' });
const stored = (date) => mongoose.connection.db.collection('meal_days').findOne({ date });
const amounts = (day, mealType) => [ids.a, ids.b, ids.c]
  .map((id) => day.dailyCostSummary.members[id][`${mealType}AmountPaise`]);

before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await mongoose.connect(replSet.getUri('plate-workflow'));
  await initializeApplication({ email: 'owner.plates@example.test', financialStartDate: '2026-11-01',
    passwordHash: await bcrypt.hash('Owner-Plates!2026', 12) });
  const add = async (name, order) => (await studentService.createStudent({ actor: ACTOR, reason: 'test',
    displayName: name, rosterOrder: order, mealEligibilityFrom: '2026-10-01' })).studentId;
  ids = { a: await add('Asha', 10), b: await add('Ravi', 20), c: await add('Meera', 30) };
});

after(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

describe('plate plan workflow', { concurrency: 1 }, () => {
  test('saving a plan that changes attendance records every attendance change', async () => {
    const date = '2026-12-01';
    for (const id of [ids.a, ids.b, ids.c]) await set(date, 'night', id, 'skip');
    const before = (await stored(date)).changes.length;
    const result = await plan(date, 'night', { mode: 'custom', plates: [{ shares: { [ids.b]: 3, [ids.c]: 3 } }] });
    assert.deepEqual(result.attendanceChanges, [
      { memberId: ids.b, from: 'skip', to: 'taking' },
      { memberId: ids.c, from: 'skip', to: 'taking' },
    ]);
    const doc = await stored(date);
    assert.equal(doc.changes.length, before + 2);
    assert.deepEqual(doc.changes.slice(-2).map(({ memberId, from, to }) => [memberId, from, to]),
      [[ids.b, 'skip', 'taking'], [ids.c, 'skip', 'taking']]);
    // 1 night plate shared by two: ₹70 → 3500 each.
    assert.deepEqual(amounts(result.data, 'night'), [0, 3500, 3500]);
  });

  test('re-saving the same plan changes no attendance', async () => {
    const date = '2026-12-01';
    const before = (await stored(date)).changes.length;
    const result = await plan(date, 'night', { mode: 'custom', plates: [{ shares: { [ids.b]: 3, [ids.c]: 3 } }] });
    assert.deepEqual(result.attendanceChanges, []);
    assert.equal((await stored(date)).changes.length, before);
  });

  test('an Individual plan with a shared plate is rejected', async () => {
    await assert.rejects(
      plan('2026-12-02', 'night', { mode: 'default', plates: [{ shares: { [ids.a]: 3, [ids.c]: 3 } }] }),
      /Individual plans give each student one full plate/,
    );
  });

  test('an Individual plan is not stored as a plate list and bills one plate per student eating', async () => {
    const date = '2026-12-03';
    const result = await plan(date, 'morning', { mode: 'default', plates: [{ shares: { [ids.a]: 6 } }] });
    assert.deepEqual(result.attendanceChanges.map(({ memberId, to }) => [memberId, to]),
      [[ids.a, 'taking'], [ids.b, 'skip'], [ids.c, 'skip']]);
    assert.equal((await stored(date)).allocations.morning, null);
    // Ravi starts eating: one plate each, ₹50 + ₹50, and the shown plan agrees with the bill.
    const after = await set(date, 'morning', ids.b, 'taking');
    assert.deepEqual(amounts(after.data, 'morning'), [5000, 5000, 0]);
    assert.equal(after.data.allocations.morning.physicalPlates, 2);
    assert.equal(after.planReviewRequired, undefined);
  });

  test('a student who starts eating on a shared plan is not guessed onto the plates; the meal needs review', async () => {
    const date = '2026-12-04';
    for (const id of [ids.a, ids.b]) await set(date, 'morning', id, 'taking');
    await set(date, 'morning', ids.c, 'skip');
    await plan(date, 'morning', { mode: 'custom', plates: [{ shares: { [ids.a]: 3, [ids.b]: 3 } }] });
    const result = await set(date, 'morning', ids.c, 'taking');
    assert.deepEqual(result.planReviewRequired, { mealType: 'morning', reason: 'new_eater', memberIds: [ids.c] });
    // The plan is untouched: still 1 plate (₹50) split by Asha and Ravi until the admin decides.
    assert.deepEqual(amounts(result.data, 'morning'), [2500, 2500, 0]);
    assert.equal(result.data.planReview.morning.reason, 'new_eater');

    // Month close is blocked while the review is pending.
    const settlements = createSettlementService({
      reports: { getMonthlyReport: async () => ({ periodType: 'past', rates: { configured: true } }) },
      summaries: { getSummary: async () => ({ members: {} }) },
      repository: { findActiveByMonth: async () => null },
      meals: mealRepository,
    });
    const status = await settlements.getSettlementStatus('2026-12');
    assert.deepEqual(status.blockers.map((b) => [b.type, b.date, b.mealType]),
      [['plate_plan_review', date, 'morning']]);

    // The admin decides Meera had her own plate: 2 plates, ₹100 → 2500 / 2500 / 5000.
    const confirmed = await plan(date, 'morning', { mode: 'custom', plates: [
      { shares: { [ids.a]: 3, [ids.b]: 3 } }, { shares: { [ids.c]: 6 } }] });
    assert.equal(confirmed.data.planReview.morning, null);
    assert.deepEqual(amounts(confirmed.data, 'morning'), [2500, 2500, 5000]);
    assert.equal((await settlements.getSettlementStatus('2026-12')).blockers.length, 0);
  });

  test('a newcomer who stops eating again settles their pending review', async () => {
    const date = '2026-12-05';
    for (const id of [ids.a, ids.b]) await set(date, 'night', id, 'taking');
    await plan(date, 'night', { mode: 'custom', plates: [{ shares: { [ids.a]: 3, [ids.b]: 3 } }] });
    await set(date, 'night', ids.c, 'taking');
    const result = await set(date, 'night', ids.c, 'skip');
    assert.equal(result.data.planReview.night, null);
    // The shared plan itself was never changed by Meera: still 1 plate at ₹70.
    assert.deepEqual(amounts(result.data, 'night'), [3500, 3500, 0]);
  });

  test('a shared plan dropped because everyone skipped is flagged when people come back', async () => {
    const date = '2026-12-06';
    for (const id of [ids.a, ids.b]) await set(date, 'night', id, 'taking');
    const shared = { mode: 'custom', plates: [{ shares: { [ids.a]: 3, [ids.b]: 3 } }] };
    await plan(date, 'night', shared);
    await set(date, 'night', ids.a, 'skip');
    const empty = await set(date, 'night', ids.b, 'skip');
    assert.deepEqual(amounts(empty.data, 'night'), [0, 0, 0]);
    const back = await set(date, 'night', ids.a, 'taking');
    assert.deepEqual(back.planReviewRequired, { mealType: 'night', reason: 'plan_dropped', memberIds: [ids.a] });
    assert.equal(back.data.planReview.night.previousAllocation.plates.length, 1);
    const both = await set(date, 'night', ids.b, 'taking');
    assert.deepEqual(both.planReviewRequired.memberIds, [ids.a, ids.b]);
    // Until confirmed, each is billed their own plate; restoring the plan brings it back to ₹70.
    assert.deepEqual(amounts(both.data, 'night'), [7000, 7000, 0]);
    const restored = await plan(date, 'night', shared);
    assert.equal(restored.data.planReview.night, null);
    assert.deepEqual(amounts(restored.data, 'night'), [3500, 3500, 0]);
  });

  test('resetting to one plate each settles a pending review', async () => {
    const date = '2026-12-06';
    await set(date, 'night', ids.a, 'skip');
    await set(date, 'night', ids.b, 'skip');
    await set(date, 'night', ids.a, 'taking');
    assert.ok((await mealService.getDay(date)).planReview.night);
    const cleared = await mealService.clearAllocation({ date, mealType: 'night', actorRole: 'superadmin' });
    assert.equal(cleared.changed, true);
    assert.equal(cleared.data.planReview.night, null);
    assert.deepEqual(amounts(cleared.data, 'night'), [7000, 0, 0]);
  });

  test('a sharer who stops eating keeps the plate count, re-shared by the rest', async () => {
    const date = '2026-12-07';
    for (const id of [ids.a, ids.b, ids.c]) await set(date, 'morning', id, 'taking');
    // One full plate for Asha, one plate shared 4/2 by Ravi and Meera: ₹100 → 5000 / 3333 / 1667.
    const uneven = { mode: 'custom', plates: [{ shares: { [ids.a]: 6 } }, { shares: { [ids.b]: 4, [ids.c]: 2 } }] };
    await plan(date, 'morning', uneven);
    const before = (await stored(date)).allocations.morning;
    await set(date, 'morning', ids.c, 'not_set');
    const day = await mealService.getDay(date);
    // Meera held a share, so the 2 plates are kept and re-shared by Asha and Ravi: 5000 / 5000.
    assert.deepEqual(amounts(day, 'morning'), [5000, 5000, 0]);
    assert.notDeepEqual((await stored(date)).allocations.morning, before);
  });
});
