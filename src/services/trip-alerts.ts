import type { Response } from 'express';
import type { Types } from 'mongoose';
import { Expense, type IExpense } from '../models/expense.model';
import { Label, type ILabel } from '../models/label.model';
import { PushLog } from '../models/push-log.model';
import { PushSubscription } from '../models/push-subscription.model';
import { User } from '../models/user.model';
import { budgetLevel, type BudgetLevel } from './budget-status';
import { countedOnly, excludedCategoryOf } from './counted';
import { parseIsoDate, todayIso } from './date-utils';
import { rupees } from './due-reminders';
import { activeIn } from './members';
import { round2 } from './money';
import { sendOnce, type PushMessage } from './push';

/*
 * A trip's budget at 80% and above 100% (v22.0, R114 AC12, design §73.4). Unlike category budgets it has no month: an expense of last
 * month counts too. Each member hears of each level once (push log), silent after the last day.
 */

type Trip = Pick<ILabel, 'name' | 'trip'> & { _id: Types.ObjectId };
type Reached = Exclude<BudgetLevel, 'ok'>;

const keyOf = (userId: string, labelId: string, level: Reached) => `trip:${userId}:${labelId}:${level}`;

/** Counted spending of a label, all dates. */
export async function spentOn(groupId: Types.ObjectId, labelId: Types.ObjectId): Promise<number> {
  const excluded = await excludedCategoryOf(groupId);
  const [row] = await Expense.aggregate<{ total: number }>([
    { $match: { groupId, deletedAt: null, labelIds: labelId, ...countedOnly(excluded) } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return round2(row?.total ?? 0);
}

function messageOf({ _id, name }: Trip, level: Reached, spent: number, budget: number): PushMessage {
  const base = { url: `/budgets/trips/${String(_id)}`, tag: `trip-${String(_id)}`, kind: 'budget' as const };
  return level === 'warning'
    ? { ...base, title: `${name} at ${Math.floor((spent / budget) * 100)}% of its budget`, body: `${rupees(spent)} of ${rupees(budget)} spent` }
    : { ...base, title: `${name} is over its budget`, body: `Over by ${rupees(round2(spent - budget))} · ${rupees(spent)} of ${rupees(budget)}` };
}

async function checkTripAlerts(groupId: Types.ObjectId, labelIds: unknown[]): Promise<void> {
  const trips = await Label.find({
    _id: { $in: labelIds },
    groupId,
    deletedAt: null,
    'trip.budget': { $gt: 0 },
    'trip.to': { $gte: parseIsoDate(todayIso()) },
  }).lean<Trip[]>();
  if (!trips.length) return;
  const members = await User.find({ ...activeIn(groupId), 'notify.budget': { $ne: false } }).select('_id');
  const withDevices: Types.ObjectId[] = await PushSubscription.distinct('userId', { userId: { $in: members.map((m) => m._id) } });
  if (!withDevices.length) return;

  for (const label of trips) {
    const budget = label.trip!.budget!;
    const spent = await spentOn(groupId, label._id);
    const level = budgetLevel(spent, budget);
    if (level === 'ok') continue;
    for (const userId of withDevices) await sendOnce(keyOf(String(userId), String(label._id), level), userId, messageOf(label, level, spent, budget));
  }
}

/** After the answer, like the budget warnings: never slows down or fails the save. */
export function tripAlertsAfterResponse(res: Response, groupId: Types.ObjectId, expenses: Pick<IExpense, 'labelIds'>[]): void {
  const ids = [...new Set(expenses.flatMap((e) => (e.labelIds ?? []).map(String)))];
  if (!ids.length) return;
  res.on('finish', () => {
    if (res.statusCode >= 300) return;
    checkTripAlerts(groupId, ids).catch((err) => console.error('Trip warnings failed:', (err as Error).message));
  });
}

/** A higher budget: a level no longer reached may be warned about again (as `rearmWarnings`, R105 AC8). */
export async function rearmTrip(label: Trip & { groupId: Types.ObjectId }): Promise<void> {
  const budget = label.trip?.budget;
  const level = budget ? budgetLevel(await spentOn(label.groupId, label._id), budget) : 'ok';
  const free: Reached[] = level === 'danger' ? [] : level === 'warning' ? ['danger'] : ['warning', 'danger'];
  const members = await User.find(activeIn(label.groupId)).select('_id');
  const keys = members.flatMap((m) => free.map((l) => keyOf(String(m._id), String(label._id), l)));
  if (keys.length) await PushLog.deleteMany({ key: { $in: keys } });
}
