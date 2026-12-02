/**
 * MongoDB-backed performance check. Runs the real services against a disposable local
 * replica set (never a configured database), seeded through the real setup and services.
 * Reports database command counts and p50/p95 latency per operation for several roster sizes.
 *
 * Usage: npm run perf:mongo -- [--sizes 0,1,3,10,25,50] [--runs 7] [--json out.json]
 */
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.APP_TIMEZONE = 'Asia/Kolkata';
process.env.AUTH_JWT_SECRET = process.env.AUTH_JWT_SECRET || 'perf-check-jwt-secret-at-least-thirty-two-bytes';
process.env.APP_ORIGIN = process.env.APP_ORIGIN || 'http://localhost:5173';

function option(name, fallback) {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

const sizes = option('--sizes', '0,1,3,10,25,50').split(',').map(Number);
const runs = Number(option('--runs', '7'));
const jsonPath = option('--json', null);

const SEED_MONTH = '2026-11';
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const currentMonth = today.slice(0, 7);

function datesOf(month) {
  const [year, monthIndex] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();
  return Array.from({ length: last }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`);
}

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

let commandCount = 0;

async function seed(n, modules) {
  const { initializeApplication, studentService, mealRepository, createDefaultMealDay, mealService } = modules;
  await initializeApplication({ email: 'perf.owner@example.test', financialStartDate: `${SEED_MONTH}-01`,
    passwordHash: await bcrypt.hash('Perf-Owner-Pass!2026', 12) });
  const actor = { authenticated: true, role: 'superadmin', userId: 'perf-owner' };
  const ids = [];
  for (let index = 0; index < n; index += 1) {
    const student = await studentService.createStudent({ actor, reason: 'perf seed',
      displayName: `Student ${index + 1}`, rosterOrder: (index + 1) * 10, mealEligibilityFrom: `${SEED_MONTH}-01` });
    ids.push(student.studentId);
  }
  if (n === 0) return ids;
  const seededDates = [...datesOf(SEED_MONTH), ...datesOf(currentMonth).filter((date) => date < today)];
  for (const date of seededDates) {
    const day = createDefaultMealDay(date, ids);
    ids.forEach((id, index) => {
      day.meals.morning[id] = 'taking';
      day.meals.night[id] = index % 3 === 2 ? 'skip' : 'taking';
    });
    day.revision = 1;
    await mealRepository.create(day);
  }
  // Shared plates (pairs split 3/3) on the first ten days, and one price override.
  for (const date of datesOf(SEED_MONTH).slice(0, 10)) {
    const plates = [];
    for (let index = 0; index < ids.length; index += 2) {
      plates.push({ shares: ids[index + 1] ? { [ids[index]]: 3, [ids[index + 1]]: 3 } : { [ids[index]]: 6 } });
    }
    await mealService.setAllocation({ date, mealType: 'morning', allocation: { mode: 'custom', plates },
      actorRole: 'superadmin' });
  }
  await mealService.setPriceOverride({ date: `${SEED_MONTH}-05`, mealType: 'night', pricePaise: 6000,
    reason: 'perf seed', actorRole: 'superadmin' });
  return ids;
}

async function measure(label, operation) {
  await operation();
  const times = [];
  let commands = 0;
  for (let index = 0; index < runs; index += 1) {
    commandCount = 0;
    const started = performance.now();
    await operation();
    times.push(performance.now() - started);
    commands = commandCount;
  }
  times.sort((a, b) => a - b);
  return { label, commands, p50: Number(percentile(times, 50).toFixed(1)), p95: Number(percentile(times, 95).toFixed(1)) };
}

async function main() {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const results = [];
  try {
    for (const n of sizes) {
      const uri = replSet.getUri(`perf_${n}`);
      process.env.MONGODB_URI = uri;
      await mongoose.connect(uri, { monitorCommands: true });
      mongoose.connection.getClient().on('commandStarted', (event) => {
        if (!['endSessions', 'hello', 'isMaster', 'ping'].includes(event.commandName)) commandCount += 1;
      });
      const modules = {
        ...(await import('../src/config/initialization.js')),
        ...(await import('../src/students/student.service.js')),
        ...(await import('../src/meals/meal.repository.js')),
        ...(await import('../src/meals/meal.defaults.js')),
        ...(await import('../src/meals/meal.service.js')),
      };
      const { dashboardService } = await import('../src/dashboard/dashboard.service.js');
      const { monthMealService } = await import('../src/calendar/monthMeal.service.js');
      const { reportService } = await import('../src/reports/report.service.js');
      const { paymentSummaryService } = await import('../src/payments/paymentSummary.service.js');
      const { settlementService } = await import('../src/settlement/settlement.service.js');
      const { financialOverviewService } = await import('../src/finance/financialOverview.service.js');

      const ids = await seed(n, modules);
      const owner = await mongoose.connection.db.collection('user_accounts').findOne({ role: 'superadmin' });
      const auth = { authenticated: true, role: 'superadmin', userId: owner.userId };
      let toggle = false;

      const rows = [
        await measure('dashboard', () => dashboardService.getDashboardSummary({ auth })),
        await measure(`calendar ${SEED_MONTH}`, () => monthMealService.getMonth(SEED_MONTH)),
        await measure('calendar empty month', () => monthMealService.getMonth('2027-02')),
        await measure(`report ${SEED_MONTH}`, () => reportService.getMonthlyReport(SEED_MONTH)),
        await measure('payment summary', () => paymentSummaryService.getSummary(SEED_MONTH)),
        await measure('settlement status', () => settlementService.getSettlementStatus(SEED_MONTH)),
        await measure('finance overview', () => financialOverviewService.getHouseholdFinancialOverview({
          month: SEED_MONTH, actorRole: 'superadmin' })),
      ];
      if (ids.length) {
        rows.push(await measure('meal update', () => {
          toggle = !toggle;
          return modules.mealService.changeStatus({ date: today, mealType: 'night', memberId: ids[0],
            status: toggle ? 'skip' : 'taking', actorRole: 'superadmin' });
        }));
      }
      for (const row of rows) results.push({ students: n, ...row });
      console.info(`\nStudents: ${n}`);
      console.info('Operation'.padEnd(24) + 'Cmds'.padStart(6) + 'p50 ms'.padStart(9) + 'p95 ms'.padStart(9));
      for (const row of rows) {
        console.info(row.label.padEnd(24) + String(row.commands).padStart(6)
          + String(row.p50).padStart(9) + String(row.p95).padStart(9));
      }
      await mongoose.disconnect();
    }
  } finally {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await replSet.stop();
  }
  if (jsonPath) await writeFile(jsonPath, JSON.stringify(results, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
