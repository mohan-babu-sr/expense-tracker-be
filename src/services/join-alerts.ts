import { User, type UserDoc } from '../models/user.model';
import type { GroupDoc } from './group.service';
import { sendToUser, type PushMessage } from './push';

/**
 * Join-request push — design §37.3 (R77 AC7). Someone signed up with this group's code and waits as `pending`:
 * every active owner of the group gets, on their devices and always in the bell's list (v18.3, R90 AC2),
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
  }).select('_id');
  if (!owners.length) return;
  const message: PushMessage = {
    kind: 'join',
    title: 'Join request',
    body: `${applicant.name} wants to join ${group.name}`,
    url: '/settings?tab=members',
    tag: `join-${group.id}`,
  };
  await Promise.all(owners.map((o) => sendToUser(o._id, message)));
}
