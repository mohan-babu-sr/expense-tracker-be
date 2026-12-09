import type { Model, Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import type { Lockable } from '../models/user.model';
import { DUMMY_HASH, compareSecret } from './secret';

/**
 * R13 AC3: 5 wrong PINs → locked. v13.2 (design §8.1): locks in a row grow — 15 min, then 1 h, then 24 h — so a
 * 4-digit PIN can't be guessed by patiently waiting out each lock (~5 tries a day instead of ~480). The count starts
 * again after a correct secret, a passkey sign-in, an admin PIN reset, or when the last lock ended > 24 h ago.
 * Same rule for the admin password.
 */
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_STEPS_MINUTES = [15, 60, 24 * 60] as const;
const FORGET_AFTER_MS = 24 * 60 * 60_000;

/** How long the next lock lasts, and its number in the row. */
export function nextLock(previous: Pick<Lockable, 'lockCount' | 'lockedUntil'>, now = Date.now()): { count: number; minutes: number } {
  const stale = !previous.lockedUntil || previous.lockedUntil.getTime() < now - FORGET_AFTER_MS;
  const count = (stale ? 0 : previous.lockCount ?? 0) + 1;
  return { count, minutes: LOCK_STEPS_MINUTES[Math.min(count, LOCK_STEPS_MINUTES.length) - 1] };
}

/** Any model with the Lockable fields (User, Admin). `any` keeps Mongoose's generics out of the way. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Model<IUser> / Model<IAdmin> aren't assignable to one Model<T>
type LockableModel = Model<any>;
type LockableAccount = Lockable & { _id: Types.ObjectId };

function lockedError(until: Date): HttpError {
  const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60_000));
  const hours = Math.ceil(minutes / 60);
  const wait = minutes > 60 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${minutes} minute${minutes === 1 ? '' : 's'}`;
  return new HttpError(423, `Too many wrong attempts. Try again in ${wait}.`, undefined, {
    lockedUntil: until.toISOString(),
  });
}

/**
 * Checks a PIN / password with lockout (design §8.1). Throws:
 * - 423 if the account is locked (before even comparing — so guessing stops completely),
 * - `wrongError()` if the account doesn't exist or the secret is wrong (counts a failed attempt),
 * - 423 when this failure reaches the limit.
 * On success, resets the counter.
 */
export async function verifySecretWithLockout(
  model: LockableModel,
  account: LockableAccount | null,
  plain: string,
  hash: string | undefined,
  wrongError: () => HttpError,
): Promise<void> {
  if (account?.lockedUntil && account.lockedUntil > new Date()) throw lockedError(account.lockedUntil);

  const ok = await compareSecret(plain, hash ?? DUMMY_HASH);
  if (!account || !ok) {
    if (account) {
      // $inc is atomic, so parallel wrong attempts can't "lose" a count.
      const updated = await model
        .findByIdAndUpdate(account._id, { $inc: { failedAttempts: 1 } }, { returnDocument: 'after' })
        .lean<Lockable>();
      if (updated && updated.failedAttempts >= MAX_FAILED_ATTEMPTS) {
        const { count, minutes } = nextLock(updated);
        const until = new Date(Date.now() + minutes * 60_000);
        await model.updateOne({ _id: account._id }, { $set: { failedAttempts: 0, lockedUntil: until, lockCount: count } });
        throw lockedError(until);
      }
    }
    throw wrongError();
  }

  if (account.failedAttempts > 0 || account.lockedUntil || account.lockCount) {
    await model.updateOne({ _id: account._id }, { $set: { failedAttempts: 0, lockedUntil: null, lockCount: 0 } });
  }
}
