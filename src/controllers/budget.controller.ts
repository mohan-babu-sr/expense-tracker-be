import type { Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Budget } from '../models/budget.model';
import { Category } from '../models/category.model';
import type { IChange } from '../models/change.model';
import { Group } from '../models/group.model';
import { User } from '../models/user.model';
import { getBudgetStatuses, memberBudget } from '../services/budget-status';
import { rearmAfterResponse } from '../services/budget-alerts';
import { logChange } from '../services/changes';
import { currentMonth } from '../services/date-utils';
import { setLimit, type LimitMonths } from '../services/limits';
import { round2 } from '../services/money';
import type { BudgetBody, BudgetQuery, MemberLimitBody } from '../validators/budget.schema';
import { activeIn } from '../services/members';

/* Every query is scoped to the caller's group (design §8.2). Writes are owner-only (requireOwner, R15 AC5). */

/** GET /api/budgets?month= → { overall, members, items, transfers } with spent / percent / status (R8, R15 AC2–AC4, R98 AC6). */
export async function listBudgets(req: Request, res: Response): Promise<void> {
  const { month } = req.query as BudgetQuery;
  res.json(await getBudgetStatuses(groupIdOf(req), month ?? currentMonth()));
}

/**
 * Which months a change is for (v19.6, R104 AC1, AC4). An app from before sends no `months`: from the current month on, whatever
 * month it shows. A finished month can only be corrected by itself, or months nobody looked at would change too.
 */
function monthsOf(month: string | undefined, months: LimitMonths | undefined): { month: string; months: LimitMonths } {
  const now = currentMonth();
  if (!months) return { month: now, months: 'on' };
  const wanted = month ?? now;
  if (wanted > now) throw new HttpError(400, 'Validation failed', { month: 'This month has not started yet' });
  if (wanted < now && months === 'on') throw new HttpError(400, 'Validation failed', { months: 'A finished month can only be changed by itself' });
  return { month: wanted, months };
}

/** Set, changed or removed (R104 AC9); the same amount again is no change. */
async function logLimit(req: Request, what: Pick<IChange, 'thing' | 'name' | 'aboutId'>, scope: { month: string; months: LimitMonths }, was: number | null, now: number | null): Promise<void> {
  if (was === now) return;
  const lines: IChange['lines'] = was === null || now === null ? [{ key: 'amount', now: now ?? was }] : [{ key: 'amount', was, now }];
  await logChange(req, { area: 'limits', ...what, ...scope, action: was === null ? 'set' : now === null ? 'removed' : 'changed', lines });
}

/** No limit any more counts as up (R105 AC8). */
const wentUp = (was: number | null, now: number | null) => was !== null && (now === null || now > was);

/** PUT /api/budgets — create, change or remove (`amount: null`, → null) the budget of a category (R8 AC1, R104). */
export async function upsertBudget(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as BudgetBody;
  const { categoryId } = body;
  const scope = monthsOf(body.month, body.months);

  const category = await Category.findOne({ _id: categoryId, groupId });
  if (!category) throw new HttpError(400, 'Validation failed', { categoryId: 'Category not found' });
  // R42 AC3 (design §21.3): the not-counted category's spending is never tracked, so it can't have a budget.
  if (await Group.exists({ _id: groupId, notCountedCategoryId: categoryId })) {
    throw new HttpError(400, 'Validation failed', { categoryId: 'This category is not counted in totals' });
  }

  const amount = body.amount === null ? null : round2(body.amount);
  const was = await setLimit(groupId, 'category', category._id, { ...scope, amount });
  await logLimit(req, { thing: 'budget', name: category.name }, scope, was, amount);
  if (wentUp(was, amount)) rearmAfterResponse(res, groupId, scope.month, { categoryId });
  if (amount === null) {
    res.json(null);
    return;
  }
  const stored = await Budget.findOne({ groupId, categoryId }, { _id: 1 }).lean();
  res.json({ id: stored?._id.toString() ?? categoryId, categoryId, amount, category });
}

/** DELETE /api/budgets/:id → 204. Apps from before v19.6: removes it from the current month on. */
export async function deleteBudget(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const budget = await Budget.findOne({ _id: req.params.id as string, groupId, categoryId: { $ne: null } }).lean();
  if (!budget) throw new HttpError(404, 'Budget not found');
  const scope = monthsOf(undefined, undefined);
  const was = await setLimit(groupId, 'category', budget.categoryId!, { ...scope, amount: null });
  const category = await Category.findById(budget.categoryId, { name: 1 }).lean();
  await logLimit(req, { thing: 'budget', name: category?.name ?? 'category' }, scope, was, null);
  res.status(204).end();
}

/**
 * PUT /api/budgets/members/:userId?month= — set or clear (null) a member's monthly limit (R15 AC1, R104).
 * Only active members of the caller's group; anyone else (other group, pending, bad id) → 404.
 * Returns the member's row for `month` so the page can update it without reloading.
 */
export async function setMemberLimit(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const userId = req.params.userId as string;
  const { month } = req.query as BudgetQuery;
  const body = req.body as MemberLimitBody;
  const scope = monthsOf(month, body.months);

  const user = isValidObjectId(userId) ? await User.findOne({ _id: userId, ...activeIn(groupId) }) : null;
  if (!user) throw new HttpError(404, 'Member not found');

  const amount = body.limit === null ? null : round2(body.limit);
  const was = await setLimit(groupId, 'member', user._id, { ...scope, amount });
  await logLimit(req, { thing: 'limit', aboutId: user._id }, scope, was, amount);
  if (wentUp(was, amount)) rearmAfterResponse(res, groupId, scope.month, { memberIds: [userId] });
  res.json(await memberBudget(groupId, user, month ?? currentMonth()));
}
