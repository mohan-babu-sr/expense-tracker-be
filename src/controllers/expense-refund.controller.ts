import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { HttpError } from '../middleware/error-handler';
import { fullPrice, type IExpense } from '../models/expense.model';
import { budgetAlertsAfterResponse } from '../services/budget-alerts';
import { logExpenses } from '../services/changes';
import { parseIsoDate, toIsoDate } from '../services/date-utils';
import { round2 } from '../services/money';
import { tripAlertsAfterResponse } from '../services/trip-alerts';
import type { RefundBody } from '../validators/expense.schema';
import { assertOwner, findActiveOr404, sendExpense } from './expense.controller';

/*
 * Money that came back (v26.0, R123, design §81.5). One entry: the expense keeps its place and `amount` becomes what is left, so totals,
 * budgets, trips and reports are right without knowing about refunds.
 */

const refundLine = (was: number | undefined, now: number | undefined) => [{ key: 'refund' as const, was: was ?? null, now: now ?? null }];

/** PUT /api/expenses/:id/refund { amount, date } → the expense. */
export async function setRefund(req: Request, res: Response): Promise<void> {
  const expense = await findActiveOr404(req);
  await assertOwner(req, expense);
  const { amount, date } = req.body as RefundBody;
  const full = fullPrice(expense);
  if (amount > full) throw new HttpError(400, 'Validation failed', { amount: 'The refund is more than this expense' });
  if (date < toIsoDate(expense.date)) throw new HttpError(400, 'Validation failed', { date: 'The refund is before the expense' });
  const was = expense.refund?.amount;
  expense.set({ amount: round2(full - amount), refund: { amount: round2(amount), date: parseIsoDate(date) } });
  await saveWith(req, res, expense, refundLine(was, expense.refund!.amount), was);
}

/** DELETE /api/expenses/:id/refund → the expense at its full price again. */
export async function removeRefund(req: Request, res: Response): Promise<void> {
  const expense = await findActiveOr404(req);
  await assertOwner(req, expense);
  const was = expense.refund?.amount;
  if (was === undefined) return sendExpense(req, res, expense);
  expense.set({ amount: fullPrice(expense), refund: undefined });
  await saveWith(req, res, expense, refundLine(was, undefined), was);
}

type Doc = Awaited<ReturnType<typeof findActiveOr404>>;

async function saveWith(req: Request, res: Response, expense: Doc, lines: ReturnType<typeof refundLine>, was: number | undefined): Promise<void> {
  await expense.save();
  const now = expense.refund?.amount;
  if (now !== was) await logExpenses(req, 'changed', [expense as IExpense & { _id: Types.ObjectId }], lines);
  // Less came back than before: the month's spending went up, as with a higher amount.
  if ((now ?? 0) < (was ?? 0)) {
    budgetAlertsAfterResponse(res, expense.groupId, toIsoDate(expense.date).slice(0, 7));
    tripAlertsAfterResponse(res, expense.groupId, [expense]);
  }
  await sendExpense(req, res, expense);
}
