import type { Types } from 'mongoose';
import { DEFAULT_REMIND_DAYS, Upcoming } from '../models/upcoming.model';
import type { UserDoc } from '../models/user.model';
import { forEachGroupWithDevices, mapLimit, SEND_AT_ONCE } from './batch';
import { addDays, parseIsoDate, toIsoDate, todayIso } from './date-utils';
import { DAY_MS, MAX_DAYS_BEFORE, OVERDUE_WINDOW_DAYS, remindOf, type DueItem, type ReminderSource } from './due-reminders';
import { remindCards } from './card-reminders';
import { REGULAR, regularItemsDue } from './regular-reminders';
import { regularMatcher } from './regular-match';
import { runAutomatic, type AutomaticSummary } from './automatic';
import { finishLeftovers } from './upcoming-done';
import { openIn } from './coming-up';

/**
 * The daily reminders — design §16.4 (R28 AC3, AC8), called once a day by cron-job.org (POST /push/daily): Upcoming payments
 * and, since v18.5, regular payments (R92). The rules both follow are in services/due-reminders.ts.
 */

const UPCOMING: ReminderSource = { prefix: 'upc', noun: 'payments', kind: 'upcoming', url: () => '/upcoming' };

export interface DailyPreview {
  userId: string;
  title: string;
  body: string;
  url: string;
}

export interface DailySummary {
  date: string;
  /** Active members with at least one device. */
  users: number;
  /** Users who got a notification (dry run: would get one). */
  notified: number;
  /** Users with nothing new today. */
  skipped: number;
  /** Devices: delivered / failed / removed because gone. */
  sent: number;
  failed: number;
  removed: number;
  dryRun: boolean;
  preview?: DailyPreview[];
  /** v26.2 (R126): payments done by themselves, before the reminders. */
  automatic: AutomaticSummary;
}

/** Open items of a group in the reminder window, sorted by due date, with days left from `today`. */
async function dueItemsOfGroup(groupId: Types.ObjectId, today: Date): Promise<DueItem[]> {
  const docs = await Upcoming.find({
    ...openIn(groupId),
    remindDays: { $ne: 0 }, // Off (R87 AC6)
    dueDate: { $gte: addDays(today, -OVERDUE_WINDOW_DAYS), $lte: addDays(today, MAX_DAYS_BEFORE) },
  })
    .sort({ dueDate: 1, _id: 1 })
    .populate('category');
  const inRegular = docs.some((d) => d.auto) ? await regularMatcher(groupId) : () => null;
  return docs.map((d) => {
    const category = (d as unknown as { category?: { name?: string } | null }).category;
    return {
      id: d.id as string,
      title: d.title,
      amount: d.amount,
      dueIso: toIsoDate(d.dueDate),
      daysLeft: Math.round((d.dueDate.getTime() - today.getTime()) / DAY_MS),
      detail: category?.name ?? 'Other',
      remindDays: d.remindDays ?? DEFAULT_REMIND_DAYS,
      ...(d.auto && !d.autoPaused && { auto: inRegular(d) ? 'will be ticked in Plan › Regular that day' : 'will be added to Expenses that day' }),
    };
  });
}

/** One member's reminders for today: one notification for Upcoming, one for regular payments (R92 AC4). */
async function remindUser(user: UserDoc, due: [ReminderSource, DueItem[]][], dryRun: boolean, summary: DailySummary): Promise<void> {
  let told = false;
  for (const [source, items] of due) {
    const { message, sent, failed, removed } = await remindOf(source, user, items, dryRun);
    summary.sent += sent;
    summary.failed += failed;
    summary.removed += removed;
    if (!message) continue;
    told = true;
    if (dryRun) summary.preview!.push({ userId: user.id as string, title: message.title, body: message.body, url: message.url });
  }
  // v26.0 (R122 AC20): only their own cards; one message per card.
  const cards = await remindCards(user, summary.date, dryRun);
  summary.sent += cards.sent;
  summary.failed += cards.failed;
  summary.removed += cards.removed;
  if (cards.messages.length) told = true;
  if (dryRun) summary.preview!.push(...cards.messages.map(({ title, body, url }) => ({ userId: user.id as string, title, body, url })));
  if (told) summary.notified++;
  else summary.skipped++;
}

export async function runDaily({ dryRun = false, date = todayIso() } = {}): Promise<DailySummary> {
  const today = parseIsoDate(date);
  const automatic = await runAutomatic({ dryRun, date }); // first, so what it does isn't announced as due
  const summary: DailySummary = { automatic, date, users: 0, notified: 0, skipped: 0, sent: 0, failed: 0, removed: 0, dryRun };
  if (dryRun) summary.preview = [];

  // Active members with at least one device, one group at a time
  // (v17.8, R83 AC3: a cursor, not every member in memory; up to 5 members of a group are sent to at once).
  // v17.6 (R81): members only — someone with no group yet has no group data to tell about.
  summary.users = await forEachGroupWithDevices({ status: 'active' }, async (groupId, members) => {
    if (!dryRun) await finishLeftovers(groupId); // R89 AC5
    const upcoming = await dueItemsOfGroup(groupId, today);
    const regular = await regularItemsDue(groupId, today); // v18.5 (R92)
    await mapLimit(members, SEND_AT_ONCE, (user) =>
      remindUser(user, [[UPCOMING, upcoming], [REGULAR, regular]], dryRun, summary),
    );
  });
  summary.sent += automatic.sent;
  summary.failed += automatic.failed;
  return summary;
}
