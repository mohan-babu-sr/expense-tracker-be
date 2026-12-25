import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { Types } from 'mongoose';
import { env } from '../config/env';
import { HttpError } from '../middleware/error-handler';
import {
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_TTL_MS,
  EmailCode,
  type EmailCodeDoc,
  type EmailCodePurpose,
} from '../models/email-code.model';
import { codeMail } from './mail-templates';
import { claimDailySlot, sendMail } from './mailer';

/**
 * 6-digit email codes (R61 AC2, design §27.3). Why an HMAC and not bcrypt: a code lives 10 minutes and allows 5 tries,
 * so slowing down an offline guess buys nothing — but the code must still never be stored as plain text (AC10).
 * Keyed with JWT_SECRET, so a leaked database alone can't check guesses.
 */
export const RESEND_GAP_MS = 60_000;
export const CODES_PER_ADDRESS_PER_DAY = 5;
/**
 * v19.4 (R102 AC1, design §61.1): sign-up codes get at most 40% of the day's emails (100 of 250). Anyone can ask for one without an
 * account, so made-up sign-ups must not use up the emails people need to get into their account.
 */
const SIGN_UP_MAILS_PER_DAY = Math.floor(env.MAIL_DAILY_LIMIT * 0.4);

const hashCode = (purpose: EmailCodePurpose, email: string, code: string): string =>
  createHmac('sha256', env.JWT_SECRET).update(`${purpose}:${email}:${code}`).digest('hex');

/** The per-address counter key holds a hash, not the address: mail_log stays free of personal data. */
const addressKey = (email: string): string => `code:${createHash('sha256').update(email).digest('hex').slice(0, 32)}`;

const codeError = (message: string): HttpError => new HttpError(400, message, { code: message });
/** For callers that must answer exactly like a wrong code (e.g. reset-pin for an unknown account, R61 AC5). */
export const wrongCodeError = (): HttpError => codeError(CODE_WRONG);
export const CODE_EXPIRED = 'This code has expired — ask for a new one';
export const CODE_WRONG = "That code isn't right";
export const CODE_USED_UP = 'Too many wrong codes — ask for a new one';
export const RESEND_TOO_SOON = 'Wait a moment before asking for another code';
export const TOO_MANY_CODES = 'Too many codes today — try again tomorrow';
export const NO_MORE_SIGN_UPS = "We can't send more sign-up codes today. Please try again tomorrow.";

export interface IssueOptions {
  userId?: Types.ObjectId | null;
  /** `register` only: the checked sign-up to create when the code is right. */
  data?: Record<string, unknown> | null;
  tokenHash?: string;
}

/** The token is random (32 bytes), so a plain hash is enough to keep it out of the database. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/**
 * Creates (or replaces) the code for (purpose, email) and emails it. Throws 429 when asked again within 60 s or after
 * 5 codes to this address today or when the day's sign-up codes are used up, 503 when the app can't send email. The resend gap is checked first so a too-early
 * resend doesn't use up one of the day's 5 codes.
 */
export async function issueCode(purpose: EmailCodePurpose, email: string, options: IssueOptions = {}): Promise<void> {
  const existing = await EmailCode.findOne({ purpose, email }, { createdAt: 1 }).lean();
  if (existing && Date.now() - existing.createdAt.getTime() < RESEND_GAP_MS) {
    throw new HttpError(429, RESEND_TOO_SOON, undefined, {
      retryAfter: Math.ceil((existing.createdAt.getTime() + RESEND_GAP_MS - Date.now()) / 1000),
    });
  }
  if (!(await claimDailySlot(addressKey(email), CODES_PER_ADDRESS_PER_DAY))) throw new HttpError(429, TOO_MANY_CODES);
  if (purpose === 'register' && !(await claimDailySlot('sign-up', SIGN_UP_MAILS_PER_DAY))) throw new HttpError(429, NO_MORE_SIGN_UPS);

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const now = new Date();
  const userId = options.userId ?? null;
  // A user changing their email has at most one pending address: a code to an earlier one stops working.
  if (userId) await EmailCode.deleteMany({ purpose, userId, email: { $ne: email } });
  await EmailCode.findOneAndUpdate(
    { purpose, email },
    {
      $set: {
        userId,
        codeHash: hashCode(purpose, email, code),
        attempts: 0,
        data: options.data ?? null,
        tokenHash: options.tokenHash ?? null,
        expiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MS),
        createdAt: now,
      },
    },
    { upsert: true },
  );
  try {
    await sendMail(codeMail(email, purpose, code));
  } catch (err) {
    // Not sent → remove it, so the 60 s resend gap doesn't block trying again.
    await EmailCode.deleteOne({ purpose, email });
    throw err;
  }
}

/**
 * Checks a typed code. Right → the code is deleted (works once) and its document returned. Wrong → the try stays counted;
 * the 5th wrong try uses the code up. `query` finds the pending code: by email (a sign-up: and its token), or by user for an email change.
 * v19.4 (R102 AC6): the try is counted BEFORE comparing, in one conditional update, so many tries at the same moment
 * can't get more than 5 comparisons (as the PIN, services/lockout.ts).
 */
export async function checkCode(
  query: { purpose: EmailCodePurpose; email: string; tokenHash?: string } | { purpose: EmailCodePurpose; userId: Types.ObjectId },
  code: string,
): Promise<EmailCodeDoc> {
  // The TTL monitor runs about once a minute, so an expired document may still be there.
  const live = { ...query, expiresAt: { $gt: new Date() } };
  const doc = await EmailCode.findOneAndUpdate(
    { ...live, attempts: { $lt: EMAIL_CODE_MAX_ATTEMPTS } },
    { $inc: { attempts: 1 } },
    { returnDocument: 'after' },
  );
  if (!doc) throw codeError((await EmailCode.exists(live)) ? CODE_USED_UP : CODE_EXPIRED);

  const given = Buffer.from(hashCode(doc.purpose, doc.email, code), 'hex');
  const stored = Buffer.from(doc.codeHash, 'hex');
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
    throw codeError(doc.attempts >= EMAIL_CODE_MAX_ATTEMPTS ? CODE_USED_UP : CODE_WRONG);
  }

  // Delete = "used". If a parallel request already used it, deletedCount is 0 → treat as gone.
  const { deletedCount } = await EmailCode.deleteOne({ _id: doc._id });
  if (!deletedCount) throw codeError(CODE_EXPIRED);
  return doc;
}
