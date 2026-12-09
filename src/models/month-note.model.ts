import { Schema, Types, model } from 'mongoose';
import { toJsonOptions } from './to-json';

/**
 * A month's note on the Plan page — design §22.1 (R44). `ownerId: null` = the group's shared note; a user id = that
 * member's private note. The unique index makes "one shared + one private per member per month" a database rule.
 * `version` grows by 1 on every save, so two members editing at once can't overwrite each other silently (R44 AC6).
 */
export interface IMonthNote {
  groupId: Types.ObjectId;
  /** `YYYY-MM`. */
  month: string;
  /** null = shared note. */
  ownerId: Types.ObjectId | null;
  /** Sanitized HTML (services/note-html.ts) — never stored as the client sent it. */
  html: string;
  /** Plain text of `html`: the 20,000-character limit and the family sheet (R44 AC4, AC9). */
  text: string;
  version: number;
  updatedBy: Types.ObjectId;
}

export const NOTE_MAX_TEXT = 20_000;
export const NOTE_MAX_HTML = 200_000;

const monthNoteSchema = new Schema<IMonthNote>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    month: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    html: { type: String, default: '', maxlength: NOTE_MAX_HTML },
    text: { type: String, default: '' },
    version: { type: Number, required: true, min: 1 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true, toJSON: toJsonOptions },
);

monthNoteSchema.index({ groupId: 1, month: 1, ownerId: 1 }, { unique: true });

export const MonthNote = model<IMonthNote>('MonthNote', monthNoteSchema);
