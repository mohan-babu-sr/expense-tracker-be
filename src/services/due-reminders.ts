import type { Types } from 'mongoose';
import { REMIND_DAYS } from '../models/upcoming.model';
import type { NotificationKind } from '../models/notification.model';
import type { UserDoc } from '../models/user.model';
import { PushLog } from '../models/push-log.model';
import { round2 } from './money';
import { claim, sendToUser, unclaim, type PushMessage } from './push';

/**
 * What the reminders of Upcoming (R28) and of regular payments (R92) have in common — design §16.4, §52.1.
 *
 * Each payment is reminded at most three times, at its CURRENT stage only:
 *   before  — 1 ≤ days left ≤ the payment's "Remind" days (1 / 3 / 7)
 *   day     — due today
 *   overdue — 1 to 7 days overdue (older ones aren't announced: e.g. long-forgotten items on the first run)
 * Stages are ranges, not exact days, so a missed run is caught up the next day; the push log makes each
 * (user, payment, due date, stage) go out once, so running twice the same day sends nothing new.
 */

type Stage = 'before' | 'day' | 'overdue';

/** Largest "Remind" choice — the query window. */
export const MAX_DAYS_BEFORE = Math.max(...REMIND_DAYS);
/** Overdue payments older than this aren't announced any more. */
export const OVERDUE_WINDOW_DAYS = 7;

export const DAY_MS = 86_400_000;

export interface DueItem {
  id: string;
  title: string;
  amount: number;
  dueIso: string;
  daysLeft: number;
  /** After the amount when it is the only one: the category, or "Regular payment". */
  detail: string;
  remindDays: number;
  /** Automatic (v26.2, R126 AC10): "will be added to Expenses that day". */
  auto?: string;
}

/** One source of reminders: its words, where a tap goes, and the start of its push-log keys. */
export interface ReminderSource {
  prefix: string;
  /** "3 payments coming up", "1 payment overdue": the plural ends in s. */
  noun: string;
  /** Also the notification's tag: the same tag replaces yesterday's on the device. */
  kind: NotificationKind;
  url: (items: DueItem[]) => string;
}

function stageOf(daysLeft: number, daysBefore: number): Stage | null {
  if (daysLeft < 0) return daysLeft >= -OVERDUE_WINDOW_DAYS ? 'overdue' : null;
  if (daysLeft === 0) return 'day';
  return daysLeft <= daysBefore ? 'before' : null;
}

/** Same words as the client's `days-left` pipe (R14 AC2), lower-case for use inside a sentence. */
export function daysLeftWords(daysLeft: number): string {
  if (daysLeft < 0) return `overdue by ${-daysLeft} ${daysLeft === -1 ? 'day' : 'days'}`;
  if (daysLeft === 0) return 'today';
  if (daysLeft === 1) return 'tomorrow';
  return `in ${daysLeft} days`;
}

/** ₹18,000 / ₹1,250.50 / ₹1,20,000 — Indian digit grouping; paise only when there are any. A minus stands before the ₹, as in the app. */
export function rupees(n: number): string {
  const digits = Number.isInteger(n) ? 0 : 2;
  return `${n < 0 ? '-' : ''}₹${Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Payments named in one notification; the rest are "+2 more". */
const MAX_NAMED = 4;

/**
 * One notification for all of a user's reminders of one source today (R28 AC3). Items arrive sorted by due date.
 * v20.4 (R112 AC5): `items` = every payment overdue or coming up now, because on the phone this one replaces the one before;
 * `fresh` = the ones not told before: a tap opens the page of the first of them.
 */
function reminderMessage(source: ReminderSource, items: DueItem[], fresh: DueItem[]): PushMessage {
  const base = { url: source.url(fresh), tag: source.kind, kind: source.kind };
  if (items.length === 1) {
    const [i] = items;
    return { ...base, title: `${i.title} — ${daysLeftWords(i.daysLeft)}`, body: i.auto && i.daysLeft > 0 ? `${rupees(i.amount)} ${i.auto}` : `${rupees(i.amount)} · ${i.detail}` };
  }
  const total = round2(items.reduce((s, i) => s + i.amount, 0));
  const shown = items.slice(0, MAX_NAMED).map((i) => `${i.title} (${daysLeftWords(i.daysLeft)})`);
  if (items.length > MAX_NAMED) shown.push(`+${items.length - MAX_NAMED} more`);
  const overdue = items.filter((i) => i.daysLeft < 0).length;
  const coming = items.length - overdue;
  const count = (n: number) => `${n} ${n === 1 ? source.noun.slice(0, -1) : source.noun}`;
  return {
    ...base,
    title: !overdue ? `${count(coming)} coming up` : !coming ? `${count(overdue)} overdue` : `${count(overdue)} overdue, ${coming} coming up`,
    body: `${shown.join(', ')} · ${rupees(total)}`,
  };
}

export interface ReminderResult {
  /** null = nothing new to tell. */
  message: PushMessage | null;
  sent: number;
  failed: number;
  removed: number;
}

/**
 * One member's reminders of one source: sent only when there is something they haven't been told yet (push log claims, §16.2).
 * Never throws.
 */
export async function remindOf(source: ReminderSource, user: UserDoc, items: DueItem[], dryRun: boolean): Promise<ReminderResult> {
  const result: ReminderResult = { message: null, sent: 0, failed: 0, removed: 0 };
  // Keep only what this user hasn't been told yet. Dry run: look, don't claim.
  const fresh: { item: DueItem; key: string }[] = [];
  const open: DueItem[] = [];
  const giveBack = () => Promise.all(fresh.map((c) => unclaim(c.key)));
  try {
    for (const item of items) {
      const stage = stageOf(item.daysLeft, item.remindDays);
      if (!stage) continue;
      open.push(item);
      const key = `${source.prefix}:${(user._id as Types.ObjectId).toString()}:${item.id}:${item.dueIso}:${stage}`;
      if (dryRun ? !(await PushLog.exists({ key })) : await claim(key)) fresh.push({ item, key });
    }
    if (!fresh.length) return result;
    result.message = reminderMessage(source, open, fresh.map((c) => c.item));
    if (dryRun) return result;
    const { sent, failed, removed } = await sendToUser(user._id, result.message);
    // Nobody got it but a device is still there → give the claims back so tomorrow retries (§16.2).
    if (sent === 0 && failed > 0) await giveBack();
    return { ...result, sent, failed, removed };
  } catch (err) {
    console.error(`Daily reminders (${source.kind}) for user ${user.id} failed:`, (err as Error).message);
    await giveBack().catch(() => undefined);
    return { ...result, failed: 1 };
  }
}
