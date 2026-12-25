import type { Types } from 'mongoose';
import { Transfer, type TransferDoc } from '../models/transfer.model';
import { User } from '../models/user.model';
import { monthRange, toIsoDate } from './date-utils';
import { round2 } from './money';

/* Transfers between members — v19.0, R98, design §57.1. */

/** Name of someone whose account is gone (R80 AC2). */
export const FORMER_MEMBER = 'Former member';

/** One transfer as the API sends it. */
export interface TransferRow {
  id: string;
  from: { id: string; name: string };
  to: { id: string; name: string };
  amount: number;
  /** `YYYY-MM-DD`. */
  date: string;
  note?: string;
  /** v19.8 (R106 AC8): neither of them is active in the group any more → its owner may delete it. */
  bothLeft?: true;
}

/** What one member got from (+) or gave to (−) another one in a month, both ways together. */
export interface LimitChange {
  user: { id: string; name: string };
  amount: number;
}

type Raw = Pick<TransferDoc, '_id' | 'groupId' | 'fromId' | 'toId' | 'amount' | 'date' | 'note'>;

/** Names by id; an account that is gone has none (R80 AC2). */
async function toRows(docs: Raw[]): Promise<TransferRow[]> {
  if (!docs.length) return [];
  const ids = docs.flatMap((d) => [d.fromId, d.toId]);
  const users = await User.find({ _id: { $in: ids } }, { name: 1, groupId: 1, status: 1 }).lean();
  const names = new Map(users.map((u) => [u._id.toString(), u.name]));
  const here = (id: Types.ObjectId, groupId: Types.ObjectId) => users.some((u) => u._id.equals(id) && u.status === 'active' && u.groupId?.equals(groupId));
  const person = (id: Types.ObjectId) => ({ id: id.toString(), name: names.get(id.toString()) ?? FORMER_MEMBER });
  return docs.map((d) => ({
    id: d._id.toString(),
    from: person(d.fromId),
    to: person(d.toId),
    amount: d.amount,
    date: toIsoDate(d.date),
    ...(d.note && { note: d.note }),
    ...(!here(d.fromId, d.groupId) && !here(d.toId, d.groupId) && { bothLeft: true as const }),
  }));
}

export const toTransferRow = async (doc: TransferDoc): Promise<TransferRow> => (await toRows([doc]))[0]!;

/** The transfers dated in `month`, newest first. */
export async function transfersIn(groupId: Types.ObjectId, month: string): Promise<TransferRow[]> {
  const { start, end } = monthRange(month);
  return toRows(await Transfer.find({ groupId, date: { $gte: start, $lt: end } }).sort({ date: -1, _id: -1 }).lean());
}

/** Every transfer of the group, newest first (Export my data). */
export async function allTransfers(groupId: Types.ObjectId): Promise<TransferRow[]> {
  return toRows(await Transfer.find({ groupId }).sort({ date: -1, _id: -1 }).lean());
}

/** Per other person, the net of both ways; people who are even are left out (R98 AC6). */
export function netFor(userId: string, rows: TransferRow[]): LimitChange[] {
  const byUser = new Map<string, LimitChange>();
  for (const { from, to, amount } of rows) {
    const got = to.id === userId;
    if (!got && from.id !== userId) continue;
    const user = got ? from : to;
    const change = byUser.get(user.id) ?? { user, amount: 0 };
    change.amount = round2(change.amount + (got ? amount : -amount));
    byUser.set(user.id, change);
  }
  return [...byUser.values()].filter((c) => c.amount !== 0);
}
