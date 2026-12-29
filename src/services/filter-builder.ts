import { Types, type QueryFilter } from 'mongoose';
import type { IExpense } from '../models/expense.model';
import type { ExpenseFilter } from '../validators/expense.schema';
import { countedOnly, notCountedOnly } from './counted';
import { addDays, currentMonth, monthRange, parseIsoDate, toIsoDate } from './date-utils';

export interface BuiltExpenseFilter {
  /** MongoDB filter — always includes `groupId` and `deletedAt: null`. */
  filter: QueryFilter<IExpense>;
  /** Inclusive date range as YYYY-MM-DD (null = open-ended). Used for the export's period and file name. */
  from: string | null;
  to: string | null;
}

/** Escapes regex special characters so a search for "a.b" or "(" is treated literally. */
export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Builds the expense query from validated filters — design §2 "Common expense filters" (R6).
 * Values are real ObjectIds/Dates (not strings) because aggregation pipelines don't auto-cast.
 */
export function buildExpenseFilter(
  f: ExpenseFilter,
  groupId: Types.ObjectId,
  /** R42 AC6: the not-counted category (excludedCategoryOf). null → the `counted` filter is ignored (= all). */
  excluded: Types.ObjectId | null = null,
): BuiltExpenseFilter {
  // groupId FIRST, always (design §8.2 scoping rule) — a filter can never reach another group's expenses.
  const filter: QueryFilter<IExpense> = { groupId, deletedAt: null };
  let from: string | null;
  let to: string | null;

  if (f.from || f.to) {
    // Custom range overrides month. Either end may be omitted.
    from = f.from ?? null;
    to = f.to ?? null;
    filter.date = {
      ...(from && { $gte: parseIsoDate(from) }),
      ...(to && { $lt: addDays(parseIsoDate(to), 1) }), // inclusive "to": < next day
    };
  } else if (f.labelId && !f.month) {
    from = to = null; // R114 AC6: a trip often runs over two months
  } else {
    const month = f.month ?? currentMonth();
    const { start, end } = monthRange(month);
    filter.date = { $gte: start, $lt: end };
    from = toIsoDate(start);
    to = toIsoDate(addDays(end, -1));
  }

  if (f.categoryIds.length) {
    filter.categoryId = { $in: f.categoryIds.map((id) => new Types.ObjectId(id)) };
  }
  if (f.paymentMethod) {
    filter.paymentMethod = f.paymentMethod;
  }
  if (f.userId) {
    filter.userId = new Types.ObjectId(f.userId);
  }
  if (f.labelId) {
    filter.labelIds = new Types.ObjectId(f.labelId);
  }
  if (f.q) {
    const regex = new RegExp(escapeRegex(f.q), 'i');
    filter.$or = [{ note: regex }, { merchant: regex }];
  }

  // `$and` so it can't clash with the category filter above (both are about categoryId).
  if (excluded && f.counted === 'yes') filter.$and = [countedOnly(excluded)];
  if (excluded && f.counted === 'no') filter.$and = [notCountedOnly(excluded)];

  return { filter, from, to };
}
