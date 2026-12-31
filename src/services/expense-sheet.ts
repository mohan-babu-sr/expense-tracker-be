import type { Types } from 'mongoose';
import { Expense, PAYMENT_METHOD_LABELS } from '../models/expense.model';
import type { ICategory } from '../models/category.model';
import { currentMonth, monthRange, parseIsoDate, addDays, toIsoDate, todayIso } from './date-utils';
import { cardFor, cardText } from './card-names';
import type { BuiltExpenseFilter } from './filter-builder';
import { labelNames } from './labels';
import { round2 } from './money';
import type { ReportTab } from './xlsx';

/** Dates are stored as midnight UTC, so they are also written in UTC. */
const dayFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const monthFmt = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const nowFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
});
const moneyFmt = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });

/** The month when it is exactly one, else null. */
function wholeMonth(from: string, to: string): string | null {
  const month = from.slice(0, 7);
  const { start, end } = monthRange(month);
  return from === toIsoDate(start) && to === toIsoDate(addDays(end, -1)) ? month : null;
}

/**
 * The Expenses export (v18.8, R95 AC6–AC7, design §55.1): the matching expenses, newest first as in the list.
 * `period`: the filter's; null = ticked expenses → their first to last day. No expenses → null.
 */
export async function expenseSheet(
  filter: BuiltExpenseFilter['filter'],
  period: { from: string | null; to: string | null } | null,
  excluded: Types.ObjectId | null,
  groupName: string,
  /** Who exports: cards are named only as this person may see them (R122 AC3). */
  viewer: Types.ObjectId,
): Promise<{ tab: ReportTab; filePart: string } | null> {
  // lean(): plain objects, no Mongoose document overhead — faster for thousands of rows.
  const expenses = await Expense.find(filter)
    .sort({ date: -1, _id: -1 })
    .populate<{ category: ICategory | null }>('category', 'name')
    .populate<{ user: { name: string } | null }>('user', 'name')
    .lean();
  if (!expenses.length) return null;
  const [labelsOf, cardOf] = await Promise.all([labelNames(expenses), cardFor(viewer, expenses)]); // R114 AC14

  // An open end shows the first / last expense's day: "from the start" says nothing useful in a file.
  const from = period?.from ?? toIsoDate(expenses[expenses.length - 1].date);
  const to = period?.to ?? (period && todayIso() >= toIsoDate(expenses[0].date) ? todayIso() : toIsoDate(expenses[0].date));
  const month = period ? wholeMonth(from, to) : null;
  const day = (iso: string) => dayFmt.format(parseIsoDate(iso));
  const periodText = month ? monthFmt.format(parseIsoDate(from)) : from === to ? day(from) : `${day(from)} – ${day(to)}`;

  const isCounted = (e: { categoryId: Types.ObjectId }) => !(excluded && e.categoryId.equals(excluded));
  const sum = (list: typeof expenses) => round2(list.reduce((s, e) => s + e.amount, 0));
  const notCounted = expenses.filter((e) => !isCounted(e));
  const count = `${expenses.length} ${expenses.length === 1 ? 'expense' : 'expenses'}`;
  const totals = `Total ${moneyFmt.format(sum(expenses.filter(isCounted)))}`;

  return {
    filePart: month ?? (from === to ? from : `${from}-to-${to}`),
    tab: {
      name: 'Expenses',
      title: 'ExpenseTracker',
      subtitle: `${groupName} · Expenses`,
      info: [
        `Period: ${periodText}${month === currentMonth() ? ' (so far)' : ''}`,
        [count, totals, ...(notCounted.length ? [`Not counted ${moneyFmt.format(sum(notCounted))}`] : [])].join(' · '),
        `Exported on ${nowFmt.format(new Date())}`,
      ],
      headers: ['Date', 'Shop / Merchant', 'Category', 'Paid by', 'Payment method', 'Counted', 'Amount', 'Note', 'Labels', 'Refund', 'Refund on', 'Card'],
      types: ['date', 'text', 'text', 'text', 'text', 'text', 'money', 'text', 'text', 'money', 'date', 'text'],
      totalColumn: 6,
      rows: expenses.map((e) => [
        toIsoDate(e.date),
        e.merchant ?? '',
        e.category?.name ?? '',
        e.user?.name ?? 'Former member', // R80 AC2: the account was deleted
        e.paymentMethod ? PAYMENT_METHOD_LABELS[e.paymentMethod] : '',
        isCounted(e) ? 'Yes' : 'No', // R42 AC10
        e.amount,
        e.note ?? '',
        labelsOf(e) ?? '',
        e.refund?.amount ?? null, // R123: Amount is what is left
        e.refund ? toIsoDate(e.refund.date) : null,
        cardText(cardOf(e)),
      ]),
    },
  };
}
