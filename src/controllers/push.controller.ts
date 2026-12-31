import type { Request, Response } from 'express';
import { env } from '../config/env';
import { runDaily } from '../services/upcoming-reminders';
import { runGoalReminder } from '../services/goal-reminder';
import { runMonthRecap } from '../services/month-recap';
import { HttpError } from '../middleware/error-handler';
import { MAX_PUSH_SUBSCRIPTIONS_PER_USER, PushSubscription } from '../models/push-subscription.model';
import { User } from '../models/user.model';
import { alert, maskText } from '../services/alerts';
import { recordRun, finishRun } from '../services/job-runs';
import { todayIso } from '../services/date-utils';
import { sendToEndpoint } from '../services/push';
import { removeDeletedLabels } from '../services/labels';
import { keyMatches } from '../services/secret';
import type { DailyQuery, EndpointBody, NotifyBody, SubscribeBody } from '../validators/push.schema';

/** Notifications — design §16.3 (R28). */

const pushDisabled = () =>
  new HttpError(503, 'Notifications are not available on this server', undefined, { code: 'PUSH_DISABLED' });

/** GET /api/push/public-key — the VAPID public key the browser needs to subscribe. Public config, not a secret. */
export function publicKey(_req: Request, res: Response): void {
  if (!env.PUSH_ENABLED) throw pushDisabled();
  res.json({ key: env.VAPID_PUBLIC_KEY });
}

/**
 * POST /api/me/push-subscriptions — this device turns notifications on (R28 AC1), also the silent re-sync on start.
 * Upsert by endpoint: on a shared phone the endpoint moves to whoever is signed in now, so the previous person's
 * alerts stop there. Beyond 10 devices the least recently synced one is dropped.
 */
export async function subscribe(req: Request, res: Response): Promise<void> {
  if (!env.PUSH_ENABLED) throw pushDisabled();
  const { subscription, deviceName } = req.body as SubscribeBody;
  const userId = req.user!._id;
  await PushSubscription.findOneAndUpdate(
    { endpoint: subscription.endpoint },
    {
      $set: {
        userId,
        keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
        deviceName,
        updatedAt: new Date(), // counts as "recently used" even when nothing else changed
      },
    },
    { upsert: true, runValidators: true, timestamps: false, setDefaultsOnInsert: true },
  );
  const extra = await PushSubscription.find({ userId })
    .sort({ updatedAt: -1 })
    .skip(MAX_PUSH_SUBSCRIPTIONS_PER_USER)
    .select('_id');
  if (extra.length) await PushSubscription.deleteMany({ _id: { $in: extra.map((s) => s._id) } });
  res.status(204).end();
}

/** DELETE /api/me/push-subscriptions — this device turns notifications off. Own only; unknown is fine (204). */
export async function unsubscribe(req: Request, res: Response): Promise<void> {
  const { endpoint } = req.body as EndpointBody;
  await PushSubscription.deleteOne({ userId: req.user!._id, endpoint });
  res.status(204).end();
}

/** POST /api/me/push-subscriptions/test — "Send test notification" to this device only (R28 AC6). */
export async function testPush(req: Request, res: Response): Promise<void> {
  if (!env.PUSH_ENABLED) throw pushDisabled();
  const { endpoint } = req.body as EndpointBody;
  const result = await sendToEndpoint(req.user!._id, endpoint, {
    title: 'Notifications are on ✓',
    body: "You'll get reminders for upcoming payments and budget warnings here.",
    url: '/settings',
    tag: 'test',
  });
  if (result === 'not-found') throw new HttpError(404, 'This device is not turned on for notifications');
  if (result === 'removed') {
    // The browser's subscription expired — the client subscribes again and retries (design §16.5).
    throw new HttpError(410, 'This device needs to be turned on again', undefined, { code: 'PUSH_GONE' });
  }
  if (result === 'failed') throw new HttpError(502, "Couldn't reach the notification service. Try again later.");
  res.status(204).end();
}

/**
 * POST /api/push/daily — the daily Upcoming reminders (R28 AC3) + the month recap (R32), called by cron-job.org at
 * 09:00 IST with the `X-Cron-Key` header. Safe to call more than once a day: already-sent reminders are skipped
 * (design §16.2).
 *
 * v17.8 (R83 AC3, design §43.3): answers **202 at once** and runs in the background, so a slow run (many groups, a
 * slow push service) never makes cron-job.org time out. One run at a time per server: a call during a run → 202
 * `{ started: false, running: true }`. The summary goes to the server log and Admin › Activity (`daily` row).
 * `?dryRun=1` (tests) still runs, waits and answers the summary, and records nothing.
 */
let running: Promise<void> | null = null;

/** For a clean stop of the server (design §59.1): the daily run in progress, if any. */
export const dailyRun = (): Promise<void> => running ?? Promise.resolve();

export async function daily(req: Request, res: Response): Promise<void> {
  if (!env.PUSH_ENABLED || !env.PUSH_CRON_KEY) throw pushDisabled();
  if (!keyMatches(req.get('x-cron-key'), env.PUSH_CRON_KEY)) throw new HttpError(401, 'Wrong or missing cron key');
  const { dryRun, date } = req.query as unknown as DailyQuery;
  if (date && !env.PUSH_DRY_RUN) throw new HttpError(400, '`date` is only allowed on a test server');
  if (dryRun) {
    const reminders = await runDaily({ dryRun, date });
    const recap = await runMonthRecap({ dryRun, date });
    res.json({ ...reminders, recap, goals: await runGoalReminder({ dryRun, date: date ?? todayIso() }) });
    return;
  }
  if (running) {
    res.status(202).json({ started: false, running: true });
    return;
  }
  const day = date ?? todayIso();
  running = dailyInBackground(day).finally(() => {
    running = null;
  });
  res.status(202).json({ started: true, date: day });
}

/** The real run, after the 202. Never throws: its outcome is the Activity row + the log (+ the owner's alert). */
async function dailyInBackground(date: string): Promise<void> {
  const startedAt = Date.now();
  const runId = await recordRun('daily', 'running');
  // R114 AC13: its own step, for groups without phones too. A failure here must not stop the reminders.
  await removeDeletedLabels().catch((err) => alert('Removing deleted labels failed', err, 'daily run'));
  try {
    const reminders = await runDaily({ date });
    // R32 (v10): the month recap rides on the same daily job — days 1–7 only, once per member per month.
    const recap = await runMonthRecap({ date });
    const goals = await runGoalReminder({ date }); // v26.2 (R127 AC9): days 1–3
    console.log('[daily]', JSON.stringify({ ...reminders, recap, goals }));
    const sent = reminders.sent + recap.sent + goals.sent;
    const failed = reminders.failed + recap.failed + goals.failed;
    await finishRun(runId, failed > 0 ? 'problems' : 'done', { sent, failed, recap: recap.notified, ms: Date.now() - startedAt });
    // Every notification failed: most likely the push keys or the push services, not one old phone (design §43.3).
    if (failed > 0 && sent === 0) void alert('Daily run sent nothing', new Error(`${failed} notifications failed, none was sent`), 'daily run');
  } catch (err) {
    const reason = err instanceof Error ? maskText(err.message).slice(0, 300) : 'Unknown error';
    const errorName = err instanceof Error ? err.name : 'Error';
    void alert('Daily run failed', err, 'daily run'); // logged + emailed + an Activity error row (R83 AC5)
    await finishRun(runId, 'failed', { reason, errorName, ms: Date.now() - startedAt });
  }
}

/** PUT /api/me/notify — what I want notifications about, for all my devices (R28 AC2, R32). */
export async function updateNotify(req: Request, res: Response): Promise<void> {
  const body = req.body as NotifyBody;
  // Field by field: an older app version without `recap` must not reset it.
  const set = Object.fromEntries(Object.entries(body).map(([k, v]) => [`notify.${k}`, v]));
  const updated = await User.findByIdAndUpdate(req.user!._id, { $set: set }, { new: true });
  res.json(updated!.notify);
}
