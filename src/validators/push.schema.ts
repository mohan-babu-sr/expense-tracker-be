import { z } from 'zod';
import { env } from '../config/env';
import { isoDateSchema } from './common.schema';

/** Request bodies for notifications — design §16.3 (R28). */

const base64url = z.string().regex(/^[A-Za-z0-9_-]+={0,2}$/, 'Must be base64url');

/**
 * v19.2 (R100 AC6): the browsers' own push services — Google (Chrome, Android, Samsung, Brave), Apple, Microsoft (Edge), Mozilla.
 * The server posts to this address, so it must never be one somebody made up. A test server may use `push.example.test`.
 */
const PUSH_HOSTS = ['googleapis.com', 'google.com', 'push.apple.com', 'notify.windows.com', 'push.services.mozilla.com'];

export function isPushService(endpoint: string): boolean {
  try {
    const { protocol, hostname, port } = new URL(endpoint);
    if (protocol !== 'https:' || port) return false;
    if (env.PUSH_DRY_RUN && hostname === 'push.example.test') return true;
    return PUSH_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

/** An address already saved (turn off, test, sign out): any https one, so an old row can still be removed. */
export const endpointSchema = z
  .string()
  .trim()
  .max(1000, 'Endpoint is too long')
  .refine((v) => {
    try {
      return new URL(v).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Endpoint must be an https URL');

/** POST /me/push-subscriptions — `PushSubscription.toJSON()` from the browser (expirationTime ignored). */
export const subscribeSchema = z.strictObject({
  subscription: z.looseObject({
    endpoint: endpointSchema.refine(isPushService, 'Not a known notification service'),
    keys: z.looseObject({
      p256dh: base64url.min(80).max(100),
      auth: base64url.min(16).max(32),
    }),
  }),
  deviceName: z.string().trim().min(1, 'Device name is required').max(40),
});
export type SubscribeBody = z.infer<typeof subscribeSchema>;

/** DELETE /me/push-subscriptions and POST /me/push-subscriptions/test */
export const endpointBodySchema = z.strictObject({ endpoint: endpointSchema });
export type EndpointBody = z.infer<typeof endpointBodySchema>;

/**
 * PUT /me/notify (R28 AC2, R32) — the dialog sends the whole form. Not strict: an installed app from before v18.4 still sends
 * `upcoming`, `daysBefore` and `join`, which nothing reads (R91 AC9); they are dropped here.
 */
export const notifySchema = z.object({
  budget: z.boolean(),
  // R32 (v10). Optional: a very old app doesn't send it.
  recap: z.boolean().optional(),
});
export type NotifyBody = z.infer<typeof notifySchema>;

/** POST /push/daily?dryRun=1 */
export const dailyQuerySchema = z.strictObject({
  dryRun: z
    .enum(['0', '1', 'true', 'false'])
    .optional()
    .transform((v) => v === '1' || v === 'true'),
  /** Tests only (server started with PUSH_DRY_RUN): run as if today were this date. */
  date: isoDateSchema.optional(),
});
export type DailyQuery = z.infer<typeof dailyQuerySchema>;

/** POST /auth/logout — optional: this device's endpoint, so its notifications stop (R28 AC7). */
export const logoutSchema = z.object({ pushEndpoint: endpointSchema.optional() }).catch({});
