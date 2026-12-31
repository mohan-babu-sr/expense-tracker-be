import { HydratedDocument, Schema, Types, model } from 'mongoose';

/*
 * Credit cards (v26.0, R122, design §81.1). Only the last 4 digits: there is no field for the full number, the expiry date or the CVV.
 * Bills and payments are for the card's owner only; nothing here is ever written to Changes.
 */

export const CARD_COLOURS = ['blue', 'brown', 'green', 'plum', 'black'] as const;
export type CardColour = (typeof CARD_COLOURS)[number];
/** v26.2 (R128): the ready ones; or any other as `#rrggbb`. Their values: the client's shared/utils/card-colours.ts. */
export const CARD_SHADES = ['blue', 'teal', 'green', 'gold', 'orange', 'brown', 'red', 'plum', 'violet', 'silver', 'black'] as const;
export const OWN_SHADE = /^#[0-9a-f]{6}$/;
export const CARD_REMIND_DAYS = [0, 1, 3, 7] as const;
export const CARDS_PER_MEMBER = 20;

export interface ICard {
  groupId: Types.ObjectId;
  ownerId: Types.ObjectId;
  name: string;
  last4: string;
  /** One of the first five: what an app from before v26.2 can show. The nearest to `shade`. */
  colour: CardColour;
  /** v26.2 (R128): the colour itself; missing = `colour`. */
  shade?: string;
  /** 1–31; a shorter month uses its last day. */
  billDay: number;
  payDay: number;
  /** Days before the pay-by day; 0 = no reminders at all. */
  remindDays: number;
  /** Others in the group can pay with it. */
  shared: boolean;
  /** The day the open bill closes (UTC midnight). */
  nextCloseOn: Date;
  removedAt: Date | null;
}
export type CardDoc = HydratedDocument<ICard>;

const cardSchema = new Schema<ICard>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 30 },
    last4: { type: String, required: true, match: /^\d{4}$/ },
    colour: { type: String, enum: CARD_COLOURS, required: true },
    shade: { type: String },
    billDay: { type: Number, required: true, min: 1, max: 31 },
    payDay: { type: Number, required: true, min: 1, max: 31 },
    remindDays: { type: Number, enum: CARD_REMIND_DAYS, default: 3 },
    shared: { type: Boolean, default: false },
    nextCloseOn: { type: Date, required: true },
    removedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
cardSchema.index({ groupId: 1, ownerId: 1 });
export const Card = model<ICard>('Card', cardSchema, 'cards');

/** A closed bill. No sums: they are worked out from the expenses and payments (services/card-bills.ts). */
export interface ICardBill {
  groupId: Types.ObjectId;
  cardId: Types.ObjectId;
  from: Date;
  closesOn: Date;
  dueOn: Date;
  /** The amount the bank's bill says, typed by the owner; `carry` = what was open from before at that moment. */
  bank: { amount: number; carry: number } | null;
  /** Written with the card: "To pay now". Expenses up to its day are on no other bill. */
  opening?: boolean;
}

const cardBillSchema = new Schema<ICardBill>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    cardId: { type: Schema.Types.ObjectId, ref: 'Card', required: true },
    from: { type: Date, required: true },
    closesOn: { type: Date, required: true },
    dueOn: { type: Date, required: true },
    bank: {
      type: new Schema({ amount: { type: Number, required: true, min: 0 }, carry: { type: Number, required: true } }, { _id: false }),
      default: null,
    },
    opening: { type: Boolean, default: undefined },
  },
  { timestamps: true },
);
cardBillSchema.index({ cardId: 1, closesOn: 1 }, { unique: true });
cardBillSchema.index({ groupId: 1 });
export const CardBill = model<ICardBill>('CardBill', cardBillSchema, 'cardbills');

/** A payment to the bank. Never an expense (R122 AC14). */
export interface ICardPayment {
  groupId: Types.ObjectId;
  cardId: Types.ObjectId;
  amount: number;
  date: Date;
  deletedAt: Date | null;
}
export type CardPaymentDoc = HydratedDocument<ICardPayment>;

const cardPaymentSchema = new Schema<ICardPayment>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    cardId: { type: Schema.Types.ObjectId, ref: 'Card', required: true },
    amount: { type: Number, required: true, min: 0.01 },
    date: { type: Date, required: true },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
cardPaymentSchema.index({ cardId: 1, date: 1 });
cardPaymentSchema.index({ groupId: 1 });
cardPaymentSchema.index(
  { deletedAt: 1 },
  { expireAfterSeconds: 30 * 24 * 60 * 60, partialFilterExpression: { deletedAt: { $type: 'date' } } },
);
export const CardPayment = model<ICardPayment>('CardPayment', cardPaymentSchema, 'cardpayments');
