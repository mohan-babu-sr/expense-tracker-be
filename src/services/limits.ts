import type { Types } from 'mongoose';
import { Budget } from '../models/budget.model';
import { LimitMonth, type ILimitMonth, type LimitKind } from '../models/limit-month.model';
import { User, type UserDoc } from '../models/user.model';
import { addMonths, currentMonth, todayIso } from './date-utils';
import { round2 } from './money';

/*
 * Every month keeps its own limits and budgets (v19.6, R104, design §63.1). The only place that knows how they are stored;
 * everything else asks for the amount of a month.
 */

/** `on` = this month and every later one; `only` = this month. */
export type LimitMonths = 'on' | 'only';

export interface LimitBook {
  /** The amount of that month; null = none. */
  amountOf(kind: LimitKind, refId: string, month: string): number | null;
  /** Categories with a budget in that month. */
  categoriesIn(month: string): string[];
  /** Members of that time who are gone now but had a limit then, with the day they left (`YYYY-MM-DD`). */
  leftIn(month: string): { id: string; on: string | null }[];
  /** The earliest month that has its own amounts; null = nothing changed yet (the export). */
  firstMonth: string | null;
}

const keyOf = (kind: LimitKind, refId: string) => `${kind}:${refId}`;

/** All limits of a group in one load; then any month can be asked. */
export async function limitBook(groupId: Types.ObjectId): Promise<LimitBook> {
  const [rows, users, budgets] = await Promise.all([
    LimitMonth.find({ groupId }).sort({ until: 1 }).lean(),
    User.find({ groupId, status: 'active' }, { monthlyLimit: 1 }).lean(),
    Budget.find({ groupId, categoryId: { $ne: null } }, { categoryId: 1, amount: 1 }).lean(),
  ]);
  const active = new Set(users.map((u) => u._id.toString()));
  const normal = new Map<string, number | null>([
    ...users.map((u) => [keyOf('member', u._id.toString()), u.monthlyLimit ?? null] as const),
    ...budgets.map((b) => [keyOf('category', b.categoryId!.toString()), b.amount] as const),
  ]);
  const earlier = new Map<string, ILimitMonth[]>();
  for (const row of rows) {
    const key = keyOf(row.kind, row.refId.toString());
    earlier.set(key, [...(earlier.get(key) ?? []), row]);
  }
  const amountOf = (kind: LimitKind, refId: string, month: string) => {
    const key = keyOf(kind, refId);
    const row = earlier.get(key)?.find((r) => r.until >= month); // sorted: the first one that reaches the month
    return row ? (row.amount ?? null) : (normal.get(key) ?? null);
  };
  const idsOf = (kind: LimitKind) => [...new Set([...normal.keys(), ...earlier.keys()])].filter((k) => k.startsWith(`${kind}:`)).map((k) => k.slice(kind.length + 1));
  return {
    amountOf,
    categoriesIn: (month) => idsOf('category').filter((id) => amountOf('category', id, month) !== null),
    leftIn: (month) =>
      idsOf('member')
        .filter((id) => !active.has(id) && amountOf('member', id, month) !== null)
        .map((id) => {
          const at = earlier.get(keyOf('member', id))?.filter((r) => r.leftAt).at(-1)?.leftAt;
          return { id, on: at ? todayIso(at) : null };
        }),
    firstMonth: rows[0]?.until ?? null,
  };
}

/** Σ of the limits members had in that month, people who left since included (R15 AC3, R104 AC5). */
export function limitsTotalIn(book: LimitBook, activeIds: string[], month: string): number {
  const ids = new Set([...activeIds, ...book.leftIn(month).map((m) => m.id)]);
  return round2([...ids].reduce((sum, id) => sum + (book.amountOf('member', id, month) ?? 0), 0));
}

const rowOf = (groupId: Types.ObjectId, kind: LimitKind, refId: Types.ObjectId, until: string) => ({ groupId, kind, refId, until });

/** Writes down what a month had, unless it has a row already: from then on a later change can't reach it. */
async function freeze(book: LimitBook, groupId: Types.ObjectId, kind: LimitKind, refId: Types.ObjectId, month: string): Promise<void> {
  await LimitMonth.updateOne(
    rowOf(groupId, kind, refId, month),
    { $setOnInsert: { amount: book.amountOf(kind, refId.toString(), month) } },
    { upsert: true },
  );
}

async function saveNormal(groupId: Types.ObjectId, kind: LimitKind, refId: Types.ObjectId, amount: number | null): Promise<void> {
  if (kind === 'member') await User.updateOne({ _id: refId, groupId }, { $set: { monthlyLimit: amount } });
  else if (amount === null) await Budget.deleteOne({ groupId, categoryId: refId });
  else await Budget.updateOne({ groupId, categoryId: refId }, { $set: { amount } }, { upsert: true, runValidators: true });
}

/**
 * Sets (null = removes) a limit or budget; `on` only for the current month. The month before is written down first: cut off half-way, no earlier month has
 * changed, and saving again finishes the rest. Returns what it was before: the month's, or the normal amount when only that one moves.
 */
export async function setLimit(
  groupId: Types.ObjectId,
  kind: LimitKind,
  refId: Types.ObjectId,
  { month, months, amount }: { month: string; months: LimitMonths; amount: number | null },
): Promise<number | null> {
  const book = await limitBook(groupId);
  const before = book.amountOf(kind, refId.toString(), month);
  const normal = book.amountOf(kind, refId.toString(), addMonths(month, 1));
  await freeze(book, groupId, kind, refId, addMonths(month, -1));
  if (months === 'only') {
    await LimitMonth.updateOne(rowOf(groupId, kind, refId, month), { $set: { amount } }, { upsert: true, runValidators: true });
  } else {
    await saveNormal(groupId, kind, refId, amount);
    await LimitMonth.deleteMany({ groupId, kind, refId, until: { $gte: month } });
  }
  return months === 'on' && before === amount ? normal : before;
}

/** The person is about to leave the group: the months up to this one keep their limit (R104 AC5). */
export async function keepLimitOf(user: UserDoc): Promise<void> {
  const { groupId } = user;
  if (!groupId || user.status !== 'active') return;
  const month = currentMonth();
  const book = await limitBook(groupId);
  const amount = book.amountOf('member', user.id as string, month);
  if (amount === null && !(await LimitMonth.exists({ groupId, kind: 'member', refId: user._id }))) return; // never had one
  await freeze(book, groupId, 'member', user._id, addMonths(month, -1));
  await LimitMonth.updateOne(rowOf(groupId, 'member', user._id, month), { $set: { amount, leftAt: new Date() } }, { upsert: true });
}

/** A category that is deleted or no longer counted can't have a budget in any month (R42 AC3). Returns the one it had. */
export async function dropCategoryLimits(groupId: Types.ObjectId, categoryId: Types.ObjectId): Promise<number | null> {
  const amount = (await limitBook(groupId)).amountOf('category', categoryId.toString(), currentMonth());
  await Budget.deleteOne({ groupId, categoryId });
  await LimitMonth.deleteMany({ groupId, kind: 'category', refId: categoryId });
  return amount;
}
