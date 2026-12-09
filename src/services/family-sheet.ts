import type { Types } from 'mongoose';
import { Category } from '../models/category.model';
import { Expense, PAYMENT_METHOD_LABELS } from '../models/expense.model';
import { MonthNote } from '../models/month-note.model';
import { RegularItem, type IRegularItem } from '../models/regular-item.model';
import { Salary } from '../models/salary.model';
import { Upcoming, type Repeat } from '../models/upcoming.model';
import { User } from '../models/user.model';
import { excludedCategoryOf } from './counted';
import { addMonths, currentMonth, toIsoDate, todayIso } from './date-utils';
import { nextDueMonth, round2 } from './plan';
import { getSavings } from './savings';

/**
 * The family sheet (R29 AC4, design §17.2): ready-made tabs for the Google Apps Script, which only writes them.
 * All business rules (savings, due months, labels) stay here in TypeScript, so changing a column is a server deploy,
 * not a re-pasted script.
 */
export type ColumnType = 'text' | 'number' | 'money' | 'date' | 'month';
export type Cell = string | number | null;

export interface SheetTab {
  name: string;
  headers: string[];
  /** One per column: how the script formats it (date → real date, money → ₹ number format, month → "Nov 2026"). */
  types: ColumnType[];
  rows: Cell[][];
}

export interface FamilySheet {
  generatedAt: string;
  group: { name: string; code: string };
  tabs: SheetTab[];
}

const REPEAT_LABELS: Record<Repeat, string> = {
  none: 'Once',
  monthly: 'Monthly',
  quarterly: 'Every 3 months',
  half_yearly: 'Every 6 months',
  yearly: 'Yearly',
};
const SOURCE_LABELS: Record<string, string> = { parents: 'Parents', bonus: 'Bonus', gift: 'Gift', other: 'Other' };
const inr = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function familySheet(group: { _id: Types.ObjectId; name: string; code: string }): Promise<FamilySheet> {
  const groupId = group._id;
  const [expenses, categories, savings, items, upcoming, salaries, excluded, notes] = await Promise.all([
    Expense.find({ groupId, deletedAt: null })
      .sort({ date: -1, _id: -1 })
      .populate<{ user: { name: string } | null }>('user', 'name')
      .lean(),
    Category.find({ groupId }, { name: 1 }).lean(),
    getSavings(groupId),
    RegularItem.find({ groupId, deletedAt: null }).sort({ name: 1 }).lean(),
    Upcoming.find({ groupId, deletedAt: null }).sort({ dueDate: 1 }).lean(),
    Salary.find({ groupId }).lean(),
    excludedCategoryOf(groupId),
    // R44 AC9: SHARED notes only (ownerId null) — private notes never go to the family sheet.
    MonthNote.find({ groupId, ownerId: null, text: { $ne: '' } })
      .sort({ month: -1 })
      .populate<{ updatedBy: { name: string } | null }>('updatedBy', 'name')
      .lean(),
  ]);
  // R42 AC10 (v12): listed with Counted = No; left out of the monthly summary.
  const isCounted: IsCounted = (e) => !excluded || !e.categoryId.equals(excluded);
  const categoryName = new Map(categories.map((c) => [c._id.toString(), c.name]));
  const catOf = (id: Types.ObjectId | null | undefined) => (id && categoryName.get(id.toString())) || '(No category)';

  return {
    generatedAt: new Date().toISOString(),
    group: { name: group.name, code: group.code },
    tabs: [
      expensesTab(expenses, catOf, isCounted),
      monthlySummaryTab(expenses.filter(isCounted), catOf),
      await salaryPlanTab(savings, salaries),
      savingsActivityTab(savings),
      regularItemsTab(items),
      upcomingTab(upcoming, catOf),
      notesTab(notes),
      aboutTab(group, expenses.length, savings.overall),
    ],
  };
}

type ExpenseRow = {
  date: Date;
  amount: number;
  categoryId: Types.ObjectId;
  merchant?: string;
  note?: string;
  paymentMethod?: keyof typeof PAYMENT_METHOD_LABELS;
  user: { name: string } | null;
};
type CatOf = (id: Types.ObjectId | null | undefined) => string;
type IsCounted = (e: ExpenseRow) => boolean;

/** Every expense ever, newest first (R29 AC4). */
function expensesTab(expenses: ExpenseRow[], catOf: CatOf, isCounted: IsCounted): SheetTab {
  return {
    name: 'Expenses',
    headers: ['Date', 'Month', 'Year', 'Member', 'Category', 'Amount', 'Counted', 'Merchant', 'Payment method', 'Note'],
    types: ['date', 'month', 'number', 'text', 'text', 'money', 'text', 'text', 'text', 'text'],
    rows: expenses.map((e) => {
      const iso = toIsoDate(e.date);
      return [
        iso,
        iso.slice(0, 7),
        Number(iso.slice(0, 4)),
        e.user?.name ?? 'Former member',
        catOf(e.categoryId),
        e.amount,
        isCounted(e) ? 'Yes' : 'No',
        e.merchant ?? '',
        e.paymentMethod ? PAYMENT_METHOD_LABELS[e.paymentMethod] : '',
        e.note ?? '',
      ];
    }),
  };
}

/** One row per month (first expense → now, months without spending included), one column per category. */
function monthlySummaryTab(expenses: ExpenseRow[], catOf: CatOf): SheetTab {
  const byMonth = new Map<string, Map<string, number>>();
  const catTotals = new Map<string, number>();
  for (const e of expenses) {
    const m = toIsoDate(e.date).slice(0, 7);
    const c = catOf(e.categoryId);
    const row = byMonth.get(m) ?? new Map<string, number>();
    row.set(c, (row.get(c) ?? 0) + e.amount);
    byMonth.set(m, row);
    catTotals.set(c, (catTotals.get(c) ?? 0) + e.amount);
  }
  // Biggest categories first, so the left-most columns are the ones that matter.
  const cats = [...catTotals.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  const months: string[] = [];
  const first = [...byMonth.keys()].sort()[0];
  if (first) for (let m = currentMonth(); m >= first; m = addMonths(m, -1)) months.push(m);

  return {
    name: 'Monthly summary',
    headers: ['Month', 'Total', ...cats],
    types: ['month', 'money', ...cats.map(() => 'money' as const)],
    rows: months.map((m) => {
      const row = byMonth.get(m);
      const values = cats.map((c) => round2(row?.get(c) ?? 0));
      return [m, round2(values.reduce((s, v) => s + v, 0)), ...values];
    }),
  };
}

type Savings = Awaited<ReturnType<typeof getSavings>>;

/** Plan months newest first (same numbers as Plan → Savings history, R19 AC6) + one salary column per member. */
async function salaryPlanTab(
  savings: Savings,
  salaries: { userId: Types.ObjectId; month: string; amount: number }[],
): Promise<SheetTab> {
  const users = await User.find({ _id: { $in: [...new Set(salaries.map((s) => s.userId.toString()))] } }, { name: 1 })
    .sort({ name: 1 })
    .lean();
  const salaryOf = new Map(salaries.map((s) => [`${s.userId.toString()}:${s.month}`, s.amount]));
  return {
    name: 'Salary & plan',
    headers: ['Month', ...users.map((u) => `Salary – ${u.name}`), 'Salary total', 'Regular', 'Spent', 'Saved', 'Extra income', 'Status'],
    types: ['month', ...users.map(() => 'money' as const), 'money', 'money', 'money', 'money', 'money', 'text'],
    rows: savings.months.map((m) => [
      m.month,
      ...users.map((u) => salaryOf.get(`${u._id.toString()}:${m.month}`) ?? null),
      m.salaryTotal,
      m.regularTotal,
      m.spent,
      m.actual,
      m.extra,
      m.finished ? 'Finished' : 'So far',
    ]),
  };
}

/** Extra income + withdrawals merged, newest first (R19 AC5, R20). */
function savingsActivityTab(savings: Savings): SheetTab {
  const rows = [
    ...savings.extraIncome.map((e) => ({
      date: e.date,
      cells: [e.date, 'Extra income', e.amount, SOURCE_LABELS[e.source] ?? e.source, e.note ?? '', e.recordedBy.name] as Cell[],
    })),
    ...savings.withdrawals.map((w) => ({
      date: w.date,
      cells: [w.date, 'Withdrawal', w.amount, w.reason, '', w.recordedBy.name] as Cell[],
    })),
  ].sort((a, b) => b.date.localeCompare(a.date));
  return {
    name: 'Savings activity',
    headers: ['Date', 'Type', 'Amount', 'Source / Reason', 'Note', 'Recorded by'],
    types: ['date', 'text', 'money', 'text', 'text', 'text'],
    rows: rows.map((r) => r.cells),
  };
}

type ItemRow = Pick<IRegularItem, 'name' | 'amount' | 'every' | 'startMonth' | 'endMonth' | 'note'>;

function regularItemsTab(items: ItemRow[]): SheetTab {
  const now = currentMonth();
  return {
    name: 'Regular items',
    headers: ['Name', 'Amount', 'Every (months)', 'Starts', 'Ends', 'Next due', 'Note'],
    // 'month' columns: the script turns YYYY-MM into a real month and leaves anything else ("Ended", empty) as text.
    types: ['text', 'money', 'number', 'month', 'month', 'month', 'text'],
    rows: items.map((i) => {
      const next = nextDueMonth(i, now);
      return [i.name, i.amount, i.every, i.startMonth, i.endMonth, next ?? 'Ended', i.note ?? ''];
    }),
  };
}

type UpcomingRow = { title: string; categoryId: Types.ObjectId; amount: number; dueDate: Date; repeat: Repeat; note?: string; doneAt: Date | null };

function upcomingTab(upcoming: UpcomingRow[], catOf: CatOf): SheetTab {
  return {
    name: 'Upcoming',
    headers: ['Title', 'Category', 'Amount', 'Due date', 'Repeat', 'Status', 'Note'],
    types: ['text', 'text', 'money', 'date', 'text', 'text', 'text'],
    rows: upcoming.map((u) => [
      u.title,
      catOf(u.categoryId),
      u.amount,
      toIsoDate(u.dueDate),
      REPEAT_LABELS[u.repeat] ?? u.repeat,
      u.doneAt ? 'Done' : 'Open',
      u.note ?? '',
    ]),
  };
}

type NoteRow = { month: string; text: string; updatedAt?: Date; updatedBy: { name: string } | null };

/**
 * Shared month notes as plain text (R44 AC9, design §22.6): one row per line, newest month first. The text was made
 * when the note was saved (services/note-html.ts → noteText), with "• ", "1. ", "☐ " / "☑ " in front of list items.
 * Text is the LAST column, so a long line doesn't push the other columns off screen.
 */
function notesTab(notes: NoteRow[]): SheetTab {
  const rows: Cell[][] = [];
  for (const n of notes) {
    const by = n.updatedBy?.name ?? 'Former member';
    const on = n.updatedAt ? todayIso(n.updatedAt) : null; // India date (NFR7), not UTC
    n.text.split('\n').forEach((line, i) => rows.push([n.month, i + 1, by, on, line]));
  }
  return {
    name: 'Notes',
    headers: ['Month', 'Line', 'Last edited by', 'Edited on', 'Text'],
    types: ['month', 'number', 'text', 'date', 'text'],
    rows,
  };
}

function aboutTab(group: { name: string; code: string }, expenseCount: number, overallSavings: number): SheetTab {
  const updated = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  return {
    name: 'About',
    headers: ['Item', 'Value'],
    types: ['text', 'text'],
    rows: [
      ['Group', group.name],
      ['Group code', group.code],
      ['Last updated', `${updated} IST`],
      ['Expenses (all time)', String(expenseCount)],
      ['Overall savings', inr(overallSavings)],
      ['Source', 'Expense Tracker — monthly Google Drive backup (R29)'],
    ],
  };
}
