import type { Types } from 'mongoose';
import { RegularEntry } from '../models/regular-entry.model';
import { RegularItem, type IRegularItem } from '../models/regular-item.model';
import { DEFAULT_REMIND_DAYS, Upcoming } from '../models/upcoming.model';
import { addDays, dayOfMonth, monthRange, toIsoDate } from './date-utils';
import { DAY_MS, MAX_DAYS_BEFORE, OVERDUE_WINDOW_DAYS, type DueItem, type ReminderSource } from './due-reminders';
import { isDue, isPlanMonth, planStartOf } from './plan';
import { sameBill } from './regular-match';

/** Reminders of regular payments (v18.5, R92, design §52.1): Plan › Regular items with a due day. */
export const REGULAR: ReminderSource = {
  prefix: 'reg',
  noun: 'regular payments',
  kind: 'regular',
  // The month of the first one: the 1st's rent is announced in the month before.
  url: (items) => `/plan?tab=regular&month=${items[0].dueIso.slice(0, 7)}`,
};

/**
 * A group's regular payments to remind of around `today`, sorted by due date. Reads only: the month's entries are made when
 * someone opens the plan, so a missing entry means "not paid yet".
 */
export async function regularItemsDue(groupId: Types.ObjectId, today: Date): Promise<DueItem[]> {
  const items = await RegularItem.find({
    groupId,
    deletedAt: null,
    dueDay: { $gte: 1 },
    remindDays: { $ne: 0 }, // Off
  }).lean<(IRegularItem & { _id: Types.ObjectId })[]>();
  if (!items.length) return [];
  const start = await planStartOf(groupId);

  const from = addDays(today, -OVERDUE_WINDOW_DAYS);
  const to = addDays(today, MAX_DAYS_BEFORE);
  const months = [...new Set([from, to].map((d) => toIsoDate(d).slice(0, 7)))];
  const due = months
    .filter((month) => isPlanMonth(start, month))
    .flatMap((month) =>
      items
        .filter((i) => isDue(i, month) && !(i.entriesFrom && month < i.entriesFrom))
        .map((item) => ({ item, month, date: dayOfMonth(month, item.dueDay!) })),
    )
    .filter(({ date }) => date >= from && date <= to);
  if (!due.length) return [];

  const [entries, bills] = await Promise.all([
    RegularEntry.find({ groupId, month: { $in: months } }).lean(),
    Upcoming.find(
      { groupId, deletedAt: null, dueDate: { $gte: monthRange(months[0]).start, $lt: monthRange(months.at(-1)!).end } },
      { title: 1, dueDate: 1, doneAt: 1, outcome: 1, remindDays: 1 },
    ).lean(),
  ]);
  const entryOf = new Map(entries.map((e) => [`${e.itemId.toString()} ${e.month}`, e]));
  /** AC5: Upcoming reminds of the same bill this month, or it was handled there. */
  const inUpcoming = (name: string, month: string) =>
    bills.some(
      (b) =>
        toIsoDate(b.dueDate).slice(0, 7) === month &&
        (b.doneAt ? b.outcome !== 'skipped' : (b.remindDays ?? DEFAULT_REMIND_DAYS) !== 0) &&
        sameBill(name, b.title),
    );

  return due
    .map(({ item, month, date }) => ({ item, month, date, entry: entryOf.get(`${item._id.toString()} ${month}`) }))
    .filter(({ item, month, entry }) => !entry?.paidAt && !inUpcoming(item.name, month))
    .sort((a, b) => a.date.getTime() - b.date.getTime() || a.item.name.localeCompare(b.item.name))
    .map(({ item, date, entry }) => ({
      id: item._id.toString(),
      title: item.name,
      amount: entry?.amount ?? item.amount, // this month's own amount, if it was changed
      dueIso: toIsoDate(date),
      daysLeft: Math.round((date.getTime() - today.getTime()) / DAY_MS),
      detail: 'Regular payment',
      ...(item.auto && !entry?.autoAt && { auto: 'will be ticked as paid that day' }),
      remindDays: item.remindDays ?? DEFAULT_REMIND_DAYS,
    }));
}
