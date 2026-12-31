import type { Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import { Expense } from '../models/expense.model';
import { RegularEntry } from '../models/regular-entry.model';
import { RegularItem, type IRegularItem } from '../models/regular-item.model';
import { Salary } from '../models/salary.model';
import { User } from '../models/user.model';
import { countedIn, excludedCategoryOf } from './counted';
import { MONTH_NAMES, addMonths, currentMonth, dayOfMonth, monthRange, toIsoDate, todayIso } from './date-utils';
import { groupSettingsOf } from './group-settings';
import { limitBook, limitsTotalIn } from './limits';
import { activeIn } from './members';
import { round2 } from './money';

/*
 * Monthly plan rules — design §12.3 (R17–R19).
 * Nothing calculated is stored: every number below is recomputed from salaries, regular entries, limits and
 * expenses on each request, so an edit to a past month can never leave a stale total behind.
 */

export { round2 } from './money'; // v13.4: one definition (services/money.ts); re-exported for older imports

/** '2026-11' → 'November 2026' (user-facing messages). */
export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

/** Whole months from `a` to `b`: monthsBetween('2026-11', '2027-02') → 3 (negative when b is earlier). */
export function monthsBetween(a: string, b: string): number {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return (by - ay) * 12 + (bm - am);
}

type DueFields = Pick<IRegularItem, 'startMonth' | 'endMonth' | 'every'>;

/** R18 AC2: due in `m` when inside start..end and a whole number of repeats after the start. */
export function isDue(item: DueFields, m: string): boolean {
  if (m < item.startMonth || (item.endMonth && m > item.endMonth)) return false;
  return monthsBetween(item.startMonth, m) % item.every === 0;
}

/** First month ≥ `from` the item is due, or null if it has ended — for the Regular items list ("Next: Feb 2027"). */
export function nextDueMonth(item: DueFields, from: string): string | null {
  if (item.endMonth && from > item.endMonth) return null;
  const start = from < item.startMonth ? item.startMonth : from;
  const offset = monthsBetween(item.startMonth, start) % item.every;
  const months = offset === 0 ? 0 : item.every - offset;
  const [y, m] = start.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + months, 1));
  const next = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return item.endMonth && next > item.endMonth ? null : next;
}

/** The group's plan start month, or null when the plan hasn't started (not migrated yet). */
export async function planStartOf(groupId: Types.ObjectId): Promise<string | null> {
  return (await groupSettingsOf(groupId))?.planStartMonth ?? null;
}

/** `YYYY-MM` strings compare correctly as plain strings ('2026-09' < '2026-11'). */
export const isPlanMonth = (start: string | null, month: string): boolean => start !== null && month >= start;

// ---------------------------------------------------------------------------------------------------------------
// Salaries (R17)

type NamedUser = { id: string; name: string };

export interface SalaryRow {
  user: NamedUser;
  /** null = not entered yet. */
  amount: number | null;
  updatedBy: NamedUser | null;
  updatedAt: string | null;
  /** true = has a salary this month but is no longer an active member (read-only, still counted). */
  former: boolean;
}

export interface SalarySection {
  month: string;
  /** false for months before the plan start (or plan not started) — nothing required, nothing counted. */
  started: boolean;
  planStartMonth: string | null;
  /** Active members (sorted by name) + anyone else who has a salary saved for this month. */
  salaries: SalaryRow[];
  /** Active members without a salary for this month (R17 AC4 banner, R19 AC1 "Waiting for salary"). */
  missing: NamedUser[];
  /** Every saved salary of the month — money that came in counts even if that person later left. */
  salaryTotal: number;
}

/**
 * The month a member joined their current group, India time (R17 AC6 v13.4, design §23.2) — salaries are expected
 * from then on. Accounts from before v13.4 have no `joinedAt` → the month the account was created.
 */
export function joinMonthOf(user: { joinedAt?: Date | null; createdAt?: Date; salaryFrom?: Date | null }): string {
  const monthOf = (when?: Date | null) => (when ? todayIso(when).slice(0, 7) : '0000-00');
  const [joined, from] = [monthOf(user.joinedAt ?? user.createdAt), monthOf(user.salaryFrom)]; // R89 AC10: enabled again
  return from > joined ? from : joined;
}

/**
 * Is `userId` expected to have a salary in `month`? Only an ACTIVE member of the group who had joined by then
 * (R17 AC6): former members and later joiners never block anyone (salary gate, salary-status).
 */
export async function isSalaryExpected(groupId: Types.ObjectId, userId: string, month: string): Promise<boolean> {
  const user = await User.findOne(
    { _id: userId, ...activeIn(groupId) },
    { joinedAt: 1, createdAt: 1, salaryFrom: 1 },
  ).lean<{ joinedAt?: Date | null; createdAt?: Date; salaryFrom?: Date | null }>();
  return !!user && joinMonthOf(user) <= month;
}

/** Salaries of a month — the salary part of `PlanMonth` (design §12.4). */
export async function salarySection(
  groupId: Types.ObjectId,
  month: string,
  planStartMonth?: string | null,
): Promise<SalarySection> {
  const [start, members, salaries] = await Promise.all([
    planStartMonth === undefined ? planStartOf(groupId) : planStartMonth,
    User.find({ ...activeIn(groupId) }, { name: 1, joinedAt: 1, createdAt: 1, salaryFrom: 1 }).sort({ name: 1 }).lean(),
    Salary.find({ groupId, month }).lean(),
  ]);

  // Names for editors and former members, who may no longer be in this group.
  const memberIds = new Set(members.map((m) => m._id.toString()));
  const otherIds = new Set<string>();
  for (const s of salaries) {
    otherIds.add(s.updatedBy.toString());
    if (!memberIds.has(s.userId.toString())) otherIds.add(s.userId.toString());
  }
  const others = await User.find({ _id: { $in: [...otherIds] } }, { name: 1 }).lean();
  const nameOf = new Map([...members, ...others].map((u) => [u._id.toString(), u.name]));
  const named = (id: string): NamedUser => ({ id, name: nameOf.get(id) ?? 'Former member' });
  const byUser = new Map(salaries.map((s) => [s.userId.toString(), s]));

  const toRow = (id: string, former: boolean): SalaryRow => {
    const s = byUser.get(id);
    return {
      user: named(id),
      amount: s ? s.amount : null,
      updatedBy: s ? named(s.updatedBy.toString()) : null,
      updatedAt: s ? ((s as { updatedAt?: Date }).updatedAt?.toISOString() ?? null) : null,
      former,
    };
  };
  // R17 AC6 v13.4: a member who joined after this month isn't listed (or missing) — unless they entered one anyway.
  const expected = members.filter((m) => joinMonthOf(m) <= month || byUser.has(m._id.toString()));
  const rows = expected.map((m) => toRow(m._id.toString(), false));
  for (const s of salaries) {
    const id = s.userId.toString();
    if (!memberIds.has(id)) rows.push(toRow(id, true));
  }

  return {
    month,
    started: isPlanMonth(start, month),
    planStartMonth: start,
    salaries: rows,
    missing: rows.filter((r) => !r.former && r.amount === null).map((r) => r.user),
    salaryTotal: round2(salaries.reduce((sum, s) => sum + s.amount, 0)),
  };
}

/**
 * R17 AC3: would an expense of this member in this month be refused for a missing salary? Only plan months, only
 * members expected to have one (R17 AC6: former members / later joiners don't). v14.2: Add several (R55) asks this
 * for every member + month of its rows and lists them all at once.
 */
export async function isSalaryMissing(groupId: Types.ObjectId, userId: string, month: string): Promise<boolean> {
  if (!isPlanMonth(await planStartOf(groupId), month)) return false;
  if (await Salary.exists({ groupId, month, userId })) return false;
  return isSalaryExpected(groupId, userId, month);
}

/**
 * Salary gate (R17 AC3, design §12.3): an expense for `userId` dated `date` needs that member's salary for that
 * month — only for plan months. 409 `SALARY_REQUIRED` tells the client which member + month to ask for.
 */
export async function assertSalaryEntered(groupId: Types.ObjectId, userId: string, date: Date): Promise<void> {
  const month = toIsoDate(date).slice(0, 7);
  if (!(await isSalaryMissing(groupId, userId, month))) return;

  const user = await User.findById(userId, { name: 1 }).lean();
  const name = user?.name ?? 'This member';
  throw new HttpError(409, `Enter ${name}'s salary for ${monthLabel(month)} first`, undefined, {
    code: 'SALARY_REQUIRED',
    month,
    userId,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Regular entries (R18)

export interface RegularEntryView {
  /** null for a preview of a future month (not saved yet). */
  id: string | null;
  itemId: string;
  month: string;
  name: string;
  amount: number;
  every: number;
  /** v18.5 (R92 AC6): `YYYY-MM-DD`; null = the item has no due day. */
  dueDate: string | null;
  paidAt: string | null;
  paidBy: NamedUser | null;
  /** v26.2 (R126 AC12): not paid, and the daily run will tick it on the due day. */
  auto: boolean;
  /** The daily run ticked it. */
  byItself: boolean;
}

type EntrySource = Pick<IRegularItem, 'name' | 'amount' | 'startMonth' | 'endMonth' | 'every' | 'entriesFrom'> & {
  _id: Types.ObjectId;
};

/** What `ensureEntriesRange` below would create for `from..to`; reads only. */
async function missingEntries(
  groupId: Types.ObjectId,
  start: string | null,
  from: string,
  to: string,
  items?: EntrySource[],
): Promise<{ item: EntrySource; month: string }[]> {
  if (start === null) return [];
  const lo = from < start ? start : from;
  const now = currentMonth();
  const hi = to > now ? now : to;
  if (lo > hi) return [];
  const [sources, saved] = await Promise.all([
    items ?? RegularItem.find({ groupId, deletedAt: null }).lean(),
    RegularEntry.find({ groupId, month: { $gte: lo, $lte: hi } }, { _id: 0, itemId: 1, month: 1 }).lean(),
  ]);
  const have = new Set(saved.map((e) => `${e.itemId.toString()} ${e.month}`));
  const missing = [];
  for (let month = lo; month <= hi; month = addMonths(month, 1)) {
    for (const item of sources) {
      if (!isDue(item, month) || (item.entriesFrom && month < item.entriesFrom) || have.has(`${item._id.toString()} ${month}`)) continue;
      missing.push({ item, month });
    }
  }
  return missing;
}

/**
 * The regular payments of `month` with the day they are due (the last day in a shorter month; null = no day), whether or not someone has
 * opened the plan yet (v18.6, R93 AC2; v19.7, R105 AC7).
 */
export async function regularDueDays(groupId: Types.ObjectId, month: string, start: string | null): Promise<{ day: number | null; paid: boolean }[]> {
  const [saved, missing, items] = await Promise.all([
    RegularEntry.find({ groupId, month }, { itemId: 1, paidAt: 1 }).lean(),
    missingEntries(groupId, start, month, month),
    RegularItem.find({ groupId }, { dueDay: 1 }).lean(),
  ]);
  const dayOf = new Map(items.map((i) => [i._id.toString(), i.dueDay ? dayOfMonth(month, i.dueDay).getUTCDate() : null]));
  const row = (id: Types.ObjectId, paid: boolean) => ({ day: dayOf.get(id.toString()) ?? null, paid });
  return [...saved.map((e) => row(e.itemId, !!e.paidAt)), ...missing.map((m) => row(m.item._id, false))];
}

/**
 * Creates the missing entries of every plan month `from..to` (capped at the current month — future months are
 * previews) from the templates, in ONE bulkWrite (design §12.3; v13.3: one round-trip instead of two per month,
 * ARCH-PLAN-001). Upserts with $setOnInsert: existing entries are never changed, and the unique
 * { groupId, itemId, month } index makes parallel calls safe. Never before an item's `entriesFrom` (R18 AC5 v13.3).
 * v18.3 (R90 AC4): what exists is read first, so a read with nothing missing writes nothing.
 * `items` = only these templates (used to keep an item's past before it is edited); default = all live ones.
 */
export async function ensureEntriesRange(
  groupId: Types.ObjectId,
  start: string | null,
  from: string,
  to: string,
  items?: EntrySource[],
): Promise<void> {
  const ops = (await missingEntries(groupId, start, from, to, items)).map(({ item, month }) => ({
    updateOne: {
      filter: { groupId, itemId: item._id, month },
      update: { $setOnInsert: { name: item.name, amount: item.amount, paidAt: null, paidBy: null } },
      upsert: true,
    },
  }));
  if (!ops.length) return;
  try {
    await RegularEntry.bulkWrite(ops, { ordered: false });
  } catch (err) {
    // A parallel request inserted the same entry first → duplicate key; the entry exists, which is all we need.
    if ((err as { code?: unknown }).code !== 11000 && !String(err).includes('E11000')) throw err;
  }
}

/** The missing entries of one plan month (see ensureEntriesRange). */
export async function ensureEntries(groupId: Types.ObjectId, month: string, start: string | null): Promise<void> {
  if (!isPlanMonth(start, month)) return;
  await ensureEntriesRange(groupId, start, month, month);
}

/** The regular entries of a month (sorted by name): saved entries, or template previews for future months. */
export async function regularSection(
  groupId: Types.ObjectId,
  month: string,
  start: string | null,
): Promise<RegularEntryView[]> {
  if (!isPlanMonth(start, month)) return [];
  const items = await RegularItem.find({ groupId }).lean(); // incl. deleted: past entries may point to them
  const itemOf = new Map(items.map((i) => [i._id.toString(), i]));

  if (month > currentMonth()) {
    return items
      .filter((i) => i.deletedAt === null && isDue(i, month))
      .map((i) => ({
        id: null,
        itemId: i._id.toString(),
        month,
        name: i.name,
        amount: i.amount,
        every: i.every,
        dueDate: dueDateOf(i, month),
        paidAt: null,
        paidBy: null,
        auto: !!i.auto,
        byItself: false,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  await ensureEntries(groupId, month, start);
  const entries = await RegularEntry.find({ groupId, month }).sort({ name: 1 }).lean();
  const payerIds = entries.flatMap((e) => (e.paidBy ? [e.paidBy] : []));
  const payers = await User.find({ _id: { $in: payerIds } }, { name: 1 }).lean();
  const payerName = new Map(payers.map((u) => [u._id.toString(), u.name]));

  return entries.map((e) => toEntryView(e, itemOf.get(e.itemId.toString()), payerName));
}

/** When an item is due in a month, or null without a due day. */
const dueDateOf = (item: Pick<IRegularItem, 'dueDay'> | null | undefined, month: string): string | null =>
  item?.dueDay ? toIsoDate(dayOfMonth(month, item.dueDay)) : null;

export function toEntryView(
  e: { _id: Types.ObjectId; itemId: Types.ObjectId; month: string; name: string; amount: number; paidAt: Date | null; paidBy: Types.ObjectId | null; autoAt?: Date | null },
  item: Pick<IRegularItem, 'every' | 'dueDay' | 'auto' | 'autoFrom'> | null | undefined,
  payerName: Map<string, string>,
): RegularEntryView {
  const by = e.paidBy?.toString();
  const dueDate = dueDateOf(item, e.month);
  return {
    id: e._id.toString(),
    itemId: e.itemId.toString(),
    month: e.month,
    name: e.name,
    amount: e.amount,
    every: item?.every ?? 1,
    dueDate,
    paidAt: e.paidAt ? e.paidAt.toISOString() : null,
    paidBy: by ? { id: by, name: payerName.get(by) ?? 'Former member' } : null,
    auto: !!item?.auto && !e.paidAt && !e.autoAt && !!dueDate && (!item.autoFrom || dueDate >= toIsoDate(item.autoFrom)),
    byItself: !!e.paidAt && !by && e.autoAt?.getTime() === e.paidAt.getTime(),
  };
}

/**
 * Template edited or deleted (R18 AC5): only the CURRENT month's unpaid entry follows it — updated when the item
 * is still due, removed when it isn't (or the item was deleted). Past and paid entries are never touched; future
 * months follow the template automatically (they are previews).
 * v13.3 (R18 AC3, FLOW-PLAN-001): the name always follows; the amount only when the template amount changed AND
 * the entry still had the old template amount — a one-off amount for this month is never wiped by an edit.
 */
export async function syncCurrentEntry(item: { _id: Types.ObjectId; groupId: Types.ObjectId } & DueFields & {
  name: string;
  amount: number;
  deletedAt: Date | null;
}, previousAmount?: number): Promise<void> {
  const month = currentMonth();
  const filter = { groupId: item.groupId, itemId: item._id, month, paidAt: null };
  if (item.deletedAt || !isDue(item, month)) {
    await RegularEntry.deleteOne(filter);
  } else {
    await RegularEntry.updateOne(filter, { $set: { name: item.name } });
    if (previousAmount !== undefined && previousAmount !== item.amount) {
      await RegularEntry.updateOne({ ...filter, amount: previousAmount }, { $set: { amount: item.amount } });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Month plan (R19 AC1–AC3)

export interface PlanMonth extends SalarySection {
  /** true when the month is over (it then counts in the overall savings, R19 AC4). */
  finished: boolean;
  regular: RegularEntryView[];
  regularTotal: number;
  /** Σ active members' monthly limits (R15; no limit = 0). Current limits — R15 keeps no history. */
  limitsTotal: number;
  /** Salary total − (regular + limits) — R19 AC1. */
  planned: number;
  /** All the group's expenses in the month. */
  spent: number;
  /** Salary total − regular − spent — R19 AC2 (so far, for the current month). */
  actual: number;
}

/** Σ of the group's (not deleted, counted) expenses per month, for a list of months — one aggregation. */
export async function spentByMonth(groupId: Types.ObjectId, from: string, to: string): Promise<Map<string, number>> {
  // R42 AC4: someone else's money doesn't lower our savings — Plan, Savings and the recap all come through here.
  const excluded = await excludedCategoryOf(groupId);
  const rows = await Expense.aggregate<{ _id: string; spent: number }>([
    {
      $match: countedIn(groupId, monthRange(from).start, monthRange(to).end, excluded),
    },
    { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$date' } }, spent: { $sum: '$amount' } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.spent]));
}

/** Σ of the limits members had in `month` (v19.6, R104 AC2). */
export async function limitsTotalOf(groupId: Types.ObjectId, month: string): Promise<number> {
  const [book, users] = await Promise.all([limitBook(groupId), User.find({ ...activeIn(groupId) }, { _id: 1 }).lean()]);
  return limitsTotalIn(book, users.map((u) => u._id.toString()), month);
}

/** Everything the Plan page's Month tab needs for one month (`PlanMonth`, design §12.4). */
export async function monthPlan(groupId: Types.ObjectId, month: string): Promise<PlanMonth> {
  const start = await planStartOf(groupId);
  const [salaries, regular, limitsTotal, spentMap] = await Promise.all([
    salarySection(groupId, month, start),
    regularSection(groupId, month, start),
    limitsTotalOf(groupId, month),
    spentByMonth(groupId, month, month),
  ]);
  const regularTotal = round2(regular.reduce((sum, e) => sum + e.amount, 0));
  const spent = round2(spentMap.get(month) ?? 0);
  return {
    ...salaries,
    finished: month < currentMonth(),
    regular,
    regularTotal,
    limitsTotal,
    planned: round2(salaries.salaryTotal - (regularTotal + limitsTotal)),
    spent,
    actual: round2(salaries.salaryTotal - regularTotal - spent),
  };
}
