import { Schema, Types, model } from 'mongoose';
import { toIsoDate } from '../services/date-utils';
import { toJsonOptions } from './to-json';

/** A label with dates is a trip or event (v22.0, R114 AC2). Both days are included, stored at UTC midnight like expense dates. */
export interface ITrip {
  from: Date;
  to: Date;
  /** Missing = only the total is shown. */
  budget?: number;
}

/** One of the group's labels — v22.0, R114, design §73.1. */
export interface ILabel {
  groupId: Types.ObjectId;
  name: string;
  /** Lower-cased copy of `name`: "goa trip" = "Goa trip". */
  nameLower: string;
  trip?: ITrip;
  createdBy: Types.ObjectId;
  /** null = in use. Deleted ones stay a day for Undo; the daily run then takes them off the expenses. */
  deletedAt: Date | null;
}

/** AC1. */
export const LABELS_PER_GROUP = 100;
export const LABELS_PER_EXPENSE = 5;

const tripSchema = new Schema<ITrip>(
  { from: { type: Date, required: true }, to: { type: Date, required: true }, budget: { type: Number, min: 0.01 } },
  {
    _id: false,
    toJSON: {
      transform: (_doc: unknown, ret: Record<string, unknown>) => {
        for (const day of ['from', 'to']) if (ret[day] instanceof Date) ret[day] = toIsoDate(ret[day]);
        return ret;
      },
    },
  },
);

const labelSchema = new Schema<ILabel>(
  {
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', required: true },
    name: { type: String, required: true, trim: true, maxlength: 30 },
    nameLower: { type: String, required: true },
    trip: { type: tripSchema, default: undefined },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, toJSON: toJsonOptions },
);

// Only labels in use: the name of a deleted one is free again.
labelSchema.index({ groupId: 1, nameLower: 1 }, { unique: true, partialFilterExpression: { deletedAt: null } });

// As in category.model.ts: every create / update goes through save().
labelSchema.pre('validate', function () {
  if (this.name) this.nameLower = this.name.trim().toLowerCase();
});

export const Label = model<ILabel>('Label', labelSchema);
