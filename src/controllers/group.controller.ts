import type { Request, Response } from 'express';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Group } from '../models/group.model';
import { Passkey } from '../models/passkey.model';
import { User } from '../models/user.model';
import { notCountedFieldsOf } from '../services/counted';
import { maskMobile } from '../services/mask';
import { removeSubscriptionsOf } from '../services/push';
import type { GroupSettingsBody } from '../validators/group.schema';

/**
 * GET /api/groups/current — the caller's group with its members and pending join requests
 * (R13 AC7, design §8.3). Members are what the expense form's "Spent by" select lists (T29).
 */
export async function getCurrentGroup(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const [group, users] = await Promise.all([
    Group.findById(groupId),
    User.find({ groupId, status: { $in: ['active', 'pending'] } }).sort({ name: 1 }),
  ]);
  if (!group) throw new HttpError(404, 'Group not found');

  // Only what members need to see about each other. v16.9 (R74 AC7, design §34.8): the owner sees every full
  // number (they approve join requests); a member sees their own in full and the others' last 5 digits.
  const me = req.user!;
  const canSeeFull = (u: (typeof users)[number]) => me.role === 'owner' || String(u._id) === String(me._id);
  const summary = (u: (typeof users)[number]) => ({
    id: u.id as string,
    name: u.name,
    mobile: canSeeFull(u) ? u.mobile : maskMobile(u.mobile),
    role: u.role,
  });
  res.json({
    id: group.id as string,
    name: group.name,
    code: group.code,
    ...notCountedFieldsOf(group),
    members: users.filter((u) => u.status === 'active').map(summary),
    pending: users.filter((u) => u.status === 'pending').map(summary),
  });
}

/** Pending user of THIS group, or 404 (another group's ids look non-existent — R13 AC8). */
async function findPendingOr404(req: Request) {
  const user = await User.findOne({ _id: req.params.userId as string, groupId: groupIdOf(req), status: 'pending' });
  if (!user) throw new HttpError(404, 'Join request not found');
  return user;
}

/** POST /api/groups/current/pending/:userId/approve — any active member may approve (R13 AC2, AC7). */
export async function approvePending(req: Request, res: Response): Promise<void> {
  const user = await findPendingOr404(req);
  user.status = 'active';
  user.joinedAt = new Date(); // R17 AC6 v13.4: salary expected from this month
  await user.save();
  res.status(204).end();
}

/** POST /api/groups/current/pending/:userId/reject — removes the pending account (R13 AC2). */
export async function rejectPending(req: Request, res: Response): Promise<void> {
  const user = await findPendingOr404(req);
  await user.deleteOne(); // its session stops working: requireAuth can't find the account any more
  await Passkey.deleteMany({ userId: user._id }); // design §15.4
  await removeSubscriptionsOf(user._id); // R28 AC7
  res.status(204).end();
}

/**
 * PUT /api/groups/current/settings — R43 AC1 (design §21.3): leave the not-counted category out of totals or not.
 * Owner only; returns the two fields like GET /groups/current.
 */
export async function updateGroupSettings(req: Request, res: Response): Promise<void> {
  if (req.user!.role !== 'owner') {
    throw new HttpError(403, 'Only the group owner can change this', undefined, { code: 'NOT_OWNER' });
  }
  const { excludeNotCounted } = req.body as GroupSettingsBody;
  const group = await Group.findByIdAndUpdate(groupIdOf(req), { $set: { excludeNotCounted } }, { new: true });
  if (!group) throw new HttpError(404, 'Group not found');
  res.json(notCountedFieldsOf(group));
}
