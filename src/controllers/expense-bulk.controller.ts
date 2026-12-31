import type { Request, Response } from 'express';
import { Types, type AnyBulkWriteOperation } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { Expense, type IExpense } from '../models/expense.model';
import { User } from '../models/user.model';
import { budgetAlertsAfterResponse } from '../services/budget-alerts';
import { categoryNames, changesOf, expenseFacts, logExpenses } from '../services/changes';
import { excludedCategoryOf } from '../services/counted';
import { CARD_NOT_USABLE, cardFor, usableCards } from '../services/card-names';
import { planStartOf } from '../services/plan';
import { parseIsoDate, toIsoDate, todayIso } from '../services/date-utils';
import { round2 } from '../services/money';
import { tripAlertsAfterResponse } from '../services/trip-alerts';
import { isSalaryMissing } from '../services/plan';
import type { ExpenseBulkBody, ExpenseBulkFields } from '../validators/expense.schema';

/** One expense as it is now and as it will be (null = gone: deleted / not yet restored). */
interface Move {
  doc: IExpense & { _id: Types.ObjectId };
  set: ExpenseBulkFields;
}

/** What a change does to a CLOSED month (R31): spending up / down, savings the other way from the plan start. */
export interface ClosedMonthEffect {
  month: string;
  spendingDelta: number;
  savingsDelta: number;
}

const monthOf = (d: Date) => toIsoDate(d).slice(0, 7);

/** The fields an Undo of a change needs to put each expense back (only the ones the change touched). */
function earlierFields(doc: IExpense, set: ExpenseBulkFields): ExpenseBulkFields {
  const out: ExpenseBulkFields = {};
  if (set.categoryId !== undefined) out.categoryId = String(doc.categoryId);
  if (set.paymentMethod !== undefined) {
    out.paymentMethod = (doc.paymentMethod ?? null) as ExpenseBulkFields['paymentMethod'];
    if (doc.paymentMethod === 'Card') out.cardId = doc.cardId ? String(doc.cardId) : null; // v26.0 (R122)
  }
  if (set.date !== undefined) out.date = toIsoDate(doc.date);
  return out;
}

/**
 * R23 AC4–AC5 for many at once: every expense must be the caller's — or, for a member no longer active in this group,
 * the caller must be the group owner. One refusal stops all (403, nothing done), naming who can change it.
 */
async function assertAllChangeable(req: Request, docs: IExpense[]): Promise<void> {
  const me = req.user!.id as string;
  const others = [...new Set(docs.map((d) => String(d.userId)).filter((id) => id !== me))];
  if (!others.length) return;
  const users = await User.find({ _id: { $in: others } }, 'name status groupId').lean();
  for (const id of others) {
    const u = users.find((x) => String(x._id) === id);
    const active = !!u && u.status === 'active' && !!u.groupId?.equals(groupIdOf(req));
    if (!active && req.user!.role === 'owner') continue;
    throw new HttpError(403, u ? `Only ${u.name} can change ${u.name}'s expenses — unselect them and try again` : 'Only the group owner can change some of these expenses');
  }
}

/**
 * Per closed month, the change in counted spending (R31 × R42: the not-counted category moves no money).
 * Savings move the other way, but only from the plan start (earlier months have no savings, R17 AC3).
 */
function closedMonthEffects(
  moves: Move[],
  action: ExpenseBulkBody['action'],
  excluded: Types.ObjectId | null,
  planStartMonth: string | null,
): ClosedMonthEffect[] {
  const current = todayIso().slice(0, 7);
  const counted = (categoryId: string) => !excluded || String(excluded) !== categoryId;
  const delta = new Map<string, number>();
  const add = (month: string, categoryId: string, amount: number) => {
    if (counted(categoryId)) delta.set(month, round2((delta.get(month) ?? 0) + amount));
  };
  for (const { doc, set } of moves) {
    const before = { month: monthOf(doc.date), categoryId: String(doc.categoryId) };
    const after = { month: set.date ? set.date.slice(0, 7) : before.month, categoryId: set.categoryId ?? before.categoryId };
    if (action !== 'restore') add(before.month, before.categoryId, -doc.amount); // restore: it isn't counted now
    if (action !== 'delete') add(after.month, after.categoryId, doc.amount);
  }
  return [...delta.entries()]
    .filter(([month, d]) => month < current && d !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, d]) => ({ month, spendingDelta: d, savingsDelta: planStartMonth && month >= planStartMonth ? -d : 0 }));
}

/** v19.6 (R104 AC9): the ones that really changed. One: what it was and is. Many: what they all got, and which ones. */
async function logMoves(req: Request, moves: Move[]): Promise<void> {
  const nameOf = await categoryNames(moves.flatMap((m) => [m.doc.categoryId, ...(m.set.categoryId ? [m.set.categoryId] : [])]));
  const changed = moves.flatMap(({ doc, set }) => {
    const after = {
      ...doc,
      ...(set.categoryId && { categoryId: new Types.ObjectId(set.categoryId) }),
      ...(set.date && { date: parseIsoDate(set.date) }),
      ...(set.paymentMethod !== undefined && { paymentMethod: set.paymentMethod ?? undefined }),
    };
    const lines = changesOf(expenseFacts(doc, nameOf), expenseFacts(after, nameOf));
    return lines.length ? [{ after, lines }] : [];
  });
  // The same new value on every one (an Undo gives each its own back: then only the list).
  const same = (changed[0]?.lines ?? []).filter((l) => changed.every((c) => c.lines.some((x) => x.key === l.key && x.now === l.now)));
  const lines = changed.length === 1 ? same : same.map(({ key, now }) => ({ key, now }));
  await logExpenses(req, 'changed', changed.map((c) => c.after), lines);
}

/**
 * POST /api/expenses/bulk — Select many (R58 AC3–AC5, design §25.11): change category / payment method / date, delete
 * or restore up to 100 of my expenses at once. Everything is checked before anything is written:
 * all found (404) → all mine (403, R23) → categories of this group (400) → salary first for a new date's member +
 * month (409 SALARY_REQUIRED, R17 AC3, the same shape as Add several) → `dryRun` stops here with the closed-month
 * effects (R31) → one bulkWrite. Update returns `before` (the earlier values) so the client can Undo with `items`.
 */
export async function bulkExpenses(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const me = req.user!.id as string;
  const body = req.body as ExpenseBulkBody;
  const targets = body.items ?? (body.ids ?? []).map((id) => ({ id, fields: body.changes ?? {} }));
  const ids = targets.map((t) => t.id);

  // 1. All of them, in this group, active (or deleted, for restore).
  const docs = await Expense.find({ _id: { $in: ids }, groupId, deletedAt: body.action === 'restore' ? { $ne: null } : null }).lean<
    (IExpense & { _id: Types.ObjectId })[]
  >();
  if (docs.length !== ids.length) throw new HttpError(404, 'Some of these expenses are gone — refresh and try again');
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const moves: Move[] = targets.map((t) => ({ doc: byId.get(t.id)!, set: t.fields }));

  // 2. R23: only my own (or a former member's, for the owner).
  await assertAllChangeable(req, docs);

  // 3. A new category must be one of this group's.
  const newCategories = [...new Set(moves.map((m) => m.set.categoryId).filter((c): c is string => !!c))];
  if (newCategories.length && (await Category.countDocuments({ _id: { $in: newCategories }, groupId })) !== newCategories.length) {
    throw new HttpError(400, 'Validation failed', { categoryId: 'Category not found' });
  }

  // v26.0 (R122 AC5): a card I may use, or (Undo) the one an expense had: a removed one comes back only where it was seen.
  const wantedCards = [...new Set(moves.flatMap((m) => m.set.cardId ?? []))];
  if (wantedCards.length) {
    const usable = await usableCards(groupId, req.user!._id, wantedCards);
    const cardOf = await cardFor(req.user!._id, moves.map((m) => ({ userId: m.doc.userId, cardId: m.set.cardId ? new Types.ObjectId(m.set.cardId) : undefined })));
    const undoing = !!body.items;
    if (wantedCards.some((id) => !usable.has(id)) && !(undoing && moves.every((m) => !m.set.cardId || usable.has(m.set.cardId) || cardOf({ userId: m.doc.userId, cardId: new Types.ObjectId(m.set.cardId) })?.removed))) {
      throw new HttpError(400, 'Validation failed', { cardId: CARD_NOT_USABLE });
    }
  }
  // v26.0 (R123): a refund can't be older than its expense.
  if (moves.some(({ doc, set }) => set.date && doc.refund && set.date > toIsoDate(doc.refund.date))) {
    throw new HttpError(400, 'Validation failed', { date: 'One of these has a refund before that day' });
  }

  // 4. Salary first (R17 AC3) — only where an expense moves into another month.
  if (body.action === 'update') {
    const pairs = new Map<string, { userId: string; month: string }>();
    for (const { doc, set } of moves) {
      if (set.date && set.date.slice(0, 7) !== monthOf(doc.date)) {
        const p = { userId: String(doc.userId), month: set.date.slice(0, 7) };
        pairs.set(`${p.userId}|${p.month}`, p);
      }
    }
    const checks = await Promise.all([...pairs.values()].map(async (p) => ((await isSalaryMissing(groupId, p.userId, p.month)) ? p : null)));
    const missingPairs = checks.filter((p): p is { userId: string; month: string } => !!p);
    if (missingPairs.length) {
      const users = await User.find({ _id: { $in: missingPairs.map((p) => p.userId) } }, 'name').lean();
      const missing = missingPairs
        .map((p) => ({ ...p, name: users.find((u) => String(u._id) === p.userId)?.name ?? 'This member' }))
        .sort((a, b) => a.month.localeCompare(b.month) || Number(b.userId === me) - Number(a.userId === me));
      res.status(409).json({ message: 'Enter the missing salaries first', code: 'SALARY_REQUIRED', missing });
      return;
    }
  }

  // 5. Closed months (R31 AC4): the client asks once, then repeats without dryRun.
  if (body.dryRun) {
    const [excluded, planStart] = await Promise.all([excludedCategoryOf(groupId), planStartOf(groupId)]);
    res.json({ count: moves.length, closedMonths: closedMonthEffects(moves, body.action, excluded, planStart) });
    return;
  }

  // 6. Write — one bulkWrite (no transactions on this Atlas tier, Q11; a single bulkWrite of updates either applies
  //    or reports which failed, and these are plain field sets the client can repeat).
  const months = new Set<string>();
  if (body.action === 'update') {
    const ops: AnyBulkWriteOperation<IExpense>[] = moves.map(({ doc, set }) => {
      const $set: Record<string, unknown> = {};
      const $unset: Record<string, ''> = {};
      if (set.categoryId) $set['categoryId'] = set.categoryId;
      if (set.date) $set['date'] = parseIsoDate(set.date);
      if (set.paymentMethod === null) $unset['paymentMethod'] = '';
      else if (set.paymentMethod) $set['paymentMethod'] = set.paymentMethod;
      // Another method clears the card; an app from before v26.0 sends only the method, so Card leaves it.
      if (set.cardId) $set['cardId'] = new Types.ObjectId(set.cardId);
      else if (set.cardId === null || (set.paymentMethod !== undefined && set.paymentMethod !== 'Card')) $unset['cardId'] = '';
      months.add(set.date ? set.date.slice(0, 7) : monthOf(doc.date));
      return {
        updateOne: {
          filter: { _id: doc._id, groupId, deletedAt: null },
          update: { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
        },
      };
    });
    await Expense.bulkWrite(ops, { ordered: true });
    await logMoves(req, moves);
    for (const month of months) budgetAlertsAfterResponse(res, groupId, month); // R28 AC4
    tripAlertsAfterResponse(res, groupId, docs); // R114 AC12: out of the not-counted category, the trip's total goes up
    res.json({ count: moves.length, before: moves.map(({ doc, set }) => ({ id: String(doc._id), fields: earlierFields(doc, set) })) });
    return;
  }

  if (body.action === 'delete') {
    await Expense.updateMany({ _id: { $in: ids }, groupId, deletedAt: null }, { $set: { deletedAt: new Date() } });
    await logExpenses(req, 'deleted', docs); // R104 AC9
    res.json({ count: moves.length });
    return;
  }

  // restore (Undo of a delete): a category deleted meanwhile falls back to this group's "Other", as one restore does.
  const usedCategories = [...new Set(docs.map((d) => String(d.categoryId)))];
  const existing = new Set((await Category.find({ _id: { $in: usedCategories }, groupId }, '_id').lean()).map((c) => String(c._id)));
  const gone = new Set(usedCategories.filter((id) => !existing.has(id)));
  const other = gone.size ? await Category.findOne({ groupId, isSystem: true }, '_id').lean() : null;
  await Expense.bulkWrite(
    moves.map(({ doc }) => {
      months.add(monthOf(doc.date));
      const $set: Record<string, unknown> = { deletedAt: null };
      if (other && gone.has(String(doc.categoryId))) $set['categoryId'] = other._id;
      return { updateOne: { filter: { _id: doc._id, groupId }, update: { $set } } };
    }),
    { ordered: true },
  );
  await logExpenses(req, 'restored', docs); // R104 AC9
  for (const month of months) budgetAlertsAfterResponse(res, groupId, month); // R28 AC4
  tripAlertsAfterResponse(res, groupId, docs); // R114 AC12
  res.json({ count: moves.length });
}
