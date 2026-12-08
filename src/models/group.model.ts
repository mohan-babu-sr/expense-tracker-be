import { Schema, Types, model } from 'mongoose';
import { toJsonOptions } from './to-json';

/** A household group — design §8.2 (R13). All data will belong to one group (T25). */
export interface IGroup {
  name: string;
  /** As the creator typed it, e.g. "HOME-2026" — shown to members so they can invite others. */
  code: string;
  /** Lower-cased copy of `code` with a unique index → codes are unique case-insensitively. */
  codeLower: string;
  /** The user who created it (null when the admin created it). */
  createdBy: Types.ObjectId | null;
  /**
   * First month (`YYYY-MM`) of the monthly plan (R17 AC3, design §12.2): salaries are required and savings count
   * from here. Set by createGroup() for new groups and by migrate:v4 for existing ones. Missing = plan not started
   * (nothing is blocked). Deliberately NO schema default: Mongoose also applies defaults to documents it loads,
   * which would silently start the plan for un-migrated groups.
   */
  planStartMonth?: string;
  /**
   * R42 (v12, design §21.1): THE category whose expenses are listed but left out of every total. One field on the
   * group (not a flag per category) makes "at most one" true by construction. null = none.
   */
  notCountedCategoryId: Types.ObjectId | null;
  /** R43 AC1: owner's switch. Off → the not-counted category counts like any other. Default on (safe for old groups). */
  excludeNotCounted: boolean;
}

/** Group code rule (R13 AC2): 6–20 letters, digits or "-". Shared with the zod schemas. */
export const GROUP_CODE_PATTERN = /^[A-Za-z0-9-]{6,20}$/;

const groupSchema = new Schema<IGroup>(
  {
    name: { type: String, required: true, trim: true, maxlength: 40 },
    code: { type: String, required: true, trim: true, match: GROUP_CODE_PATTERN },
    codeLower: { type: String, required: true, unique: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    planStartMonth: { type: String, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    notCountedCategoryId: { type: Schema.Types.ObjectId, ref: 'Category', default: null },
    excludeNotCounted: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: toJsonOptions },
);

// Same pattern as Category.nameLower: 'validate' runs before 'save', so codeLower exists for `required`.
groupSchema.pre('validate', function () {
  if (this.code) this.codeLower = this.code.trim().toLowerCase();
});

export const Group = model<IGroup>('Group', groupSchema);
