import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { Expense } from '../models/expense.model';
import { Group } from '../models/group.model';
import { Upcoming } from '../models/upcoming.model';
import type { CategoryBody, DeleteCategoryQuery } from '../validators/category.schema';
import { logChange } from '../services/changes';
import { forgetGroupSettings, groupSettingsOf } from '../services/group-settings';
import { dropCategoryLimits } from '../services/limits';

/* Every query is scoped to the caller's group (design §8.2) — each group has its own categories. */

/**
 * Active-expense counts per category id (R5 AC3). One aggregation for all categories
 * instead of one count query per category. Pass `categoryId` to count just one.
 */
async function getExpenseCounts(groupId: Types.ObjectId, categoryId?: Types.ObjectId): Promise<Map<string, number>> {
  const rows = await Expense.aggregate<{ _id: Types.ObjectId; count: number }>([
    { $match: { groupId, deletedAt: null, ...(categoryId && { categoryId }) } },
    { $group: { _id: '$categoryId', count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id.toString(), r.count]));
}

async function ensureNameIsFree(groupId: Types.ObjectId, name: string, exceptId?: string): Promise<void> {
  const existing = await Category.findOne({ groupId, nameLower: name.trim().toLowerCase() });
  if (existing && existing.id !== exceptId) {
    throw new HttpError(409, `A category named "${existing.name}" already exists`, {
      name: 'Name already exists',
    });
  }
}

async function findOr404(req: Request) {
  const category = await Category.findOne({ _id: req.params.id as string, groupId: groupIdOf(req) });
  if (!category) throw new HttpError(404, 'Category not found');
  return category;
}

/** The group's not-counted category id as a string, or null (R42 — whatever the R43 AC1 setting). */
async function notCountedIdOf(groupId: Types.ObjectId): Promise<string | null> {
  const group = await groupSettingsOf(groupId);
  return group?.notCountedCategoryId ? String(group.notCountedCategoryId) : null;
}

/** Category JSON + `notCounted` (design §21.1) so lists and pickers can show the badge. */
const withNotCounted = (c: CategoryDoc, notCountedId: string | null) => ({ ...c.toJSON(), notCounted: c.id === notCountedId });

type CategoryDoc = InstanceType<typeof Category>;

/**
 * R42 AC1–AC3 (design §21.3, rules 2–4): checks a requested change of "Count in spending totals" BEFORE anything
 * is saved. Returns true when the category must become the not-counted one, false when it must be counted again,
 * undefined when nothing changes (switch omitted or already in that state — rule 1).
 */
async function checkCountChange(
  req: Request,
  body: CategoryBody,
  groupId: Types.ObjectId,
  category: { id: string | null; name: string; isSystem: boolean },
): Promise<boolean | undefined> {
  if (body.countInTotals === undefined) return undefined;
  const currentId = await notCountedIdOf(groupId);
  const isNow = category.id !== null && currentId === category.id;
  const wantNotCounted = !body.countInTotals;
  if (wantNotCounted === isNow) return undefined; // rule 1: no change → members' normal edits still work

  if (req.user!.role !== 'owner') {
    throw new HttpError(403, 'Only the group owner can change this', undefined, { code: 'NOT_OWNER' }); // rule 2
  }
  if (wantNotCounted && category.isSystem) {
    throw new HttpError(400, 'Validation failed', { countInTotals: `"${category.name}" is always counted` }); // rule 3
  }
  if (wantNotCounted && currentId && body.replaceNotCounted !== true) {
    // Rule 4: only one — the client shows "Switch the not-counted category?" and re-sends with replaceNotCounted.
    const current = await Category.findOne({ _id: currentId, groupId }, 'name').lean<{ name: string }>();
    throw new HttpError(409, `"${current?.name ?? 'Another category'}" is already not counted`, undefined, {
      code: 'NOT_COUNTED_TAKEN',
      current: { id: currentId, name: current?.name ?? null },
    });
  }
  return wantNotCounted;
}

/** v19.6 (R104 AC9): the budget goes with it, and the list of changes says so. */
async function dropBudget(req: Request, categoryId: Types.ObjectId, name: string): Promise<void> {
  const amount = await dropCategoryLimits(groupIdOf(req), categoryId);
  if (amount !== null) await logChange(req, { area: 'limits', thing: 'budget', action: 'removed', name, lines: [{ key: 'amount', now: amount }] });
}

/** Rule 5: point the group at the category (or clear it); a not-counted category can't keep a budget (R42 AC3). */
async function applyCountChange(req: Request, { _id: categoryId, name }: Pick<CategoryDoc, '_id' | 'name'>, notCounted: boolean | undefined) {
  const groupId = groupIdOf(req);
  if (notCounted === undefined) return;
  if (notCounted) {
    await Group.updateOne({ _id: groupId }, { notCountedCategoryId: categoryId });
    await dropBudget(req, categoryId, name);
  } else {
    // Conditional, so a stale request can't clear a different category that was switched in meanwhile.
    await Group.updateOne({ _id: groupId, notCountedCategoryId: categoryId }, { notCountedCategoryId: null });
  }
  forgetGroupSettings();
}

/** Only the stored fields — the two switch fields are instructions, not category data. */
const categoryFields = ({ name, icon, color }: CategoryBody) => ({ name, icon, color });

/** GET /api/categories — sorted by name with "Other" last; each with expenseCount and notCounted. */
export async function listCategories(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const [categories, counts, notCountedId] = await Promise.all([
    Category.find({ groupId }).sort({ isSystem: 1, nameLower: 1 }),
    getExpenseCounts(groupId),
    notCountedIdOf(groupId),
  ]);
  res.json(categories.map((c) => ({ ...withNotCounted(c, notCountedId), expenseCount: counts.get(c.id) ?? 0 })));
}

/** POST /api/categories — 201; 409 on duplicate name within the group (R5 AC2) or a second not-counted (R42 AC2). */
export async function createCategory(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const body = req.body as CategoryBody;
  await ensureNameIsFree(groupId, body.name);
  const change = await checkCountChange(req, body, groupId, { id: null, name: body.name, isSystem: false });
  const category = await Category.create({ ...categoryFields(body), groupId });
  await applyCountChange(req, category, change);
  res.status(201).json(withNotCounted(category, change ? category.id : await notCountedIdOf(groupId)));
}

/** PUT /api/categories/:id — 409 on duplicate name (R5 AC2) or a second not-counted (R42 AC2). */
export async function updateCategory(req: Request, res: Response): Promise<void> {
  const body = req.body as CategoryBody;
  const category = await findOr404(req);
  await ensureNameIsFree(category.groupId, body.name, category.id);
  const change = await checkCountChange(req, body, category.groupId, category);
  category.set(categoryFields(body)); // no groupId in the body, so a category can't change group
  await category.save(); // save() (not findByIdAndUpdate) so nameLower is recalculated
  await applyCountChange(req, category, change);
  res.json(withNotCounted(category, await notCountedIdOf(category.groupId)));
}

/** The category the expenses go to: another one of the same group (R89 AC12). */
async function moveTargetOf(req: Request, category: CategoryDoc) {
  const { moveTo } = req.query as DeleteCategoryQuery;
  if (!moveTo) return null;
  if (req.user!.role !== 'owner') {
    throw new HttpError(403, 'Only the group owner can move expenses to another category', undefined, { code: 'NOT_OWNER' });
  }
  const target = moveTo === category.id ? null : await Category.findOne({ _id: moveTo, groupId: category.groupId });
  if (!target) throw new HttpError(400, 'Validation failed', { moveTo: 'Choose another category' });
  return target;
}

/**
 * DELETE /api/categories/:id — 204; 409 if system category or used by expenses (R5 AC3). v18.2 (R89 AC12): the owner may give
 * `?moveTo=<category id>` — all its expenses, everyone's, move there first (the one exception to R23), upcoming payments too.
 */
export async function deleteCategory(req: Request, res: Response): Promise<void> {
  const category = await findOr404(req);
  let expenseCount = (await getExpenseCounts(category.groupId, category._id)).get(category.id) ?? 0;

  if (category.isSystem) {
    throw new HttpError(409, `"${category.name}" is a system category and cannot be deleted`, undefined, {
      expenseCount,
    });
  }
  const target = await moveTargetOf(req, category);
  if (target) {
    // Deleted ones too: Undo then puts them back into the chosen category.
    await Expense.updateMany({ groupId: category.groupId, categoryId: category._id }, { $set: { categoryId: target._id } });
    expenseCount = (await getExpenseCounts(category.groupId, category._id)).get(category.id) ?? 0; // added meanwhile
  }
  if (expenseCount > 0) {
    const plural = expenseCount === 1 ? 'expense' : 'expenses';
    throw new HttpError(
      409,
      `"${category.name}" is used by ${expenseCount} ${plural} and cannot be deleted`,
      undefined,
      { expenseCount },
    );
  }

  await category.deleteOne();
  // R42 (design §21.3): deleting the not-counted category (possible only when it has no expenses) clears the mark.
  await Group.updateOne({ _id: category.groupId, notCountedCategoryId: category._id }, { notCountedCategoryId: null });
  forgetGroupSettings();
  await dropBudget(req, category._id, category.name); // its budget is meaningless now
  // Upcoming items don't block the delete (they are plans, not records) — they move to "Other" (R14) or the chosen one.
  const other = target ?? (await Category.findOne({ groupId: category.groupId, isSystem: true }));
  if (other) {
    await Upcoming.updateMany({ groupId: category.groupId, categoryId: category._id }, { categoryId: other._id });
    // v19.2 (R100 AC7): an expense saved while this ran, or a deleted one that Undo may still bring back.
    await Expense.updateMany({ groupId: category.groupId, categoryId: category._id }, { $set: { categoryId: other._id } });
  }
  res.status(204).end();
}
