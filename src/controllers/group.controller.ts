import type { Request, Response } from 'express';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Group } from '../models/group.model';
import { User, type UserDoc, type UserStatus } from '../models/user.model';
import { notCountedFieldsOf } from '../services/counted';
import { maskMobile } from '../services/mask';
import { leaveGroup, withdrawRequest } from '../services/account';
import { ensureOwner, handOver } from '../services/owner';
import type { GroupCodeBody, GroupNameBody, GroupSettingsBody } from '../validators/group.schema';

/**
 * The caller's group with its members and pending join requests (R13 AC7, design §8.3). Members are what the expense
 * form's "Spent by" select lists (T29). v17.6: the owner tools answer with this too, so the client replaces its copy.
 */
async function groupView(req: Request) {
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
    joinedAt: u.joinedAt, // v17.6 (R81 AC9): "Joined <date>" in the owner's member sheet; null while waiting
  });
  return {
    id: group.id as string,
    name: group.name,
    code: group.code,
    ...notCountedFieldsOf(group),
    members: users.filter((u) => u.status === 'active').map(summary),
    pending: users.filter((u) => u.status === 'pending').map(summary),
  };
}

/** GET /api/groups/current. */
export async function getCurrentGroup(req: Request, res: Response): Promise<void> {
  res.json(await groupView(req));
}

// ---------- owner tools (v17.6 R81 AC1–AC4, design §41.3) — behind requireOwner ----------

/** PUT /api/groups/current { name } — rename; everyone sees it at their next load. */
export async function renameGroup(req: Request, res: Response): Promise<void> {
  const { name } = req.body as GroupNameBody;
  await Group.updateOne({ _id: groupIdOf(req) }, { $set: { name } }, { runValidators: true });
  res.json(await groupView(req));
}

const codeTakenError = () => new HttpError(409, 'This code is taken', { code: 'This code is taken' });

/**
 * PUT /api/groups/current/code { code } — a new invite code (the old one stops working for new joiners at once).
 * Requests already sent keep their groupId, so they stay. Taken by another group (any case) → 409; the same → 200.
 */
export async function changeGroupCode(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const { code } = req.body as GroupCodeBody;
  if (await Group.exists({ codeLower: code.toLowerCase(), _id: { $ne: groupId } })) throw codeTakenError();
  const group = await Group.findById(groupId);
  if (!group) throw new HttpError(404, 'Group not found');
  group.code = code; // codeLower follows in pre('validate')
  try {
    await group.save();
  } catch (err) {
    if ((err as { code?: unknown }).code === 11000) throw codeTakenError(); // two groups took it at the same moment
    throw err;
  }
  res.json(await groupView(req));
}

/** The account `:userId` in the caller's group with one of `statuses`, never the caller (409), else 404. */
async function otherPersonOr404(req: Request, statuses: UserStatus[], selfMessage: string): Promise<UserDoc> {
  const target = await User.findOne({ _id: req.params.userId as string, groupId: groupIdOf(req), status: { $in: statuses } });
  if (!target) throw new HttpError(404, 'Member not found');
  if (target._id.equals(req.user!._id)) throw new HttpError(409, selfMessage);
  return target;
}

/** POST /api/groups/current/members/:userId/make-owner — a hand-over: they become owner, the caller a member. */
export async function makeOwner(req: Request, res: Response): Promise<void> {
  const target = await otherPersonOr404(req, ['active'], 'You are already the owner');
  const group = await Group.findById(groupIdOf(req), 'name');
  await handOver(req.user!, target, group?.name ?? '');
  res.json(await groupView(req)); // req.user is the caller's (now member) document, so numbers are masked again
}

/**
 * POST /api/groups/current/members/:userId/remove — an active or disabled account leaves the group (keeps the
 * account, `groupExit.reason` "removed"). The owner can't remove themself: owners use Leave group.
 */
export async function removeMember(req: Request, res: Response): Promise<void> {
  const target = await otherPersonOr404(req, ['active', 'disabled'], 'Use Leave group to leave it yourself');
  await leaveGroup(target, 'removed');
  res.json(await groupView(req));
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
  user.groupExit = null; // v17.6 (R81 AC7): in a group again
  await user.save();
  await ensureOwner(user.groupId, 'none'); // v17.6 (design §41.2): a group with no owner left gets one
  res.status(204).end();
}

/** POST /api/groups/current/pending/:userId/reject — removes the pending account (R13 AC2). */
export async function rejectPending(req: Request, res: Response): Promise<void> {
  const user = await findPendingOr404(req);
  // v17.5 (design §40.2): the same clean-up as Cancel request — passkeys, devices, codes, then the account. Its
  // session stops working: requireAuth can't find the account any more. v17.6 (R81 AC7): someone who was in a
  // group before goes back to "no group yet" instead.
  await withdrawRequest(user);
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
