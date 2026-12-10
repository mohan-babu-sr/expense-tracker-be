import { Router } from 'express';
import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import {
  adminLogin,
  changePin,
  login,
  logout,
  logoutAll,
  me,
  register,
  updateMe,
  updatePrefs,
  verifyPin,
} from '../controllers/auth.controller';
import {
  deletePasskey,
  listPasskeys,
  verifyPasskey,
  verifyPasskeyOptions,
} from '../controllers/webauthn.controller';
import { subscribe, testPush, unsubscribe, updateNotify } from '../controllers/push.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { requireAuth, requireMember, requireUser } from '../middleware/auth';
import { getMySetup } from '../controllers/dashboard.controller';
import { validate } from '../middleware/validate';
import {
  adminLoginSchema,
  changePinSchema,
  loginSchema,
  normalizeMobile,
  prefsSchema,
  registerSchema,
  updateMeSchema,
  verifyPinSchema,
} from '../validators/auth.schema';
import { endpointBodySchema, notifySchema, subscribeSchema } from '../validators/push.schema';
import { authenticationVerifySchema, emptySchema } from '../validators/webauthn.schema';
import { pushLimiter } from './push.routes';

/** The account a sign-in / register request is about: normalized mobile, or the admin username. */
function accountOf(req: Request): string {
  const body = (req.body ?? {}) as { mobile?: unknown; username?: unknown };
  if (typeof body.mobile === 'string') return normalizeMobile(body.mobile);
  if (typeof body.username === 'string') return `admin:${body.username.trim().toLowerCase()}`;
  return '';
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

export const authRouter = Router();

authRouter.post('/register', signInLimiter, validate(registerSchema), asyncHandler(register));
authRouter.post('/login', signInLimiter, validate(loginSchema), asyncHandler(login));
authRouter.post('/admin/login', signInLimiter, validate(adminLoginSchema), asyncHandler(adminLogin));
authRouter.post('/logout', asyncHandler(logout));
// R13 AC1a: needs a valid session (it changes the account). Pending users and the admin may use it too.
authRouter.post('/logout-all', requireAuth, asyncHandler(logoutAll));
authRouter.get('/me', requireAuth, asyncHandler(me));

/** /api/me — the signed-in user's own account (R13 AC4). */
export const meRouter = Router();
meRouter.param('id', objectIdParam); // v13.4: malformed id → 404

meRouter.use(requireAuth, requireUser);
meRouter.put('/', validate(updateMeSchema), asyncHandler(updateMe));
meRouter.put('/pin', validate(changePinSchema), asyncHandler(changePin));
meRouter.post('/verify-pin', validate(verifyPinSchema), asyncHandler(verifyPin));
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
// Personal preferences — Safe to spend and upcoming payments (R43 AC2, v12).
// Get started checklist (R52 AC2, v14.1): group data, so an active member only.
meRouter.get('/setup', requireMember, asyncHandler(getMySetup));
meRouter.put('/prefs', validate(prefsSchema), asyncHandler(updatePrefs));
