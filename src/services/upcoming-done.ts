import { Types, type HydratedDocument, type Model } from 'mongoose';
import { Expense, type IExpense } from '../models/expense.model';
import { RegularEntry } from '../models/regular-entry.model';
import { REPEAT_MONTHS, Upcoming, type IUpcoming, type Outcome } from '../models/upcoming.model';
import { addMonthsClamped } from './date-utils';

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
      { $set: { paidAt: item.doneAt, paidBy: item.doneBy ?? null, ...(item.byItself && { autoAt: item.doneAt }), ...(item.tickedAmount !== undefined && { amount: item.paidAmount }) } },
    );
  }
  await Upcoming.updateOne({ _id: item._id }, { $unset: { making: 1 } });
  return { expense, next };
}

export interface DoneWith {
  /** null: the daily run (v26.2, R126). */
  by: Types.ObjectId | null;
  outcome?: Outcome;
  /** The expense to add, checked. */
  fields?: (Record<string, unknown> & { amount: number }) | null;
  /** The month's row in Plan › Regular to tick, and what was paid when it differs from its amount. */
  ticked?: { _id: Types.ObjectId; amount: number } | null;
  paid?: number | null;
}

/**
 * Marks a payment done in one step, then makes the rest: the expense, the next payment, the tick. By a member or by the daily run (R126),
 * so there is one way. null = it was done (or changed, for the daily run) meanwhile: nothing happened.
 */
export async function markDone(found: HydratedDocument<IUpcoming>, { by, outcome, fields, ticked, paid }: DoneWith) {
  const making: IUpcoming['making'] = { tick: !!ticked };
  if (fields) making.expense = { _id: new Types.ObjectId(), ...fields };
  if (found.repeat !== 'none') {
    const dueDay = found.dueDay ?? found.dueDate.getUTCDate();
    making.next = {
      _id: new Types.ObjectId(),
      groupId: found.groupId,
      title: found.title,
      categoryId: found.categoryId,
      amount: found.amount,
      dueDate: addMonthsClamped(found.dueDate, REPEAT_MONTHS[found.repeat], dueDay),
      dueDay,
      repeat: found.repeat,
      note: found.note,
      remindDays: found.remindDays,
      ...(found.auto && { auto: true, autoPayer: found.autoPayer, autoMethod: found.autoMethod, autoCardId: found.autoCardId }),
    };
  }
  const differs = !!ticked && paid !== null && paid !== undefined && paid !== ticked.amount;
  // The daily run read it a moment ago: not if somebody changed it since.
  const same = by ? {} : { auto: true, autoPaused: { $ne: true }, updatedAt: (found as unknown as { updatedAt: Date }).updatedAt };
  const item = await Upcoming.findOneAndUpdate(
    { _id: found._id, groupId: found.groupId, deletedAt: null, doneAt: null, ...same },
    {
      $set: {
        doneAt: new Date(),
        ...(by ? { doneBy: by } : { byItself: true }),
        making,
        ...(outcome && { outcome }),
        ...(fields && { paidAmount: fields.amount }),
        ...(making.expense && { expenseId: making.expense._id }),
        ...(making.next && { nextId: making.next._id }),
        ...(ticked && { tickedEntryId: ticked._id }),
        ...(differs && { paidAmount: paid, tickedAmount: ticked.amount }),
      },
      $unset: { autoWait: 1 },
    },
    { returnDocument: 'after' },
  );
  if (!item) return null;
  const made = await finishDone(item).catch(async (err: unknown) => {
    await takeBack(item);
    throw err;
  });
  return { item, ...made };
}

/**
 * All or nothing: removes what was made and opens the item again — in that order, so if this is cut off too, `making` is
 * still there and finishLeftovers completes the payment instead of leaving it half done.
 */
async function takeBack(item: HydratedDocument<IUpcoming>): Promise<void> {
  if (item.expenseId) await Expense.deleteOne({ _id: item.expenseId, groupId: item.groupId });
  if (item.nextId) await Upcoming.deleteOne({ _id: item.nextId, groupId: item.groupId });
  await untick(item);
  if (item.byItself && item.tickedEntryId) await RegularEntry.updateOne({ _id: item.tickedEntryId, autoAt: item.doneAt }, { $unset: { autoAt: 1 } });
  await Upcoming.updateOne({ _id: item._id }, REOPEN);
}

export const REOPEN = {
  $set: { doneAt: null },
  $unset: { outcome: 1, paidAmount: 1, doneBy: 1, byItself: 1, expenseId: 1, nextId: 1, tickedEntryId: 1, tickedAmount: 1, making: 1 },
} as const;

/** For the list of changes. */
export const OUTCOME_LABELS: Record<Outcome, string> = {
  added: 'Added to expenses',
  not_counted: 'Added, not counted',
  not_added: 'Not added',
  skipped: 'Skipped',
  regular: 'Already in Regular',
};

/** The expense's shop can hold 50 letters, a payment's title 60: a longer title is cut and kept whole in the note. */
const SHOP_MAX = 50;
const NOTE_MAX = 200;
export const shopAndNote = (item: Pick<IUpcoming, 'title' | 'note'>) => ({
  merchant: item.title.slice(0, SHOP_MAX).trim(),
  note: item.title.length > SHOP_MAX ? [item.title, item.note].filter(Boolean).join(' · ').slice(0, NOTE_MAX) : item.note,
});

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
