import type { Request, Response } from 'express';
import { type Types, isValidObjectId } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { ExtraIncome, type IExtraIncome } from '../models/extra-income.model';
import { SavingsGoal } from '../models/savings-goal.model';
import type { UserDoc } from '../models/user.model';
import { Withdrawal, type IWithdrawal } from '../models/withdrawal.model';
import { changesOf, factsOf, logChange, withFacts, type Facts } from '../services/changes';
import { currentMonth, parseIsoDate, toIsoDate } from '../services/date-utils';
import { SOURCE_LABELS } from '../services/family-sheet';
import { monthLabel, planStartOf } from '../services/plan';
import { saveOnce } from '../services/save-once';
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

/** What the list of changes says about each (v19.6, R104). */
const goalFacts = (g: { name: string; target: number; targetMonth?: string | null }): Facts => ({ target: g.target, name: g.name, targetMonth: g.targetMonth });
const withdrawalFacts = (w: IWithdrawal): Facts => ({ amount: w.amount, reason: w.reason, date: toIsoDate(w.date) });
const incomeFacts = (e: IExtraIncome): Facts => ({ amount: e.amount, source: SOURCE_LABELS[e.source] ?? e.source, date: toIsoDate(e.date), note: e.note });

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
  const before = await SavingsGoal.findOneAndUpdate(
    { groupId },
    {
      $set: { name: body.name, target: round2(body.target), targetMonth: body.targetMonth, updatedBy: req.user!._id },
      $setOnInsert: { groupId },
    },
    { upsert: true, runValidators: true, returnDocument: 'before' },
  );
  const now = goalFacts({ ...body, target: round2(body.target) });
  const lines = before ? changesOf(goalFacts(before), now) : [];
  if (!before) await logChange(req, { area: 'savings', thing: 'goal', action: 'set', lines: factsOf(now) });
  else if (lines.length) await logChange(req, { area: 'savings', thing: 'goal', action: 'changed', lines: withFacts(lines, now) });
  res.json(await summary(groupId));
}

/** DELETE /api/savings/goal → 204; 404 when there is none. */
export async function deleteSavingsGoal(req: Request, res: Response): Promise<void> {
  const goal = await SavingsGoal.findOneAndDelete({ groupId: groupIdOf(req) });
  if (!goal) throw new HttpError(404, 'No savings goal set');
  await logChange(req, { area: 'savings', thing: 'goal', action: 'deleted', lines: factsOf(goalFacts(goal)) });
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

  // Only for a new one: a withdrawal that was saved already has lowered the savings itself.
  const check = async () => {
    const { overall } = await getSavings(groupId);
    if (amount <= overall) return;
    const message = overall > 0 ? `Only ${inr(overall)} saved` : 'There are no savings to withdraw yet';
    throw new HttpError(409, message, { amount: message }, { code: 'NOT_ENOUGH_SAVINGS', overall });
  };

  const saved = await saveOnce(req, Withdrawal, { groupId, amount, date: parseIsoDate(body.date), reason: body.reason, userId: req.user!._id }, { check });
  await logChange(req, { id: saved._id, area: 'savings', thing: 'withdrawal', action: 'added', lines: factsOf(withdrawalFacts(saved)) });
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

  const saved = await saveOnce(req, ExtraIncome, {
    groupId,
    amount: round2(body.amount),
    date: parseIsoDate(body.date),
    source: body.source,
    note: body.note,
    userId: req.user!._id,
  });
  await logChange(req, { id: saved._id, area: 'savings', thing: 'income', action: 'added', lines: factsOf(incomeFacts(saved)) });
  res.status(201).json(await summary(groupId));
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
  const gone = isValidObjectId(id) ? await Withdrawal.findOneAndDelete({ _id: id, groupId: groupIdOf(req) }) : null;
  if (!gone) throw new HttpError(404, 'Withdrawal not found');
  await logChange(req, { area: 'savings', thing: 'withdrawal', action: 'deleted', lines: factsOf({ ...withdrawalFacts(gone), addedBy: String(gone.userId) }) });
  res.status(204).end();
}
