import type { Types } from 'mongoose';
import { Budget } from '../models/budget.model';
import { Category } from '../models/category.model';
import { Expense } from '../models/expense.model';
import { User, type UserDoc, type UserRole } from '../models/user.model';
import { countedIn, excludedCategoryOf } from './counted';
import { addMonths, currentMonth, monthRange } from './date-utils';
import { limitBook, type LimitBook } from './limits';
import { round2 } from './money';
import { activeIn } from './members';
import { FORMER_MEMBER, netFor, transfersIn, type LimitChange, type TransferRow } from './transfers';

export type BudgetLevel = 'ok' | 'warning' | 'danger';

/** design §2 "BudgetStatus" — shared by GET /budgets and the dashboard's overBudget (T7). */
export interface BudgetStatus {
  id: string;
  category: unknown | null; // populated category JSON; null for the overall budget
  budget: number;
  /** v19.6 (R104 AC3): the next month's amount when this is the current month, else the same as `budget`. */
  normal: number | null;
  spent: number;
  percent: number;
  status: BudgetLevel;
}

/** design §10.2 — one member's limit and what they spent (R15 AC2). Nulls when no limit is set. */
export interface MemberBudget {
  user: { id: string; name: string; role: UserRole };
  /** With the month's transfers (v19.0, R98 AC2); can be 0 or less when they gave it all away. */
  limit: number | null;
  /** The limit the owner set for this month. */
  baseLimit: number | null;
  /** v19.6 (R104 AC3): the next month's when this is the current month, else the same as `baseLimit`. */
  normal: number | null;
  /** v19.6 (R104 AC5): no longer in the group, but had a limit in this month. `on` = the day they left. */
  left?: { on: string | null };
  /** Got from (+) or gave to (−) each other member this month. */
  transfers: LimitChange[];
  spent: number;
  balance: number | null;
  percent: number | null;
  status: BudgetLevel | null;
}

export interface BudgetStatuses {
  overall: BudgetStatus | null;
  members: MemberBudget[];
  items: BudgetStatus[];
  /** Everything counted this month, also in categories without a budget such as Other (v20.4, R112 AC7). */
  totalSpent: number;
  /** The month's transfers between members, newest first (v19.0, R98 AC6). */
  transfers: TransferRow[];
}

/** id of the computed overall budget — it has no document any more (R15 AC3). */
export const OVERALL_ID = 'overall';

const percentOf = (spent: number, budget: number) => Math.round((spent / budget) * 1000) / 10; // e.g. 92.5

/** R8 AC3: ok < 80%, warning 80–100% (inclusive), danger > 100%. */
export function budgetLevel(spent: number, budget: number): BudgetLevel {
  const ratio = spent / budget;
  if (ratio > 1) return 'danger';
  if (ratio >= 0.8) return 'warning';
  return 'ok';
}

/** A member row from the user, their spending and the transfers of one month. */
function toMemberBudget(user: MemberBudget['user'], book: LimitBook, month: string, spentRaw: number, monthTransfers: TransferRow[]): MemberBudget {
  const spent = round2(spentRaw);
  const baseLimit = book.amountOf('member', user.id, month);
  const transfers = netFor(user.id, monthTransfers);
  const limit = baseLimit === null ? null : round2(transfers.reduce((sum, t) => sum + t.amount, baseLimit));
  const balance = limit === null ? null : round2(limit - spent);
  return {
    user,
    limit,
    baseLimit,
    normal: normalOf(book, 'member', user.id, month),
    transfers,
    spent,
    balance,
    // A limit of 0 or less has no percentage (R98, design §57.1).
    percent: limit === null ? null : limit > 0 ? percentOf(spent, limit) : 100,
    status: limit === null ? null : limit > 0 ? budgetLevel(spent, limit) : balance! < 0 ? 'danger' : 'warning',
  };
}

const personOf = (user: UserDoc): MemberBudget['user'] => ({ id: user.id as string, name: user.name, role: user.role });

/** What the month after has, asked only for the current month: an older one has nothing to go back to. */
const normalOf = (book: LimitBook, kind: 'member' | 'category', id: string, month: string) =>
  book.amountOf(kind, id, month === currentMonth() ? addMonths(month, 1) : month);

/** One member's row for `month` (PUT /budgets/members/:userId, transfer notifications). */
export async function memberBudget(groupId: Types.ObjectId, user: UserDoc, month: string): Promise<MemberBudget> {
  const [spent, transfers, book] = await Promise.all([memberSpent(groupId, user._id, month), transfersIn(groupId, month), limitBook(groupId)]);
  return toMemberBudget(personOf(user), book, month, spent, transfers);
}

/** What one member spent in `month` (R15 AC2: expenses whose spender is that member). */
async function memberSpent(groupId: Types.ObjectId, userId: Types.ObjectId, month: string): Promise<number> {
  const { start, end } = monthRange(month);
  const excluded = await excludedCategoryOf(groupId); // R42 AC4: not-counted spending uses no one's limit
  const [row] = await Expense.aggregate<{ spent: number }>([
    { $match: { ...countedIn(groupId, start, end, excluded), userId } },
    { $group: { _id: null, spent: { $sum: '$amount' } } },
  ]);
  return row?.spent ?? 0;
}

/**
 * All of a group's budgets with what was spent against them in `month` (R8 AC2, R15 AC2–AC4).
 * Two aggregations over the same month run in parallel: spending per category and spending per member.
 * The overall budget is computed: sum of the members' limits vs. the group's total (R15 AC3).
 * v19.6 (R104): with the limits and budgets of `month`, also of members who have left since.
 */
export async function getBudgetStatuses(groupId: Types.ObjectId, month: string): Promise<BudgetStatuses> {
  const { start, end } = monthRange(month);
  // R42 AC4: the not-counted category is left out of category budgets, the overall total and member balances.
  const excluded = await excludedCategoryOf(groupId);
  const inMonth = { $match: countedIn(groupId, start, end, excluded) };

  const [book, budgets, categories, users, byCategory, byUser, transfers] = await Promise.all([
    limitBook(groupId),
    Budget.find({ groupId, categoryId: { $ne: null } }, { categoryId: 1 }).lean(),
    Category.find({ groupId }),
    User.find({ ...activeIn(groupId) }).sort({ name: 1 }),
    Expense.aggregate<{ _id: Types.ObjectId; spent: number }>([
      inMonth,
      { $group: { _id: '$categoryId', spent: { $sum: '$amount' } } },
    ]),
    Expense.aggregate<{ _id: Types.ObjectId; spent: number }>([
      inMonth,
      { $group: { _id: '$userId', spent: { $sum: '$amount' } } },
    ]),
    transfersIn(groupId, month),
  ]);

  const spentByCategory = new Map(byCategory.map((r) => [r._id.toString(), r.spent]));
  const spentByUser = new Map(byUser.map((r) => [r._id.toString(), r.spent]));
  const totalSpent = round2(byCategory.reduce((sum, r) => sum + r.spent, 0));

  const budgetIds = new Map(budgets.map((b) => [b.categoryId!.toString(), b._id.toString()]));
  const withBudget = new Set(book.categoriesIn(month));
  const items: BudgetStatus[] = categories
    .filter((c) => withBudget.has(c.id as string) && !excluded?.equals(c._id))
    .map((c) => {
      const id = c.id as string;
      const budget = book.amountOf('category', id, month)!;
      const spent = round2(spentByCategory.get(id) ?? 0);
      return {
        id: budgetIds.get(id) ?? id, // no stored budget: this month's own amount only
        category: c.toJSON(),
        budget,
        normal: normalOf(book, 'category', id, month),
        spent,
        percent: percentOf(spent, budget),
        status: budgetLevel(spent, budget),
      };
    });
  // Highest usage first: the categories that need attention are at the top.
  items.sort((a, b) => b.percent - a.percent);

  const members = users.map((u) => toMemberBudget(personOf(u), book, month, spentByUser.get(u.id) ?? 0, transfers));
  const gone = book.leftIn(month);
  if (gone.length) {
    const names = new Map((await User.find({ _id: { $in: gone.map((g) => g.id) } }, { name: 1 }).lean()).map((u) => [u._id.toString(), u.name]));
    for (const { id, on } of gone) {
      const user = { id, name: names.get(id) ?? FORMER_MEMBER, role: 'member' as const };
      const row = toMemberBudget(user, book, month, spentByUser.get(id) ?? 0, transfers);
      members.push({ ...row, normal: row.baseLimit, left: { on } }); // nothing comes after: no "Only <month>"
    }
  }

  // Overall spent = everything the group spent, including members without a limit (R15 AC3).
  // The limits as set: a transfer moves money inside the group, never the group's total (R98 AC3).
  const limits = members.flatMap((m) => (m.baseLimit === null ? [] : [m.baseLimit]));
  const overallBudget = round2(limits.reduce((sum, l) => sum + l, 0));
  const overall: BudgetStatus | null = limits.length
    ? {
        id: OVERALL_ID,
        category: null,
        budget: overallBudget,
        normal: overallBudget,
        spent: totalSpent,
        percent: percentOf(totalSpent, overallBudget),
        status: budgetLevel(totalSpent, overallBudget),
      }
    : null;

  return { overall, members, items, totalSpent, transfers };
}
