import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { Types, isValidObjectId } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Admin, type AdminDoc } from '../models/admin.model';
import { Group } from '../models/group.model';
import { Passkey } from '../models/passkey.model';
import { PushSubscription } from '../models/push-subscription.model';
import { removeSubscriptionsOf } from '../services/push';
import { logoutSchema } from '../validators/push.schema';
import { User, type UserDoc } from '../models/user.model';
import { notCountedFieldsOf } from '../services/counted';
import { checkCode, hashToken, issueCode, wrongCodeError } from '../services/email-code';
import { emailChangedNotice, pinResetNotice } from '../services/mail-templates';
import { sendMail } from '../services/mailer';
import { notifyJoinRequest } from '../services/join-alerts';
import { codeTaken, createGroup, findGroupByCode, removeGroup, type GroupDoc } from '../services/group.service';
import { verifySecretWithLockout } from '../services/lockout';
import { hashSecret } from '../services/secret';
import { clearSessionCookie, readSession, setSessionCookie } from '../services/session';
import type {
  AdminLoginBody,
  ChangePinBody,
  ConsentBody,
  EmailStartBody,
  EmailVerifyBody,
  ForgotPinBody,
  LoginBody,
  PrefsBody,
  RegisterStartBody,
  RegisterVerifyBody,
  ResetPinByCodeBody,
  SetupBody,
  UpdateMeBody,
  VerifyPinBody,
  SignInEmailStartBody,
  SignInEmailVerifyBody,
} from '../validators/auth.schema';

/** `Me` — what the client needs after sign-in / on start-up (design §8.3 GET /auth/me). */
type Me =
  | {
      kind: 'user';
      user: ReturnType<UserDoc['toJSON']>;
      /** planStartMonth (v10, R31): where savings start — the closed-month confirm needs it. */
      group: {
        id: string;
        name: string;
        code: string;
        planStartMonth: string | null;
        /** R42 / R43 AC1 (v12): the not-counted category and whether it is left out of totals. */
        notCountedCategoryId: string | null;
        excludeNotCounted: boolean;
      } | null;
      status: string;
      /** v17.6 (R81 AC7): why they have no group — the line on the "no group yet" page; null otherwise. */
      groupExit: { groupName: string; reason: 'left' | 'removed'; at: Date } | null;
      /** Registered fingerprint / Face ID devices (R26 AC6, R27 AC1). */
      passkeyCount: number;
    }
  | { kind: 'admin'; username: string; mustChangePassword: boolean };

export async function userMe(user: UserDoc, group: GroupDoc | null): Promise<Me> {
  return {
    kind: 'user',
    user: user.toJSON(), // toJSON removes pinHash & lockout fields (user.model.ts)
    group: group && {
      id: group.id as string,
      name: group.name,
      code: group.code,
      planStartMonth: group.planStartMonth ?? null,
      ...notCountedFieldsOf(group),
    },
    status: user.status,
    groupExit: user.groupExit ?? null,
    passkeyCount: await Passkey.countDocuments({ userId: user._id }),
  };
}

const adminMe = (admin: AdminDoc): Me => ({
  kind: 'admin',
  username: admin.username,
  mustChangePassword: admin.mustChangePassword,
});

export const startUserSession = (res: Response, user: UserDoc) =>
  setSessionCookie(res, { sub: user.id as string, kind: 'user', ver: user.tokenVersion });

/** One message for "unknown number" and "wrong PIN", so sign-in doesn't reveal who is registered (R13 AC3). */
const wrongMobileOrPin = () => new HttpError(401, 'Mobile number or PIN is incorrect');

const MOBILE_TAKEN = 'This number is already registered';
const EMAIL_TAKEN = 'This email is already used';
const mobileTaken = () => new HttpError(409, MOBILE_TAKEN, { mobile: MOBILE_TAKEN });
const emailTaken = () => new HttpError(409, EMAIL_TAKEN, { email: EMAIL_TAKEN });
const noSuchGroup = () => new HttpError(404, 'No group with this code', { 'group.code': 'No group with this code' });

/**
 * POST /api/auth/register — the pre-v15.0 sign-up without an email (R13 AC2). Old app versions (cached installed apps,
 * or the old client between the server and client deploys) still call it: tell them to reload instead of creating an
 * account that has no email (R61, design §27.4).
 */
export function registerOutdated(_req: Request, res: Response): void {
  res.status(400).json({ message: 'Please reload the page to get the new version, then create your account.' });
}

/**
 * Runs before `validate(registerStartSchema)`: a sign-up without `consentVersion` comes from an app older than v17.3,
 * which has no Terms tick — tell it to reload rather than show a field error it can't fix (R78 AC4, design §38.5).
 */
export function requireConsent(req: Request, res: Response, next: NextFunction): void {
  if ((req.body as { consentVersion?: unknown } | undefined)?.consentVersion === undefined) {
    registerOutdated(req, res);
    return;
  }
  next();
}

/** Runs before `validate(registerVerifySchema)`: no token = an app older than v19.8 (R106 AC2). */
export function requireSignUpToken(req: Request, res: Response, next: NextFunction): void {
  if (!(req.body as { signUpToken?: unknown } | undefined)?.signUpToken) {
    registerOutdated(req, res);
    return;
  }
  next();
}

/** What register/start keeps until the code is right (`email_codes.data`, design §27.2). The PIN is already hashed. */
interface PendingSignUp {
  name: string;
  mobile: string;
  pinHash: string;
  group: RegisterStartBody['group'];
  consentVersion: number; // R78 AC4
}

/**
 * POST /api/auth/register/start — R61 AC4 step 1. Runs every check of a sign-up (mobile, email, group code) BEFORE
 * any email is sent, then emails the code. No account exists yet.
 */
export async function registerStart(req: Request, res: Response): Promise<void> {
  const body = req.body as RegisterStartBody;

  if (await User.exists({ mobile: body.mobile })) throw mobileTaken();
  if (await User.exists({ email: body.email })) throw emailTaken();
  if (body.group.mode === 'create') {
    if (await Group.exists({ codeLower: body.group.code.toLowerCase() })) throw codeTaken();
  } else if (!(await findGroupByCode(body.group.code))) {
    throw noSuchGroup();
  }

  const data: PendingSignUp = { name: body.name, mobile: body.mobile, pinHash: await hashSecret(body.pin), group: body.group,
    consentVersion: body.consentVersion };
  // R106 AC1: whoever asks later for the same address can't finish this sign-up, nor I theirs.
  const signUpToken = randomBytes(32).toString('base64url');
  await issueCode('register', body.email, { data: { ...data }, tokenHash: hashToken(signUpToken) });
  res.status(202).json({ email: body.email, signUpToken });
}

/**
 * POST /api/auth/register/verify — R61 AC4 step 2. The right code → the account is created exactly as R13 AC2
 * describes (create group → owner, active; join → member, pending) and signed in. The checks run again: someone may
 * have taken the number, email or group code in the meantime (the code is spent either way).
 */
export async function registerVerify(req: Request, res: Response): Promise<void> {
  const { email, code, signUpToken } = req.body as RegisterVerifyBody;
  const pending = (await checkCode({ purpose: 'register', email, tokenHash: hashToken(signUpToken) }, code)).data as unknown as PendingSignUp;

  if (await User.exists({ mobile: pending.mobile })) throw mobileTaken();
  if (await User.exists({ email })) throw emailTaken();

  const isCreate = pending.group.mode === 'create';
  // The user's id is generated up front so the new group can record who created it.
  const userId = new Types.ObjectId();
  let group: GroupDoc | null;
  if (pending.group.mode === 'create') {
    group = await createGroup({ name: pending.group.name, code: pending.group.code, createdBy: userId });
  } else {
    group = await findGroupByCode(pending.group.code);
    if (!group) throw noSuchGroup();
  }

  let user: UserDoc;
  try {
    const now = new Date();
    user = await User.create({
      _id: userId,
      name: pending.name,
      mobile: pending.mobile,
      pinHash: pending.pinHash,
      email,
      emailVerifiedAt: now,
      consentVersion: pending.consentVersion, // R78 AC4
      consentAt: now,
      groupId: group._id,
      role: isCreate ? 'owner' : 'member',
      status: isCreate ? 'active' : 'pending',
      joinedAt: isCreate ? now : null, // R17 AC6 v13.4: a joiner's month is set on approval
    });
  } catch (err) {
    if (isCreate) await removeGroup(group._id); // don't leave an empty group behind
    const dup = err as { code?: unknown; keyPattern?: Record<string, unknown> };
    // Same number / email registered at the same moment by another request.
    if (dup.code === 11000) throw dup.keyPattern?.['email'] ? emailTaken() : mobileTaken();
    throw err;
  }

  if (!isCreate) notifyJoinRequest(group, user); // R77 AC7: owners hear about it at once (fire and forget)
  startUserSession(res, user);
  res.status(201).json(await userMe(user, group));
}

/** POST /api/auth/login — R13 AC3 (lockout after 5 wrong PINs). */
export async function login(req: Request, res: Response): Promise<void> {
  const { mobile, pin } = req.body as LoginBody;
  const user = await User.findOne({ mobile });

  await verifySecretWithLockout(User, user, pin, user?.pinHash, wrongMobileOrPin);
  // Only reached with the right PIN, so "disabled" is never revealed to someone guessing.
  if (!user || user.status === 'disabled') {
    throw new HttpError(403, 'This account is disabled. Please contact the admin.');
  }

  startUserSession(res, user);
  res.json(await userMe(user, await Group.findById(user.groupId)));
}

/** POST /api/auth/admin/login — R13 AC5. */
export async function adminLogin(req: Request, res: Response): Promise<void> {
  const { username, password } = req.body as AdminLoginBody;
  const admin = await Admin.findOne({ username });

  await verifySecretWithLockout(Admin, admin, password, admin?.passwordHash, () => {
    return new HttpError(401, 'Username or password is incorrect');
  });

  setSessionCookie(res, { sub: admin!.id as string, kind: 'admin', ver: admin!.tokenVersion });
  res.json(adminMe(admin!));
}

/**
 * POST /api/auth/logout — always succeeds, even without a session.
 * Optional `{ pushEndpoint }`: this device's notifications stop too, so a shared phone doesn't keep getting the
 * previous person's alerts (R28 AC7). Only removed when it belongs to the session's user.
 */
export async function logout(req: Request, res: Response): Promise<void> {
  const { pushEndpoint } = logoutSchema.parse(req.body ?? {});
  const session = readSession(req);
  if (pushEndpoint && session?.kind === 'user' && isValidObjectId(session.sub)) {
    await PushSubscription.deleteOne({ userId: session.sub, endpoint: pushEndpoint });
  }
  clearSessionCookie(res);
  res.status(204).end();
}

/**
 * POST /api/auth/logout-all — R13 AC1a (requireAuth already ran).
 * Plain logout can only delete THIS browser's cookie; a copy of the token elsewhere would stay valid until it
 * expires (30 days). Bumping tokenVersion makes requireAuth reject every token issued so far — all devices at once.
 * `$inc` is atomic, so it can't race with another request that saves the account.
 */
export async function logoutAll(req: Request, res: Response): Promise<void> {
  if (req.admin) {
    await Admin.updateOne({ _id: req.admin._id }, { $inc: { tokenVersion: 1 } });
  } else {
    await User.updateOne({ _id: req.user!._id }, { $inc: { tokenVersion: 1 } });
    await removeSubscriptionsOf(req.user!._id); // R28 AC7: no notifications on any device either
  }
  clearSessionCookie(res);
  res.status(204).end();
}

/** GET /api/auth/me — who is signed in (requireAuth already ran). */
export async function me(req: Request, res: Response): Promise<void> {
  if (req.admin) {
    res.json(adminMe(req.admin));
    return;
  }
  const user = req.user!;
  res.json(await userMe(user, await Group.findById(user.groupId)));
}

/** PUT /api/me/prefs — personal preferences (R43 AC2). Returns the saved prefs. */
export async function updatePrefs(req: Request, res: Response): Promise<void> {
  const { safeToSpend } = req.body as PrefsBody;
  const updated = await User.findByIdAndUpdate(req.user!._id, { $set: { 'prefs.safeToSpend': safeToSpend } }, { new: true });
  res.json(updated!.prefs);
}

/** PUT /api/me/setup — Get started of the current group (v19.7, R105 AC1): the state and the skipped steps, whole. */
export async function updateSetup(req: Request, res: Response): Promise<void> {
  const { state, skipped } = req.body as SetupBody;
  const setup = { groupId: groupIdOf(req), state, skipped: [...new Set(skipped)] };
  await User.updateOne({ _id: req.user!._id }, { $set: { setup } });
  res.json(setup);
}

/** PUT /api/me — change own name. Mobile and group can't be changed here (R13 AC4). */
export async function updateMe(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  user.name = (req.body as UpdateMeBody).name;
  await user.save();
  res.json(await userMe(user, await Group.findById(user.groupId)));
}

/**
 * PUT /api/me/consent { version } — agreed to the Terms and the Privacy policy: the first sign-in of someone the admin added, or
 * changed texts (v18.4, R91 AC5–AC6). An older app with a lower version never lowers what is stored.
 */
export async function saveConsent(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  const { version } = req.body as ConsentBody;
  if (user.mustAgree || version > (user.consentVersion ?? 0)) {
    user.consentVersion = Math.max(version, user.consentVersion ?? 0);
    user.consentAt = new Date();
    user.mustAgree = false;
    await user.save();
  }
  res.json(await userMe(user, await Group.findById(user.groupId)));
}

/**
 * PUT /api/me/pin — R13 AC4. Wrong current PIN → 400 field error (not 401: the session itself is fine,
 * and 401 would sign the user out in the client). It still counts toward the lockout.
 * Success signs out every OTHER device (tokenVersion bump), stops their notifications (v18.2, R89 AC3) and gives this
 * device a fresh cookie.
 */
export async function changePin(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  const { currentPin, newPin, endpoint } = req.body as ChangePinBody;

  await verifySecretWithLockout(User, user, currentPin, user.pinHash, () => {
    return new HttpError(400, 'Current PIN is incorrect', { currentPin: 'Current PIN is incorrect' });
  });

  user.pinHash = await hashSecret(newPin);
  user.tokenVersion += 1;
  user.failedAttempts = 0;
  user.lockedUntil = null;
  user.lockCount = 0;
  await user.save();
  await removeSubscriptionsOf(user._id, endpoint);

  startUserSession(res, user);
  res.status(204).end();
}

/**
 * POST /api/me/verify-pin — R22 AC2 (design §14.1): "is this my PIN?" before Plan shows other members' salaries.
 * Changes nothing. Wrong PIN → 400 field error (not 401, which would sign the user out) and counts toward the
 * same lockout as sign-in, so this can't be used to guess the PIN faster.
 */
export async function verifyPin(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  const { pin } = req.body as VerifyPinBody;
  await verifySecretWithLockout(User, user, pin, user.pinHash, () => {
    return new HttpError(400, 'PIN is incorrect', { pin: 'PIN is incorrect' });
  });
  res.status(204).end();
}

/** The account a Forgot PIN request names: by mobile number or by email (R61 AC5). */
const findByAccount = (account: ForgotPinBody['account']) =>
  User.findOne('mobile' in account ? { mobile: account.mobile } : { email: account.email });

/**
 * POST /api/auth/forgot-pin — R61 AC5 step 1. Always 202 with an empty body, whether or not the account exists, is
 * disabled or has an email — so it reveals nothing. A code goes out only to an existing, not disabled account with an
 * email. Its "too soon" / "too many today" limits are applied silently; only "the app can't send emails" (503) is
 * shown, and that says nothing about the account.
 */
export async function forgotPin(req: Request, res: Response): Promise<void> {
  const user = await findByAccount((req.body as ForgotPinBody).account);
  if (user?.email && user.status !== 'disabled') {
    try {
      await issueCode('reset', user.email, { userId: user._id });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 429)) throw err;
    }
  }
  res.status(202).json({});
}

/**
 * POST /api/auth/reset-pin — R61 AC5 step 2. The right code → new PIN, wrong-PIN count and lock cleared, every
 * session ended (tokenVersion) and this device signed in again. Passkeys are kept (like Change PIN, R26 AC8).
 * Unknown account, no email or disabled → the same answer as a wrong code.
 */
export async function resetPinByCode(req: Request, res: Response): Promise<void> {
  const { account, code, newPin } = req.body as ResetPinByCodeBody;
  const user = await findByAccount(account);
  if (!user?.email || user.status === 'disabled') throw wrongCodeError();

  const used = await checkCode({ purpose: 'reset', email: user.email }, code);
  // The code must have been sent for THIS account (an address can move between accounts via the admin).
  if (!used.userId?.equals(user._id)) throw wrongCodeError();

  user.pinHash = await hashSecret(newPin);
  user.failedAttempts = 0;
  user.lockedUntil = null;
  user.lockCount = 0;
  user.tokenVersion += 1; // signs out every device…
  await user.save();
  await removeSubscriptionsOf(user._id); // R89 AC3; this device sends its own again once it is signed in
  startUserSession(res, user); // …except this one, which gets a fresh cookie

  await sendMail(pinResetNotice(user.email), { required: false }); // R61 AC6 — never blocks the reset
  res.json(await userMe(user, await Group.findById(user.groupId)));
}

/**
 * POST /api/auth/sign-in/email/start — R63 AC2. Always 202 with an empty body (reveals nothing, like Forgot PIN): a
 * code goes out only to an existing, not disabled account with that email. "Too soon" / "too many today" are applied
 * silently; only "the app can't send emails" (503) is shown.
 */
export async function signInEmailStart(req: Request, res: Response): Promise<void> {
  const { email } = req.body as SignInEmailStartBody;
  const user = await User.findOne({ email });
  if (user && user.status !== 'disabled') {
    try {
      await issueCode('sign-in', email, { userId: user._id });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 429)) throw err;
    }
  }
  res.status(202).json({});
}

/**
 * POST /api/auth/sign-in/email/verify — R63 AC2–AC3. The right code signs this device in. Nothing about the PIN
 * changes (count, lock, tokenVersion) and other devices stay signed in — a locked PIN is exactly when this is needed.
 * Unknown / disabled account, or a code sent for another account → the same answer as a wrong code.
 */
export async function signInEmailVerify(req: Request, res: Response): Promise<void> {
  const { email, code } = req.body as SignInEmailVerifyBody;
  const user = await User.findOne({ email });
  if (!user || user.status === 'disabled') throw wrongCodeError();
  const used = await checkCode({ purpose: 'sign-in', email }, code);
  if (!used.userId?.equals(user._id)) throw wrongCodeError();
  startUserSession(res, user);
  res.json(await userMe(user, await Group.findById(user.groupId)));
}

/**
 * POST /api/me/email/start — R61 AC7. Current PIN first (wrong → 400 field error, counts toward the lockout), then
 * a code to the NEW address. The email changes only in /me/email/verify.
 */
export async function emailStart(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  const { pin, email } = req.body as EmailStartBody;

  await verifySecretWithLockout(User, user, pin, user.pinHash, () => {
    return new HttpError(400, 'PIN is incorrect', { pin: 'PIN is incorrect' });
  });
  if (user.email === email) throw new HttpError(400, 'This is already your email', { email: 'This is already your email' });
  if (await User.exists({ email, _id: { $ne: user._id } })) throw emailTaken();

  await issueCode('email-change', email, { userId: user._id });
  res.status(202).json({ email });
}

/** POST /api/me/email/verify — R61 AC7. The right code → the new email is saved; a notice goes to the old one (AC6). */
export async function emailVerify(req: Request, res: Response): Promise<void> {
  const user = req.user!;
  const { code } = req.body as EmailVerifyBody;
  const used = await checkCode({ purpose: 'email-change', userId: user._id }, code);

  const oldEmail = user.email;
  user.email = used.email;
  user.emailVerifiedAt = new Date();
  try {
    await user.save();
  } catch (err) {
    // Someone else verified the same address in the meantime.
    if ((err as { code?: unknown }).code === 11000) throw emailTaken();
    throw err;
  }

  if (oldEmail && oldEmail !== used.email) await sendMail(emailChangedNotice(oldEmail, used.email), { required: false });
  res.json(await userMe(user, await Group.findById(user.groupId)));
}
