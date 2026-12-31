import type { Types } from 'mongoose';
import { Budget } from '../models/budget.model';
import { Category } from '../models/category.model';
import { Change } from '../models/change.model';
import { Expense, PAYMENT_METHOD_LABELS } from '../models/expense.model';
import { Label, type ITrip } from '../models/label.model';
import { MonthNote } from '../models/month-note.model';
import { Notification, type NotificationKind } from '../models/notification.model';
import { Passkey } from '../models/passkey.model';
import { PushSubscription } from '../models/push-subscription.model';
import { RegularEntry } from '../models/regular-entry.model';
import { RegularItem, type IRegularItem } from '../models/regular-item.model';
import { Salary } from '../models/salary.model';
import { Upcoming, type Outcome, type Repeat } from '../models/upcoming.model';
import { User, type UserRole, type UserStatus } from '../models/user.model';
import { toViews, type ChangeView } from './changes';
import { goalsOf, type Goals } from './goals';
import { excludedCategoryOf } from './counted';
import { cardFor, cardText } from './card-names';
import { myCardsTabs } from './card-sheet';
import { addMonths, currentMonth, toIsoDate, todayIso } from './date-utils';
import { labelNames } from './labels';
import { limitBook, type LimitBook } from './limits';
import { maskMobile } from './mask';
import { nextDueMonth, round2 } from './plan';
import { getSavings } from './savings';
import { allTransfers, type TransferRow } from './transfers';

/**
 * The family sheet (R29 AC4, design §17.2): ready-made tabs for the Google Apps Script, which only writes them.
 * All business rules (savings, due months, labels) stay here in TypeScript, so changing a column is a server deploy,
 * not a re-pasted script.
 * v17.7 (R82, design §42.1): the same tabs feed Export my data (`groupTabs` with `forUser`, written by services/xlsx.ts),
 * plus the export's own tabs at the end of this file. Without `forUser` the output is exactly the family sheet.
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

export const REPEAT_LABELS: Record<Repeat, string> = {
  none: 'Once',
  monthly: 'Every month',
  quarterly: 'Every 3 months',
  half_yearly: 'Every 6 months',
  yearly: 'Every year',
};
export const SOURCE_LABELS: Record<string, string> = { parents: 'Parents', bonus: 'Bonus', gift: 'Gift', other: 'Other' };
const inr = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function familySheet(group: { _id: Types.ObjectId; name: string; code: string }): Promise<FamilySheet> {
  const generatedAt = new Date().toISOString();
  return { generatedAt, group: { name: group.name, code: group.code }, tabs: await groupTabs(group) };
}

/** v17.7 (R82 AC2, design §42.1): who the Export my data file is for, and the app version they used. */
export interface ExportFor {
  user: {
    _id: Types.ObjectId;
    name: string;
    mobile: string;
    email: string | null;
    joinedAt: Date | null;
    consentAt: Date | null;
    mustAgree?: boolean;
    createdAt?: Date;
  };
  appVersion: string;
}

/**
 * The group's tabs. Without `forUser` = exactly the family sheet's tabs (the Google script, R29 AC4 — QA pins its
 * names and headers). With `forUser` (Export my data, R82 AC2) = the same shared tabs plus the export's own ones, in
 * the order of design §42.1, "Notes" titled "Shared notes", and an About tab for the export.
 */
export async function groupTabs(
  group: { _id: Types.ObjectId; name: string; code: string },
  opts: { forUser?: ExportFor } = {},
): Promise<SheetTab[]> {
  const groupId = group._id;
  const [expenses, categories, savings, items, upcoming, salaries, excluded, notes] = await Promise.all([
    Expense.find({ groupId, deletedAt: null })
      .sort({ date: -1, _id: -1 })
      .populate<{ user: { name: string } | null }>('user', 'name')
      .lean(),
    Category.find({ groupId }, { name: 1, isDefault: 1, isSystem: 1 }).lean(),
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

  const expensesSheet = expensesTab(expenses, catOf, isCounted);
  const summary = monthlySummaryTab(expenses.filter(isCounted), catOf);
  const salaryPlan = await salaryPlanTab(savings, salaries);
  const activity = savingsActivityTab(savings);
  const regular = regularItemsTab(items);
  const upcomingSheet = upcomingTab(upcoming, catOf);
  const shared = notesTab(notes);

  const forUser = opts.forUser;
  if (!forUser) {
    return [expensesSheet, summary, salaryPlan, activity, regular, upcomingSheet, shared, aboutTab(group, expenses.length, savings.overall)];
  }

  const me = forUser.user._id;
  const [goals, budgets, privateNotes, members, passkeys, pushDevices, notifications, transfers, entries, book, changes, labels, labelsOf, cardOf, cardTabs] = await Promise.all([
    goalsOf(groupId, savings),
    Budget.find({ groupId }).lean(),
    // R82 AC2: the caller's OWN private notes only — never anyone else's.
    MonthNote.find({ groupId, ownerId: me, text: { $ne: '' } }).sort({ month: -1 }).lean(),
    // Only what members already see of each other (design §42.1): no email, mobile masked.
    User.find({ groupId }, { name: 1, role: 1, status: 1, joinedAt: 1, createdAt: 1, mobile: 1, monthlyLimit: 1 }).lean(),
    Passkey.countDocuments({ userId: me }),
    PushSubscription.countDocuments({ userId: me }),
    // v17.9 (R84 AC9): the caller's own Notifications list (kept 90 days).
    Notification.find({ userId: me }, { kind: 1, title: 1, body: 1, at: 1, readAt: 1 }).sort({ at: -1 }).lean(),
    allTransfers(groupId), // v19.0 (R98 AC9)
    RegularEntry.find({ groupId }).sort({ month: -1, name: 1 }).populate<{ paidBy: { name: string } | null }>('paidBy', 'name').lean(), // v19.2 (R100 AC8)
    limitBook(groupId), // v19.6 (R104 AC13)
    Change.find({ groupId }).sort({ at: -1, _id: -1 }).lean(),
    Label.find({ groupId, deletedAt: null }).sort({ nameLower: 1 }).lean(), // v22.0 (R114 AC14)
    labelNames(expenses),
    cardFor(me, expenses), // v26.0 (R122 AC23): only as this person may see them
    myCardsTabs(groupId, me),
  ]);
  return [
    // Only here: the family sheet for the Google script keeps its columns (§42.1).
    { ...expensesSheet, headers: [...expensesSheet.headers, 'Labels', 'Refund', 'Refund on', 'Card'], types: [...expensesSheet.types, 'text', 'money', 'date', 'text'], rows: expensesSheet.rows.map((r, i) => {
      const e = expenses[i]!;
      return [...r, labelsOf(e) ?? '', e.refund?.amount ?? null, e.refund ? toIsoDate(e.refund.date) : null, cardText(cardOf(e))];
    }) },
    summary,
    salaryPlan,
    savingsActivityTab(savings, goals),
    savingsGoalsTab(goals),
    budgetsTab(budgets, catOf),
    limitsByMonthTab(book, members, categories),
    transfersTab(transfers),
    regular,
    regularByMonthTab(entries),
    upcomingSheet,
    categoriesTab(categories, excluded),
    labelsTab(labels, expenses, isCounted),
    { ...shared, name: 'Shared notes' },
    privateNotesTab(privateNotes),
    ...cardTabs,
    membersTab(members),
    myAccountTab(forUser.user, passkeys, pushDevices),
    notificationsTab(notifications),
    changesTab(await toViews(changes)),
    exportAboutTab(group, forUser.appVersion),
  ];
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
/** `goals`: which goal a withdrawal came from (v26.2, R127 AC10); only in Export my data, the Google script's sheet keeps its columns. */
function savingsActivityTab(savings: Savings, goals?: Goals): SheetTab {
  const goalName = new Map(goals && [...goals.open, ...goals.finished].map((g) => [g.id, g.name]));
  const from = (id: string | null) => (goals ? [(id && goalName.get(id)) || ''] : []);
  const rows = [
    ...savings.extraIncome.map((e) => ({
      date: e.date,
      cells: [e.date, 'Extra income', e.amount, SOURCE_LABELS[e.source] ?? e.source, e.note ?? '', e.recordedBy.name, ...from(null)] as Cell[],
    })),
    ...savings.withdrawals.map((w) => ({
      date: w.date,
      cells: [w.date, 'Withdrawal', w.amount, w.reason, '', w.recordedBy.name, ...from(w.goalId)] as Cell[],
    })),
  ].sort((a, b) => b.date.localeCompare(a.date));
  return {
    name: 'Savings activity',
    headers: ['Date', 'Type', 'Amount', 'Source / Reason', 'Note', 'Recorded by', ...(goals ? ['From goal'] : [])],
    types: ['date', 'text', 'money', 'text', 'text', 'text', ...(goals ? (['text'] as const) : [])],
    rows: rows.map((r) => r.cells),
  };
}

type ItemRow = Pick<IRegularItem, 'name' | 'amount' | 'every' | 'startMonth' | 'endMonth' | 'note' | 'dueDay'>;

function regularItemsTab(items: ItemRow[]): SheetTab {
  const now = currentMonth();
  return {
    name: 'Regular items',
    headers: ['Name', 'Amount', 'Every (months)', 'Starts', 'Ends', 'Next due', 'Due day', 'Note'],
    // 'month' columns: the script turns YYYY-MM into a real month and leaves anything else ("Ended", empty) as text.
    types: ['text', 'money', 'number', 'month', 'month', 'month', 'number', 'text'],
    rows: items.map((i) => {
      const next = nextDueMonth(i, now);
      return [i.name, i.amount, i.every, i.startMonth, i.endMonth, next ?? 'Ended', i.dueDay ?? null, i.note ?? ''];
    }),
  };
}

type UpcomingRow = { title: string; categoryId: Types.ObjectId; amount: number; dueDate: Date; repeat: Repeat; note?: string; doneAt: Date | null; outcome?: Outcome; paidAmount?: number };

/** R89 AC10: did the finished payment become an expense? Empty = open, or done before v18.1. */
const IN_EXPENSES: Readonly<Record<Outcome, string>> = {
  added: 'Yes',
  not_counted: 'Yes, not counted',
  not_added: 'No',
  skipped: 'No',
  regular: 'No, a regular payment',
};

function upcomingTab(upcoming: UpcomingRow[], catOf: CatOf): SheetTab {
  return {
    name: 'Upcoming',
    headers: ['Title', 'Category', 'Amount', 'Due date', 'Repeat', 'Status', 'Note', 'Amount paid', 'In Expenses'],
    types: ['text', 'text', 'money', 'date', 'text', 'text', 'text', 'money', 'text'],
    rows: upcoming.map((u) => [
      u.title,
      catOf(u.categoryId),
      u.amount,
      toIsoDate(u.dueDate),
      REPEAT_LABELS[u.repeat] ?? u.repeat,
      !u.doneAt ? 'Open' : u.outcome === 'skipped' ? 'Skipped' : 'Done',
      u.note ?? '',
      u.paidAmount ?? null,
      u.outcome ? IN_EXPENSES[u.outcome] : '',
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
      ['Source', 'Expense Tracker — weekly Google Drive backup (R29)'],
    ],
  };
}

// ---------- v17.7 — the export's own tabs (Export my data, R82 AC2, design §42.1) ----------

/** "18 Dec 2026" in India time (NFR7). */
const dayLabel = (d: Date) => d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });

function savingsGoalsTab({ open, finished }: Goals): SheetTab {
  return {
    name: 'Savings goals',
    headers: ['Name', 'Target', 'Target month', 'In this goal', 'Finished', 'Last changed by'],
    types: ['text', 'money', 'month', 'money', 'date', 'text'],
    rows: [...open, ...finished].map((g) => [g.name, g.target, g.targetMonth, g.saved, g.finishedOn, g.updatedBy?.name ?? 'Former member']),
  };
}

function budgetsTab(budgets: { categoryId: Types.ObjectId | null; amount: number }[], catOf: CatOf): SheetTab {
  const rows = budgets
    .map((b) => ({ overall: b.categoryId === null, name: b.categoryId === null ? 'Overall' : catOf(b.categoryId), amount: b.amount }))
    // The overall budget first, then categories A–Z.
    .sort((a, b) => Number(b.overall) - Number(a.overall) || a.name.localeCompare(b.name));
  return {
    name: 'Budgets',
    headers: ['Category', 'Amount per month'],
    types: ['text', 'money'],
    rows: rows.map((r) => [r.name, r.amount]),
  };
}

/** v19.6 (R104 AC13): every month that has its own amounts, up to this one; newest first, people before categories. */
function limitsByMonthTab(book: LimitBook, members: { _id: Types.ObjectId; name: string; status: UserStatus }[], categories: { _id: Types.ObjectId; name: string }[]): SheetTab {
  const names = new Map(members.map((m) => [m._id.toString(), m.name]));
  const active = members.filter((m) => m.status === 'active').map((m) => m._id.toString());
  const categoryName = new Map(categories.map((c) => [c._id.toString(), c.name]));
  const rows: Cell[][] = [];
  for (let month = currentMonth(); month >= (book.firstMonth ?? currentMonth()); month = addMonths(month, -1)) {
    const people = [...new Set([...active, ...book.leftIn(month).map((l) => l.id)])];
    for (const id of people) {
      const amount = book.amountOf('member', id, month);
      if (amount !== null) rows.push([month, 'Limit', names.get(id) ?? 'Former member', amount]);
    }
    for (const id of book.categoriesIn(month)) rows.push([month, 'Budget', categoryName.get(id) ?? '(No category)', book.amountOf('category', id, month)]);
  }
  return { name: 'Limits by month', headers: ['Month', 'Type', 'For', 'Amount'], types: ['month', 'text', 'text', 'money'], rows };
}

/** v19.6 (R104 AC13): the Changes list of the last 12 months, newest first. */
function changesTab(changes: ChangeView[]): SheetTab {
  return {
    name: 'Changes',
    headers: ['When', 'Who', 'What', 'Before', 'After', 'More'],
    types: ['text', 'text', 'text', 'text', 'text', 'text'],
    rows: changes.map((c) => [whenLabel(c.at), c.who, c.what, c.before ?? '', c.after ?? '', c.more]),
  };
}

/** v19.0 (R98 AC9): money members gave each other, newest first. */
function transfersTab(transfers: TransferRow[]): SheetTab {
  return {
    name: 'Transfers',
    headers: ['Date', 'From', 'To', 'Amount', 'Note'],
    types: ['date', 'text', 'text', 'money', 'text'],
    rows: transfers.map((t) => [t.date, t.from.name, t.to.name, t.amount, t.note ?? '']),
  };
}

/** v19.2 (R100 AC8): each month's regular payments as they were, newest month first — also of items deleted since. */
function regularByMonthTab(entries: { month: string; name: string; amount: number; paidAt: Date | null; paidBy: { name: string } | null; autoAt?: Date | null }[]): SheetTab {
  return {
    name: 'Regular by month',
    headers: ['Month', 'Name', 'Amount', 'Paid on', 'Marked paid by'],
    types: ['month', 'text', 'money', 'date', 'text'],
    rows: entries.map((e) => [e.month, e.name, e.amount, e.paidAt ? todayIso(e.paidAt) : null, e.paidAt ? (e.paidBy?.name ?? (e.autoAt ? 'Automatic' : 'Former member')) : '']),
  };
}

function categoriesTab(
  categories: { _id: Types.ObjectId; name: string; isDefault?: boolean; isSystem?: boolean }[],
  excluded: Types.ObjectId | null,
): SheetTab {
  return {
    name: 'Categories',
    headers: ['Name', 'Counted', 'Built in'],
    types: ['text', 'text', 'text'],
    rows: [...categories]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => [c.name, excluded && c._id.equals(excluded) ? 'No' : 'Yes', c.isDefault || c.isSystem ? 'Yes' : 'No']),
  };
}

/** v22.0 (R114 AC14): labels, and which of them are trips. */
function labelsTab(labels: { _id: Types.ObjectId; name: string; trip?: ITrip }[], expenses: (ExpenseRow & { labelIds?: Types.ObjectId[] })[], isCounted: IsCounted): SheetTab {
  return {
    name: 'Labels and trips',
    headers: ['Name', 'First day', 'Last day', 'Budget', 'Expenses', 'Total'],
    types: ['text', 'date', 'date', 'money', 'number', 'money'],
    rows: labels.map(({ _id, name, trip }) => {
      const own = expenses.filter((e) => e.labelIds?.some((id) => id.equals(_id)));
      const total = round2(own.filter(isCounted).reduce((sum, e) => sum + e.amount, 0));
      return [name, trip ? toIsoDate(trip.from) : null, trip ? toIsoDate(trip.to) : null, trip?.budget ?? null, own.length, total];
    }),
  };
}

/** The caller's own private month notes, one row per line (same split as the shared Notes tab). */
function privateNotesTab(notes: { month: string; text: string }[]): SheetTab {
  const rows: Cell[][] = [];
  for (const n of notes) n.text.split('\n').forEach((line, i) => rows.push([n.month, i + 1, line]));
  return { name: 'My private notes', headers: ['Month', 'Line', 'Text'], types: ['month', 'number', 'text'], rows };
}

const ROLE_LABELS: Record<UserRole, string> = { owner: 'Owner', member: 'Member' };
const STATUS_LABELS: Record<UserStatus, string> = { active: 'Active', pending: 'Waiting to join', disabled: 'Disabled' };

/** Everyone in the group, owner first. Mobile as members see it (last 5 digits, R74 AC7) — the caller's too. */
function membersTab(
  members: { name: string; role: UserRole; status: UserStatus; mobile: string; joinedAt?: Date | null; createdAt?: Date; monthlyLimit?: number | null }[],
): SheetTab {
  const sorted = [...members].sort((a, b) => Number(b.role === 'owner') - Number(a.role === 'owner') || a.name.localeCompare(b.name));
  return {
    name: 'Members',
    headers: ['Name', 'Role', 'Joined', 'Mobile', 'Status', 'Monthly limit'],
    types: ['text', 'text', 'date', 'text', 'text', 'money'],
    rows: sorted.map((m) => {
      const joined = m.status === 'pending' ? null : (m.joinedAt ?? m.createdAt ?? null);
      return [m.name, ROLE_LABELS[m.role], joined ? todayIso(joined) : null, maskMobile(m.mobile), STATUS_LABELS[m.status], m.monthlyLimit ?? null];
    }),
  };
}

/** The caller's own account — their full mobile and email (it is theirs); never the PIN or any key. */
function myAccountTab(user: ExportFor['user'], passkeys: number, pushDevices: number): SheetTab {
  const joined = user.joinedAt ?? user.createdAt ?? null;
  return {
    name: 'My account',
    headers: ['Item', 'Value'],
    types: ['text', 'text'],
    rows: [
      ['Name', user.name],
      ['Mobile', user.mobile],
      ['Email', user.email ?? 'None'],
      ['Joined this group', joined ? dayLabel(joined) : ''],
      ['Agreed to the Terms on', user.consentAt ? dayLabel(user.consentAt) : user.mustAgree ? 'Not yet' : 'Before v17.3'],
      ['Face ID devices', String(passkeys)],
      ['Notification devices', String(pushDevices)],
    ],
  };
}

const KIND_LABELS: Record<NotificationKind, string> = {
  upcoming: 'Upcoming payment',
  regular: 'Regular payment',
  budget: 'Budget',
  limit: 'Monthly limit',
  recap: 'Month recap',
  join: 'Join request',
  owner: 'New owner',
  transfer: 'Transfer',
  expense: 'Expense in your name',
  card: 'Card',
  savings: 'Savings goals',
  auto: 'Automatic payment',
};

/** "21 Dec 2026, 9:00 am" in IST. */
const whenLabel = (d: Date) =>
  d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/** v17.9 (R84 AC9, design §44.1): the caller's Notifications list, newest first — before About (About stays last). */
function notificationsTab(rows: { kind: NotificationKind; title: string; body: string; at: Date; readAt: Date | null }[]): SheetTab {
  return {
    name: 'Notifications',
    headers: ['When', 'Kind', 'Title', 'Text', 'Read'],
    types: ['text', 'text', 'text', 'text', 'text'],
    rows: rows.map((n) => [whenLabel(n.at), KIND_LABELS[n.kind], n.title, n.body, n.readAt ? whenLabel(n.readAt) : 'Not read']),
  };
}

function exportAboutTab(group: { name: string }, appVersion: string): SheetTab {
  const made = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  return {
    name: 'About',
    headers: ['Item', 'Value'],
    types: ['text', 'text'],
    rows: [
      ['Group', group.name],
      ['Made on', `${made} IST`],
      ['App version', appVersion],
      ['Source', 'Expense Tracker — Export my data'],
    ],
  };
}
