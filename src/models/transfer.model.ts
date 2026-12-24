import { HydratedDocument, Schema, Types, model } from 'mongoose';

/**
 * Money one member gave another — v19.0, R98, design §57.1. In the month of its date it raises the receiver's limit and
 * lowers the giver's; it is not an expense and moves no salary or savings.
 */
export interface ITransfer {
  groupId: Types.ObjectId;
  fromId: Types.ObjectId;
  toId: Types.ObjectId;
  amount: number;
  /** Calendar date at UTC midnight (same convention as expenses); not in the future. */
  date: Date;
  note?: string;
  /** Who recorded it (one of the two). */
  userId: Types.ObjectId;
}

export type TransferDoc = HydratedDocument<ITransfer>;

const transferSchema = new Schema<ITransfer>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    fromId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    toId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    amount: { type: Number, required: true, min: 0.01 },
    date: { type: Date, required: true },
    note: { type: String, trim: true, maxlength: 100 },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

transferSchema.index({ groupId: 1, date: -1 });

export const Transfer = model<ITransfer>('Transfer', transferSchema, 'transfers');
