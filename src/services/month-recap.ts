import type { Types } from 'mongoose';
import { Category } from '../models/category.model';
import { Expense } from '../models/expense.model';
import { PushLog } from '../models/push-log.model';
import { PushSubscription } from '../models/push-subscription.model';
import { User, type UserDoc } from '../models/user.model';
import { getBudgetStatuses } from './budget-status';
import { countedOnly, excludedCategoryOf, notCountedOnly } from './counted';
import { MONTH_NAMES, addMonths, monthRange, todayIso } from './date-utils';
import { isPlanMonth, monthPlan, planStartOf, round2, spentByMonth } from './plan';
import { sendOnce, type PushMessage } from './push';
import { rupees } from './upcoming-reminders';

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
  /** R42 AC9 (v12, idea B): spending in the not-counted category that month; null when none. */
  notCounted: { amount: number; categoryName: string } | null;
}

/** Recap of `month` for a group, or null when the month had no expenses. */
export async function monthRecap(groupId: Types.ObjectId, month: string): Promise<MonthRecap | null> {
  const prev = addMonths(month, -1);
  const { start, end } = monthRange(month);
  const excluded = await excludedCategoryOf(groupId); // R42 AC4: totals and top category leave it out
  const inMonth = { groupId, deletedAt: null, date: { $gte: start, $lt: end } };
  const [spentMap, [top], budgets, planStart, [notCounted]] = await Promise.all([
    spentByMonth(groupId, prev, month),
    Expense.aggregate<{ _id: Types.ObjectId; amount: number }>([
      { $match: { ...inMonth, ...countedOnly(excluded) } },
      { $group: { _id: '$categoryId', amount: { $sum: '$amount' } } },
      { $sort: { amount: -1, _id: 1 } },
      { $limit: 1 },
    ]),
    getBudgetStatuses(groupId, month),
    planStartOf(groupId),
    Expense.aggregate<{ amount: number }>([
      { $match: { ...inMonth, ...notCountedOnly(excluded) } },
      { $group: { _id: null, amount: { $sum: '$amount' } } },
    ]),
  ]);
  const spent = round2(spentMap.get(month) ?? 0);
  if (spent === 0) return null; // amounts are > 0, so 0 = no expenses (R32 AC2: hidden)

  const prevSpent = spentMap.get(prev) ?? 0;
  const topCategoryDoc = top ? await Category.findById(top._id, 'name').lean<{ name: string }>() : null;
  const budgetName = (b: { id: string; category: unknown }) =>
    b.category ? ((b.category as { name?: string }).name ?? 'A category') + ' budget' : 'Overall budget';

  return {
    month,
    spent,
    changePct: prevSpent > 0 ? Math.round(((spent - prevSpent) / prevSpent) * 1000) / 10 : null,
    saved: isPlanMonth(planStart, month) ? (await monthPlan(groupId, month)).actual : null,
    topCategory: top ? { name: topCategoryDoc?.name ?? 'Other', amount: round2(top.amount) } : null,
    overBudget: [budgets.overall, ...budgets.items].filter((b) => b?.status === 'danger').map((b) => budgetName(b!)),
    overMembers: budgets.members.filter((m) => m.balance !== null && m.balance < 0).map((m) => m.user.name),
    notCounted:
      excluded && notCounted?.amount
        ? {
            amount: round2(notCounted.amount),
            categoryName:
              (await Category.findById(excluded, 'name').lean<{ name: string }>())?.name ?? 'Not counted',
          }
        : null,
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
    url: '/dashboard',
    tag: 'recap',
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

  const withDevices = await PushSubscription.distinct('userId');
  const users = await User.find({ _id: { $in: withDevices }, status: 'active', groupId: { $ne: null }, 'notify.recap': { $ne: false } });
  summary.users = users.length;

  const byGroup = new Map<string, UserDoc[]>();
  // v17.6 (R81): `groupId: { $ne: null }` above — someone with no group yet has no group data to tell about.
  for (const u of users) byGroup.set(u.groupId!.toString(), [...(byGroup.get(u.groupId!.toString()) ?? []), u]);

  for (const members of byGroup.values()) {
    const recap = await monthRecap(members[0].groupId!, month);
    if (!recap) {
      summary.skipped += members.length;
      continue;
    }
    const message = recapMessage(recap);
    for (const user of members) {
      const key = `rec:${user._id.toString()}:${month}`;
      if (dryRun) {
        if (await PushLog.exists({ key })) summary.skipped++;
        else {
          summary.notified++;
          summary.preview!.push({ userId: user.id as string, title: message.title, body: message.body, url: message.url });
        }
        continue;
      }
      try {
        const result = await sendOnce(key, user._id, message);
        if (!result) {
          summary.skipped++;
          continue;
        }
        summary.notified++;
        summary.sent += result.sent;
        summary.failed += result.failed;
        summary.removed += result.removed;
      } catch (err) {
        console.error(`Month recap for user ${user.id} failed:`, (err as Error).message);
        summary.failed++;
      }
    }
  }
  return summary;
}
