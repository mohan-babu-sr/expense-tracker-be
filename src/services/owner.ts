import type { Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import { Group } from '../models/group.model';
import { User, type UserDoc } from '../models/user.model';
import { sendToUser } from './push';
import { activeIn } from './members';

/*
 * v17.6 — One owner rule (R81 AC6, design §41.2). A group with active members always has an owner: when it has
 * none left (the owner left, deleted their account, was disabled or moved by the admin), the active member who
 * joined EARLIEST becomes the owner and is told on their devices. Make owner is a hand-over (`handOver`).
 * Groups that still hold two owners from earlier data keep them: this rule only ADDS an owner where none is left.
 */

/**
 * Earliest joined first. `joinedAt` was backfilled from `createdAt` for older accounts (migrate-v17-5, design §40.1);
 * a null left over sorts first in MongoDB (= joined earliest).
 */
export const EARLIEST_JOINED = { joinedAt: 1, createdAt: 1, _id: 1 } as const;

/** Why someone became the owner — picks the notification's words. */
export type OwnerWhy = 'left' | 'deleted' | 'disabled' | 'moved' | 'handed' | 'none';

const MANAGE = 'You can manage members in Settings › Members & invites.';

/** The notification's second line. `by` = the person whose change made them owner (null when nobody did). */
function bodyFor(why: OwnerWhy, by: string | null, groupName: string): string {
  if (!by) return `${groupName} had no owner. ${MANAGE}`;
  switch (why) {
    case 'handed':
      return `${by} made you the owner of ${groupName}.`;
    case 'left':
      return `${by} left the group. ${MANAGE}`;
    case 'deleted':
      return `${by} deleted their account. ${MANAGE}`;
    case 'disabled':
      return `${by} can no longer use the app. ${MANAGE}`;
    case 'moved':
      return `${by} moved to another group. ${MANAGE}`;
    default:
      return `${groupName} had no owner. ${MANAGE}`;
  }
}

/** The active member who would take over (joined earliest), leaving out `exceptUserId` — for the sheets' previews. */
export async function nextOwnerOf(groupId: Types.ObjectId, exceptUserId?: Types.ObjectId): Promise<UserDoc | null> {
  return User.findOne({ ...activeIn(groupId), ...(exceptUserId && { _id: { $ne: exceptUserId } }) }).sort(EARLIEST_JOINED);
}

/** "You're now the owner of <group>" on every device of the new owner. Fire and forget: a failure is only logged. */
function tellNewOwner(userId: Types.ObjectId, groupId: Types.ObjectId, groupName: string, why: OwnerWhy, by: string | null): void {
  sendToUser(userId, {
    title: `You're now the owner of ${groupName}`,
    body: bodyFor(why, by, groupName),
    url: '/settings?tab=members',
    tag: `owner-${groupId.toString()}`,
    kind: 'owner',
  }).catch((err) => console.error('New-owner push failed:', (err as Error).message));
}

/**
 * If the group has active members but no active owner, the earliest-joined one becomes owner (and is told).
 * Idempotent: safe to call after every change that may have taken the owner away. Returns the new owner, if any.
 */
export async function ensureOwner(groupId: Types.ObjectId | null, why: OwnerWhy, by: string | null = null): Promise<UserDoc | null> {
  if (!groupId) return null;
  if (await User.exists({ ...activeIn(groupId), role: 'owner' })) return null;
  const next = await nextOwnerOf(groupId);
  if (!next) return null; // nobody active left (the group is deleted elsewhere, or waits for an approve)
  next.role = 'owner';
  await next.save();
  const group = await Group.findById(groupId, 'name');
  if (group) tellNewOwner(next._id, groupId, group.name, why, by);
  return next;
}

/** Make owner (R81 AC3): `target` becomes owner, then `from` a member — in that order, so there is always one. */
export async function handOver(from: UserDoc, target: UserDoc, groupName: string): Promise<void> {
  // v19.2 (R100 AC7): only while they are still an active member, or the group would end up without an owner.
  const { matchedCount } = await User.updateOne({ _id: target._id, ...activeIn(from.groupId!) }, { $set: { role: 'owner' } });
  if (!matchedCount) throw new HttpError(404, 'Member not found');
  from.role = 'member';
  await from.save();
  tellNewOwner(target._id, from.groupId!, groupName, 'handed', from.name);
}
