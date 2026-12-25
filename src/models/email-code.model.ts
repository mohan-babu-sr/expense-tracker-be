import { HydratedDocument, Schema, Types, model } from 'mongoose';

/** What a code is for (R61, design §27.2). */
export const EMAIL_CODE_PURPOSES = ['register', 'reset', 'email-change', 'sign-in'] as const; // v15.2: + sign-in (R63)
export type EmailCodePurpose = (typeof EMAIL_CODE_PURPOSES)[number];

/** How long a code works (R61 AC2). */
export const EMAIL_CODE_TTL_MS = 10 * 60_000;
/** Wrong tries before a code is used up (R61 AC2). */
export const EMAIL_CODE_MAX_ATTEMPTS = 5;

/**
 * One live email code per (purpose, email) — design §27.2. Asking again replaces the document, so the older code
 * stops working. The code itself is never stored: only an HMAC of it. Mongo's TTL index deletes expired codes.
 */
export interface IEmailCode {
  purpose: EmailCodePurpose;
  email: string;
  /** The account it belongs to; null for `register` (no account exists yet). */
  userId: Types.ObjectId | null;
  codeHash: string;
  attempts: number;
  /** `register` only: the already-checked sign-up (name, mobile, pinHash, group) to create once the code is right. */
  data: Record<string, unknown> | null;
  /** `register` only (v19.8, R106 AC1): SHA-256 of the token the asking device got; the code works only with it. */
  tokenHash: string | null;
  expiresAt: Date;
  createdAt: Date;
}

export type EmailCodeDoc = HydratedDocument<IEmailCode>;

const emailCodeSchema = new Schema<IEmailCode>({
  purpose: { type: String, enum: EMAIL_CODE_PURPOSES, required: true },
  email: { type: String, required: true, lowercase: true, trim: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  codeHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  data: { type: Schema.Types.Mixed, default: null },
  tokenHash: { type: String, default: null },
  expiresAt: { type: Date, required: true },
  createdAt: { type: Date, required: true, default: () => new Date() },
});

emailCodeSchema.index({ purpose: 1, email: 1 }, { unique: true });
emailCodeSchema.index({ purpose: 1, userId: 1 }); // email change: the pending code of the signed-in user
emailCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // TTL clean-up

export const EmailCode = model<IEmailCode>('EmailCode', emailCodeSchema, 'email_codes');
