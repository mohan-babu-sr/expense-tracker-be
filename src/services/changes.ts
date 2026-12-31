import type { Request } from 'express';
import { Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { Change, type ChangeAction, type ChangeLine, type IChange, type LineKey, type LineValue } from '../models/change.model';
import { Category } from '../models/category.model';
import { PAYMENT_METHOD_LABELS, fullPrice, type IExpense } from '../models/expense.model';
import { User } from '../models/user.model';
import { alert } from './alerts';
import { MONTH_NAMES, currentMonth, toIsoDate } from './date-utils';
import { labelNames } from './labels';
import { FORMER_MEMBER } from './transfers';

/*
 * The group's Changes list (v19.6, R104, design §63.2): who changed or deleted what. Writing it never fails the save it is about;
 * reading it makes the words, so the page and the export say the same.
 */

type NewChange = Omit<IChange, 'groupId' | 'byId' | 'at' | 'lines'> & {
  lines?: ChangeLine[];
  /** Something added: its own id. Saving again (R103) then lists it once. */
  id?: Types.ObjectId;
};

const DUPLICATE_KEY = 11000;

/** After the record is saved, before the answer. */
export const logChange = (req: Request, change: NewChange): Promise<void> => save({ groupId: groupIdOf(req), byId: req.user!._id }, change);

/** Done by the daily run: "Automatic" (v26.2, R126 AC13). */
export const logAutomatic = (groupId: Types.ObjectId, change: NewChange): Promise<void> => save({ groupId }, change);

async function save(by: Pick<IChange, 'groupId' | 'byId'>, { id, lines = [], ...change }: NewChange): Promise<void> {
  if (change.action === 'changed' && !lines.length && !change.items?.length) return; // saved without changing anything (AC9)
  try {
    await Change.create({ ...change, lines, ...(id && { _id: id }), ...by, at: new Date() });
  } catch (err) {
    if ((err as { code?: unknown }).code !== DUPLICATE_KEY) await alert('A change could not be listed', err, 'changes');
  }
}

export type Facts = Partial<Record<LineKey, LineValue | undefined>>;

/** What an added or deleted record says; empty parts are left out. */
export const factsOf = (facts: Facts): ChangeLine[] =>
  Object.entries(facts).flatMap(([key, now]) => (now === undefined || now === null || now === '' ? [] : [{ key: key as LineKey, now }]));

/** The parts that differ. */
export const changesOf = (was: Facts, now: Facts): ChangeLine[] =>
  (Object.keys(now) as LineKey[]).flatMap((key) => ((was[key] ?? null) === (now[key] ?? null) ? [] : [{ key, was: was[key] ?? null, now: now[key] ?? null }]));

/** What changed, then the rest of the record (so a row says which one it was). */
export const withFacts = (changes: ChangeLine[], now: Facts): ChangeLine[] => [...changes, ...factsOf(now).filter((f) => !changes.some((c) => c.key === f.key))];

/** "3 days before" / "Off". */
export const remindText = (days: number | undefined) => (days ? `${days} ${days === 1 ? 'day' : 'days'} before` : 'Off');

type ExpenseLike = Pick<IExpense, 'amount' | 'date' | 'categoryId' | 'userId' | 'merchant' | 'note' | 'paymentMethod' | 'labelIds' | 'refund'>;

/** Names of the categories these expenses have. */
export async function categoryNames(ids: Iterable<unknown>): Promise<(id: unknown) => string> {
  const wanted = [...new Set([...ids].map(String))];
  const names = new Map((await Category.find({ _id: { $in: wanted } }, { name: 1 }).lean()).map((c) => [c._id.toString(), c.name]));
  return (id) => names.get(String(id)) ?? 'Other';
}

export const expenseFacts = (e: ExpenseLike, nameOf: (id: unknown) => string): Facts => ({
  // v26.0 (R123): the full price, so a refund is its own line. The card is never named here (R122 AC23).
  amount: fullPrice(e),
  refund: e.refund?.amount,
  shop: e.merchant,
  date: toIsoDate(e.date),
  category: nameOf(e.categoryId),
  paidBy: String(e.userId),
  payment: e.paymentMethod ? PAYMENT_METHOD_LABELS[e.paymentMethod] : undefined,
  note: e.note,
});

/** Expenses changed, deleted, restored, or added in someone else's name: one row, one or many. */
export async function logExpenses(req: Request, action: ChangeAction, docs: (ExpenseLike & { _id: Types.ObjectId })[], lines: ChangeLine[] = [], aboutId?: Types.ObjectId): Promise<void> {
  if (!docs.length) return;
  const nameOf = await categoryNames(docs.map((d) => d.categoryId));
  const base = { area: 'expenses', thing: 'expense', action, aboutId } as const;
  const id = action === 'added' ? docs[0]!._id : undefined;
  if (docs.length === 1) {
    await logChange(req, { ...base, id, lines: withFacts(lines, { ...expenseFacts(docs[0]!, nameOf), labels: (await labelNames(docs))(docs[0]!) }) });
    return;
  }
  const items = docs.map((d) => ({ name: d.merchant || nameOf(d.categoryId), date: toIsoDate(d.date), amount: d.amount }));
  await logChange(req, { ...base, id, lines, items });
}

// ---------- reading ----------

/** One row as the page shows it. */
export interface ChangeView {
  id: string;
  at: Date;
  area: IChange['area'];
  action: ChangeAction;
  /** "Asha" / "You". */
  who: string;
  /** "deleted a withdrawal". */
  what: string;
  /** The value before and after, when there is one to show. */
  before: string | null;
  after: string | null;
  /** "School fees", "only December". */
  more: string;
  details: { label: string; value: string }[];
}

const PEOPLE: readonly LineKey[] = ['paidBy', 'from', 'to', 'addedBy'];
const MONEY: readonly LineKey[] = ['amount', 'refund', 'target', 'saved'];
const LABELS: Record<LineKey, string> = {
  amount: 'Amount', refund: 'Refund', date: 'Date', dueDate: 'Due date', paidBy: 'Paid by', from: 'From', to: 'To', addedBy: 'Added by',
  shop: 'Shop', category: 'Category', payment: 'Payment method', note: 'Note', reason: 'For', source: 'From', name: 'Name',
  target: 'Target', saved: 'In this goal', goal: 'From goal', auto: 'Automatic', targetMonth: 'Target month', every: 'Repeats', starts: 'Starts', ends: 'Ends', dueDay: 'Due day', remind: 'Reminder',
  repeat: 'Repeats', outcome: 'Expense', month: 'Month', labels: 'Labels', firstDay: 'First day', lastDay: 'Last day',
};

const inr = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const dayText = (iso: string) => `${Number(iso.slice(8, 10))} ${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]!.slice(0, 3)} ${iso.slice(0, 4)}`;
/** In a row: "25 Dec" this year. The details have the whole date. */
const shortDay = (iso: string) => (iso.slice(0, 4) === currentMonth().slice(0, 4) ? dayText(iso).slice(0, -5) : dayText(iso));
/** "December" this year, else "December 2025". */
const monthText = (month: string) => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]}${month.slice(0, 4) === currentMonth().slice(0, 4) ? '' : ` ${month.slice(0, 4)}`}`;

function valueText(key: LineKey, value: LineValue, nameOf: (id: string) => string): string {
  if (value === null || value === '') return 'None';
  if (PEOPLE.includes(key)) return nameOf(String(value));
  if (MONEY.includes(key)) return inr(Number(value));
  if (key === 'date' || key === 'dueDate' || key === 'firstDay' || key === 'lastDay') return dayText(String(value));
  if (key === 'month' || key === 'targetMonth' || key === 'starts' || key === 'ends') return monthText(String(value));
  return String(value);
}

const ACTION_WORDS: Record<ChangeAction, string> = {
  set: 'set', added: 'added', changed: 'changed', removed: 'removed', deleted: 'deleted', restored: 'restored',
  paid: 'marked', unpaid: 'marked', done: 'marked', reopened: 'opened', finished: 'finished',
};

/** "changed Asha's limit", "marked Internet as paid", "deleted 12 expenses". */
function whatText(c: IChange, me: string, nameOf: (id: string) => string): string {
  const verb = ACTION_WORDS[c.action];
  const about = c.aboutId?.toString();
  const by = c.byId?.toString();
  const whose = !about ? 'the' : about === me ? 'your' : about === by ? 'their' : `${nameOf(about)}’s`;
  switch (c.thing) {
    case 'limit':
      return `${verb} ${whose} limit`;
    case 'budget':
      return `${verb} the ${c.name} budget`;
    case 'salary':
      return `${verb} ${whose} ${monthText(c.month!)} salary`;
    case 'transfer':
      return `${verb} a transfer`;
    case 'withdrawal':
      return `${verb} a withdrawal`;
    case 'income':
      return `${verb} extra income`;
    case 'goal':
      return `${verb} ${c.action === 'added' ? 'a' : 'the'} savings goal${c.action === 'reopened' ? ' again' : ''}`;
    case 'regular':
      return `${verb} the regular payment ${c.name}`;
    case 'regularMonth':
      return c.action === 'changed' ? `changed ${c.name} for ${monthText(c.month!)}` : `marked ${c.name} as ${c.action === 'paid' ? 'paid' : 'not paid'}`;
    case 'upcoming':
      if (c.action === 'done') return `marked ${c.name} as done`;
      return c.action === 'reopened' ? `opened ${c.name} again` : `${verb} the upcoming payment ${c.name}`;
    case 'trip':
      return `${verb} the trip ${c.name}`;
    default: {
      const n = c.items?.length ?? 1;
      if (n === 1 && c.action === 'changed' && about && about !== by) return `changed ${whose} expense`; // R114 AC16: only its labels
      const words = `${verb} ${n === 1 ? 'an expense' : `${n} expenses`}`;
      return c.action === 'added' && about ? `${words} for ${about === me ? 'you' : nameOf(about)}` : words;
    }
  }
}

/** The part that tells two rows of the same kind apart. */
const MORE_KEYS: Partial<Record<IChange['thing'], LineKey[]>> = {
  withdrawal: ['reason', 'goal'], income: ['source'], goal: ['name'], expense: ['shop', 'date'], upcoming: ['outcome'],
};

function toView(c: IChange & { _id: Types.ObjectId }, me: string, names: Map<string, string>): ChangeView {
  const nameOf = (id: string) => (id === me ? 'You' : (names.get(id) ?? FORMER_MEMBER));
  const text = (line: ChangeLine, side: 'was' | 'now') => valueText(line.key, line[side] ?? null, nameOf);
  const changed = c.lines.filter((l) => l.was !== undefined);
  const main = changed.find((l) => MONEY.includes(l.key)) ?? changed[0];
  const amount = c.lines.find((l) => MONEY.includes(l.key) && l.was === undefined);
  const gone = c.action === 'deleted' || c.action === 'removed';
  const total = c.items && inr(c.items.reduce((sum, i) => sum + Math.round(i.amount * 100), 0) / 100);

  let before = main && main.was !== null ? text(main, 'was') : null;
  let after = main && main.now !== null ? text(main, 'now') : null;
  if (!main && amount && c.action !== 'changed') [before, after] = gone ? [text(amount, 'now'), null] : [null, text(amount, 'now')];
  if (total && c.action !== 'changed') [before, after] = gone ? [total, null] : [null, total];

  const scope = !c.months ? null : c.months === 'only' ? `only ${monthText(c.month!)}` : `from ${monthText(c.month!)} on`;
  const lineOf = (key: LineKey) => c.lines.find((l) => l.key === key);
  const more = [scope];
  if (main && !MONEY.includes(main.key)) more.push(LABELS[main.key]);
  if (c.thing === 'salary') more.push('amount not shown');
  if (c.thing === 'transfer') more.push(`${text(lineOf('from')!, 'now')} to ${text(lineOf('to')!, 'now')}`);
  if (c.thing === 'regular' && lineOf('every') && lineOf('every')!.was === undefined) more.push(text(lineOf('every')!, 'now').toLowerCase());
  if (c.items && c.action === 'changed') more.push(...c.lines.map((l) => `${LABELS[l.key]}: ${text(l, 'now')}`));
  else for (const key of MORE_KEYS[c.thing] ?? []) {
    const line = lineOf(key);
    if (line && line !== main && line.now !== null) more.push(key === 'date' ? shortDay(String(line.now)) : text(line, 'now'));
  }

  // One changed part: "Was" and "Now". Several: one row each. Then what else the record says.
  const details: ChangeView['details'] = [];
  if (changed.length === 1) {
    if (LABELS[changed[0]!.key] !== 'Amount') details.push({ label: 'Changed', value: LABELS[changed[0]!.key] });
    details.push({ label: 'Was', value: text(changed[0]!, 'was') }, { label: 'Now', value: text(changed[0]!, 'now') });
  } else for (const l of changed) details.push({ label: LABELS[l.key], value: `${text(l, 'was')} → ${text(l, 'now')}` });
  if (scope) details.push({ label: 'Months', value: scope[0]!.toUpperCase() + scope.slice(1) });
  if (c.thing === 'salary') details.push({ label: 'Amount', value: 'Not shown here. See it in Plan with your PIN' });
  for (const l of c.lines) if (l.was === undefined) details.push({ label: LABELS[l.key], value: text(l, 'now') });
  for (const i of c.items ?? []) details.push({ label: `${i.name}, ${dayText(i.date)}`, value: inr(i.amount) });

  return {
    id: c._id.toString(),
    at: c.at,
    area: c.area,
    action: c.action,
    who: c.byId ? nameOf(c.byId.toString()) : 'Automatic',
    what: whatText(c, me, nameOf),
    before,
    after,
    more: more.filter(Boolean).join(' · '),
    details,
  };
}

/** The rows in words, for `me` (the export passes no one: every name is written out). */
export async function toViews(rows: (IChange & { _id: Types.ObjectId })[], me = ''): Promise<ChangeView[]> {
  const ids = new Set<string>();
  for (const c of rows) {
    if (c.byId) ids.add(c.byId.toString());
    if (c.aboutId) ids.add(c.aboutId.toString());
    for (const l of c.lines) if (PEOPLE.includes(l.key)) for (const v of [l.was, l.now]) if (v) ids.add(String(v));
  }
  const names = new Map((await User.find({ _id: { $in: [...ids] } }, { name: 1 }).lean()).map((u) => [u._id.toString(), u.name]));
  return rows.map((c) => toView(c, me, names));
}
