import type { Request, Response } from 'express';
import { groupIdOf } from '../middleware/auth';
import { Category } from '../models/category.model';
import { EXPENSE_POPULATE, Expense } from '../models/expense.model';
import { hideDeletedLabels } from '../services/labels';
import { getBudgetStatuses } from '../services/budget-status';
import { dueBefore, getComingUp } from '../services/coming-up';
import { countedIn, excludedCategoryOf, notCountedOnly } from '../services/counted';
import { salarySection, spentByMonth } from '../services/plan';
import { addDays, addMonths, currentMonth, daysInMonth, monthRange, todayIso } from '../services/date-utils';
import type { DashboardQuery, RecapQuery, YearQuery } from '../validators/dashboard.schema';
import { env } from '../config/env';
import { HttpError } from '../middleware/error-handler';
import { fullRecap, recapMonthFor } from '../services/month-recap';
import { fileSlug, toXlsx } from '../services/xlsx';
import { yearDetails, yearSavings, yearTabs } from '../services/year';
import { Group } from '../models/group.model';
import { round2 } from '../services/money';
import { getInsights, getRunningTotals, getSetup } from '../services/insights';

/**
 * GET /api/dashboard/recap — last month's recap while today is the 1st–7th (R32 AC2, design §18.7);
 * 204 after the 7th or when that month had no expenses. `?date=` is for test servers only.
 */
export async function getRecap(req: Request, res: Response): Promise<void> {
  const { date, month: asked } = req.query as RecapQuery;
  if (date && !env.PUSH_DRY_RUN) throw new HttpError(400, '`date` is only allowed on a test server');
  const today = date ?? todayIso();
  // v17.9 (R84 AC7, design §44.1): `?month=` = that month, any day; v25.0 (R121 AC14): every finished month, not only the
  // last three. Without it: as before (old cached apps).
  if (asked && asked >= today.slice(0, 7)) throw new HttpError(400, 'A recap is there once the month has ended');
  const month = asked ?? recapMonthFor(today);
  const recap = month ? await fullRecap(groupIdOf(req), month, { today, isOwner: req.user!.role === 'owner' }) : null;
  if (!recap) {
    res.status(204).end();
    return;
  }
  res.json(recap);
}

/** GET /api/dashboard/insights?month= — R49 (v14.1, design §25.5): up to 3 lines, current month only. */
export async function getDashboardInsights(req: Request, res: Response): Promise<void> {
  const { month = currentMonth() } = req.query as DashboardQuery;
  res.json({ items: await getInsights(groupIdOf(req), month) });
}

/** GET /api/dashboard/running?month= — R50: running totals of this month and the one before. */
export async function getDashboardRunning(req: Request, res: Response): Promise<void> {
  const { month = currentMonth() } = req.query as DashboardQuery;
  res.json(await getRunningTotals(groupIdOf(req), month));
}

/** GET /api/dashboard/year?year= — R118 AC1 (v23.3): what each month of a year cost, and whether there is an earlier one. */
export async function getDashboardYear(req: Request, res: Response): Promise<void> {
  const { year } = req.query as YearQuery;
  const groupId = groupIdOf(req);
  const [spent, earlier] = await Promise.all([
    spentByMonth(groupId, `${year}-01`, `${year}-12`),
    Expense.exists({ groupId, deletedAt: null, date: { $lt: monthRange(`${year}-01`).start } }),
  ]);
  const months = Array.from({ length: 12 }, (_, i) => {
    const month = `${year}-${String(i + 1).padStart(2, '0')}`;
    return { month, amount: round2(spent.get(month) ?? 0) };
  });
  res.json({ year, months, earlier: !!earlier });
}

/** GET /api/dashboard/year/details?year= — R121 (v25.0): the Year page. Nothing in it comes from the plan. */
export async function getYearDetails(req: Request, res: Response): Promise<void> {
  res.json(await yearDetails(groupIdOf(req), (req.query as YearQuery).year));
}

/** GET /api/dashboard/year/savings?year= — R121 AC8: the page asks after Face ID or the PIN. */
export async function getYearSavings(req: Request, res: Response): Promise<void> {
  res.json(await yearSavings(groupIdOf(req), (req.query as YearQuery).year));
}

/** GET /api/dashboard/year/export?year= — R121 AC10: Months, Categories, People. */
export async function getYearExport(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const { year } = req.query as YearQuery;
  const [details, group] = await Promise.all([yearDetails(groupId, year), Group.findById(groupId, 'name').lean()]);
  if (!details.total) throw new HttpError(404, 'There is nothing to export');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="expense-tracker-${fileSlug(group?.name ?? '')}-${year}.xlsx"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(toXlsx(yearTabs(details)));
}

/** GET /api/me/setup — R52 AC2: which Get started steps are already done. */
export async function getMySetup(req: Request, res: Response): Promise<void> {
  res.json(await getSetup(groupIdOf(req), req.user!._id));
}

interface FacetResult {
  byMonth: { _id: string; amount: number; count: number }[];
  byCategory: { amount: number; category: Record<string, unknown> | null }[];
  prevSoFar: { amount: number }[];
  byCategoryMember: { _id: { categoryId: unknown; userId: unknown }; amount: number }[];
  byDay: { _id: string; amount: number }[];
}

/**
 * GET /api/dashboard?month=YYYY-MM — everything the dashboard page needs in one call (R7, R8 AC4, R15 AC6).
 *
 * One aggregation over the 12-month window uses `$facet` to run two sub-pipelines on the same
 * matched documents: totals per month (bar chart + this month + previous month) and
 * totals per category for the selected month (doughnut + top category).
 */
export async function getDashboard(req: Request, res: Response): Promise<void> {
  const { month = currentMonth() } = req.query as DashboardQuery;
  const groupId = groupIdOf(req); // every query below is scoped to the caller's group (design §8.2)
  const firstMonth = addMonths(month, -5);
  const { start: monthStart, end: monthEnd } = monthRange(month);

  // R7 AC1 v10 (design §18.2): the current month so far is compared with the SAME days of last month
  // (1st … today's day, capped at last month's length) — not with all of last month, which made every
  // month look like a big drop until its last day. Finished months: full month vs full month.
  const today = todayIso();
  const prevMonth = addMonths(month, -1);
  // R118 AC6 (v23.3): twelve bars up to this month, so the chosen one moves inside them; an older month ends its own twelve.
  const thisMonth = today.slice(0, 7);
  const trendEnd = month <= thisMonth && month > addMonths(thisMonth, -12) ? thisMonth : month;
  const trendStart = addMonths(trendEnd, -11);
  const { start: windowStart } = monthRange(trendStart < firstMonth ? trendStart : firstMonth);
  const { end: windowEnd } = monthRange(trendEnd);
  const compareDays = month === today.slice(0, 7) ? Math.min(Number(today.slice(8, 10)), daysInMonth(prevMonth)) : null;
  const { start: prevStart } = monthRange(prevMonth);
  const prevSoFarEnd = compareDays === null ? prevStart : addDays(prevStart, compareDays); // exclusive

  // R42 AC4 (design §21.2): every number below leaves the not-counted category out — except `recent`, a list.
  const excluded = await excludedCategoryOf(groupId);
  const isCurrentMonth = month === today.slice(0, 7);

  const [[facets], recent, budgets, comingUp, salaries, [notCounted], due] = await Promise.all([
    Expense.aggregate<FacetResult>([
      { $match: countedIn(groupId, windowStart, windowEnd, excluded) },
      {
        $facet: {
          byMonth: [
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: '$date' } }, // dates are UTC midnight
                amount: { $sum: '$amount' },
                count: { $sum: 1 },
              },
            },
          ],
          byCategory: [
            { $match: { date: { $gte: monthStart, $lt: monthEnd } } },
            { $group: { _id: '$categoryId', amount: { $sum: '$amount' } } },
            { $sort: { amount: -1 } },
            { $lookup: { from: 'categories', localField: '_id', foreignField: '_id', as: 'category' } },
            { $project: { _id: 0, amount: 1, category: { $first: '$category' } } },
          ],
          // Last month's 1st … compareDays (empty range for a finished month → no rows).
          prevSoFar: [
            { $match: { date: { $gte: prevStart, $lt: prevSoFarEnd } } },
            { $group: { _id: null, amount: { $sum: '$amount' } } },
          ],
          // R36 AC3 "By member": the selected month split by category AND who spent it (design §19.5).
          byCategoryMember: [
            { $match: { date: { $gte: monthStart, $lt: monthEnd } } },
            { $group: { _id: { categoryId: '$categoryId', userId: '$userId' }, amount: { $sum: '$amount' } } },
          ],
          // R36 AC4 calendar: the selected month per day (only days with spending; dates are UTC midnight).
          byDay: [
            { $match: { date: { $gte: monthStart, $lt: monthEnd } } },
            { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$date' } }, amount: { $sum: '$amount' } } },
            { $sort: { _id: 1 } },
          ],
        },
      },
    ]),
    // 5 most recent expenses of the selected month (R7 AC4).
    Expense.find({ groupId, deletedAt: null, date: { $gte: monthStart, $lt: monthEnd } })
      .sort({ date: -1, _id: -1 })
      .limit(5)
      .populate(EXPENSE_POPULATE),
    getBudgetStatuses(groupId, month),
    getComingUp(groupId), // R14 AC6: ignores `month`
    // R17 AC4 salary banner only. The Monthly plan card is gone (R19 AC7), so no monthPlan/getSavings here:
    // getSavings walks every plan month, which the dashboard no longer needs.
    salarySection(groupId, month),
    // R42 AC8 (idea A): "+ ₹2,300 not counted" for the selected month.
    Expense.aggregate<{ amount: number; count: number }>([
      { $match: { groupId, deletedAt: null, date: { $gte: monthStart, $lt: monthEnd }, ...notCountedOnly(excluded) } },
      { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
    // R43 AC2 (design §21.6): the family's open Upcoming items due by the end of the CURRENT month, overdue included.
    isCurrentMonth ? dueBefore(groupId, monthEnd, excluded) : 0,
  ]);

  const monthTotals = new Map(facets.byMonth.map((m) => [m._id, m]));
  const totalSpent = round2(monthTotals.get(month)?.amount ?? 0);
  const count = monthTotals.get(month)?.count ?? 0;

  await hideDeletedLabels(groupId, recent);

  // The previous month is always inside the window, so no extra query is needed.
  const prevCompared =
    compareDays === null ? (monthTotals.get(prevMonth)?.amount ?? 0) : (facets.prevSoFar[0]?.amount ?? 0);
  const changeVsPrevPct =
    prevCompared > 0 ? Math.round(((totalSpent - prevCompared) / prevCompared) * 1000) / 10 : null;

  // Average per day: days elapsed so far for the current month, full month otherwise.
  const days = month === today.slice(0, 7) ? Number(today.slice(8, 10)) : daysInMonth(month);
  const avgPerDay = round2(totalSpent / days);

  // `$lookup` returns raw documents (_id, __v…). hydrate() + toJSON() gives the exact same
  // category shape (id, name, icon, color…) as every other endpoint.
  const byCategory = facets.byCategory.map((row) => ({
    category: row.category ? Category.hydrate(row.category).toJSON() : null,
    amount: round2(row.amount),
  }));

  const byCategoryMember = facets.byCategoryMember.map((row) => ({
    categoryId: String(row._id.categoryId),
    userId: String(row._id.userId),
    amount: round2(row.amount),
  }));

  // Oldest → newest, zero-filled so the chart always has all its bars (R7 AC3).
  const totalsFrom = (first: string, length: number) =>
    Array.from({ length }, (_, i) => {
      const m = addMonths(first, i);
      return { month: m, amount: round2(monthTotals.get(m)?.amount ?? 0) };
    });

  const overBudget = [budgets.overall, ...budgets.items].filter((b) => b?.status === 'danger');
  // R15 AC6: members whose balance is below zero join the over-budget warning.
  // v19.6 (R104 AC5): only people who are still in the group.
  const overMembers = budgets.members.filter((m) => m.balance !== null && m.balance < 0 && !m.left);

  res.json({
    month,
    totalSpent,
    count,
    avgPerDay,
    topCategory: byCategory[0] ?? null,
    changeVsPrevPct,
    compareTo: { month: prevMonth, toDay: compareDays }, // R7 AC1 v10: toDay null = the whole month
    byCategory,
    byCategoryMember, // R36 AC3
    byDay: facets.byDay.map((d) => ({ date: d._id, amount: round2(d.amount) })), // R36 AC4
    last6Months: totalsFrom(firstMonth, 6), // apps not updated yet
    last12Months: totalsFrom(trendStart, 12), // R118 AC6
    recent,
    overBudget,
    overMembers,
    members: budgets.members, // "My balance" card (R15 AC6)
    comingUp, // "Coming up" card (R14 AC6)
    plan: { month, started: salaries.started, missing: salaries.missing }, // R17 AC4 banner
    notCounted: { amount: round2(notCounted?.amount ?? 0), count: notCounted?.count ?? 0, used: !!excluded }, // R42 AC8, R118 AC3
    dueThisMonth: due, // R43 AC2 — 0 for other months
  });
}
