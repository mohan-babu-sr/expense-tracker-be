import { Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import { Label } from '../models/label.model';
import { Expense, type IExpense } from '../models/expense.model';
import { addDays } from './date-utils';

/*
 * Labels on expenses (v22.0, R114, design §73.2). Deleting a label only marks it, so Undo brings it back on every expense at once;
 * until the daily clean-up its id is still on them. Everything that answers or checks labels therefore asks which ones are in use.
 */

type Labelled = Pick<IExpense, 'labelIds'>;

/** Which of these labels are this group's and in use. */
export async function labelsInUse(groupId: Types.ObjectId, ids: Iterable<unknown>): Promise<Set<string>> {
  const wanted = [...new Set([...ids].map(String))];
  if (!wanted.length) return new Set();
  return new Set((await Label.find({ _id: { $in: wanted }, groupId, deletedAt: null }, '_id').lean()).map((l) => String(l._id)));
}

/** Every id must be one of the group's labels, else 400. */
export async function assertLabels(groupId: Types.ObjectId, ids: string[], field = 'labelIds'): Promise<void> {
  if ((await labelsInUse(groupId, ids)).size !== new Set(ids).size) {
    throw new HttpError(400, 'Validation failed', { [field]: 'Label not found. It may have been deleted' });
  }
}

/** Before an answer: takes the ids of deleted labels off the documents in memory. Nothing is saved. */
export async function hideDeletedLabels(groupId: Types.ObjectId, expenses: Labelled[]): Promise<void> {
  const used = await labelsInUse(groupId, expenses.flatMap((e) => e.labelIds ?? []));
  for (const e of expenses) if (e.labelIds?.length) e.labelIds = e.labelIds.filter((id) => used.has(String(id)));
}

/** The new list for an expense, with its deleted labels kept: Undo of the delete must find them. `undefined` = none (no field). */
export async function labelsToStore(groupId: Types.ObjectId, wanted: string[], existing?: Labelled): Promise<Types.ObjectId[] | undefined> {
  const before = (existing?.labelIds ?? []).map(String);
  const used = await labelsInUse(groupId, before);
  const all = [...new Set([...wanted, ...before.filter((id) => !used.has(id))])];
  return all.length ? all.map((id) => new Types.ObjectId(id)) : undefined;
}

/** "Beach, Goa trip" for the labels in use, or undefined. */
export async function labelNames(expenses: Labelled[]): Promise<(e: Labelled) => string | undefined> {
  const ids = [...new Set(expenses.flatMap((e) => (e.labelIds ?? []).map(String)))];
  const rows = ids.length ? await Label.find({ _id: { $in: ids }, deletedAt: null }, 'name').lean() : [];
  const names = new Map(rows.map((l) => [String(l._id), l.name]));
  return (e) =>
    (e.labelIds ?? [])
      .flatMap((id) => names.get(String(id)) ?? [])
      .sort((a, b) => a.localeCompare(b))
      .join(', ') || undefined;
}

/** Undo of a deleted label works at least this long. */
const KEEP_DELETED_DAYS = 1;

/** Daily, for all groups: first off the expenses (deleted ones too), then the label itself. Safe to stop half-way. */
export async function removeDeletedLabels(now = new Date()): Promise<number> {
  const gone = await Label.find({ deletedAt: { $ne: null, $lt: addDays(now, -KEEP_DELETED_DAYS) } }, 'groupId').lean();
  for (const { _id, groupId } of gone) {
    await Expense.updateMany({ groupId, labelIds: _id }, { $pull: { labelIds: _id } }, { timestamps: false });
    await Expense.updateMany({ groupId, labelIds: { $size: 0 } }, { $unset: { labelIds: 1 } }, { timestamps: false });
    await Label.deleteOne({ _id });
  }
  return gone.length;
}
