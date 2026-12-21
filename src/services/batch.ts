import type { QueryFilter, Types } from 'mongoose';
import { PushSubscription } from '../models/push-subscription.model';
import { User, type IUser, type UserDoc } from '../models/user.model';

/**
 * Batch helpers for the daily run (v17.8, R83 AC3, design §43.3) — no new package.
 */

/** Runs `fn` over `items`, at most `limit` at a time; results in the items' order. A throw rejects (fn catches its own). */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Members of one group sent to at the same time (R83 AC3). */
export const SEND_AT_ONCE = 5;

/** Members read from the database at a time. */
const MEMBER_BATCH = 200;

/**
 * Walks the members matching `filter` group by group, with a cursor sorted by group — never every member in memory
 * at once. For each group, only the members with at least one notification device are handed to `onGroup` (groups
 * where nobody has a device are skipped). → how many members with a device were found.
 */
export async function forEachGroupWithDevices(
  filter: QueryFilter<IUser>,
  onGroup: (groupId: Types.ObjectId, members: UserDoc[]) => Promise<void>,
): Promise<number> {
  let users = 0;
  let current: UserDoc[] = [];
  const flush = async (): Promise<void> => {
    const members = current;
    current = [];
    if (!members.length) return;
    const withDevices = await PushSubscription.distinct('userId', { userId: { $in: members.map((m) => m._id) } });
    const reachable = members.filter((m) => withDevices.some((id) => (id as Types.ObjectId).equals(m._id)));
    users += reachable.length;
    if (reachable.length) await onGroup(reachable[0].groupId!, reachable);
  };
  for await (const user of User.find({ ...filter, groupId: { $ne: null } }).sort({ groupId: 1 }).batchSize(MEMBER_BATCH)) {
    if (current.length && !current[0].groupId!.equals(user.groupId!)) await flush();
    current.push(user);
  }
  await flush();
  return users;
}
