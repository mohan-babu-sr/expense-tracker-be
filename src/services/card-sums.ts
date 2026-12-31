import { daysBetween, nextDay } from './card-dates';

/*
 * What is on each bill of one card (v26.0, R122 AC8–AC12, design §81.3). A pure function: everything comes in, nothing is read or
 * saved. Counted in whole paise, so many small amounts never drift.
 */

export interface BillIn {
  id: string;
  from: string;
  closesOn: string;
  dueOn: string;
  bank: { amount: number; carry: number } | null;
  opening?: boolean;
}
export interface SpendIn {
  date: string;
  /** The full price, before a refund. */
  full: number;
  refund?: { amount: number; date: string };
}
export interface PaymentIn {
  id: string;
  date: string;
  amount: number;
}

/** paid / open / late: the newest bill. moved: an older one, not fully paid. nothing: there was nothing to pay. */
export type BillState = 'paid' | 'open' | 'late' | 'moved' | 'nothing';

export interface BillView {
  id: string;
  from: string;
  closesOn: string;
  dueOn: string;
  opening: boolean;
  /** Number of expenses, and their sum less refunds dated in the bill. */
  count: number;
  spent: number;
  /** Left from the bill before (minus: paid too much). With a typed amount: what was open when it was typed, so it is inside `bank`. */
  carry: number;
  /** The closing day of the bill it comes from. */
  carryFrom: string | null;
  bank: number | null;
  notInApp: number;
  /** Came back from older bills after the bank's amount was typed; on top of `bank`. */
  movedLater: number;
  total: number;
  paid: number;
  left: number;
  state: BillState;
  paidOn: string | null;
  daysLate: number;
  movedTo: string | null;
  payments: PaymentIn[];
}

export interface OpenView {
  from: string;
  closesOn: string;
  dueOn: string;
  count: number;
  /** Spent so far less refunds, and less what was paid too much on the last bill; never below 0. */
  soFar: number;
}

export interface CardSums {
  /** Oldest first; the last one is the newest. */
  bills: BillView[];
  next: OpenView;
  /** Left on the newest bill, never below 0. */
  left: number;
  /** Everything not paid yet, spending not billed yet included (R122 AC16). */
  owed: number;
}

const paise = (n: number) => Math.round(n * 100);
const rupees = (p: number) => p / 100;
const within = (date: string, from: string, to: string) => date >= from && date <= to;

export function cardSums(
  bills: readonly BillIn[],
  spends: readonly SpendIn[],
  payments: readonly PaymentIn[],
  open: { closesOn: string; dueOn: string },
  today: string,
): CardSums {
  const list = [...bills].sort((a, b) => a.closesOn.localeCompare(b.closesOn));
  const paidList = [...payments].sort((a, b) => a.date.localeCompare(b.date));
  const spentIn = (from: string, to: string) => {
    let sum = 0;
    let count = 0;
    for (const s of spends) {
      if (within(s.date, from, to)) {
        sum += paise(s.full);
        count++;
      }
      if (s.refund && within(s.refund.date, from, to)) sum -= paise(s.refund.amount);
    }
    return { sum, count };
  };

  const views: BillView[] = [];
  let before: { left: number; closesOn: string } | null = null;
  for (const [i, bill] of list.entries()) {
    const newer = list[i + 1];
    // The opening bill is only the amount typed with the card: older expenses are inside it.
    const { sum: spent, count } = bill.opening ? { sum: 0, count: 0 } : spentIn(bill.from, bill.closesOn);
    const carry: number = before?.left ?? 0;
    const carryTyped = bill.bank ? paise(bill.bank.carry) : carry;
    const movedLater = carry - carryTyped;
    const total: number = (bill.bank ? paise(bill.bank.amount) : spent + carry) + movedLater;

    // A payment on a closing day belongs to the bill before.
    const mine = paidList.filter((p) => p.date > bill.closesOn && (!newer || p.date <= newer.closesOn));
    let paid = 0;
    let paidOn: string | null = null;
    for (const p of mine) {
      paid += paise(p.amount);
      if (paidOn === null && total > 0 && paid >= total) paidOn = p.date;
    }
    const left: number = total - paid;
    const state: BillState =
      total <= 0 ? 'nothing' : left <= 0 ? 'paid' : newer ? 'moved' : bill.dueOn < today ? 'late' : 'open';
    const until = state === 'paid' ? paidOn! : state === 'late' ? today : bill.dueOn;
    views.push({
      id: bill.id,
      from: bill.from,
      closesOn: bill.closesOn,
      dueOn: bill.dueOn,
      opening: !!bill.opening,
      count,
      spent: rupees(spent),
      carry: rupees(carryTyped),
      carryFrom: before?.closesOn ?? null,
      bank: bill.bank?.amount ?? null,
      notInApp: bill.bank && !bill.opening ? rupees(paise(bill.bank.amount) - spent - carryTyped) : 0,
      movedLater: rupees(movedLater),
      total: rupees(total),
      paid: rupees(paid),
      left: rupees(left),
      state,
      paidOn,
      daysLate: Math.max(0, daysBetween(bill.dueOn, until)),
      movedTo: state === 'moved' ? newer!.closesOn : null,
      payments: mine,
    });
    before = { left, closesOn: bill.closesOn };
  }

  const from = before ? nextDay(before.closesOn) : open.closesOn;
  const { sum, count } = spentIn(from, open.closesOn);
  const left = before?.left ?? 0;
  return {
    bills: views,
    next: { from, ...open, count, soFar: rupees(Math.max(0, sum + Math.min(0, left))) },
    left: rupees(Math.max(0, left)),
    owed: rupees(Math.max(0, left + sum)),
  };
}
