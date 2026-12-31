import { Schema, Types, model } from 'mongoose';
import { toIsoDate } from '../services/date-utils';
import { PAYMENT_METHODS, type PaymentMethod } from './expense.model';
import { toJsonOptions } from './to-json';

/** Repeat options (R14 AC1) and how many months each one moves the due date (R14 AC5). */
export const REPEATS = ['none', 'monthly', 'quarterly', 'half_yearly', 'yearly'] as const;
export type Repeat = (typeof REPEATS)[number];
export const REPEAT_MONTHS: Record<Exclude<Repeat, 'none'>, number> = {
  monthly: 1,
  quarterly: 3,
  half_yearly: 6,
  yearly: 12,
};

/** "Remind" choices (R87 AC6): days before the due date; 0 = Off. For the whole group. */
export const REMIND_DAYS = [0, 1, 3, 7] as const;
export type RemindDays = (typeof REMIND_DAYS)[number];
export const DEFAULT_REMIND_DAYS: RemindDays = 3;

/** What happened when it was marked done (R87 AC2, AC7). `regular` = it is in Plan › Regular already (R89 AC11). */
export const OUTCOMES = ['added', 'not_counted', 'not_added', 'skipped', 'regular'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** A planned big payment / event — design §9.1 (R14). Belongs to one group (R14 AC7). */
export interface IUpcoming {
  groupId: Types.ObjectId;
  title: string;
  categoryId: Types.ObjectId;
  /** Estimated amount. */
  amount: number;
  /** Calendar date at UTC midnight; past dates allowed (shown as overdue). */
  dueDate: Date;
  /** The day of the month wanted for repeats (R89 AC2): stays 31 while February is due on the 28th. Missing = the due date's. */
  dueDay?: number;
  repeat: Repeat;
  note?: string;
  /** R87 AC6. */
  remindDays: RemindDays;
  /** null = open; set by "Mark done" (R14 AC5). */
  doneAt: Date | null;
  /** R87: set together with doneAt. No outcome = done before v18.1 (or by an app from before it). */
  outcome?: Outcome;
  /** The amount of the expense that was added, or saved for the month in Plan › Regular (R105 AC5). */
  paidAmount?: number;
  /** For Undo only (design §47.1): who marked it, the expense it added, the next one it created. */
  doneBy?: Types.ObjectId;
  expenseId?: Types.ObjectId;
  nextId?: Types.ObjectId;
  /** The month's regular payment it ticked (outcome `regular`). */
  tickedEntryId?: Types.ObjectId;
  /** What the plan had before `paidAmount`, for Undo (v19.7, R105 AC5). */
  tickedAmount?: number;
  /** Only while Mark done is under way (services/upcoming-done.ts): what is still to be made. */
  making?: { tick: boolean; expense?: Record<string, unknown> & { _id: Types.ObjectId }; next?: Record<string, unknown> & { _id: Types.ObjectId } };
  /** v26.2 (R126, design §83.1): added to Expenses by the daily run on the due day. The next one copies these four. */
  auto?: boolean;
  autoPayer?: Types.ObjectId;
  autoMethod?: PaymentMethod;
  autoCardId?: Types.ObjectId;
  /** Its automatic payment was undone: this one is done by hand. */
  autoPaused?: boolean;
  /** Why the daily run didn't add it; tried again every morning. */
  autoWait?: { why: 'salary' | 'similar'; amount?: number };
  /** Marked done by the daily run; `doneBy` is empty then. */
  byItself?: boolean;
  /** null = active; set on delete so Undo can restore it (R14 AC4). */
  deletedAt: Date | null;
}

/** Left out of every answer by itself: a card is only for those who may know it (services/automatic-view.ts adds the rest). */
const AUTO_FIELDS = ['auto', 'autoPayer', 'autoMethod', 'autoCardId', 'autoPaused', 'autoWait', 'byItself'];

const upcomingSchema = new Schema<IUpcoming>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    title: { type: String, required: true, trim: true, maxlength: 60 },
    categoryId: { type: Schema.Types.ObjectId, ref: 'Category', required: true },
    amount: { type: Number, required: true, min: 0.01 },
    dueDate: { type: Date, required: true },
    dueDay: { type: Number, min: 1, max: 31 },
    repeat: { type: String, enum: REPEATS, required: true, default: 'none' },
    note: { type: String, trim: true, maxlength: 200 },
    remindDays: { type: Number, enum: REMIND_DAYS, default: DEFAULT_REMIND_DAYS },
    doneAt: { type: Date, default: null },
    outcome: { type: String, enum: OUTCOMES },
    paidAmount: { type: Number },
    doneBy: { type: Schema.Types.ObjectId, ref: 'User' },
    expenseId: { type: Schema.Types.ObjectId, ref: 'Expense' },
    nextId: { type: Schema.Types.ObjectId, ref: 'Upcoming' },
    tickedEntryId: { type: Schema.Types.ObjectId, ref: 'RegularEntry' },
    tickedAmount: { type: Number },
    making: { type: Schema.Types.Mixed },
    auto: { type: Boolean },
    autoPayer: { type: Schema.Types.ObjectId, ref: 'User' },
    autoMethod: { type: String, enum: PAYMENT_METHODS },
    autoCardId: { type: Schema.Types.ObjectId, ref: 'Card' },
    autoPaused: { type: Boolean },
    autoWait: { type: { _id: false, why: String, amount: Number }, default: undefined },
    byItself: { type: Boolean },
    deletedAt: { type: Date, default: null },
  },
  {
    // The collection is literally "upcoming" (Mongoose would otherwise pluralise it to "upcomings").
    collection: 'upcoming',
    timestamps: true,
    toJSON: {
      ...toJsonOptions,
      transform: (doc: unknown, ret: Record<string, unknown>) => {
        toJsonOptions.transform(doc, ret);
        if (ret.dueDate instanceof Date) ret.dueDate = toIsoDate(ret.dueDate); // API sends YYYY-MM-DD
        for (const internal of ['deletedAt', 'dueDay', 'doneBy', 'expenseId', 'nextId', 'tickedEntryId', 'tickedAmount', 'making', ...AUTO_FIELDS]) delete ret[internal];
        return ret;
      },
    },
  },
);

upcomingSchema.virtual('category', {
  ref: 'Category',
  localField: 'categoryId',
  foreignField: '_id',
  justOne: true,
});

// Open list = { groupId, doneAt: null } sorted by dueDate — design §9.1.
upcomingSchema.index({ groupId: 1, doneAt: 1, dueDate: 1 });
// T41: deleted items are removed permanently 30 days after deletion (same rule as expenses). "Done" items are
// not affected — they have doneAt set but deletedAt null.
upcomingSchema.index(
  { deletedAt: 1 },
  { expireAfterSeconds: 30 * 24 * 60 * 60, partialFilterExpression: { deletedAt: { $type: 'date' } } },
);

export const Upcoming = model<IUpcoming>('Upcoming', upcomingSchema);
