import type { Types } from 'mongoose';
import { Category } from '../models/category.model';
import { Expense } from '../models/expense.model';
import { LimitMonth } from '../models/limit-month.model';
import { RegularItem } from '../models/regular-item.model';
import { SavingsGoal } from '../models/savings-goal.model';
import { Budget } from '../models/budget.model';
import { Salary } from '../models/salary.model';
import { Upcoming } from '../models/upcoming.model';
import { User } from '../models/user.model';
import { countedIn, countedOnly, excludedCategoryOf } from './counted';
import { openIn } from './coming-up';
import { MONTH_NAMES, addDays, addMonths, daysInMonth, monthRange, parseIsoDate, todayIso } from './date-utils';
import { round2 } from './money';
import { isPlanMonth, limitsTotalOf, planStartOf, regularDueDays } from './plan';
import { activeIn } from './members';

/*
 * v14.1 (R49, R50, R52 AC2 — design §25.5): the dashboard's Insights card, "This month vs last" running totals and
 * the Get started checklist. Read-only, group-scoped, counted expenses only (R42) and never salaries (R22).
 *
 * The insight RULES are a pure function (`pickInsights`) over numbers gathered by `getInsights`, so the thresholds
 * below are the only place to change them.
 */

/** A bill is "due soon" when it is due within this many days (overdue ones too). */
export const BILL_DUE_DAYS = 3;
/** "Above / below usual" needs BOTH: this share of the usual amount … */
export const USUAL_CHANGE_SHARE = 0.25;
/** … and at least this many rupees. */
export const USUAL_CHANGE_MIN = 500;
/** How many full months back make "usual". */
export const USUAL_MONTHS = 3;
/** Regular payments without a due day are mentioned from this day of the month; the others from the day after theirs (R105 AC7). */
export const REGULAR_FROM_DAY = 20;
/** No-spend days are mentioned from this many. */
export const NO_SPEND_MIN = 3;
/** Lines shown at most (R49 AC1). */
export const MAX_INSIGHTS = 3;

/** R49 AC2 order — most important first. */
export const INSIGHT_KINDS = ['bill', 'above', 'regular', 'below', 'nospend', 'biggest'] as const;
export type InsightKind = (typeof INSIGHT_KINDS)[number];

/** `warning` = needs attention, `good` = praise, `info` = neutral (the client picks the icon; words carry meaning). */
export type InsightSeverity = 'warning' | 'good' | 'info';

/**
 * One line. `text` may hold the token `{amount}`: the client formats `amount` into it, so privacy mode (R48) can
 * mask it like every other amount. `key` is stable for the month, for the device's ✕ (R49 AC4).
 */
export interface Insight {
  kind: InsightKind;
  key: string;
  severity: InsightSeverity;
  text: string;
  amount?: number;
  link?: { path: string; query?: Record<string, string> };
}

/** Everything the rules look at — plain numbers, so `pickInsights` needs no database. */
export interface InsightFacts {
  month: string;
  /** Day of the month today (1–31). */
  day: number;
  /** Open Upcoming items due ≤ today + BILL_DUE_DAYS, earliest first; `inDays` < 0 = overdue. */
  bills: { id: string; title: string; amount: number; inDays: number }[];
  /** Per category: spent so far this month and the average of the earlier full months that had spending. */
  categories: { id: string; name: string; soFar: number; usualMonth: number }[];
  /** True when at least one of the USUAL_MONTHS full months had any spending (R49 AC3). */
  hasHistory: boolean;
  /** Regular payments of this month whose day has passed and that are not ticked; null outside the plan. */
  regularUnpaid: number | null;
  /** The latest such day, ticked or not: closing the line hides it until the next one's day has passed. */
  regularSince: number;
  /** Finished days of this month (before today, from the first expense ever) with no counted spending. */
  noSpendDays: number;
  biggest: { amount: number; merchant: string | null; category: string } | null;
}

const shortMonth = (month: string) => MONTH_NAMES[Number(month.slice(5, 7)) - 1].slice(0, 3);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function dueText(inDays: number): string {
  if (inDays < 0) return 'is overdue';
  if (inDays === 0) return 'is due today';
  if (inDays === 1) return 'is due tomorrow';
  return `is due in ${inDays} days`;
}

/** The R49 AC2 rules, most important first, at most MAX_INSIGHTS lines. Pure: same facts → same lines. */
export function pickInsights(f: InsightFacts): Insight[] {
  const out: Insight[] = [];
  const m = f.month;

  // 1. Bill due soon — one bill named; several summed into one line so they don't push everything else out.
  if (f.bills.length === 1) {
    const b = f.bills[0];
    out.push({
      kind: 'bill', key: `bill-${b.id}-${m}`, severity: 'warning', amount: b.amount,
      text: `${b.title} {amount} ${dueText(b.inDays)}`, link: { path: '/upcoming' },
    });
  } else if (f.bills.length > 1) {
    out.push({
      kind: 'bill', key: `bills-${f.bills.map((b) => b.id).join('.')}-${m}`, severity: 'warning',
      amount: round2(f.bills.reduce((s, b) => s + b.amount, 0)),
      text: `${f.bills.length} payments due in the next ${BILL_DUE_DAYS} days · {amount}`, link: { path: '/upcoming' },
    });
  }

  // 2 and 4. Category above / below its usual for this point of the month (the biggest difference of each).
  // Lines are pushed in any order and sorted by INSIGHT_KINDS at the end.
  if (f.hasHistory) {
    const share = f.day / daysInMonth(m);
    const scored = f.categories
      .filter((c) => c.usualMonth > 0)
      .map((c) => {
        const usual = c.usualMonth * share;
        const diff = c.soFar - usual;
        return { ...c, diff, pct: Math.round((Math.abs(diff) / usual) * 100) };
      })
      .filter((c) => Math.abs(c.diff) >= USUAL_CHANGE_MIN && Math.abs(c.diff) >= USUAL_CHANGE_SHARE * (c.usualMonth * share));
    const above = scored.filter((c) => c.diff > 0).sort((a, b) => b.diff - a.diff)[0];
    const below = scored.filter((c) => c.diff < 0).sort((a, b) => a.diff - b.diff)[0];
    if (above) {
      out.push({
        kind: 'above', key: `above-${above.id}-${m}`, severity: 'warning',
        text: `${above.name} is ${above.pct}% above usual for ${f.day} ${shortMonth(m)}`,
        link: { path: '/expenses', query: { category: above.id, month: m } },
      });
    }
    if (below) {
      out.push({
        kind: 'below', key: `below-${below.id}-${m}`, severity: 'good',
        text: `${below.name} is ${below.pct}% below usual — nice`,
        link: { path: '/expenses', query: { category: below.id, month: m } },
      });
    }
  }

  // 3. Regular payments not ticked — plan months only.
  if (f.regularUnpaid) {
    out.push({
      kind: 'regular', key: `regular-${f.regularSince}-${m}`, severity: 'warning',
      text: `${plural(f.regularUnpaid, 'regular payment', 'regular payments')} not marked paid yet`,
      link: { path: '/plan', query: { tab: 'regular' } }, // the list to tick (R69 AC3; v18.2 R89 AC10)
    });
  }

  // 5. No-spend days.
  if (f.noSpendDays >= NO_SPEND_MIN) {
    out.push({ kind: 'nospend', key: `nospend-${m}`, severity: 'good', text: `${f.noSpendDays} no-spend days this month` });
  }

  // 6. Biggest expense.
  if (f.biggest) {
    const where = f.biggest.merchant ? `${f.biggest.merchant} (${f.biggest.category})` : f.biggest.category;
    out.push({
      kind: 'biggest', key: `biggest-${m}`, severity: 'info', amount: f.biggest.amount,
      text: `Biggest this month: {amount} · ${where}`,
    });
  }

  const rank = (i: Insight) => INSIGHT_KINDS.indexOf(i.kind);
  return out.sort((a, b) => rank(a) - rank(b)).slice(0, MAX_INSIGHTS);
}

/** GET /dashboard/insights — R49. Only the current month has insights (R49 AC1); any other month → []. */
export async function getInsights(groupId: Types.ObjectId, month: string): Promise<Insight[]> {
  const today = todayIso();
  if (month !== today.slice(0, 7)) return [];
  const day = Number(today.slice(8, 10));
  const todayDate = parseIsoDate(today);
  const { start, end } = monthRange(month);
  const historyStart = monthRange(addMonths(month, -USUAL_MONTHS)).start;
  const [excluded, planStart] = await Promise.all([excludedCategoryOf(groupId), planStartOf(groupId)]);

  type ByCatMonth = { _id: { c: Types.ObjectId; m: string }; amount: number };
  const [first, categories, bills, byCatMonth, days, [biggest], regular] = await Promise.all([
    Expense.findOne({ groupId, deletedAt: null, ...countedOnly(excluded) }, 'date').sort({ date: 1 }).lean(),
    Category.find({ groupId }, 'name').lean(),
    Upcoming.find({ ...openIn(groupId), dueDate: { $lte: addDays(todayDate, BILL_DUE_DAYS) } })
      .sort({ dueDate: 1, _id: 1 })
      .lean(),
    Expense.aggregate<ByCatMonth>([
      { $match: countedIn(groupId, historyStart, end, excluded) },
      {
        $group: {
          _id: { c: '$categoryId', m: { $dateToString: { format: '%Y-%m', date: '$date' } } },
          amount: { $sum: '$amount' },
        },
      },
    ]),
    // Days of this month BEFORE today that had counted spending (today isn't over yet).
    Expense.distinct('date', countedIn(groupId, start, todayDate, excluded)),
    Expense.find(countedIn(groupId, start, end, excluded))
      .sort({ amount: -1, date: -1, _id: 1 })
      .limit(1)
      .populate('category', 'name')
      .lean<{ amount: number; merchant?: string; category?: { name: string } }[]>(),
    isPlanMonth(planStart, month) ? regularDueDays(groupId, month, planStart) : null,
  ]);
  // R105 AC7: from the day after the due day.
  const passed = regular?.map((r) => ({ paid: r.paid, since: r.day === null ? REGULAR_FROM_DAY : r.day + 1 })).filter((r) => r.since <= day);
  // No-spend days are counted from the group's first counted expense (a new family hasn't "not spent" before it).
  const countFrom = first && first.date > start ? first.date : start;

  // Usual = average over the earlier full months that had ANY spending (a new family isn't compared with zeros).
  const earlier = new Set<string>();
  const perCat = new Map<string, { soFar: number; earlier: number }>();
  for (const row of byCatMonth) {
    const id = row._id.c.toString();
    const entry = perCat.get(id) ?? { soFar: 0, earlier: 0 };
    if (row._id.m === month) entry.soFar += row.amount;
    else {
      entry.earlier += row.amount;
      earlier.add(row._id.m);
    }
    perCat.set(id, entry);
  }
  const names = new Map(categories.map((c) => [c._id.toString(), c.name]));
  const monthsWithData = earlier.size;

  return pickInsights({
    month,
    day,
    bills: bills.map((b) => ({
      id: b._id.toString(),
      title: b.title,
      amount: round2(b.amount),
      inDays: Math.round((b.dueDate.getTime() - todayDate.getTime()) / 86_400_000),
    })),
    categories: [...perCat].map(([id, v]) => ({
      id,
      name: names.get(id) ?? 'A category',
      soFar: round2(v.soFar),
      usualMonth: monthsWithData ? v.earlier / monthsWithData : 0,
    })),
    hasHistory: monthsWithData > 0,
    regularUnpaid: passed ? passed.filter((r) => !r.paid).length : null,
    regularSince: Math.max(0, ...(passed ?? []).map((r) => r.since)),
    noSpendDays: first ? Math.max(0, Math.round((todayDate.getTime() - countFrom.getTime()) / 86_400_000) - days.length) : 0,
    biggest: biggest
      ? { amount: round2(biggest.amount), merchant: biggest.merchant?.trim() || null, category: biggest.category?.name ?? 'Other' }
      : null,
  });
}

/** GET /dashboard/running — R50. Cumulative counted totals per day of `month` and of the month before. */
export interface RunningTotals {
  days: number;
  current: number[];
  /** The whole previous month; null when it had no counted spending (R50 AC3). */
  previous: number[] | null;
  /** Σ member limits (R15), or null when none are set. */
  budget: number | null;
  /** `YYYY-MM` of the previous month and its short name ("Nov") for "No data for Nov". */
  previousMonth: string;
  previousLabel: string;
}

const cumulative = (perDay: Map<number, number>, length: number) => {
  let sum = 0;
  return Array.from({ length }, (_, i) => (sum = round2(sum + (perDay.get(i + 1) ?? 0))));
};

export async function getRunningTotals(groupId: Types.ObjectId, month: string): Promise<RunningTotals> {
  const prev = addMonths(month, -1);
  const today = todayIso();
  const thisMonth = today.slice(0, 7);
  const excluded = await excludedCategoryOf(groupId);
  const [rows, limits] = await Promise.all([
    Expense.aggregate<{ _id: { m: string; d: number }; amount: number }>([
      {
        $match: countedIn(groupId, monthRange(prev).start, monthRange(month).end, excluded),
      },
      {
        $group: {
          _id: { m: { $dateToString: { format: '%Y-%m', date: '$date' } }, d: { $dayOfMonth: '$date' } },
          amount: { $sum: '$amount' },
        },
      },
    ]),
    limitsTotalOf(groupId, month),
  ]);
  const byMonth = (m: string) => new Map(rows.filter((r) => r._id.m === m).map((r) => [r._id.d, r.amount]));
  const days = daysInMonth(month);
  // Current month: up to today; a future month: nothing yet; a past month: the whole month.
  const shown = month === thisMonth ? Number(today.slice(8, 10)) : month > thisMonth ? 0 : days;
  const prevDays = byMonth(prev);
  return {
    days,
    current: cumulative(byMonth(month), shown),
    previous: prevDays.size ? cumulative(prevDays, daysInMonth(prev)) : null,
    budget: limits > 0 ? limits : null,
    previousMonth: prev,
    previousLabel: shortMonth(prev),
  };
}

/** GET /me/setup — R52 AC2. Steps 1, 2 are about me; 3–5 about the group; 6 (notifications) is checked on the device. */
export async function getSetup(groupId: Types.ObjectId, userId: Types.ObjectId) {
  const month = todayIso().slice(0, 7);
  const [salary, firstExpense, limitUser, budget, ownMonth, regular, goal] = await Promise.all([
    Salary.exists({ groupId, userId, month }),
    Expense.exists({ groupId, userId, deletedAt: null }),
    User.exists({ ...activeIn(groupId), monthlyLimit: { $gt: 0 } }),
    Budget.exists({ groupId }), // category budgets are set on the same Budgets page
    LimitMonth.exists({ groupId, until: month, amount: { $ne: null } }), // v19.6: set for this month only
    RegularItem.exists({ groupId, deletedAt: null }),
    SavingsGoal.exists({ groupId }),
  ]);
  return {
    salary: !!salary,
    firstExpense: !!firstExpense,
    limits: !!(limitUser || budget || ownMonth),
    regular: !!regular,
    goal: !!goal,
  };
}
