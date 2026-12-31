import type { Request, Response } from 'express';
import { HttpError } from '../middleware/error-handler';
import { Passkey } from '../models/passkey.model';
import { User } from '../models/user.model';
import { deleteMyAccount, groupExitPlan, leaveGroup, withdrawRequest } from '../services/account';
import { createGroup, findGroupByCode, removeGroup } from '../services/group.service';
import { notifyJoinRequest } from '../services/join-alerts';
import { verifySecretWithLockout } from '../services/lockout';
import { clearSessionCookie } from '../services/session';
import { takeChallenge, verifyAuthentication } from '../services/webauthn';
import type { UserDoc } from '../models/user.model';
import { Group } from '../models/group.model';
import { todayIso } from '../services/date-utils';
import { groupTabs } from '../services/family-sheet';
import { recordRun } from '../services/job-runs';
import { fileSlug, toXlsx } from '../services/xlsx';
import type {
  ConfirmBody,
  DeleteAccountBody,
  ExportBody,
  GroupChoiceBody,
  JoinRequestBody,
  LeaveGroupBody,
} from '../validators/account.schema';
import { Card } from '../models/card.model';
import { unpaidCards } from '../services/card-bills';
import { userMe } from './auth.controller';

/*
 * v17.5 — Your account (R80, design §40). All behind requireAuth + requireUser (the admin → 403).
 * Delete: also requireMember (people waiting to join → 403; they cancel their request instead).
 * Join request: pending accounts only (an active member → 409).
 */

/** v26.0 (R122 AC16): only for the person themself, never in the admin's preview. `cards` = not paid yet; `closesCards` = others lose one. */
async function withMyCards(user: UserDoc) {
  const [plan, cards, shared] = await Promise.all([
    groupExitPlan(user),
    unpaidCards(user.groupId, user._id),
    Card.exists({ groupId: user.groupId, ownerId: user._id, removedAt: null }),
  ]);
  return { ...plan, cards, closesCards: !!shared };
}

/** Checked here too: an older app doesn't know about cards. */
async function assertCardsPaid(user: UserDoc): Promise<void> {
  const cards = await unpaidCards(user.groupId, user._id);
  if (cards.length) throw new HttpError(409, 'Pay your cards first', undefined, { code: 'CARDS_NOT_PAID', cards });
}

/** GET /api/me/delete-preview — what deleting will do, in the words the sheet shows (R80 AC1). */
export async function getDeletePreview(req: Request, res: Response): Promise<void> {
  res.json(await withMyCards(req.user!));
}

/**
 * "Is it really you?" before something that can't be undone: the PIN **or** a Face ID / fingerprint answer.
 * A wrong PIN is a 400 field error that counts toward the same growing lock as sign-in (R13 AC3). A passkey answer
 * needs the 'verify' challenge from POST /me/verify-passkey/options (R27); a failed one is 400 and isn't counted
 * (the device limits its own retries).
 */
async function confirmIdentity(req: Request, res: Response, user: UserDoc, body: ConfirmBody): Promise<void> {
  if ('pin' in body) {
    await verifySecretWithLockout(User, user, body.pin, user.pinHash, () => {
      return new HttpError(400, 'PIN is incorrect', { pin: 'PIN is incorrect' });
    });
  } else {
    const challenge = await takeChallenge(req, res, 'verify', user._id);
    const passkey = await Passkey.findOne({ credentialId: body.passkey.id, userId: user._id });
    if (!passkey || !(await verifyAuthentication(passkey, body.passkey, challenge))) {
      throw new HttpError(400, "Didn't work — try again or use your PIN", undefined, { code: 'PASSKEY_FAILED' });
    }
  }
}

/** POST /api/me/delete { pin } | { passkey } → 204, signed out (R80 AC1). */
export async function deleteAccount(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  await confirmIdentity(req, res, user, req.body as DeleteAccountBody);
  await assertCardsPaid(user);
  await deleteMyAccount(user);
  clearSessionCookie(res);
  res.status(204).end();
}

// ---------- Export my data (v17.7 R82 AC1–AC3, design §42.3) ----------

/**
 * POST /api/me/export { pin } | { passkey } + appVersion → the whole group as one Excel file (any active member;
 * requireMember + 5 an hour in the route). The PIN is in the body, so it is a POST; the client saves the answer as a
 * Blob. `no-store`: the file holds everyone's salaries and must not stay in a cache.
 */
export async function exportMyData(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  const body = req.body as ExportBody;
  // v17.8 (R83 AC8, design §43.8): every export leaves an Activity row with the group only — never the person.
  const groupId = req.groupId ?? null;
  try {
    await confirmIdentity(req, res, user, body);
  } catch (err) {
    // A wrong PIN / Face ID answer (400) or a PIN locked by wrong tries (423) → Refused.
    if (err instanceof HttpError) void recordRun('export', 'refused', { groupId, details: { reason: err.status === 423 ? 'locked' : 'wrongProof' } });
    throw err;
  }
  const startedAt = Date.now();
  try {
    const group = await Group.findById(req.groupId, { name: 1, code: 1 }).lean();
    if (!group) throw new HttpError(404, 'Group not found');
    const file = toXlsx(await groupTabs(group, { forUser: { user, appVersion: body.appVersion } }));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="expense-tracker-${fileSlug(group.name)}-${todayIso()}.xlsx"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(file);
    void recordRun('export', 'done', { groupId, endedAt: new Date(), details: { bytes: file.length, ms: Date.now() - startedAt } });
  } catch (err) {
    const errorName = err instanceof Error ? err.name : 'Error';
    void recordRun('export', 'failed', { groupId, endedAt: new Date(), details: { errorName, ms: Date.now() - startedAt } });
    throw err; // a 500 also alerts the owner (error handler)
  }
}

// ---------- leave the group (v17.6 R81 AC5, design §41.4) ----------

/** GET /api/me/leave-preview — the same plan as the delete preview (who takes over, or the group goes). */
export async function getLeavePreview(req: Request, res: Response): Promise<void> {
  res.json(await withMyCards(req.user!));
}

/**
 * POST /api/me/leave {} | { pin } | { passkey } → the new `userMe` (group null, `groupExit` set); still signed in.
 * Only the last active member must confirm (their leave deletes the whole group); a PIN or passkey sent by anyone
 * else is checked too, so a wrong one is never silently accepted.
 */
export async function leaveMyGroup(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  const body = req.body as LeaveGroupBody;
  const hasProof = 'pin' in body || 'passkey' in body;
  if (hasProof) {
    await confirmIdentity(req, res, user, body as ConfirmBody);
  } else if ((await groupExitPlan(user)).lastMember) {
    throw new HttpError(400, 'Enter your PIN', { pin: 'Enter your PIN' });
  }
  await assertCardsPaid(user);
  await leaveGroup(user, 'left');
  res.json(await userMe(user, null));
}

// ---------- waiting for approval (R80 AC3–AC4, design §40.2) ----------

const noGroupWithCode = () => new HttpError(404, 'No group with this code', { code: 'No group with this code' });

const notPending = () =>
  new HttpError(409, 'Only a request that is still waiting can be changed', undefined, { code: 'NOT_PENDING' });

/**
 * POST /api/me/join-request/cancel → 204, signed out: the request and the account are deleted (like a reject).
 * v17.6 (R81 AC7): someone who was in a group before keeps the account → 200 with the new `userMe` (no group yet),
 * still signed in.
 */
export async function cancelJoinRequest(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  if (user.status !== 'pending') throw notPending();
  if (await withdrawRequest(user)) {
    res.json(await userMe(user, null));
    return;
  }
  clearSessionCookie(res);
  res.status(204).end();
}

/**
 * PUT /api/me/join-request { code } → the account's new state (`userMe`): the request moves to that group and its
 * owners are told (R77 join alert). Unknown code → 404, the same group → 409 — both as a field error on `code`.
 */
export async function changeJoinRequest(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  if (user.status !== 'pending') throw notPending();
  const group = await findGroupByCode((req.body as JoinRequestBody).code);
  if (!group) throw noGroupWithCode();
  if (group._id.equals(user.groupId)) {
    throw new HttpError(409, 'You already asked to join this group', { code: 'You already asked to join this group' });
  }
  // Only while still waiting (R89 AC9): approved a moment ago → they'd be active in the new group without its approval.
  const moved = await User.findOneAndUpdate({ _id: user._id, status: 'pending' }, { $set: { groupId: group._id } }, { returnDocument: 'after' });
  if (!moved) throw notPending();
  notifyJoinRequest(group, moved); // fire and forget, like at sign-up
  res.json(await userMe(moved, group));
}

// ---------- no group yet (v17.6 R81 AC7, design §41.5) ----------

/**
 * POST /api/me/group { mode: 'join', code } | { mode: 'create', name, code } → the new `userMe`.
 * Only for someone with no group (left or removed); a member or someone waiting → 409. Join → waiting for approval
 * (+ the R77 join alert); create → the new group's owner at once.
 */
export async function chooseGroup(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  if (user.groupId) {
    throw new HttpError(409, 'You are already in a group or waiting to join one', undefined, { code: 'HAS_GROUP' });
  }
  const body = req.body as GroupChoiceBody;
  if (body.mode === 'join') {
    const group = await findGroupByCode(body.code);
    if (!group) throw noGroupWithCode();
    user.groupId = group._id;
    user.status = 'pending';
    user.role = 'member';
    await user.save();
    notifyJoinRequest(group, user); // fire and forget, like at sign-up
    res.json(await userMe(user, group));
    return;
  }
  const group = await createGroup({ name: body.name, code: body.code, createdBy: user._id }); // taken → 409
  try {
    user.groupId = group._id;
    user.role = 'owner';
    user.joinedAt = new Date(); // R17 AC6: the plan and the salary start this month
    user.monthlyLimit = null;
    user.groupExit = null;
    await user.save();
  } catch (err) {
    await removeGroup(group._id); // never leave an empty group behind
    throw err;
  }
  res.json(await userMe(user, group));
}
