import { Schema, Types, model } from 'mongoose';

/** The four filters of the Changes page (v19.6, R104 AC8). */
export const CHANGE_AREAS = ['limits', 'savings', 'regular', 'expenses'] as const;
export type ChangeArea = (typeof CHANGE_AREAS)[number];

/** Kept 12 months, then the TTL index deletes them (R104 AC11). */
export const CHANGE_TTL_SECONDS = 365 * 24 * 60 * 60;

export type ChangeThing = 'limit' | 'budget' | 'transfer' | 'withdrawal' | 'income' | 'goal' | 'salary' | 'regular' | 'regularMonth' | 'upcoming' | 'expense' | 'trip';
export type ChangeAction = 'set' | 'added' | 'changed' | 'removed' | 'deleted' | 'restored' | 'paid' | 'unpaid' | 'done' | 'reopened' | 'finished';

/** What a line is about; decides how its value is written (services/changes.ts). */
export type LineKey =
  | 'amount' | 'date' | 'dueDate' | 'paidBy' | 'from' | 'to' | 'addedBy'
  | 'shop' | 'category' | 'payment' | 'note' | 'reason' | 'source' | 'name' | 'target' | 'targetMonth'
  | 'saved' | 'goal' | 'auto'
  | 'labels' | 'refund' | 'firstDay' | 'lastDay'
  | 'every' | 'starts' | 'ends' | 'dueDay' | 'remind' | 'repeat' | 'outcome' | 'month';

/** Money = number; dates, months and texts = string; people (paidBy, from, to, addedBy) = their id. */
export type LineValue = string | number | null;

/** `was` and `now`: a change. Only `now`: what an added or deleted record says. */
export interface ChangeLine {
  key: LineKey;
  was?: LineValue;
  now: LineValue;
}

/**
 * One row of the group's Changes list — v19.6, R104, design §63.2. People are ids, so an account that is gone reads "Former
 * member"; the words are made when the list is read. Never holds a salary's amount (AC10).
 */
export interface IChange {
  groupId: Types.ObjectId;
  /** Missing: the daily run did it (v26.2, R126 AC13). */
  byId?: Types.ObjectId;
  at: Date;
  area: ChangeArea;
  thing: ChangeThing;
  action: ChangeAction;
  /** The category, regular item or upcoming payment it is about. */
  name?: string;
  /** The person it is about: whose limit, salary or expense. */
  aboutId?: Types.ObjectId;
  /** `YYYY-MM`, with `months` for limits (as in services/limits.ts). */
  month?: string;
  months?: 'on' | 'only';
  lines: ChangeLine[];
  /** Many expenses at once. */
  items?: { name: string; date: string; amount: number }[];
}

const changeSchema = new Schema<IChange>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    byId: { type: Schema.Types.ObjectId, ref: 'User' },
    at: { type: Date, required: true, default: () => new Date() },
    area: { type: String, enum: CHANGE_AREAS, required: true },
    thing: { type: String, required: true },
    action: { type: String, required: true },
    name: { type: String },
    aboutId: { type: Schema.Types.ObjectId, ref: 'User' },
    month: { type: String },
    months: { type: String, enum: ['on', 'only'] },
    lines: { type: [{ _id: false, key: String, was: Schema.Types.Mixed, now: Schema.Types.Mixed }], default: [] },
    items: { type: [{ _id: false, name: String, date: String, amount: Number }], default: undefined },
  },
  { minimize: false },
);

changeSchema.index({ at: 1 }, { expireAfterSeconds: CHANGE_TTL_SECONDS }); // TTL clean-up
changeSchema.index({ groupId: 1, at: -1 }); // the list, newest first

export const Change = model<IChange>('Change', changeSchema, 'changes');
