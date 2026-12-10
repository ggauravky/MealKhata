import crypto from 'node:crypto';
import { paymentSummaryService } from '../payments/paymentSummary.service.js';
import { reportService } from '../reports/report.service.js';
import { HttpError } from '../utils/HttpError.js';
import { isValidLogicalMonth } from '../utils/month.js';
import { monthlySettlementRepository } from './monthlySettlement.repository.js';
import { serializeSettlement, serializeSettlementHistory } from './monthlySettlement.serializer.js';
import { studentResolver } from '../students/studentResolver.service.js';
import { financialBoundaryService } from '../finance/financialBoundary.service.js';
import { mealRepository } from '../meals/meal.repository.js';

export function createSettlementService({
  reports = reportService,
  summaries = paymentSummaryService,
  repository = monthlySettlementRepository,
  students = null,
  boundary = null,
  meals = null,
  now = () => new Date(),
} = {}) {
  return Object.freeze({
    async isMonthClosed(month) {
      if (!isValidLogicalMonth(month)) return false;
      const active = await repository.findActiveByMonth(month);
      return Boolean(active && active.status === 'closed');
    },

    async getActiveSettlement(month) {
      if (!isValidLogicalMonth(month)) return null;
      const doc = await repository.findActiveByMonth(month);
      return serializeSettlement(doc);
    },

    async getSettlementHistory(month) {
      if (!isValidLogicalMonth(month)) return [];
      const docs = await repository.findHistoryByMonth(month);
      return serializeSettlementHistory(docs);
    },

    async getSettlementStatus(month) {
      if (!isValidLogicalMonth(month)) {
        throw new HttpError(400, 'Month must be a valid calendar month in YYYY-MM format.');
      }

      const active = await repository.findActiveByMonth(month);
      if (active && active.status === 'closed') {
        return {
          month,
          state: 'closed',
          canClose: false,
          canReopen: true,
          activeSettlement: serializeSettlement(active),
          blockers: [],
        };
      }

      // Build the month's report once and reuse it for the payment summary.
      const report = await reports.getMonthlyReport(month);
      const summary = await summaries.getSummary(month, { report });

      const blockers = [];
      if (boundary) {
        const settings = await boundary.getFinancialBoundary();
        if (!settings.financialStartDate) blockers.push({ type: 'boundary_unset', message: 'Financial start date is not configured.' });
        else if ((await boundary.getMonthScope(month)).kind === 'historical') {
          blockers.push({ type: 'historical_month', message: 'Historical months cannot be closed as operational settlements.' });
        }
      }

      if (report.periodType === 'future') {
        blockers.push({
          type: 'future_month',
          message: 'Future months cannot be closed.',
        });
      } else if (report.periodType === 'current') {
        blockers.push({
          type: 'current_month',
          message: 'Current month cannot be closed until it has completed.',
        });
      }

      if (!report.rates?.configured) {
        blockers.push({
          type: 'rates_missing',
          message: 'Monthly meal rates must be configured before closing.',
        });
      }

      for (const memberId of Object.keys(summary.members ?? {})) {
        const memberSummary = summary.members[memberId];
        if (!memberSummary) continue;
        const name = memberSummary.displayName ?? report.toDate?.members?.[memberId]?.displayName ?? memberId;

        if (memberSummary.remainingAmountPaise > 0) {
          blockers.push({
            type: 'remaining_balance',
            memberId,
            displayName: name,
            amountPaise: memberSummary.remainingAmountPaise,
            message: `${name} has remaining balance to settle.`,
          });
        }

        if (memberSummary.overpaidAmountPaise > 0) {
          blockers.push({
            type: 'overpayment',
            memberId,
            displayName: name,
            amountPaise: memberSummary.overpaidAmountPaise,
            message: `Blocked: ${name} is overpaid. Correct the payment ledger before closing.`,
          });
        }
      }

      if (meals) {
        // A meal whose plate plan is waiting for an admin to confirm cannot be billed with certainty.
        const days = await meals.findInDateRange(`${month}-01`, `${month}-31`);
        for (const day of days ?? []) {
          for (const mealType of ['morning', 'night']) {
            if (day.allocationReview?.[mealType]) {
              blockers.push({
                type: 'plate_plan_review',
                date: day.date,
                mealType,
                message: `Plate plan for ${day.date} ${mealType} needs review before closing.`,
              });
            }
          }
        }
      }

      const canClose = blockers.length === 0 && report.periodType === 'past';
      const state = canClose ? 'ready_to_close' : 'not_ready';

      return {
        month,
        state,
        canClose,
        canReopen: false,
        activeSettlement: null,
        blockers,
      };
    },

    async closeMonth({ month, actorRole = 'superadmin' }) {
      if (actorRole !== 'superadmin') {
        throw new HttpError(403, 'Only Super Admin can close a monthly settlement.');
      }

      if (!isValidLogicalMonth(month)) {
        throw new HttpError(400, 'Month must be a valid calendar month in YYYY-MM format.');
      }
      if (boundary) await boundary.assertOperationalMonth(month);

      const isClosed = await this.isMonthClosed(month);
      if (isClosed) {
        throw new HttpError(409, 'This month is already closed.');
      }

      const status = await this.getSettlementStatus(month);
      if (!status.canClose) {
        const primaryBlocker = status.blockers[0]?.message || 'Month is not ready to close.';
        throw new HttpError(409, primaryBlocker, { blockers: status.blockers });
      }

      // Build the month's report once and reuse it for the payment summary.
      const report = await reports.getMonthlyReport(month);
      const summary = await summaries.getSummary(month, { report });

      const members = {};
      const studentIds = [...new Set([
        ...Object.keys(report.operationalToDate?.members ?? report.toDate?.members ?? {}),
        ...Object.keys(summary.members ?? {}),
      ])];
      const knownStudents = students ? await students.listAll() : [];
      const studentNames = Object.fromEntries(knownStudents.map((student) => [student.studentId, student.displayName]));
      for (const memberId of studentIds) {
        const toDateMember = (report.operationalToDate ?? report.toDate)?.members[memberId] || { morningCount: 0, nightCount: 0, totalMeals: 0, amountPaise: 0 };
        const summaryMember = summary.members[memberId] || { paidAmountPaise: 0 };

        const morningParticipation = toDateMember.morningParticipationCount ?? toDateMember.morningCount ?? 0;
        const nightParticipation = toDateMember.nightParticipationCount ?? toDateMember.nightCount ?? 0;
        const morningUnits = toDateMember.morningShareUnits ?? morningParticipation * 6;
        const nightUnits = toDateMember.nightShareUnits ?? nightParticipation * 6;
        const totalUnits = toDateMember.totalShareUnits ?? (morningUnits + nightUnits);

        members[memberId] = {
          displayName: studentNames[memberId] ?? memberId,
          morningCount: morningParticipation,
          nightCount: nightParticipation,
          totalPlates: totalUnits / 6,
          morningParticipationCount: morningParticipation,
          nightParticipationCount: nightParticipation,
          morningShareUnits: morningUnits,
          nightShareUnits: nightUnits,
          totalShareUnits: totalUnits,
          billAmountPaise: toDateMember.amountPaise,
          paidAmountPaise: summaryMember.paidAmountPaise,
          remainingAmountPaise: 0,
          overpaidAmountPaise: 0,
        };
      }

      const toDateRoom = (report.operationalToDate ?? report.toDate)?.room || { morningCount: 0, nightCount: 0, totalMeals: 0, amountPaise: 0 };
      const roomMorningPlates = toDateRoom.morningPhysicalPlates ?? toDateRoom.morningCount ?? 0;
      const roomNightPlates = toDateRoom.nightPhysicalPlates ?? toDateRoom.nightCount ?? 0;
      const roomTotalPlates = toDateRoom.totalPhysicalPlates ?? toDateRoom.totalPlates ?? (roomMorningPlates + roomNightPlates);

      const room = {
        morningCount: roomMorningPlates,
        nightCount: roomNightPlates,
        totalPlates: roomTotalPlates,
        morningPhysicalPlates: roomMorningPlates,
        nightPhysicalPlates: roomNightPlates,
        totalPhysicalPlates: roomTotalPlates,
        morningParticipants: toDateRoom.morningParticipants ?? roomMorningPlates,
        nightParticipants: toDateRoom.nightParticipants ?? roomNightPlates,
        billAmountPaise: toDateRoom.amountPaise,
        paidAmountPaise: summary.room?.paidAmountPaise || 0,
        remainingAmountPaise: 0,
      };

      const snapshot = {
        studentIds,
        rates: {
          morningPricePaise: report.rates.morningPricePaise,
          nightPricePaise: report.rates.nightPricePaise,
        },
        members,
        room,
        pricingAdjustments: report.pricingAdjustments || [],
      };

      const latest = await repository.findLatestByMonth(month);
      const sequence = (latest?.sequence || 0) + 1;
      const settlementId = crypto.randomUUID();

      try {
        const created = await repository.createSettlement({
          settlementId,
          month,
          sequence,
          snapshotVersion: 3,
          snapshot,
          closedAt: now(),
          closedByRole: actorRole,
        });

        return serializeSettlement(created);
      } catch (error) {
        if (error?.code === 11000) {
          throw new HttpError(409, 'This month is already closed.');
        }
        throw error;
      }
    },

    async reopenMonth({ month, reason, actorRole = 'superadmin' }) {
      if (actorRole !== 'superadmin') {
        throw new HttpError(403, 'Only Super Admin can reopen a closed month.');
      }

      if (!isValidLogicalMonth(month)) {
        throw new HttpError(400, 'Month must be a valid calendar month in YYYY-MM format.');
      }

      if (typeof reason !== 'string' || reason.trim().length < 3 || reason.trim().length > 500) {
        throw new HttpError(400, 'A meaningful reason (3-500 characters) is required to reopen a closed month.');
      }

      const active = await repository.findActiveByMonth(month);
      if (!active || active.status !== 'closed') {
        throw new HttpError(404, 'No closed settlement found for this month.');
      }

      const updated = await repository.reopenSettlement({
        settlementId: active.settlementId,
        reopenedAt: now(),
        reopenedByRole: actorRole,
        reopenReason: reason.trim(),
      });

      return serializeSettlement(updated);
    },
  });
}

export const settlementService = createSettlementService({
  students: studentResolver, boundary: financialBoundaryService, meals: mealRepository,
});
