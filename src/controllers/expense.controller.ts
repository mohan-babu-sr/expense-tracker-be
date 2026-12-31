import type { Request, Response } from 'express';
import { Types, type HydratedDocument } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { EXPENSE_POPULATE, Expense, type IExpense } from '../models/expense.model';
import { Group } from '../models/group.model';
import { User } from '../models/user.model';
import { addDays, parseIsoDate, toIsoDate, todayIso } from '../services/date-utils';
import { expenseSheet } from '../services/expense-sheet';
import { fileSlug, toXlsx } from '../services/xlsx';
import { buildExpenseFilter, escapeRegex } from '../services/filter-builder';
import { budgetAlertsAfterResponse } from '../services/budget-alerts';
import { categoryNames, changesOf, expenseFacts, logExpenses } from '../services/changes';
import { assertNotDuplicate } from '../services/duplicates';
import { assertSalaryEntered } from '../services/plan';
import { excludedCategoryOf } from '../services/counted';
import { tellInYourName } from '../services/expense-news';
import { round2 } from '../services/money';
import type {
  ExpenseBody,
  ExpenseExportBody,
  ExpenseListQuery,
  HintsQuery,
  MerchantQuery,
} from '../validators/expense.schema';
import { activeIn } from '../services/members';
import { tripAlertsAfterResponse } from '../services/trip-alerts';
import { cardFilter, cardToStore, usableCards, withCards } from '../services/card-names';
import { assertLabels, hideDeletedLabels, labelNames, labelsInUse, labelsToStore } from '../services/labels';

/*
 * Every query in this file includes `groupId` (design §8.2 scoping rule): an id from another group behaves
 * exactly like an id that doesn't exist (404 / "not found"), so nothing about other groups leaks (R13 AC8).
 */


/**
 * Validated body → document fields. Missing optional fields become `undefined` so PUT clears them.
 * `existing` (PUT): keeps the current spender valid even if they've since left / been disabled.
 */
export async function toExpenseFields(req: Request, body: ExpenseBody, existing?: IExpense) {
  const groupId = groupIdOf(req);

  if (!(await Category.exists({ _id: body.categoryId, groupId }))) {
    throw new HttpError(400, 'Validation failed', { categoryId: 'Category not found' });
  }

  // R13 AC9: default = the signed-in member (new) or the current payer (edit — v13.4: the owner fixing a former
  // member's expense must not take it over); otherwise must be an active member of this group.
  const userId = body.userId ?? existing?.userId.toString() ?? req.user!.id;
  const unchanged = existing && existing.userId.toString() === userId;
  if (!unchanged && !(await User.exists({ _id: userId, ...activeIn(groupId) }))) {
    throw new HttpError(400, 'Validation failed', { userId: 'Not a member of this group' });
  }

  if (body.labelIds) await assertLabels(groupId, body.labelIds);

  // v26.0 (R123): the refund stays on the expense; `amount` is what is left of it.
  if (!body.amount && !existing?.refund) throw new HttpError(400, 'Validation failed', { amount: 'Amount must be greater than 0' });
  if (existing?.refund && body.date > toIsoDate(existing.refund.date)) {
    throw new HttpError(400, 'Validation failed', { date: 'The refund came before this day' });
  }

  return {
    groupId,
    amount: round2(body.amount),
    categoryId: body.categoryId,
    date: parseIsoDate(body.date),
    merchant: body.merchant,
    note: body.note,
    paymentMethod: body.paymentMethod,
    cardId: await cardToStore(req.user!._id, groupId, body.cardId, body.paymentMethod, existing),
    userId,
    // Not in the body → not in the fields, so PUT leaves the labels alone (R114 AC15).
    ...(body.labelIds && { labelIds: await labelsToStore(groupId, body.labelIds, existing) }),
  };
}

/** Active (not soft-deleted) expense of the caller's group, or 404. */
export async function findActiveOr404(req: Request) {
  const expense = await Expense.findOne({ _id: req.params.id as string, groupId: groupIdOf(req), deletedAt: null });
  if (!expense) throw new HttpError(404, 'Expense not found');
  return expense;
}

/**
 * R23 AC4 (design §14.2): only the member the expense belongs to may change, delete or restore it — even if
 * someone else added it for them. 403 names the owner so the message is useful.
 * R23 AC5 (v13.4, design §23.1): when that member is no longer active in this group (disabled, moved, deleted),
 * the group owner may change it instead.
 */
export async function assertOwner(req: Request, expense: IExpense): Promise<void> {
  if (expense.userId.toString() === req.user!.id) return;
  const owner = await User.findById(expense.userId, 'name status groupId').lean();
  const active = !!owner && owner.status === 'active' && !!owner.groupId?.equals(expense.groupId);
  if (!active && req.user!.role === 'owner') return;
  if (!owner) throw new HttpError(403, 'Only the group owner can change this expense');
  throw new HttpError(
    403,
    active ? `Only ${owner.name} can change this expense` : `${owner.name} is no longer active — only the group owner can change this expense`,
  );
}

/** R114 AC6: a label that was deleted, or isn't this group's, finds nothing. */
async function hasDeletedLabel(labelId: string | undefined, groupId: Types.ObjectId): Promise<boolean> {
  return !!labelId && !(await labelsInUse(groupId, [labelId])).size;
}

/** The answer: category, member, only labels in use, and the card when the caller may know it. */
export async function sendExpense(req: Request, res: Response, expense: HydratedDocument<IExpense>, status = 200): Promise<void> {
  await expense.populate(EXPENSE_POPULATE);
  await hideDeletedLabels(expense.groupId, [expense]);
  res.status(status).json((await withCards(req.user!._id, [expense]))[0]);
}

/** One card (R122 AC7), beside whatever the filter has already. */
async function addCard(req: Request, filter: { $and?: unknown[] }, cardId: string | undefined): Promise<void> {
  if (cardId) filter.$and = [...(filter.$and ?? []), await cardFilter(req.user!._id, groupIdOf(req), cardId)];
}

/** GET /api/expenses — filters + pagination, newest first, category + user populated (R2, R6, NFR1). */
export async function listExpenses(req: Request, res: Response): Promise<void> {
  const query = req.query as unknown as ExpenseListQuery;
  const excluded = await excludedCategoryOf(groupIdOf(req));
  const { filter } = buildExpenseFilter(query, groupIdOf(req), excluded);
  const { page, pageSize } = query;
  if (await hasDeletedLabel(query.labelId, groupIdOf(req))) filter.labelIds = new Types.ObjectId();
  await addCard(req, filter, query.cardId);

  // R42 AC4/AC7 (design §21.2): totals are counted-only; the not-counted part is summed separately.
  // With nothing excluded, `$eq` with null never matches (every expense has a category) → all counted.
  const isNotCounted = { $eq: ['$categoryId', excluded] };
  const countedAmount = { $sum: { $cond: [isNotCounted, 0, '$amount'] } };

  // Page of items and the totals for ALL matching expenses, in parallel.
  const [items, [totals]] = await Promise.all([
    Expense.find(filter)
      .sort({ date: -1, _id: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .populate(EXPENSE_POPULATE),
    Expense.aggregate<{ total: number; count: number; notCounted: number }>([
      { $match: filter },
      {
        $group: {
          _id: null,
          total: countedAmount,
          count: { $sum: 1 },
          notCounted: { $sum: { $cond: [isNotCounted, '$amount', 0] } },
        },
      },
    ]),
  ]);

  await hideDeletedLabels(groupIdOf(req), items);

  // R34 AC2 (design §19.3): whole-day totals for the days on this page — also the day's expenses on the next
  // page — with the same filter. `$and` so the date list can't replace a date range already in the filter.
  const dates = [...new Set(items.map((e) => e.date.getTime()))].map((t) => new Date(t));
  const dayRows = dates.length
    ? await Expense.aggregate<{ _id: Date; total: number }>([
        { $match: { $and: [filter, { date: { $in: dates } }] } },
        { $group: { _id: '$date', total: countedAmount } }, // R42 AC4: day headers = counted total only
      ])
    : [];
  const dayTotals = Object.fromEntries(dayRows.map((r) => [toIsoDate(r._id), round2(r.total)]));

  res.json({
    items: await withCards(req.user!._id, items),
    total: totals?.count ?? 0,
    page,
    pageSize,
    totalAmount: round2(totals?.total ?? 0),
    notCountedAmount: round2(totals?.notCounted ?? 0), // R42 AC6–AC7
    dayTotals,
  });
}

/**
 * GET /api/expenses/merchants?q=sw → ["Swiggy"] (R1 AC1a) — from this group's expenses only.
 * Distinct, case-insensitive prefix match, max 10, most-used first.
 * "Swiggy" and "swiggy" count as one merchant; the most recently used spelling is returned.
 * v23.0 (R115 AC8, design §74.1): `&with=category` → [{ name, categoryId }], the category of the latest expense there.
 * Without it the plain names, for apps not updated yet.
 */
export async function listMerchants(req: Request, res: Response): Promise<void> {
  const { q, with: extra } = req.query as MerchantQuery;
  const merchantMatch = q ? new RegExp(`^${escapeRegex(q)}`, 'i') : { $nin: [null, ''] };

  const rows = await Expense.aggregate<{ name: string; categoryId: Types.ObjectId }>([
    { $match: { groupId: groupIdOf(req), deletedAt: null, merchant: merchantMatch } },
    { $sort: { date: -1, _id: -1 } }, // so $first below = latest spelling and category
    { $group: { _id: { $toLower: '$merchant' }, name: { $first: '$merchant' }, categoryId: { $first: '$categoryId' }, uses: { $sum: 1 } } },
    { $sort: { uses: -1, _id: 1 } },
    { $limit: 10 },
    { $project: { _id: 0, name: 1, categoryId: 1 } },
  ]);
  res.json(extra ? rows : rows.map((r) => r.name));
}

/** R54 AC1 / R53 AC1: "most used" looks back this far, and the Recent row holds this many. */
const RECENT_CATEGORY_DAYS = 60;
const RECENT_CATEGORY_LIMIT = 8;

/**
 * GET /api/expenses/hints?merchant=Swiggy (R33 AC1–AC2, design §19.2) — what the Add form can fill in:
 * - `categoryId`: category of the group's LATEST active expense with that merchant (case-insensitive, trimmed);
 * - `paymentMethod`: MY latest expense that has a payment method.
 * Both null when there's nothing to go on.
 * - `recentCategoryIds` (v14.2, R54 AC1, design §25.7): MY most used categories over the last 60 days, most used
 *   first, at most 8 — the picker's Recent row and Quick Add's chips. Deleted categories never appear (deleting one
 *   moves its expenses to "Other").
 */
export async function getHints(req: Request, res: Response): Promise<void> {
  const { merchant } = req.query as HintsQuery;
  const groupId = groupIdOf(req);
  const latest = { date: -1, createdAt: -1, _id: -1 } as const;
  // Whole-name match, case-insensitive, spaces at the ends ignored (same rule as duplicates, R30).
  const sameMerchant: Record<string, unknown> = {
    groupId,
    deletedAt: null,
    merchant: new RegExp(`^\\s*${escapeRegex(merchant ?? '')}\\s*$`, 'i'),
  };
  const since = addDays(parseIsoDate(todayIso()), -RECENT_CATEGORY_DAYS);
  const [byMerchant, mine, recent] = await Promise.all([
    merchant
      ? Expense.findOne(sameMerchant, 'categoryId')
          .sort(latest)
          .lean<{ categoryId: Types.ObjectId }>()
      : null,
    Expense.findOne(
      { groupId, deletedAt: null, userId: req.user!.id, paymentMethod: { $ne: null } }, // enum: never ''
      'paymentMethod cardId',
    )
      .sort(latest)
      .lean<{ paymentMethod: string; cardId?: Types.ObjectId }>(),
    Expense.aggregate<{ _id: Types.ObjectId }>([
      { $match: { groupId, userId: req.user!._id, deletedAt: null, date: { $gte: since } } },
      { $group: { _id: '$categoryId', count: { $sum: 1 }, last: { $max: '$date' } } },
      { $sort: { count: -1, last: -1, _id: 1 } }, // ties: the one used most recently first
      { $limit: RECENT_CATEGORY_LIMIT },
    ]),
  ]);
  // v26.0 (R122 AC4): the card too, while I may still pay with it.
  const cardId = mine?.cardId && (await usableCards(groupId, req.user!._id, [String(mine.cardId)])).size ? String(mine.cardId) : null;
  res.json({
    cardId,
    categoryId: byMerchant?.categoryId?.toString() ?? null,
    paymentMethod: mine?.paymentMethod ?? null,
    recentCategoryIds: recent.map((r) => r._id.toString()),
  });
}

/**
 * POST /api/expenses/export (v18.8, R95, design §55.1) → an Excel file: the ticked expenses (`ids`), or everything the filter
 * matches except `exceptIds`. GET with the filter in the address stays for apps not updated yet (R95 AC9).
 */
export async function exportExpenses(req: Request, res: Response): Promise<void> {
  const body = (req.method === 'GET' ? req.query : req.body) as unknown as ExpenseExportBody;
  const groupId = groupIdOf(req);
  const excluded = await excludedCategoryOf(groupId);
  const { filter, from, to } = buildExpenseFilter(body, groupId, excluded);
  if (await hasDeletedLabel(body.labelId, groupId)) filter.labelIds = new Types.ObjectId();
  await addCard(req, filter, body.cardId);
  if (body.exceptIds?.length) filter._id = { $nin: body.exceptIds };
  const chosen = body.ids ? { groupId, deletedAt: null, _id: { $in: body.ids } } : null; // ticked → the filter doesn't matter

  const group = await Group.findById(groupId, 'name').lean();
  // One label over all dates: from its first to its last expense, as with ticked ones.
  const period = chosen || (!from && !to) ? null : { from, to };
  const sheet = await expenseSheet(chosen ?? filter, period, excluded, group?.name ?? '', req.user!._id);
  if (!sheet) throw new HttpError(404, 'There is nothing to export');

  const name = `expense-tracker-${fileSlug(group?.name ?? '')}-expenses-${sheet.filePart}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(toXlsx([sheet.tab]));
}

/** GET /api/expenses/:id (R3). */
export async function getExpense(req: Request, res: Response): Promise<void> {
  await sendExpense(req, res, await findActiveOr404(req));
}

/** POST /api/expenses → 201 (R1). */
export async function createExpense(req: Request, res: Response): Promise<void> {
  const body = req.body as ExpenseBody;
  const fields = await toExpenseFields(req, body);
  await assertSalaryEntered(fields.groupId, fields.userId, fields.date); // R17 AC3: salary first
  if (!body.allowDuplicate) await assertNotDuplicate(fields); // R30: "Add anyway" sends allowDuplicate
  const expense = await Expense.create(fields);
  if (fields.userId !== req.user!.id) await logExpenses(req, 'added', [expense], [], expense.userId); // R104 AC9
  tellInYourName(req, res, 'added', [expense]); // R105 AC4
  budgetAlertsAfterResponse(res, fields.groupId, toIsoDate(fields.date).slice(0, 7)); // R28 AC4
  tripAlertsAfterResponse(res, fields.groupId, [expense]); // R114 AC12
  await sendExpense(req, res, expense, 201);
}

/** PUT /api/expenses/:id — full replace, same body as POST (R3). */
export async function updateExpense(req: Request, res: Response): Promise<void> {
  const expense = await findActiveOr404(req);
  await assertOwner(req, expense);
  const fields = await toExpenseFields(req, req.body as ExpenseBody, expense);
  // R17 AC3: only when the expense moves to another month or member — fixing the amount/note of an
  // existing expense is never blocked.
  const monthOf = (d: Date) => toIsoDate(d).slice(0, 7);
  if (monthOf(fields.date) !== monthOf(expense.date) || fields.userId !== expense.userId.toString()) {
    await assertSalaryEntered(fields.groupId, fields.userId, fields.date);
  }
  const nameOf = await categoryNames([expense.categoryId, fields.categoryId]);
  const labelsBefore = expense.labelIds;
  const facts = expenseFacts(expense, nameOf);
  const moved = fields.userId !== expense.userId.toString();
  expense.set(fields);
  await expense.save();
  const namesOf = await labelNames([expense, { labelIds: labelsBefore }]);
  const changes = changesOf({ ...facts, labels: namesOf({ labelIds: labelsBefore }) }, { ...expenseFacts(expense, nameOf), labels: namesOf(expense) });
  if (changes.length) await logExpenses(req, 'changed', [expense], changes); // R104 AC9
  if (moved) tellInYourName(req, res, 'moved', [expense]); // R105 AC4
  // R28 AC4: only the month the expense is in NOW can go up; the month it left can only go down.
  budgetAlertsAfterResponse(res, fields.groupId, monthOf(fields.date));
  tripAlertsAfterResponse(res, fields.groupId, [expense]); // R114 AC12
  await sendExpense(req, res, expense);
}

/** DELETE /api/expenses/:id → 204. Soft delete: sets deletedAt so Undo can restore (R4). */
export async function deleteExpense(req: Request, res: Response): Promise<void> {
  const expense = await findActiveOr404(req);
  await assertOwner(req, expense);
  expense.deletedAt = new Date();
  await expense.save();
  await logExpenses(req, 'deleted', [expense]); // R104 AC9
  res.status(204).end();
}

/** POST /api/expenses/:id/restore — Undo (R4 AC2). Restoring an active expense is a no-op. */
export async function restoreExpense(req: Request, res: Response): Promise<void> {
  const groupId: Types.ObjectId = groupIdOf(req);
  const expense = await Expense.findOne({ _id: req.params.id as string, groupId });
  if (!expense) throw new HttpError(404, 'Expense not found');
  await assertOwner(req, expense);

  const wasDeleted = !!expense.deletedAt;
  expense.deletedAt = null;
  // Its category may have been deleted while the expense was soft-deleted
  // (category delete only counts active expenses) → fall back to this group's "Other".
  if (!(await Category.exists({ _id: expense.categoryId, groupId }))) {
    const other = await Category.findOne({ groupId, isSystem: true });
    if (other) expense.categoryId = other._id;
  }
  await expense.save();
  if (wasDeleted) await logExpenses(req, 'restored', [expense]); // R104 AC9
  budgetAlertsAfterResponse(res, groupId, toIsoDate(expense.date).slice(0, 7)); // R28 AC4
  tripAlertsAfterResponse(res, groupId, [expense]); // R114 AC12
  await sendExpense(req, res, expense);
}
