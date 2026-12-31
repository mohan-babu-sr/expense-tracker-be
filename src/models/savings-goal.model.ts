import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { toJsonOptions } from './to-json';

/** Open goals a group can have at once (v26.2, R127 AC1). */
export const GOALS_PER_GROUP = 10;

/** How far a goal has been celebrated: 0, half, full. */
export const GOAL_STAGES = [0, 50, 100] as const;
export type GoalStage = (typeof GOAL_STAGES)[number];

/**
 * A savings goal of the group (R37; several since v26.2, R127, design §83.4). Any active member may add, change or remove one.
 * Money in it = `put` − the withdrawals taken from it (services/goals.ts), so a withdrawal saved or deleted twice can't spoil it.
 */
export interface ISavingsGoal {
  groupId: Types.ObjectId;
  name: string;
  target: number;
  /** `YYYY-MM`; null = no deadline. */
  targetMonth: string | null;
  /** Money moved in. Missing = a goal from before v26.2, until savings are read. */
  put?: number;
  /** Used up: it holds nothing any more. */
  finishedAt: Date | null;
  /** What the last "Share it out" added: "As last time". */
  lastAdd: number | null;
  /** The highest one celebrated, so each plays once. */
  stage: GoalStage;
  /** Members who haven't seen the animation yet. */
  cheer: { kind: 'half' | 'full'; for: Types.ObjectId[] } | null;
  /** Who set or last changed it. */
  updatedBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export type SavingsGoalDoc = HydratedDocument<ISavingsGoal>;

const savingsGoalSchema = new Schema<ISavingsGoal>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    name: { type: String, required: true, trim: true, maxlength: 40 },
    target: { type: Number, required: true, min: 0.01 },
    targetMonth: { type: String, default: null, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    put: { type: Number },
    finishedAt: { type: Date, default: null },
    lastAdd: { type: Number, default: null },
    stage: { type: Number, enum: GOAL_STAGES, default: 0 },
    cheer: {
      type: new Schema({ kind: { type: String, enum: ['half', 'full'], required: true }, for: { type: [Schema.Types.ObjectId], default: [] } }, { _id: false }),
      default: null,
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true, toJSON: toJsonOptions },
);

// Until v26.1 this was unique on groupId; the server drops that index when it starts (index.ts, syncIndexes).
savingsGoalSchema.index({ groupId: 1, createdAt: 1 });

export const SavingsGoal = model<ISavingsGoal>('SavingsGoal', savingsGoalSchema);
