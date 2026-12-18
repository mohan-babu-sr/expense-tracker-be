import type { Request, Response } from 'express';
import { HttpError } from '../middleware/error-handler';
import { Passkey } from '../models/passkey.model';
import { User } from '../models/user.model';
import { deleteMyAccount, deletePlan, removeAccount } from '../services/account';
import { findGroupByCode } from '../services/group.service';
import { notifyJoinRequest } from '../services/join-alerts';
import { verifySecretWithLockout } from '../services/lockout';
import { clearSessionCookie } from '../services/session';
import { takeChallenge, verifyAuthentication } from '../services/webauthn';
import type { DeleteAccountBody, JoinRequestBody } from '../validators/account.schema';
import { userMe } from './auth.controller';

/*
 * v17.5 — Your account (R80, design §40). All behind requireAuth + requireUser (the admin → 403).
 * Delete: also requireMember (people waiting to join → 403; they cancel their request instead).
 * Join request: pending accounts only (an active member → 409).
 */

/** GET /api/me/delete-preview — what deleting will do, in the words the sheet shows (R80 AC1). */
export async function getDeletePreview(req: Request, res: Response): Promise<void> {
  res.json(await deletePlan(req.user!));
}

/**
 * POST /api/me/delete { pin } | { passkey } → 204, signed out (R80 AC1).
 * A wrong PIN is a 400 field error that counts toward the same growing lock as sign-in (R13 AC3). A passkey answer
 * needs the 'verify' challenge from POST /me/verify-passkey/options (R27); a failed one is 400 and isn't counted
 * (the device limits its own retries).
 */
export async function deleteAccount(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  const body = req.body as DeleteAccountBody;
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

  await deleteMyAccount(user);
  clearSessionCookie(res);
  res.status(204).end();
}

// ---------- waiting for approval (R80 AC3–AC4, design §40.2) ----------

const notPending = () =>
  new HttpError(409, 'Only a request that is still waiting can be changed', undefined, { code: 'NOT_PENDING' });

/** POST /api/me/join-request/cancel → 204, signed out: the request and the account are deleted (like a reject). */
export async function cancelJoinRequest(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  if (user.status !== 'pending') throw notPending();
  await removeAccount(user);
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
  if (!group) throw new HttpError(404, 'No group with this code', { code: 'No group with this code' });
  if (group._id.equals(user.groupId)) {
    throw new HttpError(409, 'You already asked to join this group', { code: 'You already asked to join this group' });
  }
  user.groupId = group._id;
  await user.save();
  notifyJoinRequest(group, user); // fire and forget, like at sign-up
  res.json(await userMe(user, group));
}
