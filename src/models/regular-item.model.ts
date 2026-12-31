import { Schema, Types, model } from 'mongoose';
import { toJsonOptions } from './to-json';
import { DEFAULT_REMIND_DAYS, REMIND_DAYS, type RemindDays } from './upcoming.model';

/** "Repeats every N months" choices (R18 AC1). */
export const REGULAR_EVERY = [1, 3, 4, 6, 12] as const;
export type RegularEvery = (typeof REGULAR_EVERY)[number];

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * A regular (must-have) item TEMPLATE — design §12.2 (R18). Says what is normally due; each month gets its own
 * `regularentries` copy (amount, Paid tick), so editing the template never rewrites past months (R18 AC5).
 */
export interface IRegularItem {
  groupId: Types.ObjectId;
  name: string;
  amount: number;
  every: RegularEvery;
  /** `YYYY-MM` — first due month. */
  startMonth: string;
  /** `YYYY-MM` or null — last month it can be due (e.g. a policy that matures). */
  endMonth: string | null;
  note?: string;
  /** v18.5 (R92 AC1): the day of the month it is due, 1–31 (shorter months: their last day). null / missing = no day, no reminder. */
  dueDay?: number | null;
  /** R92 AC1: days before the due day, for the whole group; 0 = Off. */
  remindDays?: RemindDays;
  /** v26.2 (R126 AC12): ticked as paid by the daily run on the due day, from `autoFrom` on (the day it was switched on). */
  auto?: boolean;
  autoFrom?: Date | null;
  /**
   * `YYYY-MM` — no entries are ever created before this month (R18 AC5 v13.3): set to the current month when the
   * item is created or its schedule changes, so closed months keep what they had. null = items from before v13.3.
   */
  entriesFrom?: string | null;
  /** Soft delete: past entries keep pointing at it (they carry their own name copy anyway). */
  deletedAt: Date | null;
}

const regularItemSchema = new Schema<IRegularItem>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    name: { type: String, required: true, trim: true, maxlength: 40 },
    amount: { type: Number, required: true, min: 0.01 },
    every: { type: Number, enum: REGULAR_EVERY, required: true, default: 1 },
    startMonth: { type: String, required: true, match: MONTH },
    endMonth: { type: String, default: null, match: MONTH },
    note: { type: String, trim: true, maxlength: 200 },
    dueDay: { type: Number, min: 1, max: 31, default: null },
    remindDays: { type: Number, enum: REMIND_DAYS, default: DEFAULT_REMIND_DAYS },
    auto: { type: Boolean, default: false },
    autoFrom: { type: Date, default: null },
    entriesFrom: { type: String, default: null, match: MONTH },
    deletedAt: { type: Date, default: null },
  },
  {
    collection: 'regularitems',
    timestamps: true,
    toJSON: {
      ...toJsonOptions,
      transform: (doc: unknown, ret: Record<string, unknown>) => {
        toJsonOptions.transform(doc, ret);
        delete ret.deletedAt; // internal
        delete ret.autoFrom;
        return ret;
      },
    },
  },
);

regularItemSchema.index({ groupId: 1, deletedAt: 1 });

export const RegularItem = model<IRegularItem>('RegularItem', regularItemSchema);
