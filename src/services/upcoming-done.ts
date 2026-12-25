import type { HydratedDocument, Model, Types } from 'mongoose';
import { Expense, type IExpense } from '../models/expense.model';
import { RegularEntry } from '../models/regular-entry.model';
import { Upcoming, type IUpcoming } from '../models/upcoming.model';

/*
 * Mark done, all or nothing without transactions (v18.2, R89 AC5, design §49.1). The step that marks a payment done also stores
 * what is still to be made (`making`), with the ids chosen beforehand. If the server stops in between, the rest is made later;
 * an id that exists already means "made", so nothing is ever made twice.
 */

const DUPLICATE_KEY = 11000;
/** Younger ones may still be in the hands of the request that marked them. */
const LEFT_BEHIND_MS = 60_000;

async function createOnce<T>(model: Model<T>, doc: object & { _id: Types.ObjectId }): Promise<HydratedDocument<T>> {
  try {
    return (await model.create(doc as never)) as unknown as HydratedDocument<T>;
  } catch (err) {
    if ((err as { code?: unknown }).code !== DUPLICATE_KEY) throw err;
    const made = await model.findById(doc._id);
    if (!made) throw err;
    return made as HydratedDocument<T>;
  }
}

/** Makes what a payment marked done still misses: the expense, the next payment, the tick in Plan › Regular. */
export async function finishDone(
  item: HydratedDocument<IUpcoming>,
): Promise<{ expense: HydratedDocument<IExpense> | null; next: HydratedDocument<IUpcoming> | null }> {
  const { making } = item;
  if (!making) return { expense: null, next: null };
  const expense = making.expense ? await createOnce<IExpense>(Expense, making.expense) : null;
  const next = making.next ? await createOnce<IUpcoming>(Upcoming, making.next) : null;
  if (making.tick) {
    await RegularEntry.updateOne(
      { _id: item.tickedEntryId, groupId: item.groupId, paidAt: null },
      { $set: { paidAt: item.doneAt, paidBy: item.doneBy ?? null, ...(item.tickedAmount !== undefined && { amount: item.paidAmount }) } },
    );
  }
  await Upcoming.updateOne({ _id: item._id }, { $unset: { making: 1 } });
  return { expense, next };
}

/** Takes the tick back, only if it is the one this payment made; the planned amount too, unless somebody changed it since (R105 AC5). */
export async function untick(item: Pick<IUpcoming, 'tickedEntryId' | 'groupId' | 'doneAt' | 'tickedAmount' | 'paidAmount'>): Promise<void> {
  if (!item.tickedEntryId || !item.doneAt) return;
  if (item.tickedAmount !== undefined) {
    await RegularEntry.updateOne(
      { _id: item.tickedEntryId, groupId: item.groupId, paidAt: item.doneAt, amount: item.paidAmount },
      { $set: { amount: item.tickedAmount } },
    );
  }
  await RegularEntry.updateOne(
    { _id: item.tickedEntryId, groupId: item.groupId, paidAt: item.doneAt },
    { $set: { paidAt: null, paidBy: null } },
  );
}

/** Finishes payments whose request was cut off. Called when Upcoming is read and by the daily run. */
export async function finishLeftovers(groupId: Types.ObjectId): Promise<void> {
  const left = await Upcoming.find({
    groupId,
    doneAt: { $ne: null, $lt: new Date(Date.now() - LEFT_BEHIND_MS) },
    making: { $exists: true },
  });
  for (const item of left) {
    await finishDone(item).catch((err) => console.error('Finishing a payment marked done failed:', (err as Error).message));
  }
}
