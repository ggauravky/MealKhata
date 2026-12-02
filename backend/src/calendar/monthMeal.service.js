import { env } from '../config/env.js';
import { mealRepository } from '../meals/meal.repository.js';
import { serializeMealDay } from '../meals/meal.serializer.js';
import { assertCurrentMealSchema } from '../meals/meal.service.js';
import { studentResolver } from '../students/studentResolver.service.js';
import { HttpError } from '../utils/HttpError.js';
import { firstDateOfMonth, lastDateOfMonth, listDatesInMonth } from '../utils/month.js';

function serializeMonthDay(document, date, { timezone = env.appTimezone, participants } = {}) {
  const serialized = serializeMealDay(assertCurrentMealSchema(document), date, { timezone, participants });

  const morningStatuses = Object.values(serialized.meals.morning);
  const nightStatuses = Object.values(serialized.meals.night);
  const morningTaking = morningStatuses.filter((status) => status === 'taking').length;
  const nightTaking = nightStatuses.filter((status) => status === 'taking').length;
  const morningSkipping = morningStatuses.filter((status) => status === 'skip').length;
  const nightSkipping = nightStatuses.filter((status) => status === 'skip').length;
  const morningNotSet = morningStatuses.filter((status) => status === 'not_set').length;
  const nightNotSet = nightStatuses.filter((status) => status === 'not_set').length;

  const isMorningCustom = serialized.allocations.morning.source === 'custom';
  const isNightCustom = serialized.allocations.night.source === 'custom';
  const hasCustomAllocation = isMorningCustom || isNightCustom;

  const hasMealActivity = Boolean(
    document && (
      hasCustomAllocation ||
      Object.values(serialized.meals.morning).some((s) => s === 'taking' || s === 'skip') ||
      Object.values(serialized.meals.night).some((s) => s === 'taking' || s === 'skip')
    ),
  );

  return {
    date,
    schemaVersion: serialized.schemaVersion ?? document?.schemaVersion ?? null,
    calculationVersion: serialized.calculationVersion ?? null,
    participantOrder: serialized.participantOrder ?? [...new Set([
      ...Object.keys(serialized.meals?.morning ?? {}),
      ...Object.keys(serialized.meals?.night ?? {}),
    ])],
    financialClassification: document?.financialClassification ?? null,
    cutoverClassificationSource: document?.cutoverClassificationSource ?? null,
    importedFromLegacy: document?.importedFromLegacy ?? false,
    saved: serialized.saved,
    hasMealActivity,
    hasCustomAllocation,
    revision: serialized.revision,
    meals: serialized.meals,
    allocations: serialized.allocations,
    pricing: serialized.pricing,
    dailyCostSummary: serialized.dailyCostSummary,
    priceOverrides: document?.priceOverrides ?? null,
    counts: {
      morningTaking,
      morningSkipping,
      morningNotSet,
      nightTaking,
      nightSkipping,
      nightNotSet,
      morningPhysicalPlates: serialized.plateCounts.morning,
      nightPhysicalPlates: serialized.plateCounts.night,
      totalPhysicalPlates: serialized.plateCounts.total,
      isMorningCustom,
      isNightCustom,
    },
  };
}

export function createMonthMealService({
  repository = mealRepository,
  students = studentResolver,
  timezone = env.appTimezone,
} = {}) {
  if (!students || typeof students.listEligibleOn !== 'function') {
    throw new TypeError('Calendar service requires a student directory');
  }
  return Object.freeze({
    async getMonth(month) {
      try {
        const documents = await repository.findInDateRange(
          firstDateOfMonth(month),
          lastDateOfMonth(month),
        );
        const byDate = new Map(documents.map((document) => [document.date, document]));

        const dates = listDatesInMonth(month);
        const unsavedDates = dates.filter((date) => !byDate.has(date));
        // Days without a saved record use that date's eligible roster; load it in one read.
        const eligibleByDate = typeof students.listEligibleOnDates === 'function'
          ? await students.listEligibleOnDates(unsavedDates)
          : new Map(await Promise.all(unsavedDates.map(async (date) => [date, await students.listEligibleOn(date)])));

        const days = dates.map((date) => {
          const document = byDate.get(date);
          const participants = document
            ? undefined
            : (eligibleByDate.get(date) ?? []).map(({ studentId }) => studentId);
          return serializeMonthDay(document, date, { timezone, participants });
        });

        return {
          month,
          timezone,
          days,
        };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, 'Monthly meal data is temporarily unavailable.', { cause: error });
      }
    },
  });
}

export const monthMealService = createMonthMealService({ students: studentResolver });
