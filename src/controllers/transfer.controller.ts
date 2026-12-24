import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Transfer, type TransferDoc } from '../models/transfer.model';
import { User } from '../models/user.model';
import { checkBudgetAlerts } from '../services/budget-alerts';
import { parseIsoDate } from '../services/date-utils';
import { activeIn } from '../services/members';
import { round2 } from '../services/money';
import { tellOther } from '../services/transfer-news';
import { toTransferRow, type TransferRow } from '../services/transfers';
import type { TransferBody } from '../validators/transfer.schema';

/* Transfers between members (v19.0, R98, design §57.1). Read with GET /budgets; written by one of the two people. */

/** Runs after the answer: the other person hears of it, then the budget warnings. A problem there never fails the save. */
function afterwards(res: Response, groupId: Types.ObjectId, months: string[], tell: () => Promise<void>): void {
  res.on('finish', () => {
    void (async () => {
      await tell();
      for (const month of new Set(months)) await checkBudgetAlerts(groupId, month);
    })().catch((err) => console.error('Transfer notifications failed:', (err as Error).message));
  });
}

const other = (row: TransferRow, me: string) => (row.from.id === me ? row.to.id : row.from.id);

/** I am one of the two; both are active here and have a limit (R98 AC1, AC4). `keep` = the pair it already has. */
async function checkPeople(req: Request, body: TransferBody, keep?: TransferDoc): Promise<void> {
  const me = req.user!.id as string;
  if (body.fromId !== me && body.toId !== me) {
    throw new HttpError(403, 'You can only record your own transfers', undefined, { code: 'NOT_YOURS' });
  }
  const pair = [body.fromId, body.toId].sort().join();
  if (keep && [keep.fromId.toString(), keep.toId.toString()].sort().join() === pair) return;
  const users = await User.find({ _id: { $in: [body.fromId, body.toId] }, ...activeIn(groupIdOf(req)) }, { name: 1, monthlyLimit: 1 });
  if (users.length < 2) throw new HttpError(400, 'Validation failed', { otherId: 'This person is not in your group' });
  const without = users.find((u) => u.monthlyLimit === null || u.monthlyLimit === undefined);
  if (without) {
    const message = without.id === me ? 'You have no monthly limit yet' : `${without.name} has no monthly limit yet`;
    throw new HttpError(400, message, { otherId: message });
  }
}

const fields = (b: TransferBody) => ({
  fromId: b.fromId,
  toId: b.toId,
  amount: round2(b.amount),
  date: parseIsoDate(b.date),
  note: b.note,
});

/** POST /api/budgets/transfers → 201 + the transfer. */
export async function createTransfer(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as TransferBody;
  await checkPeople(req, body);
  const row = await toTransferRow(await Transfer.create({ ...fields(body), groupId, userId: req.user!._id }));
  const me = { id: req.user!.id as string, name: req.user!.name };
  afterwards(res, groupId, [row.date.slice(0, 7)], () => tellOther(groupId, me, row.id, null, row));
  res.status(201).json(row);
}

/** The transfer, only for one of its two people (R98 AC5). */
async function mine(req: Request): Promise<TransferDoc> {
  const doc = await Transfer.findOne({ _id: req.params.id as string, groupId: groupIdOf(req) });
  if (!doc) throw new HttpError(404, 'Transfer not found');
  if (!doc.fromId.equals(req.user!._id) && !doc.toId.equals(req.user!._id)) {
    throw new HttpError(403, 'Only the two people can change this transfer', undefined, { code: 'NOT_YOURS' });
  }
  return doc;
}

/** PUT /api/budgets/transfers/:id → the transfer. */
export async function updateTransfer(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as TransferBody;
  const doc = await mine(req);
  await checkPeople(req, body, doc);
  const before = await toTransferRow(doc);
  doc.set(fields(body));
  const changed = doc.isModified();
  await doc.save();
  const row = await toTransferRow(doc);

  if (changed) {
    const me = { id: req.user!.id as string, name: req.user!.name };
    const samePerson = other(before, me.id) === other(row, me.id);
    afterwards(res, groupId, [before.date.slice(0, 7), row.date.slice(0, 7)], async () => {
      if (samePerson) return tellOther(groupId, me, row.id, before, row);
      await tellOther(groupId, me, row.id, before, null);
      await tellOther(groupId, me, row.id, null, row);
    });
  }
  res.json(row);
}

/** DELETE /api/budgets/transfers/:id → 204. */
export async function deleteTransfer(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const doc = await mine(req);
  const row = await toTransferRow(doc);
  await doc.deleteOne();
  const me = { id: req.user!.id as string, name: req.user!.name };
  afterwards(res, groupId, [row.date.slice(0, 7)], () => tellOther(groupId, me, row.id, row, null));
  res.status(204).end();
}
