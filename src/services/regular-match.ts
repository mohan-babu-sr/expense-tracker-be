import type { Types } from 'mongoose';
import { RegularEntry } from '../models/regular-entry.model';
import { RegularItem, type IRegularItem } from '../models/regular-item.model';
import { currentMonth, toIsoDate } from './date-utils';
import { ensureEntries, isDue, isPlanMonth, planStartOf } from './plan';

/*
 * The same bill in Plan › Regular and in Upcoming (v18.2, R89 AC11, design §49.1): the plan already takes a regular payment
 * off the savings, so adding it to Expenses as well would count it twice. The two are matched by name.
 */

/** Words that don't tell one bill from another. */
const FILLER = new Set(['bill', 'bills', 'payment', 'payments', 'monthly', 'yearly', 'quarterly', 'the', 'for', 'and', 'our', 'my', 'of']);

function wordsOf(name: string): Set<string> {
  const all = name.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const words = all.filter((w) => !FILLER.has(w));
  return new Set(words.length ? words : all);
}

/** "Rent" ~ "House rent", "Internet" ~ "Internet bill"; "Car insurance" is not "Health insurance". */
export function sameBill(a: string, b: string): boolean {
  const [small, large] = [wordsOf(a), wordsOf(b)].sort((x, y) => x.size - y.size) as [Set<string>, Set<string>];
  return small.size > 0 && [...small].every((w) => large.has(w));
}

export interface RegularMatch {
  itemId: Types.ObjectId;
  name: string;
  month: string;
  /** False = the month hasn't started: its list to tick doesn't exist yet. */
  canTick: boolean;
}

type Bill = { title: string; dueDate: Date };

/** A function that finds the regular payment for a bill, for one group (two queries, however many bills). */
export async function regularMatcher(groupId: Types.ObjectId): Promise<(bill: Bill) => RegularMatch | null> {
  const start = await planStartOf(groupId);
  if (!start) return () => null;
  const items = await RegularItem.find({ groupId, deletedAt: null }).sort({ name: 1 }).lean<(IRegularItem & { _id: Types.ObjectId })[]>();
  const now = currentMonth();
  return ({ title, dueDate }) => {
    const month = toIsoDate(dueDate).slice(0, 7);
    if (!isPlanMonth(start, month)) return null;
    const item = items.find((i) => isDue(i, month) && sameBill(i.name, title));
    return item ? { itemId: item._id, name: item.name, month, canTick: month <= now } : null;
  };
}

/** The month's row to tick, or null: a coming month, or it is ticked already. */
export async function entryToTick(groupId: Types.ObjectId, match: RegularMatch): Promise<Types.ObjectId | null> {
  if (!match.canTick) return null;
  await ensureEntries(groupId, match.month, await planStartOf(groupId));
  const entry = await RegularEntry.findOne({ groupId, itemId: match.itemId, month: match.month, paidAt: null }, { _id: 1 }).lean();
  return entry?._id ?? null;
}
