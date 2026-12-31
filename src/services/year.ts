import { Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { Expense } from '../models/expense.model';
import { Label } from '../models/label.model';
import { User } from '../models/user.model';
import { countedIn, countedOnly, excludedCategoryOf, notCountedOnly } from './counted';
import { addDays, addMonths, currentMonth, dayOfMonth, monthRange, todayIso, toIsoDate } from './date-utils';
import type { SheetTab } from './family-sheet';
import { round2 } from './money';
import { planStartOf } from './plan';
import { getSavings } from './savings';
import { FORMER_MEMBER } from './transfers';

/*
 * The Year page — v25.0, R121, design §80.1–§80.2. Everything is worked out per request.
 * A month is compared with the same month last year only when that one is later than the group's first month with expenses
 * (the first is mostly not complete); the running month is compared with the same days.
 */

/** The same months on both sides: what they cost now and a year before. `partial`: some months of the year have nothing to compare with. */
export interface Compared {
  now: number;
  before: number;
  partial: boolean;
}

export interface YearCategory {
  /** null = the category is gone. */
  category: Record<string, unknown> | null;
  amount: number;
  /** Over the months that can be compared; null when none can. */
  compared: { now: number; before: number } | null;
  months: number[];
}

export interface YearDetails {
  year: string;
  /** Today in the running year, else null. */
  toDay: string | null;
  months: { month: string; amount: number; before: number | null }[];
  total: number;
  compared: Compared | null;
  categories: YearCategory[];
  members: { id: string; name: string; amount: number; months: number[] }[];
  biggest: { what: string; date: string; amount: number } | null;
  trips: { names: string[]; amount: number } | null;
  notCounted: number;
  /** The group's first month with expenses. */
  first: string | null;
  earlier: boolean;
  /** The plan's first month: from here on there can be savings. No amount, so it needs no unlock. */
  planFrom: string | null;
}

const monthsOf = (year: string) => Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);

/** 400 for a year that has not begun. */
function assertStarted(year: string): void {
  if (year > currentMonth().slice(0, 4)) throw new HttpError(400, 'That year has not started yet');
}

async function firstMonthOf(groupId: Types.ObjectId, excluded: Types.ObjectId | null): Promise<string | null> {
  const first = await Expense.findOne({ groupId, deletedAt: null, ...countedOnly(excluded) }, 'date').sort({ date: 1 }).lean();
  return first ? toIsoDate(first.date).slice(0, 7) : null;
}

const add = <K>(map: Map<K, number>, key: K, amount: number) => map.set(key, (map.get(key) ?? 0) + amount);

export async function yearDetails(groupId: Types.ObjectId, year: string): Promise<YearDetails> {
  assertStarted(year);
  const today = todayIso();
  const running = year === today.slice(0, 4);
  const now = today.slice(0, 7);
  const months = monthsOf(year);
  const start = monthRange(months[0]).start;
  const end = monthRange(months[11]).end;
  const lastYear = monthRange(addMonths(months[0], -12)).start;
  // The running month last year ends on the same day; 29 February → 28 February.
  const lastYearEnd = running ? addDays(dayOfMonth(addMonths(now, -12), Number(today.slice(8, 10))), 1) : start;

  const excluded = await excludedCategoryOf(groupId);
  const inYear = countedIn(groupId, start, end, excluded);
  const [first, planFrom, rows, [biggest], tripLabels, [notCounted]] = await Promise.all([
    firstMonthOf(groupId, excluded),
    planStartOf(groupId),
    Expense.aggregate<{ _id: { month: string; category: Types.ObjectId; user: Types.ObjectId }; amount: number }>([
      { $match: countedIn(groupId, lastYear, end, excluded) },
      { $match: { $or: [{ date: { $lt: lastYearEnd } }, { date: { $gte: start } }] } },
      {
        $group: {
          _id: { month: { $dateToString: { format: '%Y-%m', date: '$date' } }, category: '$categoryId', user: '$userId' },
          amount: { $sum: '$amount' },
        },
      },
    ]),
    Expense.find(inYear, 'amount date merchant categoryId').sort({ amount: -1, date: -1, _id: -1 }).limit(1).lean(),
    Label.find({ groupId, deletedAt: null, trip: { $exists: true } }, 'name').lean(),
    Expense.aggregate<{ amount: number }>([
      { $match: { groupId, deletedAt: null, date: { $gte: start, $lt: end }, ...notCountedOnly(excluded) } },
      { $group: { _id: null, amount: { $sum: '$amount' } } },
    ]),
  ]);

  /** The same month last year, when it can be compared. */
  const twin = (month: string) => {
    const before = addMonths(month, -12);
    return first && before > first && (!running || month <= now) ? before : null;
  };
  const shown = months.filter((m) => first && m >= first && m <= now);
  const comparable = shown.filter(twin);
  const twins = new Set(comparable.map((m) => addMonths(m, -12)));
  const comparableSet = new Set(comparable);

  const perMonth = new Map<string, number>();
  const categories = new Map<string, { amount: number; now: number; before: number; months: number[] }>();
  const members = new Map<string, { amount: number; months: number[] }>();
  for (const { _id, amount } of rows) {
    const { month } = _id;
    add(perMonth, month, amount);
    const id = String(_id.category);
    const c = categories.get(id) ?? { amount: 0, now: 0, before: 0, months: Array<number>(12).fill(0) };
    categories.set(id, c);
    if (month < months[0]) {
      if (twins.has(month)) c.before += amount;
      continue;
    }
    const index = Number(month.slice(5)) - 1;
    c.amount += amount;
    c.months[index] += amount;
    if (comparableSet.has(month)) c.now += amount;
    const user = String(_id.user);
    const m = members.get(user) ?? { amount: 0, months: Array<number>(12).fill(0) };
    members.set(user, m);
    m.amount += amount;
    m.months[index] += amount;
  }

  const [categoryDocs, users, trips] = await Promise.all([
    Category.find({ _id: { $in: [...categories.keys()] } }),
    User.find({ _id: { $in: [...members.keys()] } }, 'name').lean(),
    tripsOf(inYear, tripLabels),
  ]);
  const categoryOf = new Map(categoryDocs.map((c) => [c.id as string, c.toJSON() as unknown as Record<string, unknown>]));
  const nameOf = new Map(users.map((u) => [String(u._id), u.name]));
  const sum = (list: string[]) => list.reduce((s, m) => s + (perMonth.get(m) ?? 0), 0);

  return {
    year,
    toDay: running ? today : null,
    months: months.map((month) => {
      const before = twin(month);
      return { month, amount: round2(perMonth.get(month) ?? 0), before: before ? round2(perMonth.get(before) ?? 0) : null };
    }),
    total: round2(sum(months)),
    compared: comparable.length
      ? { now: round2(sum(comparable)), before: round2(sum([...twins])), partial: comparable.length < shown.length }
      : null,
    categories: [...categories]
      .map(([id, c]) => ({
        category: categoryOf.get(id) ?? null,
        amount: round2(c.amount),
        compared: comparable.length ? { now: round2(c.now), before: round2(c.before) } : null,
        months: c.months.map(round2),
      }))
      .filter((c) => c.amount || c.compared?.before)
      .sort((a, b) => b.amount - a.amount),
    members: [...members]
      .map(([id, m]) => ({ id, name: nameOf.get(id) ?? FORMER_MEMBER, amount: round2(m.amount), months: m.months.map(round2) }))
      .sort((a, b) => b.amount - a.amount),
    biggest: biggest
      ? {
          what: biggest.merchant || String(categoryOf.get(String(biggest.categoryId))?.name ?? 'Uncategorised'),
          date: toIsoDate(biggest.date),
          amount: round2(biggest.amount),
        }
      : null,
    trips,
    notCounted: round2(notCounted?.amount ?? 0),
    first,
    earlier: !!first && first < months[0],
    planFrom,
  };
}

/** Trips with expenses in the year, the dearest first. An expense with two trips counts once in the total. */
async function tripsOf(inYear: ReturnType<typeof countedIn>, labels: { _id: Types.ObjectId; name: string }[]): Promise<YearDetails['trips']> {
  if (!labels.length) return null;
  const ids = labels.map((l) => l._id);
  const rows = await Expense.find({ ...inYear, labelIds: { $in: ids } }, 'amount labelIds').lean();
  if (!rows.length) return null;
  const spent = new Map<string, number>();
  for (const e of rows) for (const id of e.labelIds ?? []) add(spent, String(id), e.amount);
  return {
    names: labels
      .filter((l) => spent.has(String(l._id)))
      .sort((a, b) => spent.get(String(b._id))! - spent.get(String(a._id))!)
      .map((l) => l.name),
    amount: round2(rows.reduce((s, e) => s + e.amount, 0)),
  };
}

export interface YearSavings {
  /** Finished plan months only; `actual` as on Plan › Savings. */
  months: { month: string; actual: number; before: number | null }[];
  total: number;
  compared: Compared | null;
}

/** Asked for only after Face ID or the PIN (R121 AC8), so it is not part of the details. */
export async function yearSavings(groupId: Types.ObjectId, year: string): Promise<YearSavings> {
  assertStarted(year);
  const [savings, first] = await Promise.all([getSavings(groupId), excludedCategoryOf(groupId).then((x) => firstMonthOf(groupId, x))]);
  const actual = new Map(savings.months.filter((m) => m.finished).map((m) => [m.month, m.actual]));
  const months = monthsOf(year)
    .filter((m) => actual.has(m))
    .map((month) => {
      const twin = addMonths(month, -12);
      return { month, actual: actual.get(month)!, before: first && twin > first ? (actual.get(twin) ?? null) : null };
    });
  const both = months.filter((m) => m.before !== null);
  const sum = (list: number[]) => round2(list.reduce((s, n) => s + n, 0));
  return {
    months,
    total: sum(months.map((m) => m.actual)),
    compared: both.length
      ? { now: sum(both.map((m) => m.actual)), before: sum(both.map((m) => m.before!)), partial: both.length < months.length }
      : null,
  };
}

/** The Excel file of a year (R121 AC10): nothing from the plan, so no salaries and no savings. */
export function yearTabs(d: YearDetails): SheetTab[] {
  const last = String(Number(d.year) - 1);
  const months = d.months.filter((m) => !d.toDay || m.month <= d.toDay.slice(0, 7));
  const names = months.map((m) => shortMonth.format(monthRange(m.month).start));
  const money = months.map(() => 'money' as const);
  const total = (rows: { amount: number; months: number[] }[]) => [
    'Total',
    round2(rows.reduce((s, r) => s + r.amount, 0)),
    ...months.map((_, i) => round2(rows.reduce((s, r) => s + r.months[i], 0))),
  ];
  const row = (name: string, r: { amount: number; months: number[] }) => [name, r.amount, ...months.map((_, i) => r.months[i])];
  const categories = d.categories.filter((c) => c.amount);
  return [
    {
      name: 'Months',
      headers: ['Month', `Spent in ${d.year}`, ...(d.compared ? [d.toDay ? `${last}, same days` : `Spent in ${last}`] : [])],
      types: ['month', 'money', ...(d.compared ? ['money' as const] : [])],
      rows: [
        ...months.map((m) => [m.month, m.amount, ...(d.compared ? [m.before] : [])]),
        ['Total', d.total, ...(d.compared ? [d.compared.before] : [])],
      ],
    },
    {
      name: 'Categories',
      headers: ['Category', `Spent in ${d.year}`, ...names],
      types: ['text', 'money', ...money],
      rows: [...categories.map((c) => row(String(c.category?.name ?? 'Uncategorised'), c)), total(categories)],
    },
    {
      name: 'People',
      headers: ['Paid by', `Spent in ${d.year}`, ...names],
      types: ['text', 'money', ...money],
      rows: [...d.members.map((m) => row(m.name, m)), total(d.members)],
    },
  ];
}
const shortMonth = new Intl.DateTimeFormat('en-IN', { month: 'short', timeZone: 'UTC' });
