import { Schema, Types, model } from 'mongoose';

export type LimitKind = 'member' | 'category';

/**
 * What a member's limit or a category's budget was in earlier months — v19.6, R104, design §63.1. The normal amount, "from now
 * on", stays in `users.monthlyLimit` and `budgets`; a row here counts for the months up to `until`, back to the row before it.
 */
export interface ILimitMonth {
  groupId: Types.ObjectId;
  kind: LimitKind;
  /** The member's or the category's id. */
  refId: Types.ObjectId;
  /** `YYYY-MM`: the last month this amount counts for. */
  until: string;
  /** null = no limit in those months. */
  amount: number | null;
  /** The member left the group in this month (R104 AC5). */
  leftAt?: Date | null;
}

const limitMonthSchema = new Schema<ILimitMonth>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    kind: { type: String, enum: ['member', 'category'], required: true },
    refId: { type: Schema.Types.ObjectId, required: true },
    until: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    amount: { type: Number, default: null, min: 0.01 },
    leftAt: { type: Date, default: null },
  },
  { timestamps: true },
);

limitMonthSchema.index({ groupId: 1, kind: 1, refId: 1, until: 1 }, { unique: true });

export const LimitMonth = model<ILimitMonth>('LimitMonth', limitMonthSchema, 'limitmonths');
