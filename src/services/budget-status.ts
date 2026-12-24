import type { Types } from 'mongoose';
import { Budget } from '../models/budget.model';
import { Expense } from '../models/expense.model';
import { User, type UserDoc, type UserRole } from '../models/user.model';
import { countedIn, excludedCategoryOf } from './counted';
import { monthRange } from './date-utils';
import { round2 } from './money';
import { activeIn } from './members';
import { netFor, transfersIn, type LimitChange, type TransferRow } from './transfers';

export type BudgetLevel = 'ok' | 'warning' | 'danger';

/** design §2 "BudgetStatus" — shared by GET /budgets and the dashboard's overBudget (T7). */
export interface BudgetStatus {
  id: string;
  category: unknown | null; // populated category JSON; null for the overall budget
  budget: number;
  spent: number;
  percent: number;
  status: BudgetLevel;
}

/** design §10.2 — one active member's limit and what they spent (R15 AC2). Nulls when no limit is set. */
export interface MemberBudget {
  user: { id: string; name: string; role: UserRole };
  /** With the month's transfers (v19.0, R98 AC2); can be 0 or less when they gave it all away. */
  limit: number | null;
  /** The limit the owner set, the same every month. */
  baseLimit: number | null;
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
function toMemberBudget(user: UserDoc, spentRaw: number, monthTransfers: TransferRow[]): MemberBudget {
  const spent = round2(spentRaw);
  const baseLimit = user.monthlyLimit ?? null;
  const transfers = netFor(user.id as string, monthTransfers);
  const limit = baseLimit === null ? null : round2(transfers.reduce((sum, t) => sum + t.amount, baseLimit));
  const balance = limit === null ? null : round2(limit - spent);
  return {
    user: { id: user.id, name: user.name, role: user.role },
    limit,
    baseLimit,
    transfers,
    spent,
    balance,
    // A limit of 0 or less has no percentage (R98, design §57.1).
    percent: limit === null ? null : limit > 0 ? percentOf(spent, limit) : 100,
    status: limit === null ? null : limit > 0 ? budgetLevel(spent, limit) : balance! < 0 ? 'danger' : 'warning',
  };
}

/** One member's row for `month` (PUT /budgets/members/:userId, transfer notifications). */
export async function memberBudget(groupId: Types.ObjectId, user: UserDoc, month: string): Promise<MemberBudget> {
  const [spent, transfers] = await Promise.all([memberSpent(groupId, user._id, month), transfersIn(groupId, month)]);
  return toMemberBudget(user, spent, transfers);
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
 * The overall budget is computed: sum of the active members' limits vs. the group's total (R15 AC3).
 */
export async function getBudgetStatuses(groupId: Types.ObjectId, month: string): Promise<BudgetStatuses> {
  const { start, end } = monthRange(month);
  // R42 AC4: the not-counted category is left out of category budgets, the overall total and member balances.
  const excluded = await excludedCategoryOf(groupId);
  const inMonth = { $match: countedIn(groupId, start, end, excluded) };

  const [budgets, users, byCategory, byUser, transfers] = await Promise.all([
    // categoryId null = the retired stored overall budget (removed by migrate:v3) — ignored here.
    Budget.find({ groupId, categoryId: { $ne: null } }).populate('category'),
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

  const items: BudgetStatus[] = [];
  for (const b of budgets) {
    if (!b.get('category') || !b.categoryId) continue; // skips a budget whose category no longer exists
    const spent = round2(spentByCategory.get(b.categoryId.toString()) ?? 0);
    items.push({
      id: b.id,
      category: (b.toJSON() as { category?: unknown }).category ?? null,
      budget: b.amount,
      spent,
      percent: percentOf(spent, b.amount),
      status: budgetLevel(spent, b.amount),
    });
  }
  // Highest usage first: the categories that need attention are at the top.
  items.sort((a, b) => b.percent - a.percent);

  const members = users.map((u) => toMemberBudget(u, spentByUser.get(u.id) ?? 0, transfers));

  // Overall spent = everything the group spent, including members without a limit (R15 AC3).
  // The limits as set: a transfer moves money inside the group, never the group's total (R98 AC3).
  const limits = members.flatMap((m) => (m.baseLimit === null ? [] : [m.baseLimit]));
  const overallBudget = round2(limits.reduce((sum, l) => sum + l, 0));
  const overall: BudgetStatus | null = limits.length
    ? {
        id: OVERALL_ID,
        category: null,
        budget: overallBudget,
        spent: totalSpent,
        percent: percentOf(totalSpent, overallBudget),
        status: budgetLevel(totalSpent, overallBudget),
      }
    : null;

  return { overall, members, items, transfers };
}
