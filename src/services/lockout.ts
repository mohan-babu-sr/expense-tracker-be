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

const isLocked = (account: Pick<Lockable, 'lockedUntil'>): boolean => !!account.lockedUntil && account.lockedUntil > new Date();

/** More rounds than a burst needs: every lost round means another try took a place, and the 5th place locks. */
const MAX_CLAIM_ROUNDS = 25;

/**
 * v19.3 (R101, design §60): takes one of the 5 places BEFORE the slow comparison, so tries sent at the same moment can't
 * all be compared. The update only succeeds if count and lock are still what was read; otherwise it reads again. The 5th place
 * sets the lock at once. Returns the lock as it stands after this try, null when the account is gone. Throws 423 when locked.
 */
async function claimTry(
  model: LockableModel,
  account: LockableAccount,
): Promise<{ lockedUntil: Date | null; isLast: boolean } | null> {
  let seen: Lockable | null = account;
  for (let round = 0; round < MAX_CLAIM_ROUNDS && seen; round++) {
    if (isLocked(seen)) throw lockedError(seen.lockedUntil!);
    const isLast = (seen.failedAttempts ?? 0) + 1 >= MAX_FAILED_ATTEMPTS;
    const { count, minutes } = nextLock(seen);
    const until = new Date(Date.now() + minutes * 60_000);
    const { modifiedCount } = await model.updateOne(
      // `?? null` also matches old accounts without the field.
      { _id: account._id, failedAttempts: seen.failedAttempts ?? null, lockedUntil: seen.lockedUntil ?? null },
      isLast ? { $set: { failedAttempts: 0, lockedUntil: until, lockCount: count } } : { $inc: { failedAttempts: 1 } },
    );
    if (modifiedCount) return { lockedUntil: isLast ? until : (seen.lockedUntil ?? null), isLast };
    seen = await model.findById(account._id, { failedAttempts: 1, lockedUntil: 1, lockCount: 1 }).lean<Lockable>();
  }
  if (!seen) return null;
  throw new HttpError(429, 'Too many tries. Please wait a minute and try again.');
}

/**
 * Checks a PIN / password with lockout (design §8.1, §60). Throws:
 * - 423 if the account is locked (before even comparing — so guessing stops completely),
 * - `wrongError()` if the account doesn't exist or the secret is wrong (the try stays counted),
 * - 423 when this wrong try was the 5th.
 * On success, resets the counter.
 */
export async function verifySecretWithLockout(
  model: LockableModel,
  account: LockableAccount | null,
  plain: string,
  hash: string | undefined,
  wrongError: () => HttpError,
): Promise<void> {
  const claimed = account && (await claimTry(model, account));

  // Compared for an unknown account too, so the answer takes about as long.
  const ok = await compareSecret(plain, hash ?? DUMMY_HASH);
  if (!account || !claimed || !ok) throw claimed?.isLast ? lockedError(claimed.lockedUntil!) : wrongError();

  // Only if the lock is still the one this try saw or set: a lock from someone else's wrong tries meanwhile stays.
  await model.updateOne(
    { _id: account._id, lockedUntil: claimed.lockedUntil },
    { $set: { failedAttempts: 0, lockedUntil: null, lockCount: 0 } },
  );
}
