import { PushLog } from '../models/push-log.model';
import type { UserDoc } from '../models/user.model';
import { cardsOf, sumsOf } from './card-bills';
import { daysBetween } from './card-dates';
import type { BillView } from './card-sums';
import { parseIsoDate } from './date-utils';
import { OVERDUE_WINDOW_DAYS, rupees } from './due-reminders';
import { claim, sendToUser, unclaim, type PushMessage } from './push';

/*
 * Reminders of a card's newest bill (v26.0, R122 AC20, design §81.7), in the daily job and only for the card's owner. Each stage is a
 * range of days, so a missed run is caught up; the push log makes each go out once. Late ones come every day, 7 at most.
 */

/** "New bill" is still news this many days after the bill day. */
const NEW_BILL_DAYS = 3;

const dayFmt = new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const dayText = (iso: string) => dayFmt.format(parseIsoDate(iso)).replace(',', '');

interface CardLine {
  id: string;
  name: string;
  remindDays: number;
}

/** What to say today about this bill, or null. `stage` is part of the push-log key. */
export function cardReminder(card: CardLine, bill: BillView, today: string): { stage: string; message: PushMessage } | null {
  if (!card.remindDays || (bill.state !== 'open' && bill.state !== 'late')) return null;
  const daysLeft = daysBetween(today, bill.dueOn);
  const base = { kind: 'card' as const, tag: `card-${card.id}` };
  const amount = `${card.name}: ${rupees(bill.left)}`;
  const pay = { ...base, body: `Pay by ${dayText(bill.dueOn)}. Tap to record the payment.`, url: `/cards/${card.id}?pay=1` };
  if (daysLeft < 0) {
    if (-daysLeft > OVERDUE_WINDOW_DAYS) return null;
    const late = `${-daysLeft} ${daysLeft === -1 ? 'day' : 'days'} late`;
    return { stage: `late${-daysLeft}`, message: { ...pay, title: `${amount}, ${late}`, body: `It was due on ${dayText(bill.dueOn)}. Tap to record the payment.` } };
  }
  if (daysLeft === 0) return { stage: 'day', message: { ...pay, title: `${amount} due today` } };
  if (daysLeft <= card.remindDays) return { stage: 'before', message: { ...pay, title: `${amount} due ${daysLeft === 1 ? 'tomorrow' : `in ${daysLeft} days`}` } };
  const since = daysBetween(bill.closesOn, today);
  if (!bill.opening && since >= 1 && since <= NEW_BILL_DAYS) {
    const about = bill.bank === null ? 'About ' : '';
    return { stage: 'new', message: { ...base, title: `${card.name}: new bill`, body: `${about}${rupees(bill.left)}, due ${dayText(bill.dueOn)}. Check it against the bank's bill.`, url: `/cards/${card.id}` } };
  }
  return null;
}

export interface CardReminders {
  messages: PushMessage[];
  sent: number;
  failed: number;
  removed: number;
}

/** One member's card reminders for today. Never throws. */
export async function remindCards(user: UserDoc, today: string, dryRun: boolean): Promise<CardReminders> {
  const result: CardReminders = { messages: [], sent: 0, failed: 0, removed: 0 };
  try {
    const cards = await cardsOf(user.groupId!, user._id);
    const sums = await sumsOf(cards, today);
    for (const [i, card] of cards.entries()) {
      const bill = sums[i]!.bills.at(-1);
      const reminder = bill && cardReminder({ id: card.id as string, name: card.name, remindDays: card.remindDays }, bill, today);
      if (!reminder) continue;
      const key = `card:${user.id as string}:${bill.id}:${reminder.stage}`;
      if (dryRun ? await PushLog.exists({ key }) : !(await claim(key))) continue;
      result.messages.push(reminder.message);
      if (dryRun) continue;
      const { sent, failed, removed } = await sendToUser(user._id, reminder.message);
      if (sent === 0 && failed > 0) await unclaim(key); // tomorrow tries again
      result.sent += sent;
      result.failed += failed;
      result.removed += removed;
    }
  } catch (err) {
    console.error(`Card reminders for user ${user.id} failed:`, (err as Error).message);
    result.failed++;
  }
  return result;
}
