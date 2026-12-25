import type { Types } from 'mongoose';
import { User } from '../models/user.model';
import { memberBudget } from './budget-status';
import { MONTH_NAMES } from './date-utils';
import { rupees } from './due-reminders';
import { activeIn } from './members';
import { sendToUser } from './push';
import type { TransferRow } from './transfers';

type Told = Pick<TransferRow, 'from' | 'to' | 'amount' | 'date' | 'note'>;

/**
 * Tells the other person (R98 AC5): `before` null = recorded, `after` null = deleted. Someone who is no longer an active
 * member of the group hears nothing.
 */
export async function tellOther(
  groupId: Types.ObjectId,
  me: { id: string; name: string },
  transferId: string,
  before: Told | null,
  after: Told | null,
): Promise<void> {
  const row = (after ?? before)!;
  const otherId = row.from.id === me.id ? row.to.id : row.from.id;
  const user = await User.findOne({ _id: otherId, ...activeIn(groupId) });
  if (!user) return;

  const month = row.date.slice(0, 7);
  const limitLine = async (m: string): Promise<string | null> => {
    const { limit, baseLimit } = await memberBudget(groupId, user, m);
    const name = MONTH_NAMES[Number(m.slice(5)) - 1];
    return limit === null ? null : `${before ? 'your' : 'Your'} ${name} limit is ${after ? 'now ' : ''}${rupees(limit)}${!after && limit === baseLimit ? ' again' : ''}`;
  };
  const now = await limitLine(month);

  let title: string;
  let parts: (string | null | undefined)[];
  if (!before) {
    title = row.from.id === me.id ? `${me.name} gave you ${rupees(row.amount)}` : `${me.name} got ${rupees(row.amount)} from you`;
    parts = [now, row.note];
  } else {
    title = `${me.name} ${after ? 'changed' : 'deleted'} a transfer`;
    const amount = after && before.amount !== after.amount ? `${rupees(before.amount)} → ${rupees(after.amount)}` : rupees(row.amount);
    const left = before.date.slice(0, 7); // v19.8 (R106 AC6): moved to another month → both limits changed
    parts = [amount, left === month ? null : await limitLine(left), now];
  }
  await sendToUser(user._id, {
    kind: 'transfer',
    title,
    body: parts.filter(Boolean).join(' · '),
    url: `/budgets?month=${month}`, // always with the month: Budgets may be open on another one (R100 AC5)
    tag: `transfer-${transferId}`, // a later change replaces it on the phone
  });
}
