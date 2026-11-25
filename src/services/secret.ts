import bcrypt from 'bcryptjs';
import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Hashing for PINs and the admin password (design §8.1, NFR4).
 * bcryptjs = pure JavaScript bcrypt: no native build step, so it installs cleanly on Render.
 * Cost 10 ≈ 50–100 ms per hash — slow enough to make guessing expensive, fast enough for sign-in.
 */
const COST = 10;

export const hashSecret = (plain: string): Promise<string> => bcrypt.hash(plain, COST);

export const compareSecret = (plain: string, hash: string): Promise<boolean> => bcrypt.compare(plain, hash);

/**
 * Compared against when the mobile number / username doesn't exist, so "unknown account" takes as long as
 * "wrong PIN" — response time then doesn't reveal which accounts exist.
 */
export const DUMMY_HASH = bcrypt.hashSync('not-a-real-pin', COST);

/**
 * Constant-time check of a shared key sent in a header (R28 cron key, R29 backup key). Hashing both sides first
 * makes them the same length, which `timingSafeEqual` requires, without leaking the real key's length.
 */
export function keyMatches(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== 'string' || !expected) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
