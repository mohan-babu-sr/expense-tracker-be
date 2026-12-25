import type { Types } from 'mongoose';
import { Upcoming } from '../models/upcoming.model';
import { addDays, parseIsoDate, todayIso } from './date-utils';
import { countedOnly } from './counted';
import { round2 } from './money';
import { regularMatcher } from './regular-match';

/**
 * Safe to spend's "due before month end" (R43 AC2, design §21.6): open payments due before `end`, overdue included. Left out: the
 * not-counted category (R89 AC10) and bills that Plan › Regular has set aside already (v19.7, R105 AC6).
 */
export async function dueBefore(groupId: Types.ObjectId, end: Date, excluded: Types.ObjectId | null): Promise<number> {
  const [open, inRegular] = await Promise.all([
    Upcoming.find({ ...openIn(groupId), dueDate: { $lt: end }, ...countedOnly(excluded) }, { title: 1, dueDate: 1, amount: 1 }).lean(),
    regularMatcher(groupId),
  ]);
  return round2(open.filter((u) => !inRegular(u)).reduce((sum, u) => sum + u.amount, 0));
}

/** Filter for a group's open Upcoming payments: not done, not deleted (v18.6, R93 AC4). */
export const openIn = (groupId: Types.ObjectId) => ({ groupId, doneAt: null, deletedAt: null });

/** Open items due on or before today + 30 days — overdue included. */
const dueSoonFilter = (groupId: Types.ObjectId) => ({
  ...openIn(groupId),
  dueDate: { $lte: addDays(parseIsoDate(todayIso()), 30) },
});

/**
 * Dashboard "Coming up" card (R14 AC6): up to 5 items due in the next 30 days (overdue first, as they sort
 * earliest) and the total of ALL of them, not just the 5 shown. Independent of the dashboard month.
 */
export async function getComingUp(groupId: Types.ObjectId) {
  const due = await Upcoming.find(dueSoonFilter(groupId)).sort({ dueDate: 1, _id: 1 }).populate('category');
  return {
    items: due.slice(0, 5),
    total: round2(due.reduce((sum, u) => sum + u.amount, 0)),
  };
}
