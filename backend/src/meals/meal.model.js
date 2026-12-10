import mongoose from 'mongoose';
import { AUTHENTICATED_ROLES } from '../auth/permissions.js';
import { isValidPricePaise } from '../billing/monthlyRate.constants.js';
import { assertSafeStudentId } from '../students/studentId.js';
import { isValidLogicalDate } from '../utils/date.js';
import { DEFAULT_MEAL_STATUS, MEAL_STATUSES, MEAL_TYPES } from './meal.constants.js';
import { normalizeParticipantIds, validateAllocationPlates, validateStudentKeyedRecord } from './mealParticipants.js';
import { resolvePhysicalPlateLimit } from './plateAllocation.constants.js';

function isSafeStudentId(value) {
  try {
    assertSafeStudentId(value);
    return true;
  } catch {
    return false;
  }
}

function studentIdField({ nullable = false } = {}) {
  return {
    type: String,
    required: !nullable,
    default: nullable ? null : undefined,
    validate: {
      validator: (value) => nullable && value === null ? true : isSafeStudentId(value),
      message: 'student identity must be a safe lowercase Mongo key identifier',
    },
  };
}

function statusMapField() {
  return {
    type: Map,
    of: {
      type: String,
      enum: MEAL_STATUSES,
      required: true,
      default: DEFAULT_MEAL_STATUS,
    },
    required: true,
    default: () => new Map(),
    validate: {
      validator: (value) => validateStudentKeyedRecord(value, 'meal statuses'),
      message: 'meal statuses contain an unsafe student key',
    },
  };
}

const changeSchema = new mongoose.Schema(
  {
    changedAt: { type: Date, required: true },
    actorRole: { type: String, enum: AUTHENTICATED_ROLES, required: true },
    actorMemberId: studentIdField({ nullable: true }),
    mealType: { type: String, enum: MEAL_TYPES, required: true },
    memberId: studentIdField(),
    from: { type: String, enum: MEAL_STATUSES, required: true },
    to: { type: String, enum: MEAL_STATUSES, required: true },
  },
  { _id: false, strict: 'throw' },
);

const plateSchema = new mongoose.Schema(
  {
    shares: {
      type: Map,
      of: {
        type: Number,
        required: true,
        min: 0,
        max: 6,
        validate: { validator: Number.isInteger, message: 'share must be an integer' },
      },
      required: true,
      default: () => new Map(),
      validate: {
        validator: (value) => validateStudentKeyedRecord(value, 'plate shares'),
        message: 'plate shares contain an unsafe student key',
      },
    },
  },
  { _id: false, strict: 'throw' },
);

const mealAllocationSchema = new mongoose.Schema(
  {
    mode: { type: String, enum: ['default', 'custom'], required: true, default: 'custom' },
    plates: {
      type: [plateSchema],
      required: true,
      default: () => [],
      validate: {
        validator: function validatePlatesForDay(plates) {
          // On document saves the day's roster sets the limit. Update validators run on a
          // Query with no owner document; the service has already validated the allocation
          // against the day's participants, so only the absolute ceiling applies here.
          const day = typeof this?.ownerDocument === 'function' ? this.ownerDocument() : null;
          const participantCount = day?.participantOrder?.length;
          const maxPhysicalPlates = Number.isSafeInteger(participantCount)
            ? resolvePhysicalPlateLimit(participantCount)
            : resolvePhysicalPlateLimit(100);
          return validateAllocationPlates(plates, { maxPhysicalPlates });
        },
        message: 'allocation violates physical-plate or six-share-unit rules',
      },
    },
  },
  { _id: false },
);

const allocationChangeSchema = new mongoose.Schema(
  {
    changedAt: { type: Date, required: true },
    actorRole: { type: String, enum: AUTHENTICATED_ROLES, required: true },
    actorMemberId: studentIdField({ nullable: true }),
    mealType: { type: String, enum: MEAL_TYPES, required: true },
    changeType: {
      type: String,
      enum: ['set', 'clear', 'reset_on_status_change', 'adjust_on_status_change', 'review_required'],
      required: true,
      default: 'set',
    },
    from: { type: mongoose.Schema.Types.Mixed, required: false, default: null },
    to: { type: mongoose.Schema.Types.Mixed, required: false, default: null },
    reason: { type: String, required: false, default: null },
  },
  { _id: false, strict: 'throw' },
);

// Set when attendance changes in a way the stored plate plan cannot settle on its own
// (a new student starts eating on a shared plan, or a shared plan was dropped because
// everyone skipped and someone came back). Cleared when an admin saves or resets the plan.
const allocationReviewSchema = new mongoose.Schema(
  {
    flaggedAt: { type: Date, required: true },
    reason: { type: String, enum: ['new_eater', 'plan_dropped'], required: true },
    memberIds: { type: [String], required: true, default: () => [] },
    previousAllocation: { type: mongoose.Schema.Types.Mixed, required: false, default: null },
  },
  { _id: false, strict: 'throw' },
);

const mealPriceOverrideSchema = new mongoose.Schema(
  {
    pricePaise: {
      type: Number,
      required: true,
      validate: {
        validator: isValidPricePaise,
        message: 'pricePaise must be a non-negative integer within allowed limits',
      },
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 200,
      default: null,
    },
  },
  { _id: false, strict: 'throw' },
);

const priceChangeSchema = new mongoose.Schema(
  {
    changedAt: { type: Date, required: true },
    actorRole: { type: String, enum: AUTHENTICATED_ROLES, required: true },
    actorMemberId: studentIdField({ nullable: true }),
    mealType: { type: String, enum: MEAL_TYPES, required: true },
    changeType: {
      type: String,
      enum: ['set', 'clear'],
      required: true,
    },
    fromOverridePricePaise: { type: Number, required: false, default: null },
    toOverridePricePaise: { type: Number, required: false, default: null },
    reason: { type: String, required: false, default: null },
  },
  { _id: false, strict: 'throw' },
);

const mealDaySchema = new mongoose.Schema(
  {
    date: {
      type: String,
      required: true,
      immutable: true,
      unique: true,
      validate: {
        validator: isValidLogicalDate,
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      },
    },
    schemaVersion: {
      type: Number,
      required: false,
      enum: [3],
    },
    financialClassification: { type: String, enum: ['historical', 'operational'], default: null },
    cutoverClassificationSource: { type: String, enum: ['migration-manifest'], default: null },
    importedFromLegacy: { type: Boolean, default: false, immutable: true },
    participantOrder: {
      type: [String],
      required: function requiredForV3() { return this.schemaVersion === 3; },
      default: undefined,
      immutable: true,
      validate: {
        validator: (ids) => {
          try { return normalizeParticipantIds(ids).length === ids.length; } catch { return false; }
        },
        message: 'participant order must contain distinct safe student IDs',
      },
    },
    meals: {
      morning: statusMapField(),
      night: statusMapField(),
    },
    allocations: {
      morning: { type: mealAllocationSchema, required: false, default: null },
      night: { type: mealAllocationSchema, required: false, default: null },
    },
    allocationReview: {
      morning: { type: allocationReviewSchema, required: false, default: null },
      night: { type: allocationReviewSchema, required: false, default: null },
    },
    priceOverrides: {
      morning: { type: mealPriceOverrideSchema, required: false, default: null },
      night: { type: mealPriceOverrideSchema, required: false, default: null },
    },
    revision: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: { validator: Number.isInteger, message: 'revision must be an integer' },
    },
    changes: { type: [changeSchema], required: true, default: () => [] },
    allocationChanges: { type: [allocationChangeSchema], required: true, default: () => [] },
    priceChanges: { type: [priceChangeSchema], required: true, default: () => [] },
  },
  {
    collection: 'meal_days',
    strict: 'throw',
    timestamps: true,
    versionKey: false,
  },
);

mealDaySchema.pre('validate', function validateRecordedParticipants() {
  if (this.schemaVersion !== 3 || !Array.isArray(this.participantOrder)) return;
  const recorded = new Set(this.participantOrder);
  const keys = (value) => value instanceof Map ? [...value.keys()] : Object.keys(value ?? {});
  for (const mealType of MEAL_TYPES) {
    for (const studentId of keys(this.meals?.[mealType])) {
      if (!recorded.has(studentId)) throw new TypeError(`Meal status participant ${studentId} is absent from participant order`);
    }
    for (const plate of this.allocations?.[mealType]?.plates ?? []) {
      for (const studentId of keys(plate.shares)) {
        if (!recorded.has(studentId)) throw new TypeError(`Meal allocation participant ${studentId} is absent from participant order`);
      }
    }
  }
});

export const MealDay = mongoose.models.MealDay ?? mongoose.model('MealDay', mealDaySchema);
