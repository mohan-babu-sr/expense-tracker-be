import type { Types } from 'mongoose';
import { Card } from '../models/card.model';
import { sumsOf } from './card-bills';
import type { BillState } from './card-sums';
import type { SheetTab } from './family-sheet';
import { todayIso } from './date-utils';

/* "Export my data": the caller's own cards, bills and payments (v26.0, R122 AC23). Nobody else's, ever. */

const STATE: Record<BillState, string> = { paid: 'Paid', open: 'To pay', late: 'Late', moved: 'Moved to the next bill', nothing: 'Nothing to pay' };

export async function myCardsTabs(groupId: Types.ObjectId, me: Types.ObjectId): Promise<SheetTab[]> {
  const cards = await Card.find({ groupId, ownerId: me }).sort({ removedAt: 1, createdAt: 1 });
  const sums = await sumsOf(cards);
  const name = (i: number) => `${cards[i]!.name} •• ${cards[i]!.last4}`;
  const bills = sums.flatMap((s, i) => [...s.bills].reverse().map((b) => ({ i, b })));
  return [
    {
      name: 'My cards',
      headers: ['Card', 'Bill day', 'Pay-by day', 'Reminder', 'Others can pay with it', 'To pay', 'Next bill so far', 'Removed on'],
      types: ['text', 'number', 'number', 'text', 'text', 'money', 'money', 'date'],
      rows: cards.map((c, i) => [
        name(i),
        c.billDay,
        c.payDay,
        c.remindDays ? `${c.remindDays} ${c.remindDays === 1 ? 'day' : 'days'} before` : 'Off',
        c.shared ? 'Yes' : 'No',
        sums[i]!.left,
        sums[i]!.next.soFar,
        c.removedAt && todayIso(c.removedAt),
      ]),
    },
    {
      name: 'My card bills',
      headers: ['Card', 'Bill of', 'Pay by', 'Expenses', 'From before', 'Not in the app', 'Bill', 'Paid', 'Left', 'State', 'Paid on'],
      types: ['text', 'date', 'date', 'money', 'money', 'money', 'money', 'money', 'money', 'text', 'date'],
      rows: bills.map(({ i, b }) => [name(i), b.closesOn, b.dueOn, b.spent, b.carry + b.movedLater, b.notInApp, b.total, b.paid, b.left, STATE[b.state], b.paidOn]),
    },
    {
      name: 'My card payments',
      headers: ['Card', 'Date', 'Amount', 'For the bill of'],
      types: ['text', 'date', 'money', 'date'],
      rows: bills.flatMap(({ i, b }) => [...b.payments].reverse().map((p) => [name(i), p.date, p.amount, b.closesOn])),
    },
  ];
}
