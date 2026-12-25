import { z } from 'zod';
import { GROUP_CODE_PATTERN } from '../models/group.model';
import { MOBILE_PATTERN, SAFE_TO_SPEND_MODES, SETUP_STATES, SETUP_STEPS } from '../models/user.model';

/**
 * Accepts the ways people type a number — "98765 43210", "+91 98765-43210", "098765…" — and keeps the
 * 10 digits, so the same phone can't register twice in different formats.
 */
export const normalizeMobile = (value: string): string =>
  value.replace(/[\s()-]/g, '').replace(/^(?:\+?91|0)(?=\d{10}$)/, '');

export const mobile = z
  .string({ error: 'Mobile number is required' })
  .transform(normalizeMobile)
  .pipe(z.string().regex(MOBILE_PATTERN, 'Enter a 10-digit mobile number starting with 6, 7, 8 or 9'));

/**
 * R13 AC2 v13.2: one repeated digit (1111) or a straight run up or down (1234, 0123, 9876, 654321) is the first thing
 * anyone tries. Client twin: client/src/app/shared/utils/validators.ts.
 */
export function isEasyPin(pin: string): boolean {
  const d = [...pin].map(Number);
  const steps = d.slice(1).map((x, i) => x - d[i]);
  return steps.every((s) => s === 0) || steps.every((s) => s === 1) || steps.every((s) => s === -1);
}

/** New PINs (R13 AC2). */
export const newPin = z
  .string({ error: 'PIN is required' })
  .regex(/^\d{4,6}$/, 'PIN must be 4 to 6 digits')
  .refine((p) => !isEasyPin(p), 'This PIN is too easy to guess — avoid 1111 or 1234');

/** Entered PINs / passwords are only length-checked: a wrong format should get the same generic answer. */
export const enteredSecret = z.string({ error: 'Required' }).min(1, 'Required').max(72); // bcrypt uses max 72 bytes

export const personName = z.string().trim().min(1, 'Name is required').max(40, 'Name must be at most 40 characters');
export const groupName = z.string().trim().min(1, 'Group name is required').max(40, 'Group name must be at most 40 characters');
export const groupCode = z
  .string({ error: 'Group code is required' })
  .trim()
  .regex(GROUP_CODE_PATTERN, 'Code must be 6–20 letters, digits or "-"');

/** POST /auth/register (R13 AC2). */
export const registerSchema = z.object({
  name: personName,
  mobile,
  pin: newPin,
  group: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('create'), name: groupName, code: groupCode }),
    z.object({ mode: z.literal('join'), code: groupCode }),
  ]),
});
export type RegisterBody = z.infer<typeof registerSchema>;

/** R61: an email address — trimmed, lower case (one account per address however it's typed). */
export const email = z
  .string({ error: 'Email is required' })
  .trim()
  .toLowerCase()
  .max(254, 'Email must be at most 254 characters')
  .pipe(z.email('Enter a valid email address'));

/** R61 AC2: the 6-digit email code. */
export const emailCode = z.string({ error: 'Enter the 6-digit code' }).trim().regex(/^\d{6}$/, 'Enter the 6-digit code');

/** POST /auth/register/start (R61 AC4) — today's register form + email. */
export const registerStartSchema = registerSchema.extend({
  email,
  /** The `LEGAL.version` of the Terms + Privacy the person ticked (R78 AC4, design §38.5). Missing = an older app:
   * the route answers with the reload words before this schema runs (`requireConsent`). */
  consentVersion: z.number({ error: 'Tick the box to continue' }).int().min(1).max(1000),
});
export type RegisterStartBody = z.infer<typeof registerStartSchema>;

/**
 * R61 AC5: "mobile number or email" in one field. 10 digits after normalizing → a mobile number, else it must be an
 * email address.
 */
export const account = z
  .string({ error: 'Enter your mobile number or email' })
  .trim()
  .min(1, 'Enter your mobile number or email')
  .max(254, 'Enter a 10-digit mobile number or an email address')
  .transform((value, ctx): { mobile: string } | { email: string } => {
    const asMobile = normalizeMobile(value);
    if (MOBILE_PATTERN.test(asMobile)) return { mobile: asMobile };
    const asEmail = email.safeParse(value);
    if (asEmail.success) return { email: asEmail.data };
    ctx.addIssue({ code: 'custom', message: 'Enter a 10-digit mobile number or an email address' });
    return z.NEVER;
  });

/** POST /auth/forgot-pin (R61 AC5 step 1). */
export const forgotPinSchema = z.object({ account });
export type ForgotPinBody = z.infer<typeof forgotPinSchema>;

/** POST /auth/reset-pin (R61 AC5 step 2). */
export const resetPinByCodeSchema = z.object({ account, code: emailCode, newPin });
export type ResetPinByCodeBody = z.infer<typeof resetPinByCodeSchema>;

/** POST /me/email/start (R61 AC7) — current PIN first, then the new address. */
export const emailStartSchema = z.strictObject({ pin: enteredSecret, email });
export type EmailStartBody = z.infer<typeof emailStartSchema>;

/** PUT /me/consent (R91 AC5–AC6): the version of the texts shown on the page. */
export const consentSchema = z.strictObject({ version: z.number().int().min(1).max(1000) });
export type ConsentBody = z.infer<typeof consentSchema>;

/** POST /me/email/verify (R61 AC7). */
export const emailVerifySchema = z.strictObject({ code: emailCode });
export type EmailVerifyBody = z.infer<typeof emailVerifySchema>;

/** POST /auth/register/verify (R61 AC4). */
export const registerVerifySchema = z.object({ email, code: emailCode, signUpToken: z.string().max(100) });
export type RegisterVerifyBody = z.infer<typeof registerVerifySchema>;

/** POST /auth/sign-in/email/start (R63 AC2). */
export const signInEmailStartSchema = z.strictObject({ email });
export type SignInEmailStartBody = z.infer<typeof signInEmailStartSchema>;

/** POST /auth/sign-in/email/verify (R63 AC2). */
export const signInEmailVerifySchema = z.strictObject({ email, code: emailCode });
export type SignInEmailVerifyBody = z.infer<typeof signInEmailVerifySchema>;

/** POST /auth/login (R13 AC3). */
export const loginSchema = z.object({ mobile, pin: enteredSecret });
export type LoginBody = z.infer<typeof loginSchema>;

/** POST /auth/admin/login (R13 AC5). */
export const adminLoginSchema = z.object({
  username: z.string({ error: 'Username is required' }).trim().toLowerCase().min(1, 'Username is required').max(50),
  password: enteredSecret,
});
export type AdminLoginBody = z.infer<typeof adminLoginSchema>;

/**
 * PUT /me — strictObject: sending `mobile` or `groupId` is a 400, not silently ignored,
 * because users may not change them (R13 AC4).
 */
export const updateMeSchema = z.strictObject({ name: personName });

/** PUT /me/prefs (R43 AC2, design §21.3) — personal app preferences. */
export const prefsSchema = z.strictObject({ safeToSpend: z.enum(SAFE_TO_SPEND_MODES) });
export type PrefsBody = z.infer<typeof prefsSchema>;

/** PUT /me/setup (v19.7, R105 AC1): Get started as this member left it. */
export const setupSchema = z.strictObject({ state: z.enum(SETUP_STATES), skipped: z.array(z.enum(SETUP_STEPS)).max(SETUP_STEPS.length) });
export type SetupBody = z.infer<typeof setupSchema>;
export type UpdateMeBody = z.infer<typeof updateMeSchema>;

/** PUT /me/pin (R13 AC4). `endpoint`: this device's notifications, which stay on (v18.2, R89 AC3). */
export const changePinSchema = z.strictObject({ currentPin: enteredSecret, newPin, endpoint: z.string().max(1000).optional() });
export type ChangePinBody = z.infer<typeof changePinSchema>;

/** POST /me/verify-pin (R22 AC2) — re-enter the sign-in PIN to show hidden salaries. */
export const verifyPinSchema = z.strictObject({ pin: enteredSecret });
export type VerifyPinBody = z.infer<typeof verifyPinSchema>;
