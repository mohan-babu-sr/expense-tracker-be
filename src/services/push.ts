import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Types } from 'mongoose';
import * as webpush from 'web-push'; // an ES module without a default export since 4.0 (v20.2, design §69.3)
import { env } from '../config/env';
import { Notification, type NotificationKind } from '../models/notification.model';
import { PushLog } from '../models/push-log.model';
import { PushSubscription, type PushSubscriptionDoc } from '../models/push-subscription.model';
import { isPushService } from '../validators/push.schema';

/**
 * Web Push sending — design §16.4 (R28).
 * `web-push` encrypts each message for the device (aes128gcm) and signs the request with our VAPID key, so the
 * push service (Google / Apple / Microsoft) can deliver it but can't read it.
 */

if (env.PUSH_ENABLED) {
  webpush.setVapidDetails(env.VAPID_SUBJECT, env.VAPID_PUBLIC_KEY!, env.VAPID_PRIVATE_KEY!);
}

/** How long a push service keeps trying a device that is off: a reminder older than a day is stale. */
const PUSH_TTL_SECONDS = 24 * 60 * 60;
/** v19.2 (R100 AC6): a push service that doesn't answer must not hold up everybody else's reminders. */
const PUSH_TIMEOUT_MS = 10_000;

export interface PushMessage {
  title: string;
  body: string;
  /** In-app path opened when the notification is tapped, e.g. `/upcoming`. */
  url: string;
  /** Same tag = the new notification replaces the old one on the device (e.g. yesterday's reminders). */
  tag: string;
  /**
   * v17.9 (R84 AC1, design §44.1): which kind it is — `sendToUser` keeps a copy in the member's Notifications list.
   * Required, so a new sender can't forget it.
   */
  kind: NotificationKind;
}

/**
 * Kept in the list even when no device got them (v18.3, R90 AC2): somebody waits for the owner's answer, and an owner without
 * phone notifications would never hear of it. v19.0 (R98 AC5): `transfer`, it changed the person's own limit. v19.7 (R105 AC4): `expense`, it counts as theirs.
 */
const ALWAYS_IN_LIST: readonly NotificationKind[] = ['join', 'transfer', 'expense'];

/** A message without a kind: Settings › Send a test (`sendToEndpoint`) — never kept in the list. */
export type TestPushMessage = Omit<PushMessage, 'kind'>;

export interface SendResult {
  sent: number;
  failed: number;
  /** Subscriptions deleted because the push service said the device is gone (404 / 410). */
  removed: number;
}

/** A message recorded instead of sent when PUSH_DRY_RUN is on (tests only, design §16.8). */
export interface DryRunRecord extends TestPushMessage {
  kind?: NotificationKind;
  userId: string;
  devices: number;
}

/**
 * Dry run: print the record and append it as one JSON line to PUSH_OUTBOX_FILE (v17.2, design §37.4) — QA reads
 * that file the way it reads the mail outbox. Sync on purpose: test-only, and the order of lines stays exact.
 */
function recordDryRun(record: DryRunRecord): void {
  console.log(`[push dry-run] ${JSON.stringify(record)}`);
  const file = env.PUSH_OUTBOX_FILE!; // required with PUSH_DRY_RUN (env.ts)
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ ...record, sentAt: new Date().toISOString() })}\n`, 'utf8');
}

/**
 * The payload shape Angular's service worker (`ngsw-worker.js`) understands: it shows `notification`, and on tap
 * `onActionClick.default` focuses an open app window and navigates it to `url`, or opens a new one (R28 AC5).
 */
export function buildPayload(message: TestPushMessage): string {
  return JSON.stringify({
    notification: {
      title: message.title,
      body: message.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png', // monochrome status-bar icon on Android
      tag: message.tag,
      renotify: false,
      data: {
        onActionClick: {
          default: { operation: 'navigateLastFocusedOrOpen', url: message.url },
        },
      },
    },
  });
}

/**
 * Keeps the message in the user's Notifications list (v17.9, R84 AC1). Never throws into the sender: a failed write
 * only costs the list row, never the push itself (already sent).
 */
async function keepInList(userId: Types.ObjectId, message: PushMessage): Promise<void> {
  try {
    await Notification.create({ userId, kind: message.kind, title: message.title, body: message.body, url: message.url });
  } catch (err) {
    console.error('Keeping a notification in the list failed:', (err as Error).message);
  }
}

/** True when the push service says this subscription no longer exists (app uninstalled, permission revoked…). */
function isGone(err: unknown): boolean {
  return err instanceof webpush.WebPushError && (err.statusCode === 404 || err.statusCode === 410);
}

/** Sends to one device. Gone → the subscription is deleted (R28 AC8). Never logs the endpoint (a capability URL). */
async function sendToSubscription(sub: PushSubscriptionDoc, payload: string): Promise<'sent' | 'failed' | 'removed'> {
  if (!isPushService(sub.endpoint)) {
    console.error(`Push to subscription ${sub.id} skipped: not a known push service`); // saved before v19.2
    return 'failed';
  }
  try {
    await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, {
      TTL: PUSH_TTL_SECONDS,
      urgency: 'normal',
      timeout: PUSH_TIMEOUT_MS,
    });
    await PushSubscription.updateOne({ _id: sub._id }, { $set: { lastSuccessAt: new Date() } });
    return 'sent';
  } catch (err) {
    if (isGone(err)) {
      await PushSubscription.deleteOne({ _id: sub._id });
      return 'removed';
    }
    const status = err instanceof webpush.WebPushError ? err.statusCode : undefined;
    console.error(`Push to subscription ${sub.id} failed (status ${status ?? 'n/a'}):`, (err as Error).message);
    return 'failed';
  }
}

function tally(outcomes: Array<'sent' | 'failed' | 'removed'>): SendResult {
  return {
    sent: outcomes.filter((o) => o === 'sent').length,
    failed: outcomes.filter((o) => o === 'failed').length,
    removed: outcomes.filter((o) => o === 'removed').length,
  };
}

/**
 * Sends one message to every device of a user. With no devices it does nothing (all zeros).
 * v17.9 (R84 AC1, design §44.1): when at least one device accepted it, the message is also kept as ONE row in the
 * user's Notifications list (not one per device). Nobody accepted → no row, so a `sendOnce` retry writes it once —
 * except ALWAYS_IN_LIST kinds, which are never sent through `sendOnce`.
 */
export async function sendToUser(userId: Types.ObjectId, message: PushMessage): Promise<SendResult> {
  const always = ALWAYS_IN_LIST.includes(message.kind);
  if (always) await keepInList(userId, message);
  const subs = await PushSubscription.find({ userId });
  if (!subs.length) return { sent: 0, failed: 0, removed: 0 };
  let result: SendResult;
  if (env.PUSH_DRY_RUN) {
    recordDryRun({ ...message, userId: userId.toString(), devices: subs.length });
    result = { sent: subs.length, failed: 0, removed: 0 };
  } else if (!env.PUSH_ENABLED) {
    return { sent: 0, failed: subs.length, removed: 0 };
  } else {
    const payload = buildPayload(message);
    result = tally(await Promise.all(subs.map((s) => sendToSubscription(s, payload))));
  }
  if (result.sent > 0 && !always) await keepInList(userId, message);
  return result;
}

/** Sends to one specific device of a user (Settings → Send test notification, R28 AC6). Never kept in the list. */
export async function sendToEndpoint(
  userId: Types.ObjectId,
  endpoint: string,
  message: TestPushMessage,
): Promise<'sent' | 'failed' | 'removed' | 'not-found'> {
  const sub = await PushSubscription.findOne({ userId, endpoint });
  if (!sub) return 'not-found';
  if (env.PUSH_DRY_RUN) {
    recordDryRun({ ...message, userId: userId.toString(), devices: 1 });
    return 'sent';
  }
  if (!env.PUSH_ENABLED) return 'failed';
  return sendToSubscription(sub, buildPayload(message));
}

/** Every device of these users stops getting notifications (sign out of all devices, disable, delete — R28 AC7). */
export async function removeSubscriptionsOf(userId: Types.ObjectId, exceptEndpoint?: string): Promise<number> {
  const { deletedCount } = await PushSubscription.deleteMany({
    userId,
    ...(exceptEndpoint && { endpoint: { $ne: exceptEndpoint } }),
  });
  return deletedCount;
}

/** MongoDB duplicate-key error code. */
const DUPLICATE_KEY = 11000;

/**
 * Claims a "send once" key (design §16.2). True = ours to send; false = already sent earlier.
 * Claimed BEFORE sending so two runs at the same time can't both send it.
 */
export async function claim(key: string): Promise<boolean> {
  try {
    await PushLog.create({ key });
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === DUPLICATE_KEY) return false;
    throw err;
  }
}

/** Gives a claim back, so the next run retries (used when no device accepted the message). */
export async function unclaim(key: string): Promise<void> {
  await PushLog.deleteOne({ key });
}

/**
 * Claim + send + unclaim-on-failure in one step, for the reminder and budget services (T88, T89).
 * Returns null when the key was already claimed (nothing sent).
 */
export async function sendOnce(
  key: string,
  userId: Types.ObjectId,
  message: PushMessage,
): Promise<SendResult | null> {
  if (!(await claim(key))) return null;
  const result = await sendToUser(userId, message).catch(async (err) => {
    await unclaim(key);
    throw err;
  });
  // Nobody received it, but at least one device is still there and failed for a temporary reason → retry later.
  if (result.sent === 0 && result.failed > 0) await unclaim(key);
  return result;
}
