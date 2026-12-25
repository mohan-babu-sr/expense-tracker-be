import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { toJsonOptionsWithout } from './to-json';

export const USER_ROLES = ['owner', 'member'] as const;
export const USER_STATUSES = ['pending', 'active', 'disabled'] as const;
export type UserRole = (typeof USER_ROLES)[number];
export type UserStatus = (typeof USER_STATUSES)[number];

/** Indian mobile number, 10 digits starting 6–9 (R13 AC2). Shared with the zod schemas. */
export const MOBILE_PATTERN = /^[6-9]\d{9}$/;

/** Fields used by the sign-in lockout (services/lockout.ts) — shared with Admin. */
export interface Lockable {
  failedAttempts: number;
  lockedUntil: Date | null;
  /** Locks in a row (R13 AC3 v13.2): 1st 15 min, 2nd 1 h, 3rd+ 24 h. Back to 0 after a correct secret. */
  lockCount: number;
  /** Bumped to invalidate every existing session of this account (design §8.1). */
  tokenVersion: number;
}

/** What this person wants notifications about — account-wide, for all their devices (R28 AC2, design §16.2). */
export interface NotifyPrefs {
  budget: boolean;
  /** Month recap on the 1st (R32 AC3, v10). Mongoose default → on for existing users. */
  recap: boolean;
}

/** Safe to spend and upcoming payments (R43 AC2, design §21.6): ignore them / show a separate line / subtract them. */
export const SAFE_TO_SPEND_MODES = ['ignore', 'show', 'subtract'] as const;
export type SafeToSpendMode = (typeof SAFE_TO_SPEND_MODES)[number];

/** Personal app preferences (v12). Mongoose defaults fill it for existing users — no migration. */
export interface UserPrefs {
  safeToSpend: SafeToSpendMode;
}

/** Get started's steps (R52) and what became of the list (R105 AC1). */
export const SETUP_STEPS = ['salary', 'expense', 'limits', 'regular', 'goal', 'reminders'] as const;
export const SETUP_STATES = ['open', 'done', 'hidden'] as const;
/** v19.7 (R105, design §64): only for the group it names; another group starts a new list. */
export interface UserSetup {
  groupId: Types.ObjectId;
  state: (typeof SETUP_STATES)[number];
  skipped: (typeof SETUP_STEPS)[number][];
}

/** v17.6 (R81 AC7, design §41.1): how someone came to have no group. */
export const GROUP_EXIT_REASONS = ['left', 'removed'] as const;
export interface GroupExit {
  groupName: string;
  reason: (typeof GROUP_EXIT_REASONS)[number];
  at: Date;
}

/** A person who signs in with mobile + PIN — design §8.2 (R13). One group per user. */
export interface IUser extends Lockable {
  name: string;
  mobile: string;
  /** bcrypt hash of the PIN — the PIN itself is never stored (NFR4). */
  pinHash: string;
  /**
   * The group they belong to (or asked to join, while pending). v17.6 (R81 AC7, design §41.1): null = "no group yet"
   * — they left or were removed; `role: 'member'`, `joinedAt` and `monthlyLimit` null.
   */
  groupId: Types.ObjectId | null;
  /** v17.6 (R81 AC7): why they have no group (the line on the "no group yet" page); null once they are in one again. */
  groupExit: GroupExit | null;
  role: UserRole;
  status: UserStatus;
  /** Monthly spending limit set by the group owner; null = no limit (R15, design §10.1). */
  monthlyLimit: number | null;
  /** Notification choices (R28). Mongoose defaults fill it for existing users — no migration. */
  notify: NotifyPrefs;
  /** R43 AC2 (v12). */
  prefs: UserPrefs;
  /** Missing = Home never showed the list since v19.7. */
  setup?: UserSetup | null;
  /**
   * When they became an active member of their CURRENT group (R17 AC6 v13.4, design §23.2): salaries are expected
   * from this month on. null = account from before v13.4 → `createdAt` is used.
   */
  joinedAt: Date | null;
  /** Enabled again by the admin (v18.2, R89 AC10): no salaries expected before this month. Not used for who joined earliest. */
  salaryFrom?: Date | null;
  /**
   * Verified email for "Forgot PIN" (R61, design §27.2). Only ever set after the right email code, so there is no
   * separate "verified" flag. Lower case. null = none (every account from before v15.0, until they add one).
   */
  email: string | null;
  /** When `email` was verified (R61). */
  emailVerifiedAt: Date | null;
  /**
   * Terms + Privacy agreed at sign-up (R78 AC4, design §38.5): when, and which `LEGAL.version` of the texts. null =
   * an account from before v17.3 (nothing is shown to them, R78 AC5; the owner fills these by hand, §38.6).
   */
  consentAt: Date | null;
  consentVersion: number | null;
  /** Added by the admin (v18.4, R91 AC5): asked to agree at the first sign-in; PUT /me/consent clears it. */
  mustAgree: boolean;
}

export type UserDoc = HydratedDocument<IUser>;

const userSchema = new Schema<IUser>(
  {
    name: { type: String, required: true, trim: true, maxlength: 40 },
    mobile: { type: String, required: true, unique: true, match: MOBILE_PATTERN },
    pinHash: { type: String, required: true },
    groupId: { type: Schema.Types.ObjectId, ref: 'Group', default: null }, // v17.6: null = no group yet (R81)
    groupExit: {
      type: new Schema<GroupExit>(
        {
          groupName: { type: String, required: true },
          reason: { type: String, enum: GROUP_EXIT_REASONS, required: true },
          at: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    role: { type: String, enum: USER_ROLES, required: true, default: 'member' },
    status: { type: String, enum: USER_STATUSES, required: true, default: 'pending' },
    monthlyLimit: { type: Number, default: null, min: 0.01 },
    failedAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    lockCount: { type: Number, default: 0 },
    tokenVersion: { type: Number, default: 0 },
    notify: {
      budget: { type: Boolean, default: true },
      recap: { type: Boolean, default: true }, // R32 (v10): month recap
    },
    prefs: {
      safeToSpend: { type: String, enum: SAFE_TO_SPEND_MODES, default: 'ignore' },
    },
    setup: {
      type: new Schema<UserSetup>(
        {
          groupId: { type: Schema.Types.ObjectId, required: true },
          state: { type: String, enum: SETUP_STATES, required: true },
          skipped: { type: [String], enum: SETUP_STEPS, default: [] },
        },
        { _id: false },
      ),
    },
    joinedAt: { type: Date, default: null },
    salaryFrom: { type: Date },
    email: { type: String, default: null, trim: true, lowercase: true, maxlength: 254 },
    emailVerifiedAt: { type: Date, default: null },
    consentAt: { type: Date, default: null },
    consentVersion: { type: Number, default: null },
    mustAgree: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    toJSON: toJsonOptionsWithout('pinHash', 'failedAttempts', 'lockedUntil', 'lockCount', 'tokenVersion'),
  },
);

userSchema.index({ groupId: 1, status: 1 }); // members / pending list of a group
// R61 AC4: one account per email. Partial — most accounts have no email (null), and those must not clash.
userSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } });

export const User = model<IUser>('User', userSchema);
