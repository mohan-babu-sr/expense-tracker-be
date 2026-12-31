import { PushLog } from '../models/push-log.model';
import { SavingsGoal } from '../models/savings-goal.model';
import { SEND_AT_ONCE, forEachGroupWithDevices, mapLimit } from './batch';
import { rupees } from './due-reminders';
import { goalsNow } from './goals';
import { sendOnce } from './push';

/** A missed day is made up until the 3rd. */
const LAST_DAY = 3;

/**
 * "₹18,000 not in a goal yet" on the 1st (v26.2, R127 AC9): last month's savings have just been added. Once per member and month; the same
 * switch as the month recap. Never throws.
 */
export async function runGoalReminder({ dryRun = false, date }: { dryRun?: boolean; date: string }): Promise<{ notified: number; sent: number; failed: number }> {
  const summary = { notified: 0, sent: 0, failed: 0 };
  if (Number(date.slice(8)) > LAST_DAY) return summary;
  const withGoals = await SavingsGoal.distinct('groupId', { finishedAt: null });
  if (!withGoals.length) return summary;
  await forEachGroupWithDevices({ status: 'active', groupId: { $in: withGoals }, 'notify.recap': { $ne: false } }, async (groupId, members) => {
    try {
      const { open, pot } = await goalsNow(groupId);
      if (pot < 1 || !open.some((g) => g.saved < g.target)) return;
      await mapLimit(members, SEND_AT_ONCE, async (user) => {
        const key = `pot:${user._id.toString()}:${date.slice(0, 7)}`;
        if (dryRun) {
          if (!(await PushLog.exists({ key }))) summary.notified++;
          return;
        }
        const result = await sendOnce(key, user._id, {
          title: `${rupees(pot)} not in a goal yet`,
          body: open.length === 1 ? `Put it into ${open[0]!.name} in Plan › Savings.` : 'Share it out between your goals in Plan › Savings.',
          url: '/plan?tab=savings',
          tag: 'goals',
          kind: 'savings',
        });
        if (!result) return;
        summary.notified++;
        summary.sent += result.sent;
        summary.failed += result.failed;
      });
    } catch (err) {
      console.error(`Goal reminder for group ${String(groupId)} failed:`, (err as Error).message);
      summary.failed++;
    }
  });
  return summary;
}
