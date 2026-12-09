import type { Request, Response } from 'express';
import { type Types, isValidObjectId } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { ExtraIncome } from '../models/extra-income.model';
import { SavingsGoal } from '../models/savings-goal.model';
import type { UserDoc } from '../models/user.model';
import { Withdrawal } from '../models/withdrawal.model';
import { currentMonth, parseIsoDate } from '../services/date-utils';
import { monthLabel, planStartOf } from '../services/plan';
import { getSavings } from '../services/savings';
import { round2 } from '../services/money';
import type { ExtraIncomeBody, SavingsGoalBody, WithdrawalBody } from '../validators/plan.schema';

/* Savings tracker — R19 AC4–AC6 + extra income R20, design §12.4. Every member; group-scoped. */

// Whole rupees show no ".00" (v13.3, QA-PLAN-003) — the same as the client's money pipe.
const inr = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(n);

/** R37: the group's one goal as the client sees it (no group id; who last changed it, by name). */
async function goalOf(groupId: Types.ObjectId) {
  const goal = await SavingsGoal.findOne({ groupId }).populate<{ updatedBy: UserDoc | null }>('updatedBy', 'name');
  if (!goal) return null;
  return {
    name: goal.name,
    target: goal.target,
    targetMonth: goal.targetMonth ?? null,
    updatedBy: goal.updatedBy ? { id: goal.updatedBy.id as string, name: goal.updatedBy.name } : null,
    updatedAt: (goal as unknown as { updatedAt: Date }).updatedAt.toISOString(),
  };
}

/**
 * Every savings response (GET and the add / delete ones, which the Savings tab swaps in whole) carries the goal,
 * so the ring never disappears after a withdrawal (design §19.6).
 */
async function summary(groupId: Types.ObjectId) {
  const [savings, goal] = await Promise.all([getSavings(groupId), goalOf(groupId)]);
  return { ...savings, goal };
}

/** GET /api/savings → overall, this month so far, history, withdrawals, goal. */
export async function getSavingsSummary(req: Request, res: Response): Promise<void> {
  res.json(await summary(groupIdOf(req)));
}

/**
 * PUT /api/savings/goal → 200 + the savings summary (R37 AC1). Upsert: the group has at most one goal.
 * A target month in the past is refused, except keeping the stored one unchanged while editing name / target.
 */
export async function putSavingsGoal(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as SavingsGoalBody;
  if (body.targetMonth && body.targetMonth < currentMonth()) {
    const existing = await SavingsGoal.findOne({ groupId }, { targetMonth: 1 }).lean();
    if (existing?.targetMonth !== body.targetMonth) {
      const message = 'Target month cannot be in the past';
      throw new HttpError(400, message, { targetMonth: message });
    }
  }
  await SavingsGoal.findOneAndUpdate(
    { groupId },
    {
      $set: { name: body.name, target: round2(body.target), targetMonth: body.targetMonth, updatedBy: req.user!._id },
      $setOnInsert: { groupId },
    },
    { upsert: true, runValidators: true },
  );
  res.json(await summary(groupId));
}

/** DELETE /api/savings/goal → 204; 404 when there is none. */
export async function deleteSavingsGoal(req: Request, res: Response): Promise<void> {
  const result = await SavingsGoal.deleteOne({ groupId: groupIdOf(req) });
  if (!result.deletedCount) throw new HttpError(404, 'No savings goal set');
  res.status(204).end();
}

/**
 * POST /api/savings/withdrawals → 201 + the updated savings summary.
 * R19 AC5: more than the current overall savings → 409 NOT_ENOUGH_SAVINGS ("Only ₹X saved").
 */
export async function createWithdrawal(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as WithdrawalBody;
  const amount = round2(body.amount);

  const { overall } = await getSavings(groupId);
  if (amount > overall) {
    const message = overall > 0 ? `Only ${inr(overall)} saved` : 'There are no savings to withdraw yet';
    throw new HttpError(409, message, { amount: message }, { code: 'NOT_ENOUGH_SAVINGS', overall });
  }

  await Withdrawal.create({ groupId, amount, date: parseIsoDate(body.date), reason: body.reason, userId: req.user!._id });
  res.status(201).json(await summary(groupId));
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

  await ExtraIncome.create({
    groupId,
    amount: round2(body.amount),
    date: parseIsoDate(body.date),
    source: body.source,
    note: body.note,
    userId: req.user!._id,
  });
  res.status(201).json(await summary(groupId));
}

/** DELETE /api/savings/extra-income/:id → 204 (hard delete after confirm; may make overall negative — R20 AC4). */
export async function deleteExtraIncome(req: Request, res: Response): Promise<void> {
  const id = req.params.id as string;
  const result = isValidObjectId(id) ? await ExtraIncome.deleteOne({ _id: id, groupId: groupIdOf(req) }) : null;
  if (!result?.deletedCount) throw new HttpError(404, 'Extra income not found');
  res.status(204).end();
}

/** DELETE /api/savings/withdrawals/:id → 204 (hard delete; the client confirms first). */
export async function deleteWithdrawal(req: Request, res: Response): Promise<void> {
  const id = req.params.id as string;
  const result = isValidObjectId(id) ? await Withdrawal.deleteOne({ _id: id, groupId: groupIdOf(req) }) : null;
  if (!result?.deletedCount) throw new HttpError(404, 'Withdrawal not found');
  res.status(204).end();
}
