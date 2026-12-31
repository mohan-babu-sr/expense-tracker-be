import { Types, type HydratedDocument } from 'mongoose';
import { Card } from '../models/card.model';
import { Expense, fullPrice } from '../models/expense.model';
import { RegularEntry } from '../models/regular-entry.model';
import { RegularItem } from '../models/regular-item.model';
import { Upcoming, type IUpcoming } from '../models/upcoming.model';
import { User } from '../models/user.model';
import { alert } from './alerts';
import { mapLimit } from './batch';
import { checkBudgetAlerts } from './budget-alerts';
import { factsOf, logAutomatic } from './changes';
import { openIn } from './coming-up';
import { excludedCategoryOf } from './counted';
import { MONTH_NAMES, addDays, addMonths, dayOfMonth, parseIsoDate, toIsoDate } from './date-utils';
import { rupees } from './due-reminders';
import { activeIn } from './members';
import { round2 } from './money';
import { ensureEntries, isDue, isPlanMonth, isSalaryMissing, planStartOf } from './plan';
import { claim, sendToUser, unclaim, type PushMessage } from './push';
import { entryToTick, regularMatcher, sameBill } from './regular-match';
import { OUTCOME_LABELS, finishLeftovers, markDone, shopAndNote } from './upcoming-done';

/*
 * Automatic payments (v26.2, R126, design §83.2): the first step of the daily run, for every group, also without a phone. A payment due up
 * to today is added to Expenses on its due day by the same step as Mark done; one that is in Plan › Regular is only ticked there. What can't
 * be added waits, with the reason, and is tried again every morning. Never throws.
 */

/** Payments missed for longer than a year are not a missed morning any more. */
const MAX_REPEATS = 12;
/** The same bill, added by hand up to this long before the due day. */
const SIMILAR_DAYS = 3;
const GROUPS_AT_ONCE = 3;

export interface AutomaticSummary {
  done: number;
  waiting: number;
  sent: number;
  failed: number;
  /** Dry run only: what would happen. */
  preview?: { groupId: string; title: string; dueDate: string; what: string }[];
}

/** One thing to tell the group. */
interface Told {
  id: string;
  title: string;
  amount: number;
  dueIso: string;
  what: 'added' | 'ticked' | 'salary' | 'similar' | 'left';
  /** Who pays it. */
  payer?: { id: string; name: string };
}

const isDone = (t: Told) => t.what === 'added' || t.what === 'ticked';

export async function runAutomatic({ dryRun = false, date }: { dryRun?: boolean; date: string }): Promise<AutomaticSummary> {
  const today = parseIsoDate(date);
  const summary: AutomaticSummary = { done: 0, waiting: 0, sent: 0, failed: 0, ...(dryRun && { preview: [] }) };
  try {
    const [a, b] = await Promise.all([
      Upcoming.distinct('groupId', { auto: true, autoPaused: { $ne: true }, doneAt: null, deletedAt: null, dueDate: { $lte: today } }),
      RegularItem.distinct('groupId', { auto: true, deletedAt: null }),
    ]);
    const groups = [...new Set([...a, ...b].map(String))].map((id) => new Types.ObjectId(id));
    await mapLimit(groups, GROUPS_AT_ONCE, (groupId) => ofGroup(groupId, today, dryRun, summary).catch((err) => failed(summary, err)));
  } catch (err) {
    failed(summary, err);
  }
  return summary;
}

function failed(summary: AutomaticSummary, err: unknown): void {
  summary.failed++;
  void alert('An automatic payment failed', err, 'daily run');
}

async function ofGroup(groupId: Types.ObjectId, today: Date, dryRun: boolean, summary: AutomaticSummary): Promise<void> {
  if (!dryRun) await finishLeftovers(groupId);
  const told: Told[] = [];
  const due = await Upcoming.find({ ...openIn(groupId), auto: true, autoPaused: { $ne: true }, dueDate: { $lte: today } }).sort({ dueDate: 1, _id: 1 });
  for (const first of due) {
    // One that fails doesn't stop the next.
    try {
      let item: HydratedDocument<IUpcoming> | null = first;
      for (let i = 0; item && item.dueDate <= today && i < MAX_REPEATS; i++) item = await doOne(item, today, dryRun, told);
    } catch (err) {
      failed(summary, err);
    }
  }
  await tickRegular(groupId, today, dryRun, told).catch((err) => failed(summary, err));

  const done = told.filter(isDone);
  summary.done += done.length;
  summary.waiting += told.length - done.length;
  if (dryRun) {
    summary.preview!.push(...told.map((t) => ({ groupId: String(groupId), title: t.title, dueDate: t.dueIso, what: t.what })));
    return;
  }
  for (const month of new Set(told.filter((t) => t.what === 'added').map((t) => t.dueIso.slice(0, 7)))) {
    await checkBudgetAlerts(groupId, month).catch((err) => console.error('Budget alerts failed:', (err as Error).message));
  }
  if (told.length) await tell(groupId, told, summary);
}

/** One payment. Returns the next one when it was done, else null: it waits, or somebody was quicker. */
async function doOne(item: HydratedDocument<IUpcoming>, today: Date, dryRun: boolean, told: Told[]): Promise<HydratedDocument<IUpcoming> | null> {
  const { groupId } = item;
  const dueIso = toIsoDate(item.dueDate);
  const payer = item.autoPayer!;
  const base = { id: String(item._id), title: item.title, amount: item.amount, dueIso };

  // AC4: the plan takes it off the savings already, so it is never added as well.
  const match = (await regularMatcher(groupId))(item);
  if (match) {
    if (dryRun) {
    told.push({ ...base, what: 'ticked' });
    return null;
  }
    const ticked = await entryToTick(groupId, match);
    const result = await markDone(item, { by: null, outcome: 'regular', ticked });
    if (!result) return null;
    told.push({ ...base, amount: ticked?.amount ?? match.amount, what: 'ticked' });
    await logDone(result.item);
    return result.next;
  }

  const name = (await User.findById(payer, { name: 1 }).lean())?.name;
  const who = { id: String(payer), name: name ?? 'The payer' };
  if (!(await User.exists({ _id: payer, ...activeIn(groupId) }))) {
    told.push({ ...base, what: 'left', payer: who });
    if (!dryRun) {
      await Upcoming.updateOne({ _id: item._id, doneAt: null }, { $unset: { auto: 1, autoPayer: 1, autoMethod: 1, autoCardId: 1, autoWait: 1 } });
      await logAutomatic(groupId, { area: 'regular', thing: 'upcoming', action: 'changed', name: item.title, lines: [{ key: 'auto', was: 'On', now: 'Off' }] });
    }
    return null;
  }
  const wait = async (autoWait: NonNullable<IUpcoming['autoWait']>): Promise<null> => {
    told.push({ ...base, what: autoWait.why, payer: who });
    // Not a change by a person: `updatedAt` stays.
    if (!dryRun) await Upcoming.updateOne({ _id: item._id, doneAt: null }, { $set: { autoWait } }, { timestamps: false });
    return null;
  };
  if (await isSalaryMissing(groupId, String(payer), dueIso.slice(0, 7))) return wait({ why: 'salary' });
  const similar = await similarExpense(item, today);
  if (similar !== null) return wait({ why: 'similar', amount: similar });
  if (dryRun) {
    told.push({ ...base, what: 'added', payer: who });
    return null;
  }

  const excluded = await excludedCategoryOf(groupId);
  const result = await markDone(item, {
    by: null,
    outcome: excluded?.equals(item.categoryId) ? 'not_counted' : 'added',
    fields: {
      groupId,
      amount: item.amount,
      categoryId: item.categoryId,
      date: item.dueDate,
      userId: payer,
      ...shopAndNote(item),
      ...(item.autoMethod && { paymentMethod: item.autoMethod }),
      ...((await cardStillThere(item)) && { cardId: item.autoCardId }),
    },
  });
  if (!result) return null;
  told.push({ ...base, what: 'added', payer: who });
  await logDone(result.item);
  return result.next;
}

const logDone = (item: IUpcoming) =>
  logAutomatic(item.groupId, {
    area: 'regular',
    thing: 'upcoming',
    action: 'done',
    name: item.title,
    lines: factsOf({
      amount: item.paidAmount ?? item.amount,
      outcome: OUTCOME_LABELS[item.outcome!],
      ...(item.expenseId && { date: toIsoDate(item.dueDate), paidBy: String(item.autoPayer) }),
      dueDate: toIsoDate(item.dueDate),
    }),
  });

/** Removed, or its owner left: then it is just "Card". */
async function cardStillThere({ autoCardId, groupId }: IUpcoming): Promise<boolean> {
  const card = autoCardId && (await Card.findOne({ _id: autoCardId, groupId, removedAt: null }, { ownerId: 1 }).lean());
  return !!card && !!(await User.exists({ _id: card.ownerId, ...activeIn(groupId) }));
}

/**
 * The full price of an expense that looks like this bill, or null: the same price, from 3 days before the due day to today, and the same
 * bill by name, or without a shop the same category. Whoever paid. One that another planned payment made is that payment's.
 */
async function similarExpense(item: IUpcoming, today: Date): Promise<number | null> {
  const near = await Expense.find(
    { groupId: item.groupId, deletedAt: null, date: { $gte: addDays(item.dueDate, -SIMILAR_DAYS), $lte: today } },
    { amount: 1, refund: 1, merchant: 1, categoryId: 1 },
  ).lean();
  const like = near.filter((e) => fullPrice(e) === item.amount && (e.merchant ? sameBill(e.merchant, item.title) : e.categoryId.equals(item.categoryId)));
  if (!like.length) return null;
  const planned = new Set((await Upcoming.distinct('expenseId', { groupId: item.groupId, expenseId: { $in: like.map((e) => e._id) }, deletedAt: null })).map(String));
  return like.some((e) => !planned.has(String(e._id))) ? item.amount : null;
}

/** AC12: items of Plan › Regular with the switch on, due from the day it was switched on. This month and the last: a missed morning. */
async function tickRegular(groupId: Types.ObjectId, today: Date, dryRun: boolean, told: Told[]): Promise<void> {
  const items = await RegularItem.find({ groupId, deletedAt: null, auto: true, dueDay: { $gte: 1 } }).lean();
  if (!items.length) return;
  const start = await planStartOf(groupId);
  const now = toIsoDate(today).slice(0, 7);
  for (const month of [addMonths(now, -1), now]) {
    if (!isPlanMonth(start, month)) continue;
    const due = items
      .filter((i) => isDue(i, month) && !(i.entriesFrom && month < i.entriesFrom))
      .map((item) => ({ item, date: dayOfMonth(month, item.dueDay!) }))
      .filter(({ item, date }) => date <= today && (!item.autoFrom || date >= item.autoFrom));
    if (!due.length) continue;
    if (!dryRun) await ensureEntries(groupId, month, start);
    for (const { item, date } of due) {
      const open = { groupId, itemId: item._id, month, paidAt: null, autoAt: null };
      const at = new Date();
      const entry = dryRun ? await RegularEntry.findOne({ groupId, itemId: item._id, month }).lean() : await RegularEntry.findOneAndUpdate(open, { $set: { paidAt: at, paidBy: null, autoAt: at } }).lean();
      if (dryRun ? entry && (entry.paidAt || entry.autoAt) : !entry) continue;
      const amount = entry?.amount ?? item.amount;
      told.push({ id: String(item._id), title: item.name, amount, dueIso: toIsoDate(date), what: 'ticked' });
      if (!dryRun) await logAutomatic(groupId, { area: 'regular', thing: 'regularMonth', action: 'paid', name: item.name, month, lines: factsOf({ amount, month }) });
    }
  }
}

// ---------- messages ----------

const MAX_NAMED = 4;
const names = (list: Told[]) => [...list.slice(0, MAX_NAMED).map((t) => t.title), ...(list.length > MAX_NAMED ? [`+${list.length - MAX_NAMED} more`] : [])].join(', ');
const monthName = (iso: string) => MONTH_NAMES[Number(iso.slice(5, 7)) - 1]!;

/** Everything done this morning in one message (AC5). `inUpcoming`: ids of payments, the others are items of Plan › Regular. */
function doneMessage(done: Told[], me: string, inUpcoming: Set<string>): PushMessage {
  const base = { tag: 'auto', kind: 'auto' as const };
  const [one] = done as [Told, ...Told[]];
  const regular = `/plan?tab=regular&month=${one.dueIso.slice(0, 7)}`;
  if (done.length === 1) {
    if (one.what === 'added') {
      const by = one.payer!.id === me ? 'you' : one.payer!.name;
      return { ...base, title: `${one.title} added: ${rupees(one.amount)}`, body: `To Expenses, paid by ${by}. Tap to undo or change it.`, url: `/upcoming?added=${one.id}` };
    }
    return { ...base, title: `${one.title} ticked: ${rupees(one.amount)}`, body: 'In Plan › Regular.', url: inUpcoming.has(one.id) ? `/upcoming?added=${one.id}` : regular };
  }
  return {
    ...base,
    title: `${done.length} payments done: ${rupees(round2(done.reduce((sum, t) => sum + t.amount, 0)))}`,
    body: `${names(done)}. Tap to see them.`,
    url: done.some((t) => inUpcoming.has(t.id)) ? '/upcoming?added=all' : regular,
  };
}

/** What waits for somebody (AC8, AC9). */
function waitMessage(list: Told[], me: string): PushMessage {
  const base = { tag: 'auto-wait', kind: 'auto' as const, url: '/upcoming' };
  if (list.length > 1) return { ...base, title: `${list.length} payments not added`, body: `${names(list)}. Tap to see why.` };
  const [t] = list as [Told];
  if (t.what === 'left') return { ...base, title: `${t.title} is not automatic any more`, body: `${t.payer!.name} has left the group. Mark it done yourself, or choose who pays.` };
  if (t.what === 'similar') return { ...base, title: `${t.title} not added`, body: `${rupees(t.amount)} may be in Expenses already. Tap to check.` };
  return { ...base, title: `${t.title} not added yet`, body: `Enter ${t.payer!.id === me ? 'your' : `${t.payer!.name}’s`} ${monthName(t.dueIso)} salary, then it is added the next morning.` };
}

/** Done ones are told once because they are done once; a waiting one is found again every morning, so that one is claimed. */
async function tell(groupId: Types.ObjectId, told: Told[], summary: AutomaticSummary): Promise<void> {
  const done = told.filter(isDone);
  const inUpcoming = new Set((await Upcoming.find({ groupId, _id: { $in: done.map((t) => t.id) } }, { _id: 1 }).lean()).map((u) => String(u._id)));
  for (const { _id } of await User.find(activeIn(groupId), { _id: 1 }).lean()) {
    const me = String(_id);
    const send = async (message: PushMessage) => {
      const result = await sendToUser(_id, message);
      summary.sent += result.sent;
      summary.failed += result.failed;
      return result.sent > 0 || result.failed === 0;
    };
    const keys: string[] = [];
    try {
      if (done.length) await send(doneMessage(done, me, inUpcoming));
      const fresh: Told[] = [];
      for (const t of told.filter((x) => !isDone(x))) {
        const key = `auto:${me}:${t.id}:${t.dueIso}:${t.what}`;
        if (!(await claim(key))) continue;
        fresh.push(t);
        keys.push(key);
      }
      if (fresh.length && !(await send(waitMessage(fresh, me)))) await Promise.all(keys.map(unclaim));
    } catch (err) {
      console.error(`Automatic payments: telling ${me} failed:`, (err as Error).message);
      summary.failed++;
      await Promise.all(keys.map(unclaim)).catch(() => undefined);
    }
  }
}
