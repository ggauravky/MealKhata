/**
 * Read-only mess reconciliation. Recomputes every meal day of a month directly from the raw
 * `meal_days` records with an independent implementation of the pricing rules, then compares
 * against what the application reports (calendar, monthly report, payment summary).
 * It never writes: indexes and collections are not created, and no service that mutates is called.
 *
 * Usage: npm run verify:mess -- --month 2026-11
 */
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

const DEFAULT_PRICE = Object.freeze({ morning: 5000, night: 7000 });

/** Independent per-day calculation; returns exact (possibly fractional) paise per student. */
export function independentDay(day) {
  const result = { date: day.date, room: 0, members: {}, plates: { morning: 0, night: 0 } };
  for (const mealType of ['morning', 'night']) {
    const statuses = day.meals?.[mealType] ?? {};
    const custom = day.allocations?.[mealType];
    const plates = custom?.mode === 'custom' && Array.isArray(custom.plates) && custom.plates.length
      ? custom.plates.map((plate) => Object.entries(plate.shares ?? {}).filter(([, units]) => units > 0))
      : Object.entries(statuses).filter(([, status]) => status === 'taking').map(([id]) => [[id, 6]]);
    const override = day.priceOverrides?.[mealType]?.pricePaise;
    const price = Number.isInteger(override) && override >= 0 ? override : DEFAULT_PRICE[mealType];
    result.plates[mealType] = plates.length;
    for (const shares of plates) {
      const totalUnits = shares.reduce((sum, [, units]) => sum + units, 0);
      result.room += price;
      for (const [id, units] of shares) result.members[id] = (result.members[id] ?? 0) + (price * units) / totalUnits;
    }
  }
  return result;
}

function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : null;
}

export async function verifyMess(month) {
  if (!/^\d{4}-\d{2}$/.test(month ?? '')) throw new Error('Use --month YYYY-MM');
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 15_000 });
  const differences = [];
  try {
    const db = mongoose.connection.db;
    const names = Object.fromEntries((await db.collection('students').find({}).toArray())
      .map((student) => [student.studentId, student.displayName]));
    const days = await db.collection('meal_days').find({ date: { $gte: `${month}-01`, $lte: `${month}-31` } })
      .sort({ date: 1 }).toArray();

    const { monthMealService } = await import('../src/calendar/monthMeal.service.js');
    const { reportService } = await import('../src/reports/report.service.js');
    const { paymentSummaryService } = await import('../src/payments/paymentSummary.service.js');
    const calendar = await monthMealService.getMonth(month);
    const report = await reportService.getMonthlyReport(month);
    const summary = await paymentSummaryService.getSummary(month);
    const calendarByDate = new Map(calendar.days.map((day) => [day.date, day]));

    let independentRoom = 0;
    let fractionalMeals = 0;
    const independentMembers = {};
    for (const day of days) {
      const expected = independentDay(day);
      independentRoom += expected.room;
      for (const [id, amount] of Object.entries(expected.members)) {
        independentMembers[id] = (independentMembers[id] ?? 0) + amount;
        if (!Number.isInteger(amount)) fractionalMeals += 1;
      }
      const served = calendarByDate.get(day.date)?.dailyCostSummary;
      if (served?.room?.totalAmountPaise !== expected.room) {
        differences.push(`${day.date}: day total ${served?.room?.totalAmountPaise} vs independent ${expected.room}`);
      }
      for (const [id, amount] of Object.entries(expected.members)) {
        const servedAmount = served?.members?.[id]?.totalAmountPaise ?? 0;
        if (Math.abs(servedAmount - amount) >= 2) {
          differences.push(`${day.date}: ${names[id] ?? id} ${servedAmount} vs independent ${amount.toFixed(2)}`);
        }
      }
    }

    const reportRoom = report.toDate?.room?.amountPaise ?? 0;
    const summaryRoom = summary.room?.billAmountPaise ?? 0;
    const reportMemberSum = Object.values(report.toDate?.members ?? {}).reduce((total, member) => total + member.amountPaise, 0);
    if (reportRoom !== independentRoom) differences.push(`month report ${reportRoom} vs independent ${independentRoom}`);
    if (reportMemberSum !== reportRoom) differences.push(`report members sum ${reportMemberSum} vs report room ${reportRoom}`);
    if (summary.periodType !== 'future' && summaryRoom !== independentRoom && !report.operationalToDate) {
      differences.push(`payment summary ${summaryRoom} vs independent ${independentRoom}`);
    }

    console.info(`Month ${month}: ${days.length} saved day(s)`);
    console.info(`Household mess cost  independent ${independentRoom}  report ${reportRoom}  payment summary ${summaryRoom} (paise)`);
    for (const [id, amount] of Object.entries(independentMembers)) {
      const served = report.toDate?.members?.[id]?.amountPaise ?? 0;
      console.info(`  ${(names[id] ?? id).padEnd(20)} independent ${amount.toFixed(2).padStart(12)}  app ${String(served).padStart(9)}`);
    }
    console.info(`Rounding tolerance: per-meal splits round to whole paise (${fractionalMeals} fractional share(s));`
      + ' totals must match exactly.');
    if (differences.length) {
      console.info('\nDIFFERENCES:');
      for (const line of differences) console.info(`  - ${line}`);
    } else {
      console.info('\nNo differences.');
    }
    return differences;
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyMess(option('--month'))
    .then((differences) => { process.exitCode = differences.length ? 1 : 0; })
    .catch((error) => { console.error(`verify:mess failed: ${error.message}`); process.exitCode = 1; });
}
