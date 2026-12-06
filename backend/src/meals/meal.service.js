import { env } from '../config/env.js';
import { isValidPricePaise } from '../billing/monthlyRate.constants.js';
import { isValidLogicalDate } from '../utils/date.js';
import { HttpError } from '../utils/HttpError.js';
import { DEFAULT_MEAL_STATUS, getMealPath, MEAL_TYPES } from './meal.constants.js';
import { createDefaultMealDay } from './meal.defaults.js';
import { mealRepository } from './meal.repository.js';
import { serializeHistory, serializeMealDay } from './meal.serializer.js';
import {
  calculateMemberShareUnits,
  deriveParticipationStatuses,
  rebalanceCustomAllocation,
  validatePlateAllocation,
} from './plateAllocation.service.js';
import { stayRepository } from '../stays/stay.repository.js';
import { studentResolver } from '../students/studentResolver.service.js';
import { extractMealParticipantIds, normalizeParticipantIds } from './mealParticipants.js';
import { resolvePhysicalPlateLimit } from './plateAllocation.constants.js';
import { assertMemberNotCheckedOut } from './mealCheckoutGuard.js';

const MAX_CONCURRENT_RETRIES = 12;

function isDuplicateKeyError(error) {
  return error?.code === 11000;
}

/**
 * Inside a transaction every read sees the same snapshot, so retrying in place can never
 * observe another request's commit. Raise a write conflict instead so the surrounding
 * transaction is retried from a fresh snapshot.
 */
function concurrentWriteConflict() {
  const error = new Error('WriteConflict: meal day changed by a concurrent request');
  error.code = 112;
  return error;
}

/** Every stored meal day must use the current dynamic-participant schema. */
export function assertCurrentMealSchema(document) {
  if (document && document.schemaVersion !== 3) {
    throw new HttpError(503, 'Meal record uses an unsupported schema version.');
  }
  return document;
}

export function createMealService({
  repository = mealRepository,
  settlements = null,
  stays = null,
  students = studentResolver,
  timezone = env.appTimezone,
} = {}) {
  if (!students || typeof students.listEligibleOn !== 'function') {
    throw new TypeError('Meal service requires a student directory');
  }
  const listEligibleStudentIds = async (date) => {
    const eligibleStudents = await students.listEligibleOn(date);
    return eligibleStudents.map(({ studentId }) => studentId);
  };

  const createDefaultDayForDate = async (date) => (
    createDefaultMealDay(date, await listEligibleStudentIds(date))
  );

  const participantsForDay = async (document, date) => document
    ? normalizeParticipantIds(document.participantOrder?.length ? document.participantOrder : extractMealParticipantIds(document))
    : listEligibleStudentIds(date);

  const serializeDay = async (document, date) => {
    assertCurrentMealSchema(document);
    return serializeMealDay(document, date, {
      timezone,
      ...(document ? {} : { participants: await listEligibleStudentIds(date) }),
    });
  };

  // Every database call here runs sequentially inside one transaction, so each avoided read
  // saves a full round trip to MongoDB on every meal save.
  const runFinancialMutation = async (date, actorRole, work, proposedIds = []) => {
    const memberIds = normalizeParticipantIds(proposedIds);
    if (typeof repository.executeFinancialMutation === 'function') {
      return repository.executeFinancialMutation({ date, memberIds, actorRole }, async ({ session, guard }) => work({
        session,
        // Callers that already read the day inside this transaction pass it as { current }
        // (same snapshot), so it is not read a second time.
        guard: async (known = {}) => {
          const current = assertCurrentMealSchema(Object.hasOwn(known, 'current')
            ? known.current
            : await repository.findByDate(date, { session }));
          const currentIds = current
            ? extractMealParticipantIds(current)
            : await listEligibleStudentIds(date);
          await guard({ memberIds: normalizeParticipantIds([...memberIds, ...currentIds]) });
        },
      }));
    }
    return work({ session: null, guard: async () => {} });
  };

  return Object.freeze({
    async getDay(date) {
      try {
        const document = await repository.findByDate(date);
        return await serializeDay(document, date);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, 'Meal data is temporarily unavailable.', { cause: error });
      }
    },

    async getHistory(date, limit) {
      try {
        const document = assertCurrentMealSchema(await repository.findByDate(date));
        return serializeHistory(document, date, limit);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, 'Meal history is temporarily unavailable.', { cause: error });
      }
    },

    async changeStatus({
      date,
      mealType,
      memberId,
      status,
      actorRole,
      actorMemberId = null,
      changedAt = new Date(),
    }) {
      // Independent checks run together rather than one after the other.
      const [monthClosed, checkout] = await Promise.allSettled([
        settlements ? settlements.isMonthClosed(date.slice(0, 7)) : false,
        status === 'taking' && stays ? assertMemberNotCheckedOut(memberId, date, stays) : null,
      ]);
      if (monthClosed.status === 'rejected') throw monthClosed.reason;
      if (monthClosed.value) {
        throw new HttpError(409, 'This month is closed. Reopen the month before changing meals.');
      }
      if (checkout.status === 'rejected') throw checkout.reason;

      const path = getMealPath(mealType, memberId);

      if (!path) {
        throw new TypeError('A fixed meal path is required');
      }

      try {
        return await runFinancialMutation(date, actorRole, async ({ session, guard }) => {
          for (let attempt = 0; attempt < MAX_CONCURRENT_RETRIES; attempt += 1) {
            if (attempt > 0 && session) throw concurrentWriteConflict();
            const currentDocument = await repository.findByDate(date, { session });
          if (currentDocument && !(await participantsForDay(currentDocument, date)).includes(memberId)) {
            throw new HttpError(409, 'Student is not a participant in this saved meal.');
          }
          const currentStatus = currentDocument?.meals?.[mealType]?.[memberId] ?? DEFAULT_MEAL_STATUS;
          const currentAllocation = currentDocument?.allocations?.[mealType];
          const hasCustomAllocation = currentAllocation && currentAllocation.mode === 'custom';

          if (currentStatus === status) {
            return {
              changed: false,
              allocationReset: false,
              data: await serializeDay(currentDocument, date),
            };
          }

          const statusChange = {
            changedAt,
            actorRole,
            actorMemberId: actorMemberId ?? null,
            mealType,
            memberId,
            from: currentStatus,
            to: status,
          };

          if (!currentDocument) {
            const newDocument = await createDefaultDayForDate(date);
            if (!Object.hasOwn(newDocument.meals[mealType], memberId)) {
              if (typeof students.assertKnown === 'function') await students.assertKnown(memberId);
              throw new HttpError(409, 'Student is not eligible for meals on this date.');
            }
            newDocument.meals[mealType][memberId] = status;
            newDocument.revision = 1;
            newDocument.changes.push(statusChange);

            try {
              await guard({ current: currentDocument });
              const created = await repository.create(newDocument, { session });
              return {
                changed: true,
                allocationReset: false,
                data: await serializeDay(created, date),
              };
            } catch (error) {
              if (isDuplicateKeyError(error)) {
                if (session) throw error;
                continue;
              }
              throw error;
            }
          }

          if (hasCustomAllocation) {
            // Keep the shared-plate plan: same number of physical plates, re-shared equally
            // among everyone still eating (never silently fall back to one plate each).
            const participants = await participantsForDay(currentDocument, date);
            const rebalanced = rebalanceCustomAllocation({
              allocation: currentAllocation, participants, memberId, toStatus: status,
            });
            const allocationResetChange = {
              changedAt,
              actorRole,
              actorMemberId: actorMemberId ?? null,
              mealType,
              changeType: 'adjust_on_status_change',
              from: currentAllocation,
              to: rebalanced.allocation,
              reason: `${memberId} changed to ${status}: ${rebalanced.previousPhysicalPlates} plate(s) kept as `
                + `${rebalanced.physicalPlates}, shared equally`,
            };

            await guard({ current: currentDocument });
            const updated = await repository.updateMealStatusWithAllocationReset({
              date,
              path,
              fromStatus: currentStatus,
              toStatus: status,
              mealType,
              revision: currentDocument.revision,
              statusChange,
              allocationResetChange,
              nextAllocation: rebalanced.allocation,
            }, { session });

            if (updated) {
              return {
                changed: true,
                allocationReset: false,
                allocationAdjusted: {
                  mealType,
                  previousPhysicalPlates: rebalanced.previousPhysicalPlates,
                  physicalPlates: rebalanced.physicalPlates,
                },
                data: await serializeDay(updated, date),
              };
            }
          } else {
            await guard({ current: currentDocument });
            const updated = await repository.updateIfCurrent({
              date,
              path,
              from: currentStatus,
              to: status,
              revision: currentDocument.revision,
              change: statusChange,
            }, { session });

            if (updated) {
              return {
                changed: true,
                allocationReset: false,
                data: await serializeDay(updated, date),
              };
            }
          }
          }

          throw new Error('Concurrent meal updates did not settle');
        }, [memberId]);
      } catch (error) {
        if (error instanceof HttpError || error.statusCode) {
          throw error;
        }

        throw new HttpError(503, 'Unable to save the meal change. Please try again.', {
          cause: error,
        });
      }
    },

    async setAllocation({
      date,
      mealType,
      allocation,
      expectedRevision = null,
      actorRole,
      actorMemberId = null,
      changedAt = new Date(),
    }) {
      if (settlements && (await settlements.isMonthClosed(date.slice(0, 7)))) {
        throw new HttpError(409, 'This month is closed. Reopen the month before changing plate allocation.');
      }
      if (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
        throw new HttpError(400, 'Expected revision must be a non-negative integer.');
      }

      const existingDay = await repository.findByDate(date);
      if (expectedRevision !== null && (existingDay?.revision ?? 0) !== expectedRevision) {
        throw new HttpError(409, 'Meal revision changed. Refresh and retry the allocation.');
      }
      const participantIds = await participantsForDay(existingDay, date);
      const validatedAllocation = validatePlateAllocation(allocation, {
        participants: participantIds,
        maxPhysicalPlates: resolvePhysicalPlateLimit(participantIds.length),
      });
      const derivedStatuses = deriveParticipationStatuses(validatedAllocation, { participants: participantIds });

      if (stays && validatedAllocation.plates) {
        for (const [mId, units] of Object.entries(calculateMemberShareUnits(validatedAllocation, { participants: participantIds }))) {
          if (mId !== 'totalUnits' && units > 0) {
            await assertMemberNotCheckedOut(mId, date, stays);
          }
        }
      }

      try {
        return await runFinancialMutation(date, actorRole, async ({ session, guard }) => {
          for (let attempt = 0; attempt < MAX_CONCURRENT_RETRIES; attempt += 1) {
            if (attempt > 0 && session) throw concurrentWriteConflict();
            const currentDocument = await repository.findByDate(date, { session });
          if (expectedRevision !== null && (currentDocument?.revision ?? 0) !== expectedRevision) {
            throw new HttpError(409, 'Meal revision changed. Refresh and retry the allocation.');
          }
          const currentIds = await participantsForDay(currentDocument, date);
          if (currentIds.length !== participantIds.length
            || currentIds.some((studentId, index) => studentId !== participantIds[index])) {
            throw new HttpError(409, 'Meal participants changed. Refresh and retry the allocation.');
          }
          const currentAllocation = currentDocument?.allocations?.[mealType] ?? null;

          const allocationChange = {
            changedAt,
            actorRole,
            actorMemberId: actorMemberId ?? null,
            mealType,
            changeType: 'set',
            from: currentAllocation,
            to: validatedAllocation,
            reason: null,
          };

          if (!currentDocument) {
            const newDocument = await createDefaultDayForDate(date);
            newDocument.allocations = {
              morning: null,
              night: null,
              [mealType]: validatedAllocation,
            };
            newDocument.meals[mealType] = derivedStatuses;
            newDocument.revision = 1;
            newDocument.allocationChanges = [allocationChange];

            try {
              await guard({ current: currentDocument });
              const created = await repository.create(newDocument, { session });
              return {
                changed: true,
                data: await serializeDay(created, date),
              };
            } catch (error) {
              if (isDuplicateKeyError(error)) {
                if (session) throw error;
                continue;
              }
              throw error;
            }
          }

          await guard({ current: currentDocument });
          const updated = await repository.updateAllocationIfCurrent({
            date,
            mealType,
            allocation: validatedAllocation,
            derivedStatuses,
            revision: currentDocument.revision,
            allocationChange,
          }, { session });

          if (updated) {
            return {
              changed: true,
              data: await serializeDay(updated, date),
            };
          }
          }

          throw new Error('Concurrent allocation updates did not settle');
        }, participantIds);
      } catch (error) {
        if (error instanceof HttpError || error.statusCode) {
          throw error;
        }

        throw new HttpError(503, error.message || 'Unable to save plate allocation. Please try again.', {
          cause: error,
        });
      }
    },

    async clearAllocation({
      date,
      mealType,
      actorRole,
      actorMemberId = null,
      changedAt = new Date(),
    }) {
      if (settlements && (await settlements.isMonthClosed(date.slice(0, 7)))) {
        throw new HttpError(409, 'This month is closed. Reopen the month before changing plate allocation.');
      }

      try {
        return await runFinancialMutation(date, actorRole, async ({ session, guard }) => {
          for (let attempt = 0; attempt < MAX_CONCURRENT_RETRIES; attempt += 1) {
            if (attempt > 0 && session) throw concurrentWriteConflict();
            const currentDocument = await repository.findByDate(date, { session });
          const currentAllocation = currentDocument?.allocations?.[mealType] ?? null;

          if (!currentAllocation) {
            return {
              changed: false,
              data: await serializeDay(currentDocument, date),
            };
          }

          const allocationChange = {
            changedAt,
            actorRole,
            actorMemberId: actorMemberId ?? null,
            mealType,
            changeType: 'clear',
            from: currentAllocation,
            to: null,
            reason: 'Reset to individual plates',
          };

          await guard({ current: currentDocument });
          const updated = await repository.clearAllocationIfCurrent({
            date,
            mealType,
            revision: currentDocument.revision,
            allocationChange,
          }, { session });

          if (updated) {
            return {
              changed: true,
              data: await serializeDay(updated, date),
            };
          }
          }

          throw new Error('Concurrent allocation clears did not settle');
        });
      } catch (error) {
        if (error instanceof HttpError || error.statusCode) {
          throw error;
        }

        throw new HttpError(503, error.message || 'Unable to reset plate allocation. Please try again.', {
          cause: error,
        });
      }
    },

    async setPriceOverride({
      date,
      mealType,
      pricePaise,
      reason = null,
      actorRole,
      actorMemberId = null,
      changedAt = new Date(),
    }) {
      if (!isValidLogicalDate(date)) {
        throw new HttpError(400, 'Date must be a valid calendar date in YYYY-MM-DD format.');
      }

      if (!MEAL_TYPES.includes(mealType)) {
        throw new HttpError(400, 'Invalid meal type.');
      }

      if (!isValidPricePaise(pricePaise)) {
        throw new HttpError(400, 'Price must be a valid non-negative integer paise within allowed limits.');
      }

      if (reason !== undefined && reason !== null && typeof reason !== 'string') {
        throw new HttpError(400, 'Reason must be a string.');
      }

      if (typeof reason === 'string' && reason.trim().length > 200) {
        throw new HttpError(400, 'Reason must be at most 200 characters.');
      }

      if (settlements && (await settlements.isMonthClosed(date.slice(0, 7)))) {
        throw new HttpError(409, 'This month is closed. Reopen the month before changing meal prices.');
      }

      const normalizedReason =
        typeof reason === 'string' && reason.trim()
          ? reason.trim().replace(/\s+/g, ' ').slice(0, 200)
          : null;

      try {
        return await runFinancialMutation(date, actorRole, async ({ session, guard }) => {
          for (let attempt = 0; attempt < MAX_CONCURRENT_RETRIES; attempt += 1) {
            if (attempt > 0 && session) throw concurrentWriteConflict();
            const currentDocument = await repository.findByDate(date, { session });
          const currentOverride = currentDocument?.priceOverrides?.[mealType] ?? null;
          const currentPrice = currentOverride?.pricePaise ?? null;
          const currentReason = currentOverride?.reason ?? null;

          if (currentPrice === pricePaise && currentReason === normalizedReason) {
            return {
              changed: false,
              data: await serializeDay(currentDocument, date),
            };
          }

          const priceChange = {
            changedAt,
            actorRole,
            actorMemberId: actorMemberId ?? null,
            mealType,
            changeType: 'set',
            fromOverridePricePaise: currentPrice,
            toOverridePricePaise: pricePaise,
            reason: normalizedReason,
          };

          const newOverride = {
            pricePaise,
            reason: normalizedReason,
          };

          if (!currentDocument) {
            const newDocument = await createDefaultDayForDate(date);
            newDocument.priceOverrides[mealType] = newOverride;
            newDocument.revision = 1;
            newDocument.priceChanges.push(priceChange);

            try {
              await guard({ current: currentDocument });
              const created = await repository.create(newDocument, { session });
              return {
                changed: true,
                data: await serializeDay(created, date),
              };
            } catch (error) {
              if (isDuplicateKeyError(error)) {
                if (session) throw error;
                continue;
              }
              throw error;
            }
          }

          await guard({ current: currentDocument });
          const updated = await repository.updatePriceOverrideIfCurrent({
            date,
            mealType,
            priceOverride: newOverride,
            revision: currentDocument.revision,
            priceChange,
          }, { session });

          if (updated) {
            return {
              changed: true,
              data: await serializeDay(updated, date),
            };
          }
          }

          throw new Error('Concurrent price updates did not settle');
        });
      } catch (error) {
        if (error instanceof HttpError || error.statusCode) {
          throw error;
        }

        throw new HttpError(503, error.message || 'Unable to save price override. Please try again.', {
          cause: error,
        });
      }
    },

    async clearPriceOverride({
      date,
      mealType,
      actorRole,
      actorMemberId = null,
      changedAt = new Date(),
    }) {
      if (!isValidLogicalDate(date)) {
        throw new HttpError(400, 'Date must be a valid calendar date in YYYY-MM-DD format.');
      }

      if (!MEAL_TYPES.includes(mealType)) {
        throw new HttpError(400, 'Invalid meal type.');
      }

      if (settlements && (await settlements.isMonthClosed(date.slice(0, 7)))) {
        throw new HttpError(409, 'This month is closed. Reopen the month before changing meal prices.');
      }

      try {
        return await runFinancialMutation(date, actorRole, async ({ session, guard }) => {
          for (let attempt = 0; attempt < MAX_CONCURRENT_RETRIES; attempt += 1) {
            if (attempt > 0 && session) throw concurrentWriteConflict();
            const currentDocument = await repository.findByDate(date, { session });
          const currentOverride = currentDocument?.priceOverrides?.[mealType] ?? null;

          if (!currentOverride) {
            return {
              changed: false,
              data: await serializeDay(currentDocument, date),
            };
          }

          const priceChange = {
            changedAt,
            actorRole,
            actorMemberId: actorMemberId ?? null,
            mealType,
            changeType: 'clear',
            fromOverridePricePaise: currentOverride.pricePaise,
            toOverridePricePaise: null,
            reason: 'Reset to standard price',
          };

          await guard({ current: currentDocument });
          const updated = await repository.clearPriceOverrideIfCurrent({
            date,
            mealType,
            revision: currentDocument.revision,
            priceChange,
          }, { session });

          if (updated) {
            return {
              changed: true,
              data: await serializeDay(updated, date),
            };
          }
          }

          throw new Error('Concurrent price clears did not settle');
        });
      } catch (error) {
        if (error instanceof HttpError || error.statusCode) {
          throw error;
        }

        throw new HttpError(503, error.message || 'Unable to reset meal price. Please try again.', {
          cause: error,
        });
      }
    },
  });
}

export const mealService = createMealService({
  stays: stayRepository,
  students: studentResolver,
});
