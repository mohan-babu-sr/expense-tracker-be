import type { Response } from 'express';
import type { Types } from 'mongoose';
import { PushLog } from '../models/push-log.model';
import { PushSubscription } from '../models/push-subscription.model';
import { User } from '../models/user.model';
import { getBudgetStatuses, type BudgetLevel } from './budget-status';
import { currentMonth } from './date-utils';
import { sendOnce, type PushMessage } from './push';
import { rupees } from './due-reminders';
import { activeIn } from './members';

/**
 * Budget warnings — design §16.4 (R28 AC4). Checked right after an expense of the CURRENT month is saved, since
 * that's the moment a budget crosses 80% or 100%. Uses the same statuses as the Budgets page (R8 AC3, §10.2).
 * Each (user, month, budget, level) is sent once through the push log, so going back under and over again in the
 * same month sends nothing, and next month starts fresh (the month is in the key). A raised limit starts again: `rearmWarnings`.
 */

type Alert = { scope: string; level: Exclude<BudgetLevel, 'ok'>; message: PushMessage; onlyFor?: string };

const pct = (percent: number) => `${Math.floor(percent)}%`; // floor: never "80%" while still below the line

/** Always with the month (v20.4, R112 AC1): Budgets may be open on another one. */
const budgetsOf = (month: string) => `/budgets?month=${month}`;

/** `name` null = everybody's limits together (R112 AC6): a budget is for a category, a limit for a person. */
function budgetMessage(month: string, name: string | null, level: Alert['level'], spent: number, budget: number, percent: number, tag: string): PushMessage {
  const base = { url: budgetsOf(month), tag, kind: 'budget' as const }; // v17.9 (R84): kept in the list as "budget"
  return level === 'warning'
    ? { ...base, title: name ? `${name} budget at ${pct(percent)}` : `Your group has used ${pct(percent)} of its limits`, body: `${rupees(spent)} of ${rupees(budget)} spent this month` }
    : { ...base, title: name ? `${name} budget exceeded` : 'Your group is over its limits', body: `Over by ${rupees(spent - budget)} · ${rupees(spent)} of ${rupees(budget)}` };
}

export async function checkBudgetAlerts(groupId: Types.ObjectId, month: string): Promise<void> {
  if (month !== currentMonth()) return; // past months: nothing to warn about any more

  // Active members who want budget warnings (missing `notify` = defaults = on) and have a device.
  const members = await User.find({ ...activeIn(groupId), 'notify.budget': { $ne: false } }).select('_id');
  const withDevices = await PushSubscription.distinct('userId', { userId: { $in: members.map((m) => m._id) } });
  if (!withDevices.length) return;

  const { overall, members: rows, items } = await getBudgetStatuses(groupId, month);
  const alerts: Alert[] = [];

  for (const item of items) {
    if (item.status === 'ok') continue;
    const category = item.category as { id?: string; name?: string } | null;
    if (!category?.id) continue;
    alerts.push({
      scope: `cat:${category.id}`,
      level: item.status,
      message: budgetMessage(month, category.name ?? 'Category', item.status, item.spent, item.budget, item.percent, `budget-${category.id}`),
    });
  }
  if (overall && overall.status !== 'ok') {
    alerts.push({
      scope: 'overall',
      level: overall.status,
      message: budgetMessage(month, null, overall.status, overall.spent, overall.budget, overall.percent, 'budget-overall'),
    });
  }
  // Own monthly limit (R15) → only that member.
  for (const row of rows) {
    if (row.status === null || row.status === 'ok' || row.limit === null || row.percent === null) continue;
    if (row.limit <= 0 && row.spent === 0) continue; // v19.2 (R100 AC9): gave the limit away (R98) and spent nothing
    const message: PushMessage =
      row.status === 'warning'
        ? { url: budgetsOf(month), tag: 'budget-me', kind: 'limit', title: `You've used ${pct(row.percent)} of your monthly limit`, body: `${rupees(row.balance!)} left of ${rupees(row.limit)}` }
        : { url: budgetsOf(month), tag: 'budget-me', kind: 'limit', title: "You're over your monthly limit", body: `Over by ${rupees(-row.balance!)} · limit ${rupees(row.limit)}` };
    alerts.push({ scope: 'me', level: row.status, message, onlyFor: row.user.id });
  }

  for (const userId of withDevices as Types.ObjectId[]) {
    for (const alert of alerts) {
      if (alert.onlyFor && alert.onlyFor !== userId.toString()) continue;
      await sendOnce(alertKey(userId.toString(), month, alert.scope, alert.level), userId, alert.message);
    }
  }
}

const alertKey = (userId: string, month: string, scope: string, level: string) => `bud:${userId}:${month}:${scope}:${level}`;

/**
 * A limit or budget of the current month went up (v19.7, R105 AC8, design §64): a level that is no longer reached may be warned about
 * again. Not after a plain expense change, so deleting and adding again stays silent.
 */
export async function rearmWarnings(groupId: Types.ObjectId, month: string, raised: { memberIds?: string[]; categoryId?: string }): Promise<void> {
  if (month !== currentMonth()) return;
  const { overall, members, items } = await getBudgetStatuses(groupId, month);
  const everyone = members.filter((m) => !m.left).map((m) => m.user.id);
  const keys: string[] = [];
  const free = (userIds: string[], scope: string, status: BudgetLevel | null | undefined) => {
    const levels = status === 'danger' ? [] : status === 'warning' ? ['danger'] : ['danger', 'warning'];
    keys.push(...userIds.flatMap((id) => levels.map((level) => alertKey(id, month, scope, level))));
  };
  for (const id of raised.memberIds ?? []) free([id], 'me', members.find((m) => m.user.id === id)?.status);
  if (raised.memberIds) free(everyone, 'overall', overall?.status);
  if (raised.categoryId) {
    const item = items.find((i) => (i.category as { id?: string } | null)?.id === raised.categoryId);
    free(everyone, `cat:${raised.categoryId}`, item?.status);
  }
  if (keys.length) await PushLog.deleteMany({ key: { $in: keys } });
}

/** After the answer, like the warnings themselves. */
export function rearmAfterResponse(res: Response, groupId: Types.ObjectId, month: string, raised: { memberIds?: string[]; categoryId?: string }): void {
  res.on('finish', () => {
    rearmWarnings(groupId, month, raised).catch((err) => console.error('Preparing the next budget warning failed:', (err as Error).message));
  });
}

/**
 * Runs the check AFTER the response has gone out (design §16.4): saving an expense is never slower, and a push
 * problem can never fail it. Errors are only logged.
 */
export function budgetAlertsAfterResponse(res: Response, groupId: Types.ObjectId, month: string): void {
  res.on('finish', () => {
    if (res.statusCode >= 300) return;
    checkBudgetAlerts(groupId, month).catch((err) =>
      console.error('Budget alerts failed:', (err as Error).message),
    );
  });
}
