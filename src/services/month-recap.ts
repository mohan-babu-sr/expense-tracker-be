import type { Types } from 'mongoose';
import { Category } from '../models/category.model';
import { Expense } from '../models/expense.model';
import { PushLog } from '../models/push-log.model';
import { forEachGroupWithDevices, mapLimit, SEND_AT_ONCE } from './batch';
import { getBudgetStatuses, type BudgetStatuses } from './budget-status';
import { countedIn, excludedCategoryOf, notCountedOnly } from './counted';
import { MONTH_NAMES, addMonths, monthRange, todayIso } from './date-utils';
import { SavingsGoal } from '../models/savings-goal.model';
import { limitBook } from './limits';
import { getSavings } from './savings';
import { FORMER_MEMBER } from './transfers';
import { isPlanMonth, monthPlan, planStartOf, round2, spentByMonth } from './plan';
import { sendOnce, type PushMessage } from './push';
import { rupees } from './due-reminders';

/** The recap is shown / sent from the 1st to this day of the next month (R32 AC2–AC3). */
export const RECAP_LAST_DAY = 7;

/** Month recap — R32 AC1, design §18.7. Everything in it is already visible to every member (no salaries). */
export interface MonthRecap {
  /** `YYYY-MM` — the month that ended. */
  month: string;
  spent: number;
  /** vs the month before, full months; null when that month had no spending. */
  changePct: number | null;
  /** R19 actual (salary − regular − spent); null before the plan start. */
  saved: number | null;
  topCategory: { name: string; amount: number } | null;
  /** Category / overall budgets that ended the month over (names). */
  overBudget: string[];
  /** Members whose balance ended below zero (R15). */
  overMembers: string[];
  /** v23.2 (R117 AC1): the month had a budget or a limit, so "under budget" means something. */
  hadLimits: boolean;
  /** R42 AC9 (v12, idea B): spending in the not-counted category that month; null when none. */
  notCounted: { amount: number; categoryName: string } | null;
}

/** Recap of `month` for a group, or null when the month had no expenses. */
export async function monthRecap(groupId: Types.ObjectId, month: string): Promise<MonthRecap | null> {
  return (await recapWithBudgets(groupId, month))?.recap ?? null;
}

/** Also hands on what `fullRecap` needs, so the budgets are worked out once. */
async function recapWithBudgets(groupId: Types.ObjectId, month: string): Promise<{ recap: MonthRecap; budgets: BudgetStatuses; prevSpent: number } | null> {
  const prev = addMonths(month, -1);
  const { start, end } = monthRange(month);
  const excluded = await excludedCategoryOf(groupId); // R42 AC4: totals and top category leave it out
  const [spentMap, [top], budgets, planStart, [notCounted]] = await Promise.all([
    spentByMonth(groupId, prev, month),
    Expense.aggregate<{ _id: Types.ObjectId; amount: number }>([
      { $match: countedIn(groupId, start, end, excluded) },
      { $group: { _id: '$categoryId', amount: { $sum: '$amount' } } },
      { $sort: { amount: -1, _id: 1 } },
      { $limit: 1 },
    ]),
    getBudgetStatuses(groupId, month),
    planStartOf(groupId),
    Expense.aggregate<{ amount: number }>([
      { $match: { groupId, deletedAt: null, date: { $gte: start, $lt: end }, ...notCountedOnly(excluded) } },
      { $group: { _id: null, amount: { $sum: '$amount' } } },
    ]),
  ]);
  const spent = round2(spentMap.get(month) ?? 0);
  if (spent === 0) return null; // amounts are > 0, so 0 = no expenses (R32 AC2: hidden)

  const prevSpent = spentMap.get(prev) ?? 0;
  const topCategoryDoc = top ? await Category.findById(top._id, 'name').lean<{ name: string }>() : null;
  const budgetName = (b: { id: string; category: unknown }) =>
    b.category ? ((b.category as { name?: string }).name ?? 'A category') + ' budget' : 'Group limits';

  const recap: MonthRecap = {
    month,
    spent,
    changePct: prevSpent > 0 ? Math.round(((spent - prevSpent) / prevSpent) * 1000) / 10 : null,
    saved: isPlanMonth(planStart, month) ? (await monthPlan(groupId, month)).actual : null,
    topCategory: top ? { name: topCategoryDoc?.name ?? 'Other', amount: round2(top.amount) } : null,
    overBudget: [budgets.overall, ...budgets.items].filter((b) => b?.status === 'danger').map((b) => budgetName(b!)),
    overMembers: budgets.members.filter((m) => m.balance !== null && m.balance < 0).map((m) => m.user.name),
    hadLimits: budgets.items.length > 0 || budgets.members.some((m) => m.limit !== null),
    notCounted:
      excluded && notCounted?.amount
        ? {
            amount: round2(notCounted.amount),
            categoryName:
              (await Category.findById(excluded, 'name').lean<{ name: string }>())?.name ?? 'Not counted',
          }
        : null,
  };
  return { recap, budgets, prevSpent: round2(prevSpent) };
}

/** One useful next step, in the recap of the month that has just ended (R121 AC13, design §80.5). */
export type RecapIdea = { kind: 'budgets' } | { kind: 'budget'; category: { id: string; name: string }; amount: number } | { kind: 'goal' };

/** The recap in four pages — v25.0, R121 AC11–AC13. The old fields stay for apps that are not updated yet. */
export interface FullRecap extends MonthRecap {
  /** The month before; 0 = no expenses then. */
  prevSpent: number;
  /** Saved in the month before; null before the plan start. */
  prevSaved: number | null;
  /** All members' limits together, with the month's transfers; null without limits. */
  limits: { total: number; left: number } | null;
  /** The five biggest. */
  categories: { category: unknown; amount: number }[];
  /** The category with the biggest difference to the month before; null without one. */
  biggestChange: { name: string; now: number; before: number } | null;
  members: { id: string | null; name: string; spent: number; limit: number | null; left: number | null }[];
  /** The month that has just ended: only then `goal` and `idea`, because they speak of today. */
  isLatest: boolean;
  goal: { name: string; target: number; saved: number } | null;
  idea: RecapIdea | null;
}

/** A category is worth a budget from this share of the month on. */
const IDEA_SHARE = 0.05;

export async function fullRecap(groupId: Types.ObjectId, month: string, { today, isOwner }: { today: string; isOwner: boolean }): Promise<FullRecap | null> {
  const base = await recapWithBudgets(groupId, month);
  if (!base) return null;
  const { recap, budgets, prevSpent } = base;
  const prev = addMonths(month, -1);
  const isLatest = month === addMonths(today.slice(0, 7), -1);
  const excluded = await excludedCategoryOf(groupId);
  const [rows, book, planStart, goalDoc] = await Promise.all([
    Expense.aggregate<{ _id: { month: string; category: Types.ObjectId }; amount: number }>([
      { $match: countedIn(groupId, monthRange(prev).start, monthRange(month).end, excluded) },
      { $group: { _id: { month: { $dateToString: { format: '%Y-%m', date: '$date' } }, category: '$categoryId' }, amount: { $sum: '$amount' } } },
    ]),
    isLatest ? limitBook(groupId) : null,
    planStartOf(groupId),
    isLatest ? SavingsGoal.findOne({ groupId }, 'name target').lean() : null,
  ]);

  const spentIn = new Map<string, { now: number; before: number }>();
  for (const { _id, amount } of rows) {
    const id = String(_id.category);
    const c = spentIn.get(id) ?? { now: 0, before: 0 };
    spentIn.set(id, c);
    c[_id.month === month ? 'now' : 'before'] += amount;
  }
  const docs = new Map((await Category.find({ _id: { $in: [...spentIn.keys()] } })).map((c) => [c.id as string, c]));
  const nameOf = (id: string) => docs.get(id)?.name ?? 'Other';
  const biggestFirst = [...spentIn].filter(([, c]) => c.now > 0).sort((a, b) => b[1].now - a[1].now);
  const [change] = [...spentIn].sort((a, b) => Math.abs(b[1].now - b[1].before) - Math.abs(a[1].now - a[1].before));

  const members: FullRecap['members'] = budgets.members
    .filter((m) => m.spent > 0 || m.limit !== null)
    .map((m) => ({ id: m.user.id, name: m.user.name, spent: m.spent, limit: m.limit, left: m.balance }));
  // Someone who left and had no limit is not among the members, but their money is in the total.
  const others = round2(recap.spent - members.reduce((s, m) => s + m.spent, 0));
  if (others > 0) members.push({ id: null, name: FORMER_MEMBER, spent: others, limit: null, left: null });

  let idea: RecapIdea | null = null;
  if (isLatest && book) {
    const withBudget = new Set(book.categoriesIn(today.slice(0, 7)));
    const free = biggestFirst.find(([id, c]) => docs.has(id) && !withBudget.has(id) && c.now >= recap.spent * IDEA_SHARE);
    if (recap.overBudget.length || recap.overMembers.length) idea = { kind: 'budgets' };
    else if (isOwner && free) idea = { kind: 'budget', category: { id: free[0], name: nameOf(free[0]) }, amount: round2(free[1].now) };
    else if (!goalDoc && isPlanMonth(planStart, month)) idea = { kind: 'goal' };
  }

  return {
    ...recap,
    prevSpent,
    prevSaved: isPlanMonth(planStart, prev) ? (await monthPlan(groupId, prev)).actual : null,
    limits: budgets.overall ? { total: budgets.overall.budget, left: round2(budgets.overall.budget - budgets.overall.spent) } : null,
    categories: biggestFirst.slice(0, 5).map(([id, c]) => ({ category: docs.get(id)?.toJSON() ?? null, amount: round2(c.now) })),
    biggestChange:
      prevSpent > 0 && change && round2(Math.abs(change[1].now - change[1].before)) >= 1
        ? { name: nameOf(change[0]), now: round2(change[1].now), before: round2(change[1].before) }
        : null,
    members,
    isLatest,
    goal: goalDoc ? { name: goalDoc.name, target: goalDoc.target, saved: (await getSavings(groupId)).overall } : null,
    idea,
  };
}

/** The month a recap is due for on `today` (`YYYY-MM-DD`): last month while day ≤ 7, else null. */
export function recapMonthFor(today: string): string | null {
  return Number(today.slice(8, 10)) <= RECAP_LAST_DAY ? addMonths(today.slice(0, 7), -1) : null;
}


/** "November recap" / "Spent ₹42,300 (↓8%) · Saved ₹18,000 · Top: Food" (R32 AC3). Missing parts are left out. */
export function recapMessage(r: MonthRecap): PushMessage {
  const parts: string[] = [];
  const change =
    r.changePct === null || Math.round(r.changePct) === 0 ? '' : ` (${r.changePct > 0 ? '↑' : '↓'}${Math.abs(Math.round(r.changePct))}%)`;
  parts.push(`Spent ${rupees(r.spent)}${change}`);
  if (r.saved !== null) parts.push(r.saved >= 0 ? `Saved ${rupees(r.saved)}` : `Short by ${rupees(-r.saved)}`);
  if (r.topCategory) parts.push(`Top: ${r.topCategory.name}`);
  if (r.notCounted) parts.push(`${rupees(r.notCounted.amount)} not counted (${r.notCounted.categoryName})`); // R42 AC9
  return {
    title: `${MONTH_NAMES[Number(r.month.slice(5, 7)) - 1]} recap`,
    body: parts.join(' · '),
    // v17.9 (R84 AC7, design §44.1): the Home card is gone — the link opens the full recap popup for this month.
    url: `/dashboard?recap=${r.month}`,
    tag: 'recap',
    kind: 'recap',
  };
}

export interface RecapSummary {
  /** The month recapped; null when today is after the 7th (nothing to do). */
  month: string | null;
  /** Users with Month recap on and at least one device. */
  users: number;
  /** Users who got it now (dry run: would get it). */
  notified: number;
  /** Already sent earlier, or their group had no expenses that month. */
  skipped: number;
  sent: number;
  failed: number;
  removed: number;
  dryRun: boolean;
  preview?: { userId: string; title: string; body: string; url: string }[];
}

/**
 * One recap notification per member per month (R32 AC3), run by the daily 9 AM cron after the Upcoming reminders.
 * Days 1–7 only; the PushLog key `rec:<userId>:<YYYY-MM>` makes it at most once, and a missed day is caught up
 * by the next run within the week (design §16.2 claim pattern, via sendOnce).
 */
export async function runMonthRecap({ dryRun = false, date = todayIso() } = {}): Promise<RecapSummary> {
  const month = recapMonthFor(date);
  const summary: RecapSummary = { month, users: 0, notified: 0, skipped: 0, sent: 0, failed: 0, removed: 0, dryRun };
  if (dryRun) summary.preview = [];
  if (!month) return summary;

  // One group at a time with a cursor (v17.8, R83 AC3); v17.6 (R81): members only — no group, no recap.
  summary.users = await forEachGroupWithDevices({ status: 'active', 'notify.recap': { $ne: false } }, async (groupId, members) => {
    const recap = await monthRecap(groupId, month);
    if (!recap) {
      summary.skipped += members.length;
      return;
    }
    const message = recapMessage(recap);
    await mapLimit(members, SEND_AT_ONCE, async (user) => {
      const key = `rec:${user._id.toString()}:${month}`;
      if (dryRun) {
        if (await PushLog.exists({ key })) summary.skipped++;
        else {
          summary.notified++;
          summary.preview!.push({ userId: user.id as string, title: message.title, body: message.body, url: message.url });
        }
        return;
      }
      try {
        const result = await sendOnce(key, user._id, message);
        if (!result) {
          summary.skipped++;
          return;
        }
        summary.notified++;
        summary.sent += result.sent;
        summary.failed += result.failed;
        summary.removed += result.removed;
      } catch (err) {
        console.error(`Month recap for user ${user.id} failed:`, (err as Error).message);
        summary.failed++;
      }
    });
  });
  return summary;
}
