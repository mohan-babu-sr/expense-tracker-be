import { PushSubscription } from '../models/push-subscription.model';
import { User, type UserDoc } from '../models/user.model';
import type { GroupDoc } from './group.service';
import { sendToUser, type PushMessage } from './push';

/**
 * Join-request push — design §37.3 (R77 AC7). Someone signed up with this group's code and waits as `pending`:
 * every active owner of the group who has a device gets
 * "<name> wants to join <group>", which opens Settings › Members & invites. Same tag per group, so a second
 * request replaces the first on the phone instead of piling up.
 * Fire and forget: the sign-up answer never waits for it, and a failure is only logged.
 */
export function notifyJoinRequest(group: GroupDoc, applicant: UserDoc): void {
  send(group, applicant).catch((err) => console.error('Join-request push failed:', (err as Error).message));
}

async function send(group: GroupDoc, applicant: UserDoc): Promise<void> {
  const owners = await User.find({
    groupId: group._id,
    role: 'owner',
    status: 'active',
    // v17.9 (R84 AC6, design §44.1): always on — the join count is gone, so this is how an owner hears of a request.
    // `notify.join` is still stored (old apps send it) but no longer read.
  }).select('_id');
  if (!owners.length) return;
  const withDevices = await PushSubscription.distinct('userId', { userId: { $in: owners.map((o) => o._id) } });
  const message: PushMessage = {
    kind: 'join',
    title: 'Join request',
    body: `${applicant.name} wants to join ${group.name}`,
    url: '/settings?tab=members',
    tag: `join-${group.id}`,
  };
  await Promise.all(owners.filter((o) => withDevices.some((id) => id.equals(o._id))).map((o) => sendToUser(o._id, message)));
}
