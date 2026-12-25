import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import type { IExpense } from '../models/expense.model';
import { User } from '../models/user.model';
import { categoryNames } from './changes';
import { MONTH_NAMES, toIsoDate } from './date-utils';
import { rupees } from './due-reminders';
import { activeIn } from './members';
import { round2 } from './money';
import { sendToUser } from './push';

type Entered = Pick<IExpense, 'amount' | 'date' | 'categoryId' | 'userId' | 'merchant'> & { _id: Types.ObjectId };

const day = (date: Date) => `${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]!.slice(0, 3)}`;

/**
 * Tells each member whose name was used (v19.7, R105 AC4, design §64): `added` for them, or `moved` to them. One notification however
 * many expenses. Runs after the answer, so a problem here never fails the save.
 */
export function tellInYourName(req: Request, res: Response, how: 'added' | 'moved', docs: Entered[]): void {
  const me = req.user!;
  const groupId = groupIdOf(req);
  const theirs = docs.filter((d) => String(d.userId) !== me.id);
  if (!theirs.length) return;
  res.on('finish', () => {
    if (res.statusCode >= 300) return;
    void tell(groupId, me.name, how, theirs).catch((err) => console.error('Expense notifications failed:', (err as Error).message));
  });
}

async function tell(groupId: Types.ObjectId, by: string, how: 'added' | 'moved', docs: Entered[]): Promise<void> {
  const users = await User.find({ _id: { $in: docs.map((d) => d.userId) }, ...activeIn(groupId) }, { _id: 1 }).lean();
  const nameOf = await categoryNames(docs.map((d) => d.categoryId));
  for (const { _id } of users) {
    const own = docs.filter((d) => String(d.userId) === String(_id));
    const first = own[0]!;
    const what = own.length === 1 ? 'an expense' : `${own.length} expenses`;
    const latest = own.reduce((max, d) => (d.date > max ? d.date : max), first.date);
    await sendToUser(_id, {
      kind: 'expense',
      title: how === 'added' ? `${by} added ${what} for you` : `${by} moved ${what} to you`,
      body:
        own.length === 1
          ? [rupees(first.amount), first.merchant || nameOf(first.categoryId), day(first.date)].join(' · ')
          : `${rupees(round2(own.reduce((sum, d) => sum + d.amount, 0)))} in total`,
      url: `/expenses?month=${toIsoDate(latest).slice(0, 7)}`,
      tag: `expense-${String(first._id)}`,
    });
  }
}
