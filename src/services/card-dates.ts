import { addDays, addMonths, dayOfMonth, parseIsoDate, toIsoDate } from './date-utils';

/* When a card's bills close and are due (v26.0, R122 AC8, AC13, design §81.2). All dates are YYYY-MM-DD. */

export const nextDay = (iso: string): string => toIsoDate(addDays(parseIsoDate(iso), 1));
export const daysBetween = (from: string, to: string): number => Math.round((parseIsoDate(to).getTime() - parseIsoDate(from).getTime()) / 86_400_000);

/** The first `day` of a month after this date; a shorter month uses its last day. */
export function firstAfter(iso: string, day: number): string {
  const month = iso.slice(0, 7);
  const here = toIsoDate(dayOfMonth(month, day));
  return here > iso ? here : toIsoDate(dayOfMonth(addMonths(month, 1), day));
}

/** The last bill day before today: where a new card's opening bill closed. */
export function lastBefore(today: string, day: number): string {
  const month = today.slice(0, 7);
  const here = toIsoDate(dayOfMonth(month, day));
  return here < today ? here : toIsoDate(dayOfMonth(addMonths(month, -1), day));
}

/** The closing after this one: always the next month, so 31 Jan → 28 Feb → 31 Mar. */
export const closingAfter = (closesOn: string, billDay: number): string => toIsoDate(dayOfMonth(addMonths(closesOn.slice(0, 7), 1), billDay));

/**
 * The open bill after the bill day changed: the new day in the month it would have closed; when that has passed, in the month after.
 * `lastClosed`: the closing before it.
 */
export function movedClosing(nextCloseOn: string, billDay: number, lastClosed: string, today: string): string {
  const same = toIsoDate(dayOfMonth(nextCloseOn.slice(0, 7), billDay));
  return same >= today && same > lastClosed ? same : closingAfter(nextCloseOn, billDay);
}
