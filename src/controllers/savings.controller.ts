import type { Request, Response } from 'express';
import { Types, isValidObjectId } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { ExtraIncome, type IExtraIncome } from '../models/extra-income.model';
import { SavingsGoal } from '../models/savings-goal.model';
import { Withdrawal, type IWithdrawal } from '../models/withdrawal.model';
import { factsOf, logChange, type Facts } from '../services/changes';
import { parseIsoDate, toIsoDate } from '../services/date-utils';
import { SOURCE_LABELS } from '../services/family-sheet';
import { monthLabel, planStartOf } from '../services/plan';
import { saveOnce } from '../services/save-once';
import { inr, round2 } from '../services/money';
import { finishGoal, goalIn, goalLock, state, summary } from './goal.controller';
import type { ExtraIncomeBody, WithdrawalBody } from '../validators/plan.schema';

/* Savings tracker — R19 AC4–AC6 + extra income R20, design §12.4. Every member; group-scoped. */

/** What the list of changes says about each (v19.6, R104). */
const withdrawalFacts = (w: IWithdrawal, goal?: string): Facts => ({ amount: w.amount, goal, reason: w.reason, date: toIsoDate(w.date) });
const incomeFacts = (e: IExtraIncome): Facts => ({ amount: e.amount, source: SOURCE_LABELS[e.source] ?? e.source, date: toIsoDate(e.date), note: e.note });

/** GET /api/savings → overall, this month so far, history, withdrawals, goal. */
export async function getSavingsSummary(req: Request, res: Response): Promise<void> {
  res.json(await summary(groupIdOf(req), req.user!._id));
}

/**
 * POST /api/savings/withdrawals → 201 + the updated savings summary.
 * R19 AC5: more than the current overall savings → 409 NOT_ENOUGH_SAVINGS ("Only ₹X saved"). v26.2 (R127 AC4): from a goal, or from the rest.
 */
export async function createWithdrawal(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as WithdrawalBody;
  const amount = round2(body.amount);

  await goalLock(groupId, async () => {
    // Only for a new one: a withdrawal that was saved already has lowered the savings itself.
    const check = async () => {
      const { savings, open, pot } = await state(groupId);
      const goal = body.goalId ? goalIn(open, body.goalId) : null;
      // From a goal: what is in it. Not in a goal: the rest. An older app doesn't say: the savings as a whole.
      const there = Math.min(savings.overall, goal ? goal.saved : body.goalId === null ? pot : Infinity);
      if (amount <= there) return;
      const where = goal ? `in ${goal.name}` : there === savings.overall ? 'saved' : 'not in a goal yet';
      const message = there > 0 ? `Only ${inr(there)} ${where}` : goal || savings.overall > 0 ? `Nothing is ${where}` : 'There are no savings to withdraw yet';
      throw new HttpError(409, message, { amount: message }, { code: 'NOT_ENOUGH_SAVINGS', overall: savings.overall });
    };
    const goalId = body.goalId ? new Types.ObjectId(body.goalId) : null;
    const saved = await saveOnce(req, Withdrawal, { groupId, amount, date: parseIsoDate(body.date), reason: body.reason, goalId, userId: req.user!._id }, { check });
    const goal = goalId && (await SavingsGoal.findById(goalId, { name: 1 }).lean());
    await logChange(req, { id: saved._id, area: 'savings', thing: 'withdrawal', action: 'added', lines: factsOf(withdrawalFacts(saved, goal?.name)) });
    if (goalId && body.finish) await finishGoal(req, goalId);
  });
  res.status(201).json(await summary(groupId, req.user!._id));
}

/**
 * POST /api/savings/extra-income → 201 + the updated savings summary (R20 AC1–AC2).
 * Dated before the plan start (or plan not started) → 400 on `date`, so it can't sneak in an "opening balance".
 */
export async function createExtraIncome(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as ExtraIncomeBody;
  const start = await planStartOf(groupId);
  if (start === null || body.date.slice(0, 7) < start) {
    const message = start ? `The plan starts in ${monthLabel(start)} — pick a date from then on` : 'The plan has not started yet';
    throw new HttpError(400, message, { date: message });
  }

  const saved = await saveOnce(req, ExtraIncome, {
    groupId,
    amount: round2(body.amount),
    date: parseIsoDate(body.date),
    source: body.source,
    note: body.note,
    userId: req.user!._id,
  });
  await logChange(req, { id: saved._id, area: 'savings', thing: 'income', action: 'added', lines: factsOf(incomeFacts(saved)) });
  res.status(201).json(await summary(groupId, req.user!._id));
}

/** DELETE /api/savings/extra-income/:id → 204 (hard delete after confirm; may make overall negative — R20 AC4). */
export async function deleteExtraIncome(req: Request, res: Response): Promise<void> {
  const id = req.params.id as string;
  const gone = isValidObjectId(id) ? await ExtraIncome.findOneAndDelete({ _id: id, groupId: groupIdOf(req) }) : null;
  if (!gone) throw new HttpError(404, 'Extra income not found');
  await logChange(req, { area: 'savings', thing: 'income', action: 'deleted', lines: factsOf({ ...incomeFacts(gone), addedBy: String(gone.userId) }) });
  res.status(204).end();
}

/** DELETE /api/savings/withdrawals/:id → 204 (hard delete; the client confirms first). */
export async function deleteWithdrawal(req: Request, res: Response): Promise<void> {
  const id = req.params.id as string;
  const groupId = groupIdOf(req);
  await goalLock(groupId, async () => {
    const gone = isValidObjectId(id) ? await Withdrawal.findOneAndDelete({ _id: id, groupId }) : null;
    if (!gone) throw new HttpError(404, 'Withdrawal not found');
    const goal = gone.goalId && (await state(groupId)).rows.find((r) => r._id.equals(gone.goalId!));
    // The money is back in its goal; more than the goal needs (it was filled up again since) isn't.
    if (goal && !goal.finishedAt && goal.saved > goal.target) await SavingsGoal.updateOne({ _id: goal._id }, { $inc: { put: round2(goal.target - goal.saved) } }, { timestamps: false });
    await logChange(req, { area: 'savings', thing: 'withdrawal', action: 'deleted', lines: factsOf({ ...withdrawalFacts(gone, goal?.name), addedBy: String(gone.userId) }) });
  });
  res.status(204).end();
}
