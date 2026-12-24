/**
 * Date helpers — design §0 "Conventions":
 * API dates are `YYYY-MM-DD`, months are `YYYY-MM`, stored as `Date` at UTC midnight.
 *
 * Why UTC midnight? An expense has a calendar date, not a moment in time. Storing every date
 * at 00:00Z means "2026-11-06" is always the same value, whatever the server's timezone.
 */

const pad = (n: number) => String(n).padStart(2, '0');

/** True for a real calendar date in `YYYY-MM-DD` form (rejects 2026-02-30). */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = parseIsoDate(value);
  return !Number.isNaN(d.getTime()) && toIsoDate(d) === value;
}

/** `YYYY-MM-DD` → Date at UTC midnight. */
export function parseIsoDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

/** Date (UTC midnight) → `YYYY-MM-DD`. */
export function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The app's time zone (NFR7). India-only app (INR), so a constant rather than an env variable. */
export const APP_TIME_ZONE = 'Asia/Kolkata';

/**
 * `en-CA` formats a date as `YYYY-MM-DD`, exactly our API format. Created once: building an
 * Intl formatter is far slower than using one.
 */
const isoDateInAppZone = new Intl.DateTimeFormat('en-CA', {
  timeZone: APP_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Today's calendar date in **India time**, whatever the host's time zone (NFR7, design §18.1).
 * Used for "date cannot be in the future", the current month, reminders… With UTC, today's expenses
 * between 00:00 and 05:30 IST would be "in the future". Before v10 this used the host's local time and
 * relied on Render's `TZ=Asia/Kolkata`.
 */
export function todayIso(now: Date = new Date()): string {
  return isoDateInAppZone.format(now);
}

/** Current month as `YYYY-MM` (India time). */
export function currentMonth(): string {
  return todayIso().slice(0, 7);
}

/** `YYYY-MM` → `{ start, end }` where `end` is exclusive (first day of next month). */
export function monthRange(month: string): { start: Date; end: Date } {
  const [y, m] = month.split('-').map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

/** Moves a `YYYY-MM` month by `delta` months: addMonths('2026-01', -1) → '2025-12'. */
export function addMonths(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

/** Number of days in a `YYYY-MM` month. */
export function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** The day `day` of a `YYYY-MM` month as a UTC-midnight date; a shorter month uses its last day (R92 AC1). */
export function dayOfMonth(month: string, day: number): Date {
  return parseIsoDate(`${month}-${pad(Math.min(day, daysInMonth(month)))}`);
}

/** Adds whole days to a UTC-midnight date. */
export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/**
 * Adds whole months to a UTC-midnight date, clamping to the last day of the target month
 * (R14 AC5): 31 Jan + 1 → 28 Feb (29 in a leap year), 31 Mar + 3 → 30 Jun.
 * Plain `setUTCMonth` would roll over instead: 31 Jan + 1 → 3 Mar.
 * `day` = the wanted day when the date itself was already shortened: 28 Feb (wanted 31) + 1 → 31 Mar (R89 AC2).
 */
export function addMonthsClamped(date: Date, months: number, day = date.getUTCDate()): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, lastDay)));
}

/** English month names — user-facing messages ("November 2026", "November recap"). One list (v13.4). */
export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;
