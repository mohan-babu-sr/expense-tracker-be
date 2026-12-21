import { env } from '../config/env';
import { SERVER_VERSION } from '../config/version';
import type { JobRunDetails } from '../models/job-run.model';
import { errorSeenThisHour, recordError } from './job-runs';
import { alertMail, type AlertFacts } from './mail-templates';
import { claimDailySlot, sendMail } from './mailer';

/*
 * Error alerts (v17.8 R83 AC5, design §43.4). An unexpected server error emails the owner's ALERT_EMAIL:
 * when, where (method + path, ids replaced), the error's name, message and first stack lines, the app version.
 * Never the request body, query, headers, user or group — and the texts are masked again on the way out (ids,
 * long numbers such as mobiles or amounts, email addresses), in case an error message quoted a value.
 *
 * Limits: the same error (title + where + name + message) is emailed at most once an hour; at most 5 alert emails a
 * day in total ('alerts' daily counter); each also counts toward the 250 a day of all emails and is skipped quietly
 * when that is full (sendMail `required: false`) — a code email is never refused because of an alert.
 * Every call also writes an Activity `error` row (§43.8): one row per error per hour, `count` going up.
 * `alert()` never throws: it runs inside error handlers.
 */

const HOUR = 3600_000;
export const ALERTS_PER_DAY = 5;
const MESSAGE_MAX = 300;
const STACK_LINES = 8;

/** Ids (24 hex), numbers of 4+ digits (mobiles, amounts, codes, timestamps) and email addresses → placeholders. */
export function maskText(text: string): string {
  return text
    .replace(/[^\s@"'<>()]+@[^\s@"'<>()]+\.[a-z]{2,}/gi, '[email]')
    .replace(/\b[0-9a-f]{24}\b/gi, ':id')
    .replace(/\d{4,}/g, ':id');
}

/** "GET /api/expenses/66f1…?x=1" → "GET /api/expenses/:id" (the query is dropped, not masked). */
export function maskWhere(method: string, path: string): string {
  return `${method} ${maskText(path.split('?')[0] ?? '')}`;
}

/** "21 Dec 2026, 14:05 IST" */
function istTime(at: Date): string {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return `${f.format(at)} IST`;
}

/** The error's name, masked message (≤ 300) and first stack frames (paths shortened to the app folder). */
function describe(err: unknown): { errorName: string | null; message: string | null; stack: string[] } {
  if (err === undefined || err === null) return { errorName: null, message: null, stack: [] };
  if (!(err instanceof Error)) return { errorName: 'Thrown value', message: maskText(String(err)).slice(0, MESSAGE_MAX), stack: [] };
  const cwd = process.cwd();
  const stack = (err.stack ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at '))
    .slice(0, STACK_LINES)
    .map((l) => maskText(l.split(cwd).join('.')));
  return { errorName: err.name, message: maskText(err.message).slice(0, MESSAGE_MAX), stack };
}

/** When each error last went out (or was being sent) — in memory; a restart may send one more, which is fine. */
const lastEmailed = new Map<string, number>();

function claimHour(key: string, now: number): boolean {
  for (const [k, t] of lastEmailed) if (now - t >= HOUR) lastEmailed.delete(k);
  if (lastEmailed.has(key)) return false;
  lastEmailed.set(key, now); // set before any await: two identical errors at once send one email
  return true;
}

async function email(facts: AlertFacts): Promise<{ status: 'emailed' | 'notEmailed'; reason?: string }> {
  if (!env.ALERT_EMAIL) return { status: 'notEmailed', reason: 'noAddress' };
  if (!(await claimDailySlot('alerts', ALERTS_PER_DAY))) return { status: 'notEmailed', reason: 'alertsUsed' };
  const sent = await sendMail(alertMail(env.ALERT_EMAIL, facts), { required: false });
  return sent ? { status: 'emailed' } : { status: 'notEmailed', reason: 'mailNotSent' };
}

/**
 * Reports an unexpected error: log, Activity row, and (once an hour per error, 5 a day) an email.
 * `where` = `maskWhere(method, path)` for a request, or the job's name ("backup", "daily run").
 */
export async function alert(title: string, err?: unknown, where?: string): Promise<void> {
  try {
    console.error(`[alert] ${title}${where ? ` — ${where}` : ''}`, err ?? '');
    const now = new Date();
    const { errorName, message, stack } = describe(err);
    const place = where ? maskText(where) : null;
    const key = [title, place, errorName, message].join('|').slice(0, 500);
    const details: JobRunDetails = {};
    if (place) details.where = place;
    if (errorName) details.errorName = errorName;
    if (message) details.message = message;

    if (!claimHour(key, now.getTime()) || (await errorSeenThisHour(key))) {
      await recordError(key, 'notEmailed', { ...details, reason: 'sameErrorThisHour' }); // an existing row only counts +1
      return;
    }
    const facts: AlertFacts = { title, time: istTime(now), version: SERVER_VERSION, where: place, errorName, message, stack };
    const { status, reason } = await email(facts);
    await recordError(key, status, reason ? { ...details, reason } : details);
  } catch (e) {
    // The database may be the thing that is down (the uptime monitor covers that): only the log is left.
    console.error('[alert] could not send or record the alert', e);
  }
}
