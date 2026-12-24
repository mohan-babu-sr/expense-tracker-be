import { Router } from 'express';
import {
  loginOptions,
  loginVerify,
  registerOptions,
  registerVerify,
} from '../controllers/webauthn.controller';
import { asyncHandler } from '../middleware/async-handler';
import { requireAuth, requireUser } from '../middleware/auth';
import { validate } from '../middleware/validate';
import {
  authenticationVerifySchema,
  emptySchema,
  registerOptionsSchema,
  registerVerifySchema,
} from '../validators/webauthn.schema';
import { ipKeyGenerator } from 'express-rate-limit';
import { makeLimiter, pinLimiter } from '../middleware/rate-limit';

/**
 * Passkey sign-in limit (v13.3, SEC-AUTH-002): 20 FAILED requests per 15 min per IP + passkey id (options requests
 * have none). Not one shared per-IP bucket — behind the Vercel rewrite that would let one person block everyone.
 */
const passkeySignInLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => {
    const id = (req.body as { response?: { id?: unknown } } | undefined)?.response?.id;
    return `${ipKeyGenerator(req.ip ?? '')}|${typeof id === 'string' ? id.slice(0, 200) : 'options'}`;
  },
  skipSuccessfulRequests: true,
  message: 'Too many attempts. Please wait 15 minutes and try again.',
});

/**
 * /api/webauthn — passkey set up and sign-in (R26, design §15.3).
 * The salary unlock and the device list live under /api/me (auth.routes.ts).
 */
export const webauthnRouter = Router();

// Sign-in: public, rate-limited like PIN sign-in (failed requests count).
webauthnRouter.post('/login/options', passkeySignInLimiter, validate(emptySchema), asyncHandler(loginOptions));
webauthnRouter.post('/login/verify', passkeySignInLimiter, validate(authenticationVerifySchema), asyncHandler(loginVerify));

// Set up: a signed-in user (pending users too — like Change PIN).
webauthnRouter.post(
  '/register/options',
  requireAuth,
  requireUser,
  pinLimiter,
  validate(registerOptionsSchema),
  asyncHandler(registerOptions),
);
webauthnRouter.post(
  '/register/verify',
  requireAuth,
  requireUser,
  validate(registerVerifySchema),
  asyncHandler(registerVerify),
);
