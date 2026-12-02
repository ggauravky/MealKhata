import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyServedMealDay } from '../src/lib/dashboardMealDay.js';

// Three students; after a tap the server says: morning is one plate shared by A and B
// (₹50 split 2500/2500) plus C alone (₹50). Hand-calculated: 2 physical plates, ₹100.
const dashboard = {
  today: '2026-12-02',
  meals: { revision: 4, morning: {}, night: {} },
  personalHero: null,
  householdToday: {
    morningPlates: 3, nightPlates: 0, totalPlates: 3,
    members: ['a', 'b', 'c'].map((memberId) => ({ memberId, name: memberId, morning: 'taking', night: 'not_set',
      morningCostPaise: 5000, nightCostPaise: 0, totalCostPaise: 5000, plates: 1 })),
  },
};
const served = {
  date: '2026-12-02', revision: 5,
  meals: { morning: { a: 'taking', b: 'taking', c: 'taking' }, night: { a: 'not_set', b: 'not_set', c: 'not_set' } },
  allocations: {
    morning: { cost: { physicalPlates: 2, members: {
      a: { shareUnits: 3, amountPaise: 2500 }, b: { shareUnits: 3, amountPaise: 2500 }, c: { shareUnits: 6, amountPaise: 5000 } } } },
    night: { cost: { physicalPlates: 0, members: {} } },
  },
};

test('a served meal day sets plates and costs from the server, not from the taking count', () => {
  const next = applyServedMealDay(dashboard, served);
  assert.equal(next.householdToday.morningPlates, 2);
  assert.equal(next.householdToday.totalPlates, 2);
  assert.equal(next.householdToday.morningEating, 3);
  const cost = Object.fromEntries(next.householdToday.members.map((m) => [m.memberId, m.totalCostPaise]));
  assert.deepEqual(cost, { a: 2500, b: 2500, c: 5000 });
  assert.equal(next.householdToday.members.reduce((sum, m) => sum + m.totalCostPaise, 0), 10000);
  assert.equal(next.householdToday.members[0].plates, 0.5);
});

test('an older or different-day response never overwrites newer data', () => {
  assert.equal(applyServedMealDay(dashboard, { ...served, revision: 3 }), dashboard);
  assert.equal(applyServedMealDay(dashboard, { ...served, date: '2026-12-01' }), dashboard);
});
