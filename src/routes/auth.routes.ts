import { Router } from 'express';
import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import {
  adminLogin,
  changePin,
  emailStart,
  emailVerify,
  forgotPin,
  login,
  logout,
  logoutAll,
  me,
  registerOutdated,
  requireConsent,
  registerStart,
  registerVerify,
  resetPinByCode,
  saveConsent,
  updateMe,
  updatePrefs,
  verifyPin,
  signInEmailStart,
  signInEmailVerify,
} from '../controllers/auth.controller';
import {
  deletePasskey,
  listPasskeys,
  verifyPasskey,
  verifyPasskeyOptions,
} from '../controllers/webauthn.controller';
import { subscribe, testPush, unsubscribe, updateNotify } from '../controllers/push.controller';
import {
  cancelJoinRequest,
  changeJoinRequest,
  chooseGroup,
  deleteAccount,
  exportMyData,
  getDeletePreview,
  getLeavePreview,
  leaveMyGroup,
} from '../controllers/account.controller';
import { sendFeedback } from '../controllers/feedback.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { requireAuth, requireMember, requireMemberOrNoGroup, requireUser } from '../middleware/auth';
import { getMySetup } from '../controllers/dashboard.controller';
import { validate } from '../middleware/validate';
import {
  adminLoginSchema,
  changePinSchema,
  consentSchema,
  emailStartSchema,
  emailVerifySchema,
  forgotPinSchema,
  loginSchema,
  normalizeMobile,
  prefsSchema,
  registerStartSchema,
  registerVerifySchema,
  resetPinByCodeSchema,
  updateMeSchema,
  verifyPinSchema,
  signInEmailStartSchema,
  signInEmailVerifySchema,
} from '../validators/auth.schema';
import {
  deleteAccountSchema,
  exportSchema,
  groupChoiceSchema,
  joinRequestSchema,
  leaveGroupSchema,
} from '../validators/account.schema';
import { feedbackSchema } from '../validators/feedback.schema';
import { endpointBodySchema, notifySchema, subscribeSchema } from '../validators/push.schema';
import { authenticationVerifySchema, emptySchema } from '../validators/webauthn.schema';
import { pushLimiter } from './push.routes';
import { recordRun } from '../services/job-runs';

/**
 * The account a sign-in / register request is about: normalized mobile, the email (register/verify, R61), or the
 * admin username.
 */
function accountOf(req: Request): string {
  const body = (req.body ?? {}) as { mobile?: unknown; email?: unknown; account?: unknown; username?: unknown };
  if (typeof body.mobile === 'string') return normalizeMobile(body.mobile);
  if (typeof body.account === 'string') return `account:${normalizeMobile(body.account.trim().toLowerCase())}`; // reset-pin
  if (typeof body.email === 'string') return `email:${body.email.trim().toLowerCase()}`;
  if (typeof body.username === 'string') return `admin:${body.username.trim().toLowerCase()}`;
  // v17.5 (R80 AC1): a signed-in request without an account in the body (Delete my account) → its own bucket,
  // not one shared by everyone behind the same Vercel IPs.
  if (req.user) return `user:${String(req.user._id)}`;
  return '';
}

/** The address (or account) a request may send an email to (R61, design §27.4). */
function emailTargetOf(req: Request): string {
  const body = (req.body ?? {}) as { email?: unknown; account?: unknown };
  const target = typeof body.email === 'string' ? body.email : typeof body.account === 'string' ? body.account : '';
  return target.trim().toLowerCase();
}

/**
 * Limit on sign-in / register (design §8.1): 20 FAILED requests per 15 minutes per **IP + account**.
 * Successful requests don't count, so normal use never hits it. v13.3 (SEC-AUTH-002): through the Vercel rewrite all
 * browsers reach Render from Vercel's servers, so a plain per-IP bucket was shared by every family — one person could
 * block everyone's sign-in. Keyed by account too, a person can only slow down the numbers they try, and those are
 * protected by the per-account lockout (growing lock, R13 AC3 v13.2), which is the real guard against guessing.
 */
export const signInLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? '')}|${accountOf(req)}`,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many attempts. Please wait 15 minutes and try again.' },
});

/**
 * Limit on requests that may send an email (R61, design §27.4): 10 per 15 minutes per IP + target address. Counts
 * EVERY request (not only failures), because each one may send an email and use up the free daily quota. Keyed by
 * address too for the same reason as `signInLimiter`: all browsers reach Render through a few Vercel IPs.
 * The per-address (5 a day) and daily (250) limits in services/email-code.ts + mailer.ts are the real caps.
 */
export const emailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? '')}|${emailTargetOf(req)}`,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many attempts. Please wait 15 minutes and try again.' },
});

export const authRouter = Router();

// R61 (v15.0): sign-up in two steps with an email code; the old one-step endpoint only asks old apps to reload.
authRouter.post('/register', registerOutdated);
authRouter.post('/register/start', signInLimiter, emailLimiter, requireConsent, validate(registerStartSchema), asyncHandler(registerStart));
authRouter.post('/register/verify', signInLimiter, validate(registerVerifySchema), asyncHandler(registerVerify));
// R61 AC5: Forgot PIN by email code.
authRouter.post('/forgot-pin', emailLimiter, validate(forgotPinSchema), asyncHandler(forgotPin));
authRouter.post('/reset-pin', signInLimiter, validate(resetPinByCodeSchema), asyncHandler(resetPinByCode));
authRouter.post('/login', signInLimiter, validate(loginSchema), asyncHandler(login));
// R63 (v15.2): sign in with an email code instead of the PIN.
authRouter.post('/sign-in/email/start', emailLimiter, validate(signInEmailStartSchema), asyncHandler(signInEmailStart));
authRouter.post('/sign-in/email/verify', signInLimiter, validate(signInEmailVerifySchema), asyncHandler(signInEmailVerify));
authRouter.post('/admin/login', signInLimiter, validate(adminLoginSchema), asyncHandler(adminLogin));
authRouter.post('/logout', asyncHandler(logout));
// R13 AC1a: needs a valid session (it changes the account). Pending users and the admin may use it too.
authRouter.post('/logout-all', requireAuth, asyncHandler(logoutAll));
authRouter.get('/me', requireAuth, asyncHandler(me));

/**
 * Change group code (R80 AC4, design §40.2): 10 tries an hour per person. EVERY request counts (not only failures):
 * the answers tell which group codes exist, so this also limits guessing codes. Keyed by user id (signed in).
 */
const joinRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => `join:${String(req.user!._id)}`,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many tries. Please wait an hour and try again.' },
});

/**
 * Export my data (v17.7 R82 AC3, design §42.3): 5 files an hour per person. Every request counts — each one builds the
 * whole group's workbook, and the PIN check behind it is also covered by the sign-in lockout.
 */
const exportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => `export:${String(req.user!._id)}`,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many downloads. Try again in an hour.' },
  // v17.8 (R83 AC8): a refused download is an Activity row too (the group only, reason `limit`).
  handler: (req, res, _next, options) => {
    void recordRun('export', 'refused', { groupId: req.groupId ?? null, details: { reason: 'limit' } });
    res.status(options.statusCode).json(options.message);
  },
});

/**
 * Send feedback (v17.7 R82 AC7, design §42.4): 5 a day per person. Only messages that were really sent count
 * (failed checks don't), so a typo never uses up the day.
 */
const feedbackLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => `feedback:${String(req.user!._id)}`,
  skipFailedRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: "You've sent 5 today. Try again tomorrow." },
});

/** /api/me — the signed-in user's own account (R13 AC4). */
export const meRouter = Router();
meRouter.param('id', objectIdParam); // v13.4: malformed id → 404

meRouter.use(requireAuth, requireUser);
meRouter.put('/', validate(updateMeSchema), asyncHandler(updateMe));
meRouter.put('/consent', validate(consentSchema), asyncHandler(saveConsent)); // R91 AC5–AC6
meRouter.put('/pin', validate(changePinSchema), asyncHandler(changePin));
meRouter.post('/verify-pin', validate(verifyPinSchema), asyncHandler(verifyPin));
// Email for PIN reset (R61 AC7, design §27.4).
meRouter.post('/email/start', emailLimiter, validate(emailStartSchema), asyncHandler(emailStart));
meRouter.post('/email/verify', validate(emailVerifySchema), asyncHandler(emailVerify));
// Fingerprint / Face ID devices and the salary unlock (R26 AC3–AC4, R27 — design §15.3).
meRouter.get('/passkeys', asyncHandler(listPasskeys));
meRouter.delete('/passkeys/:id', asyncHandler(deletePasskey));
meRouter.post('/verify-passkey/options', validate(emptySchema), asyncHandler(verifyPasskeyOptions));
meRouter.post('/verify-passkey', validate(authenticationVerifySchema), asyncHandler(verifyPasskey));
// Notifications on this device + what I want them about (R28 AC1–AC2, AC6 — design §16.3).
meRouter.post('/push-subscriptions', validate(subscribeSchema), asyncHandler(subscribe));
meRouter.delete('/push-subscriptions', validate(endpointBodySchema), asyncHandler(unsubscribe));
meRouter.post('/push-subscriptions/test', pushLimiter, validate(endpointBodySchema), asyncHandler(testPush));
meRouter.put('/notify', validate(notifySchema), asyncHandler(updateNotify));
// Get started checklist (R52 AC2, v14.1): group data, so an active member only.
meRouter.get('/setup', requireMember, asyncHandler(getMySetup));
// Personal preferences — Safe to spend and upcoming payments (R43 AC2, v12).
meRouter.put('/prefs', validate(prefsSchema), asyncHandler(updatePrefs));
// v17.5 (R80 AC1, design §40.1): Delete my account — what it will do, then do it (PIN or Face ID). Members only.
// v17.6 (R81 AC7): someone with no group can delete their account too.
meRouter.get('/delete-preview', requireMemberOrNoGroup, asyncHandler(getDeletePreview));
meRouter.post('/delete', requireMemberOrNoGroup, signInLimiter, validate(deleteAccountSchema), asyncHandler(deleteAccount));
// v17.7 (R82 AC1–AC3, design §42.3): Export my data — the whole group as one Excel file (PIN or Face ID).
meRouter.post('/export', requireMember, exportLimiter, validate(exportSchema), asyncHandler(exportMyData));
// v17.7 (R82 AC7): Send feedback — members and people with no group (pending → 403: they have Write to us).
meRouter.post('/feedback', requireMemberOrNoGroup, validate(feedbackSchema), feedbackLimiter, asyncHandler(sendFeedback));
// v17.6 (R81 AC5, design §41.4): leave the group, keep the account. The last member's PIN counts like sign-in.
meRouter.get('/leave-preview', requireMember, asyncHandler(getLeavePreview));
meRouter.post('/leave', requireMember, signInLimiter, validate(leaveGroupSchema), asyncHandler(leaveMyGroup));
// v17.5 (R80 AC3–AC4, design §40.2): a pending account cancels its request or sends it to another group.
meRouter.post('/join-request/cancel', asyncHandler(cancelJoinRequest));
meRouter.put('/join-request', joinRequestLimiter, validate(joinRequestSchema), asyncHandler(changeJoinRequest));
// v17.6 (R81 AC7, design §41.5): no group yet → join or create one. Same hourly limit (it reveals which codes exist).
meRouter.post('/group', joinRequestLimiter, validate(groupChoiceSchema), asyncHandler(chooseGroup));
