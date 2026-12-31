import { Schema, Types, model } from 'mongoose';
import { toIsoDate } from '../services/date-utils';
import { round2 } from '../services/money';
import { toJsonOptions } from './to-json';

export const PAYMENT_METHODS = ['Cash', 'UPI', 'Card', 'NetBanking', 'Other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Human-readable labels (Excel export). The client has its own `payment-method-label` pipe. */
export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  Cash: 'Cash',
  UPI: 'UPI',
  Card: 'Card',
  NetBanking: 'Net Banking',
  Other: 'Other',
};

/**
 * Populate spec used by every endpoint that returns expenses: the category, and the member who spent it.
 * `status` + `groupId` are read only to work out `user.active` in toJSON (R23 AC5 v13.4) and are removed there —
 * the client gets `{ id, name, active }`, never mobile or anything else about the user.
 */
export const EXPENSE_POPULATE = [{ path: 'category' }, { path: 'user', select: 'name status groupId' }];

/** Shape of an expense document — design §1 (R1–R4, R6), §8.2 (group + member). */
export interface IExpense {
  groupId: Types.ObjectId;
  amount: number;
  categoryId: Types.ObjectId;
  /** Calendar date stored at UTC midnight. */
  date: Date;
  merchant?: string;
  note?: string;
  paymentMethod?: PaymentMethod;
  /** Member who spent it (R13 AC9; replaces R12's fixed name list). */
  userId: Types.ObjectId;
  /** null = active; set on delete so Undo can restore it (R4 AC2). */
  deletedAt: Date | null;
  /** v14.2 (R55 AC7, design §25.8): added by Add several — that batch and who added it (its Undo). */
  batch?: { id: Types.ObjectId; by: Types.ObjectId };
  /** v22.0 (R114): at most 5; missing without labels. May hold labels deleted a moment ago (services/labels.ts). */
  labelIds?: Types.ObjectId[];
  /** v26.0 (R122): the credit card it was paid with; only with `paymentMethod` Card. Missing = another card. */
  cardId?: Types.ObjectId;
  /** v26.0 (R123): what came back. `amount` above is already what is left, so every sum stays right; the full price is `fullPrice`. */
  refund?: { amount: number; date: Date };
}

/** What was paid, before a refund. */
export const fullPrice = (e: Pick<IExpense, 'amount' | 'refund'>): number => round2(e.amount + (e.refund?.amount ?? 0));

const expenseSchema = new Schema<IExpense>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    // 0 only when all of it came back (R123).
    amount: {
      type: Number,
      required: true,
      validate: { validator(v: number) { return v >= 0.01 || (v === 0 && !!(this as { refund?: unknown }).refund); }, message: 'Amount must be greater than 0' },
    },
    categoryId: { type: Schema.Types.ObjectId, ref: 'Category', required: true },
    date: { type: Date, required: true },
    merchant: { type: String, trim: true, maxlength: 50 },
    note: { type: String, trim: true, maxlength: 200 },
    paymentMethod: { type: String, enum: PAYMENT_METHODS },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deletedAt: { type: Date, default: null },
    batch: {
      type: new Schema({ id: Schema.Types.ObjectId, by: Schema.Types.ObjectId }, { _id: false }),
      default: undefined,
    },
    cardId: { type: Schema.Types.ObjectId, ref: 'Card', default: undefined },
    refund: {
      type: new Schema({ amount: { type: Number, required: true, min: 0.01 }, date: { type: Date, required: true } }, { _id: false }),
      default: undefined,
    },
    labelIds: { type: [Schema.Types.ObjectId], ref: 'Label', default: undefined }, // no default: Mongoose would store [] on every expense
  },
  {
    timestamps: true,
    toJSON: {
      ...toJsonOptions,
      transform: (doc: unknown, ret: Record<string, unknown>) => {
        toJsonOptions.transform(doc, ret);
        if (ret.date instanceof Date) ret.date = toIsoDate(ret.date); // API sends YYYY-MM-DD
        delete ret.deletedAt; // internal: clients only ever see active expenses
        delete ret.batch; // internal: only Add several's Undo uses it
        delete ret.cardId; // v26.0: who may see the card is decided in services/card-names.ts, never here
        const refund = ret.refund as { amount: number; date: Date } | undefined;
        if (refund) ret.refund = { amount: refund.amount, date: toIsoDate(refund.date) };
        ret.labelIds = ((ret.labelIds as unknown[] | undefined) ?? []).map(String);
        // R23 AC5 (v13.4, design §23.1): is the payer still an active member of THIS group?
        const user = ret.user as Record<string, unknown> | null | undefined;
        if (user && typeof user === 'object') {
          user.active = user.status === 'active' && String(user.groupId) === String(ret.groupId);
          delete user.status;
          delete user.groupId;
        }
        return ret;
      },
    },
  },
);

/**
 * `category` virtual: `.populate('category')` fills it with the category document,
 * while `categoryId` stays a plain id. The client gets both.
 */
expenseSchema.virtual('category', {
  ref: 'Category',
  localField: 'categoryId',
  foreignField: '_id',
  justOne: true,
});

/** `user` virtual: populated with `{ id, name }` of the member (see EXPENSE_POPULATE). */
expenseSchema.virtual('user', {
  ref: 'User',
  localField: 'userId',
  foreignField: '_id',
  justOne: true,
});

// Indexes — design §1 (NFR1), §8.2: every query filters by groupId first, so it leads every index.
// `_id` in the sort index keeps paging stable for same-day expenses.
expenseSchema.index({ groupId: 1, date: -1, _id: -1 });
expenseSchema.index({ groupId: 1, categoryId: 1, date: -1 });
expenseSchema.index({ groupId: 1, merchant: 1 });
expenseSchema.index({ groupId: 1, userId: 1, date: -1 });
// v22.0 (R114): one label over all dates. Partial: expenses without labels take no room in it.
expenseSchema.index({ groupId: 1, labelIds: 1, date: -1 }, { partialFilterExpression: { labelIds: { $exists: true } } });
// v26.0 (R122): one card's expenses.
expenseSchema.index({ cardId: 1, date: -1 }, { partialFilterExpression: { cardId: { $exists: true } } });
// T41: MongoDB permanently removes soft-deleted expenses 30 days after deletion. Partial = only documents whose
// deletedAt is a real date are indexed, so active expenses (null) can never expire.
expenseSchema.index(
  { deletedAt: 1 },
  { expireAfterSeconds: 30 * 24 * 60 * 60, partialFilterExpression: { deletedAt: { $type: 'date' } } },
);

export const Expense = model<IExpense>('Expense', expenseSchema);
