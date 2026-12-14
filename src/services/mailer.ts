import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config/env';
import { HttpError } from '../middleware/error-handler';
import { MailLog } from '../models/mail-log.model';
import { todayIso } from './date-utils';
import { maskEmail } from './mail-templates';

/**
 * Sends email (R61, design §27.3) through Brevo's free plan over HTTPS — Render's free plan blocks SMTP, and plain
 * `fetch` needs no npm package. Three modes:
 * - `MAIL_DRY_RUN` (tests only): append the mail as one JSON line to `MAIL_OUTBOX_FILE`; QA reads codes from there;
 * - `BREVO_API_KEY` set: send for real;
 * - neither (local development only — production requires the key): print the code to the console.
 */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';
const TIMEOUT_MS = 10_000;

export const MAIL_UNAVAILABLE = "We can't send emails right now. Try again tomorrow, or ask the admin.";

/**
 * Claims one slot of a daily counter, atomically: increments `count` only while it is below `limit`. When the
 * day's document is already at the limit the filter matches nothing, the upsert tries to insert a second
 * (key, day) document and the unique index refuses it (E11000) → limit reached. No read-then-write race.
 */
export async function claimDailySlot(key: string, limit: number): Promise<boolean> {
  try {
    await MailLog.updateOne(
      { key, day: todayIso(), count: { $lt: limit } },
      { $inc: { count: 1 }, $setOnInsert: { createdAt: new Date() } },
      { upsert: true },
    );
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false;
    throw err;
  }
}

async function sendWithBrevo(message: MailMessage): Promise<void> {
  const res = await fetch(BREVO_URL, {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY!, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: env.MAIL_FROM_EMAIL, name: env.MAIL_FROM_NAME },
      to: [{ email: message.to }],
      subject: message.subject,
      textContent: message.text,
      htmlContent: message.html,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // Only the status is logged: the request (and an echoed error) may contain the code (R61 AC10).
  if (!res.ok) throw new Error(`Brevo answered ${res.status}`);
}

async function writeToOutbox(message: MailMessage): Promise<void> {
  const file = env.MAIL_OUTBOX_FILE!;
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify({ ...message, sentAt: new Date().toISOString() })}\n`, 'utf8');
}

/**
 * Sends one email, counting it toward the daily limit (R61 AC3).
 * - `required` (codes): limit reached or sending failed → 503 with the "can't send emails" message.
 * - not required (security notices, AC6): the same cases are skipped quietly → returns false; never blocks the change.
 */
export async function sendMail(message: MailMessage, { required = true } = {}): Promise<boolean> {
  try {
    if (!(await claimDailySlot('all', env.MAIL_DAILY_LIMIT))) {
      console.warn('[mail] daily limit reached — email not sent');
      throw new HttpError(503, MAIL_UNAVAILABLE);
    }
    if (env.MAIL_DRY_RUN) await writeToOutbox(message);
    else if (env.BREVO_API_KEY) await sendWithBrevo(message);
    // Local development without Brevo: the subject holds the code, and the console is the only place to see it.
    else console.log(`[mail] (dev, not sent) to ${maskEmail(message.to)}: ${message.subject}`);
    return true;
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(`[mail] sending to ${maskEmail(message.to)} failed:`, (err as Error).message);
    if (required) throw err instanceof HttpError ? err : new HttpError(503, MAIL_UNAVAILABLE);
    return false;
  }
}
