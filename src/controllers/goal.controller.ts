import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { GOALS_PER_GROUP, SavingsGoal, type ISavingsGoal } from '../models/savings-goal.model';
import { changesOf, factsOf, logChange, withFacts, type Facts } from '../services/changes';
import { currentMonth } from '../services/date-utils';
import { goalRows, goalsOf, reached, takenFrom, type GoalRow } from '../services/goals';
import { inr, round2 } from '../services/money';
import { oneAtATime } from '../services/one-at-a-time';
import { saveOnce } from '../services/save-once';
import { getSavings } from '../services/savings';
import type { GoalAmountsBody, GoalBody, NewGoalBody, SavingsGoalBody } from '../validators/plan.schema';

/* Savings goals (R37; several since v26.2, R127, design §83.5). Every member; group-scoped. */

/** What the list of changes says about a goal (v19.6, R104). */
const goalFacts = (g: { name: string; target: number; targetMonth?: string | null; saved?: number }): Facts => ({
  target: g.target,
  saved: g.saved,
  name: g.name,
  targetMonth: g.targetMonth,
});

/** Savings with the goals: the answer of every change, which the Savings tab swaps in whole. `goal` = the first one, for older apps. */
export async function summary(groupId: Types.ObjectId, me: Types.ObjectId) {
  const savings = await getSavings(groupId);
  const { open, finished, pot } = await goalsOf(groupId, savings, me);
  return { ...savings, goal: open[0] ?? null, goals: open, finished, pot };
}

export const goalLock = <T>(groupId: Types.ObjectId, work: () => Promise<T>): Promise<T> => oneAtATime(`goals:${String(groupId)}`, work);

/** The goals as they are now. Read inside `goalLock` before changing one. */
export async function state(groupId: Types.ObjectId) {
  const savings = await getSavings(groupId);
  const { rows, pot } = await goalRows(groupId, savings);
  return { savings, rows, pot, open: rows.filter((r) => !r.finishedAt) };
}

export function goalIn(rows: GoalRow[], id: unknown): GoalRow {
  const goal = rows.find((r) => String(r._id) === String(id));
  if (!goal) throw new HttpError(404, 'Savings goal not found');
  return goal;
}

const goalsChanged = () => new HttpError(409, 'Somebody changed the goals just now. Look at them again.', undefined, { code: 'GOALS_CHANGED' });

/** `more` = what the goals take from the money that isn't in one. */
function checkPot(more: number, pot: number): void {
  if (more <= Math.max(pot, 0)) return;
  const message = pot > 0 ? `Only ${inr(pot)} is not in a goal yet` : 'All your savings are in a goal';
  throw new HttpError(409, message, { saved: message }, { code: 'NOT_ENOUGH_SAVINGS', pot });
}

/** Not in the past, except a month that was saved already. */
function checkMonth(month: string | null, stored?: string | null): void {
  if (!month || month >= currentMonth() || month === stored) return;
  const message = 'Target month cannot be in the past';
  throw new HttpError(400, message, { targetMonth: message });
}

function checkRoom(open: GoalRow[]): void {
  if (open.length >= GOALS_PER_GROUP) throw new HttpError(400, `You can have at most ${GOALS_PER_GROUP} goals. Finish or delete one first`);
}

/** Saves a goal that holds `saved` now. Refused when its money was changed since it was read. */
async function save(req: Request, goal: GoalRow, saved: number, set: Partial<ISavingsGoal>): Promise<void> {
  const target = set.target ?? goal.target;
  const { matchedCount } = await SavingsGoal.updateOne(
    { _id: goal._id, put: goal.put, finishedAt: goal.finishedAt },
    { $set: { ...set, put: round2(goal.put + saved - goal.saved), updatedBy: req.user!._id, ...(await reached(goal, saved, target)) } },
    { runValidators: true },
  );
  if (!matchedCount) throw goalsChanged();
  const now = goalFacts({ ...goal, ...set, saved });
  const lines = changesOf(goalFacts(goal), now);
  if (lines.length) await logChange(req, { area: 'savings', thing: 'goal', action: 'changed', lines: withFacts(lines, now) });
}

/** POST /api/savings/goals → 201 + savings. */
export async function createGoal(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as NewGoalBody;
  const put = round2(body.saved);
  const target = round2(body.target);
  await goalLock(groupId, async () => {
    const check = async () => {
      checkMonth(body.targetMonth);
      const { open, pot } = await state(groupId);
      checkRoom(open);
      checkPot(put, pot);
    };
    const fields = { groupId, name: body.name, target, targetMonth: body.targetMonth, put, updatedBy: req.user!._id, ...(await reached({ groupId, stage: 0 }, put, target)) };
    const goal = await saveOnce<ISavingsGoal>(req, SavingsGoal, fields, { check, ignore: ['cheer', 'stage'] });
    await logChange(req, { id: goal._id, area: 'savings', thing: 'goal', action: 'added', lines: factsOf(goalFacts({ ...body, target, saved: put })) });
  });
  res.status(201).json(await summary(groupId, req.user!._id));
}

/** PUT /api/savings/goals/:id. */
export async function updateGoal(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as GoalBody;
  const target = round2(body.target);
  await goalLock(groupId, async () => {
    const { open, pot } = await state(groupId);
    const goal = goalIn(open, req.params.id);
    checkMonth(body.targetMonth, goal.targetMonth);
    // A lower target: what is over it isn't in this goal any more.
    const saved = round2(body.saved ?? Math.min(goal.saved, target));
    if (body.saved !== undefined && body.from !== undefined && round2(body.from) !== goal.saved && saved !== goal.saved) throw goalsChanged();
    checkPot(round2(saved - goal.saved), pot);
    await save(req, goal, saved, { name: body.name, target, targetMonth: body.targetMonth });
  });
  res.json(await summary(groupId, req.user!._id));
}

/** PUT /api/savings/goals/amounts: money shared out, moved or taken back, several goals in one go. Sent again it changes nothing. */
export async function setGoalAmounts(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const { goals, share } = req.body as GoalAmountsBody;
  await goalLock(groupId, async () => {
    const { open, pot } = await state(groupId);
    const changes = goals.map((g) => ({ goal: goalIn(open, g.id), from: round2(g.from), to: round2(g.to) })).filter(({ goal, to }) => goal.saved !== to);
    for (const { goal, from, to } of changes) {
      if (goal.saved !== from) throw goalsChanged();
      if (to > goal.target) throw new HttpError(400, `${goal.name} needs only ${inr(goal.target)}`);
    }
    checkPot(round2(changes.reduce((sum, { goal, to }) => sum + to - goal.saved, 0)), pot);
    for (const { goal, to } of changes) await save(req, goal, to, share ? { lastAdd: round2(to - goal.saved) } : {});
    if (share && changes.length) {
      const others = open.filter((g) => g.lastAdd !== null && !changes.some((c) => c.goal === g)).map((g) => g._id);
      if (others.length) await SavingsGoal.updateMany({ _id: { $in: others } }, { $set: { lastAdd: null } }, { timestamps: false });
    }
  });
  res.json(await summary(groupId, req.user!._id));
}

/** DELETE /api/savings/goals/:id → 204, open or finished. Its money is "not in a goal yet" again. */
export async function deleteGoal(req: Request, res: Response): Promise<void> {
  await removeGoal(req, (rows) => goalIn(rows, req.params.id));
  res.status(204).end();
}

async function removeGoal(req: Request, find: (rows: GoalRow[]) => GoalRow): Promise<void> {
  const groupId = groupIdOf(req);
  await goalLock(groupId, async () => {
    const goal = find((await state(groupId)).rows);
    await SavingsGoal.deleteOne({ _id: goal._id });
    await logChange(req, { area: 'savings', thing: 'goal', action: 'deleted', lines: factsOf(goalFacts(goal)) });
  });
}

/** The goal has done its work (Withdraw with "The goal is finished"): it holds nothing any more. Safe twice. */
export async function finishGoal(req: Request, id: Types.ObjectId): Promise<void> {
  const { savings, open } = await state(groupIdOf(req));
  const goal = open.find((g) => g._id.equals(id));
  if (!goal) return;
  await SavingsGoal.updateOne({ _id: id, finishedAt: null }, { $set: { put: takenFrom(savings, id), finishedAt: new Date(), cheer: null, updatedBy: req.user!._id } });
  await logChange(req, { area: 'savings', thing: 'goal', action: 'finished', lines: factsOf(goalFacts({ ...goal, saved: undefined })) });
}

/** POST /api/savings/goals/:id/reopen → savings. */
export async function reopenGoal(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  await goalLock(groupId, async () => {
    const { savings, rows, open } = await state(groupId);
    const goal = goalIn(rows, req.params.id);
    if (!goal.finishedAt) return;
    checkRoom(open);
    // A withdrawal deleted in between went to the pot, so it starts with nothing.
    await SavingsGoal.updateOne({ _id: goal._id }, { $set: { put: takenFrom(savings, goal._id), finishedAt: null, updatedBy: req.user!._id } });
    await logChange(req, { area: 'savings', thing: 'goal', action: 'reopened', lines: factsOf(goalFacts({ ...goal, saved: undefined })) });
  });
  res.json(await summary(groupId, req.user!._id));
}

/** POST /api/savings/goals/:id/cheered → 204: I have seen the animation. */
export async function cheered(req: Request, res: Response): Promise<void> {
  await SavingsGoal.updateOne({ _id: req.params.id as string, groupId: groupIdOf(req), cheer: { $ne: null } }, { $pull: { 'cheer.for': req.user!._id } }, { timestamps: false });
  res.status(204).end();
}

// ---------- apps from before v26.2: one goal, without an amount of its own ----------

/** PUT /api/savings/goal: the first goal. A new one gets the savings that aren't in a goal, at most its target. */
export async function putSavingsGoal(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as SavingsGoalBody;
  const target = round2(body.target);
  await goalLock(groupId, async () => {
    const [goal] = (await state(groupId)).open;
    checkMonth(body.targetMonth, goal?.targetMonth);
    if (goal) return save(req, goal, Math.min(goal.saved, target), { name: body.name, target, targetMonth: body.targetMonth });
    await SavingsGoal.create({ groupId, name: body.name, target, targetMonth: body.targetMonth, updatedBy: req.user!._id });
    await logChange(req, { area: 'savings', thing: 'goal', action: 'set', lines: factsOf(goalFacts({ ...body, target })) });
  });
  res.json(await summary(groupId, req.user!._id));
}

/** DELETE /api/savings/goal → 204; 404 when there is none. */
export async function deleteSavingsGoal(req: Request, res: Response): Promise<void> {
  await removeGoal(req, (rows) => {
    const goal = rows.find((r) => !r.finishedAt);
    if (!goal) throw new HttpError(404, 'No savings goal set');
    return goal;
  });
  res.status(204).end();
}
