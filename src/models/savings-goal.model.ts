import { Schema, Types, model } from 'mongoose';
import { toJsonOptions } from './to-json';

/**
 * The group's ONE savings goal — design §19.6 (R37). `groupId` is unique, so "at most one" is enforced by the
 * database, and PUT is an upsert. Any active member may set, change or remove it (R37 AC1).
 */
export interface ISavingsGoal {
  groupId: Types.ObjectId;
  name: string;
  target: number;
  /** `YYYY-MM`; null = no deadline. */
  targetMonth: string | null;
  /** Who set or last changed it. */
  updatedBy: Types.ObjectId;
}

const savingsGoalSchema = new Schema<ISavingsGoal>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    name: { type: String, required: true, trim: true, maxlength: 40 },
    target: { type: Number, required: true, min: 0.01 },
    targetMonth: { type: String, default: null, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true, toJSON: toJsonOptions },
);

savingsGoalSchema.index({ groupId: 1 }, { unique: true });

export const SavingsGoal = model<ISavingsGoal>('SavingsGoal', savingsGoalSchema);
