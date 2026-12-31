import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { Expense } from '../models/expense.model';
import { User } from '../models/user.model';
import { budgetAlertsAfterResponse } from '../services/budget-alerts';
import { tellInYourName } from '../services/expense-news';
import { logExpenses } from '../services/changes';
import { parseIsoDate, toIsoDate } from '../services/date-utils';
import { type DuplicateMatchInfo, findDuplicate } from '../services/duplicates';
import { round2 } from '../services/money';
import { isSalaryMissing } from '../services/plan';
import { type ExpenseBatchBody, type ExpenseBody, newExpenseBodySchema } from '../validators/expense.schema';
import { activeIn } from '../services/members';
import { CARD_NOT_USABLE, usableCards } from '../services/card-names';
import { labelsInUse } from '../services/labels';
import { tripAlertsAfterResponse } from '../services/trip-alerts';

interface RowError {
  index: number;
  field: string;
  message: string;
}

/** One row ready to insert, with its index in the request. */
interface Row {
  index: number;
  doc: {
    _id: Types.ObjectId;
    groupId: Types.ObjectId;
    amount: number;
    categoryId: string;
    date: Date;
    merchant?: string;
    note?: string;
    paymentMethod?: string;
    userId: string;
    labelIds?: Types.ObjectId[];
    cardId?: Types.ObjectId;
    batch: { id: Types.ObjectId; by: Types.ObjectId };
  };
}

/** Rows that look like another expense — in the database, or earlier in this batch (`row` = that row's index). */
interface DuplicateRow {
  index: number;
  match: DuplicateMatchInfo & { row?: number };
}

const sameText = (a?: string, b?: string) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

/**
 * Test hook (QA only — never in production): `x-qa-fail-batch-after: N` makes the insert fail after N rows, to
 * prove the clean-up leaves nothing behind (T195 Verify). Needs QA_HOOKS=1, which only tools/qa sets.
 */
function qaFailAfter(req: Request): number | null {
  if (process.env.NODE_ENV === 'production' || process.env.QA_HOOKS !== '1') return null;
  const value = Number(req.get('x-qa-fail-batch-after'));
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * POST /api/expenses/batch — Add several (R55 AC6, design §25.8). Everything is checked BEFORE anything is saved:
 * 1. each row as a single Add (R1) → 400 `{ errors: [{ index, field, message }] }`;
 * 2. salary first (R17 AC3) for every member + month in the rows → 409 `SALARY_REQUIRED` with the whole `missing`
 *    list (one dialog on the client);
 * 3. possible duplicates (R30 rules; plus rows matching an EARLIER row of the batch) unless `allowDuplicates` →
 *    409 `POSSIBLE_DUPLICATES` `{ rows: [{ index, match }] }`; `skip` leaves rows out;
 * 4. one insertMany; if it fails part-way, the rows already written are deleted again (no transactions on this
 *    Atlas tier — Q11 — so this clean-up gives the user the same all-or-nothing) → 500;
 * 5. 201 `{ ids }` in row order (Undo deletes them through the bulk endpoint, R58).
 * Closed months never ask (R31 AC4 — adding to a past month is normal).
 */
export async function createExpenseBatch(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const me = req.user!.id as string;
  const body = req.body as ExpenseBatchBody;
  const skip = new Set(body.skip ?? []);

  // 1. Each row on its own.
  const errors: RowError[] = [];
  const parsed: { index: number; row: ExpenseBody }[] = [];
  body.rows.forEach((raw, index) => {
    if (skip.has(index)) return;
    const result = newExpenseBodySchema.safeParse(raw); // T204: each new row needs a shop
    if (!result.success) {
      const seen = new Set<string>();
      for (const issue of result.error.issues) {
        const field = issue.path.join('.') || '_';
        if (seen.has(field)) continue; // the first message per field, as everywhere else
        seen.add(field);
        errors.push({ index, field, message: issue.message });
      }
    } else {
      parsed.push({ index, row: result.data });
    }
  });

  // Categories of this group and active members only (the same rules as one Add, checked once per id).
  const categoryIds = [...new Set(parsed.map((p) => p.row.categoryId))];
  const userIds = [...new Set(parsed.map((p) => p.row.userId ?? me))];
  const cardOf = (row: ExpenseBody) => (row.paymentMethod === 'Card' && row.cardId) || null;
  const [categories, users, labels, cards] = await Promise.all([
    Category.find({ _id: { $in: categoryIds }, groupId }, { _id: 1 }).lean(),
    User.find({ _id: { $in: userIds }, ...activeIn(groupId) }, { _id: 1, name: 1 }).lean<{ _id: Types.ObjectId; name: string }[]>(),
    labelsInUse(groupId, parsed.flatMap((p) => p.row.labelIds ?? [])),
    usableCards(groupId, req.user!._id, parsed.flatMap((p) => cardOf(p.row) ?? [])),
  ]);
  const knownCategory = new Set(categories.map((c) => String(c._id)));
  const memberName = new Map(users.map((u) => [String(u._id), u.name]));
  for (const { index, row } of parsed) {
    if (!knownCategory.has(row.categoryId)) errors.push({ index, field: 'categoryId', message: 'Category not found' });
    if (!memberName.has(row.userId ?? me)) errors.push({ index, field: 'userId', message: 'Not a member of this group' });
    if (row.labelIds?.some((id) => !labels.has(id))) errors.push({ index, field: 'labelIds', message: 'Label not found. It may have been deleted' });
  }
  for (const { index, row } of parsed) {
    const card = cardOf(row);
    if (card && !cards.has(card)) errors.push({ index, field: 'cardId', message: CARD_NOT_USABLE });
  }
  if (errors.length) {
    errors.sort((a, b) => a.index - b.index);
    res.status(400).json({ message: 'Some rows need fixing', errors });
    return;
  }

  const batch = { id: new Types.ObjectId(), by: new Types.ObjectId(me) };
  const rows: Row[] = parsed.map(({ index, row }) => ({
    index,
    doc: {
      _id: new Types.ObjectId(),
      groupId,
      amount: round2(row.amount),
      categoryId: row.categoryId,
      date: parseIsoDate(row.date),
      merchant: row.merchant,
      note: row.note,
      paymentMethod: row.paymentMethod,
      userId: row.userId ?? me,
      // v24.0 (R119 AC10); none = no field, as for a single Add
      ...(row.labelIds?.length && { labelIds: [...new Set(row.labelIds)].map((id) => new Types.ObjectId(id)) }),
      ...(cardOf(row) && { cardId: new Types.ObjectId(cardOf(row)!) }), // v26.0 (R122)
      batch,
    },
  }));
  if (!rows.length) {
    res.status(201).json({ ids: [], batchId: null }); // everything was skipped
    return;
  }

  // 2. Salary first — every member + month at once.
  const pairs = new Map<string, { userId: string; month: string }>();
  for (const { doc } of rows) {
    const month = toIsoDate(doc.date).slice(0, 7);
    pairs.set(`${doc.userId}|${month}`, { userId: doc.userId, month });
  }
  const checks = await Promise.all(
    [...pairs.values()].map(async (p) => ((await isSalaryMissing(groupId, p.userId, p.month)) ? p : null)),
  );
  const missing = checks
    .filter((p): p is { userId: string; month: string } => !!p)
    .map((p) => ({ ...p, name: memberName.get(p.userId) ?? 'This member' }))
    .sort((a, b) => a.month.localeCompare(b.month) || Number(b.userId === me) - Number(a.userId === me));
  if (missing.length) {
    res.status(409).json({ message: 'Enter the missing salaries first', code: 'SALARY_REQUIRED', missing });
    return;
  }

  // 3. Possible duplicates: in the database (R30), and inside the batch (the same day, amount and merchant — or
  //    category when there's no merchant — as an earlier row).
  if (!body.allowDuplicates) {
    const found = await Promise.all(rows.map(({ doc }) => findDuplicate(doc)));
    const duplicates: DuplicateRow[] = [];
    rows.forEach((r, k) => {
      const inDb = found[k];
      if (inDb) {
        duplicates.push({ index: r.index, match: inDb });
        return;
      }
      const earlier = rows.slice(0, k).find(
        (e) =>
          e.doc.date.getTime() === r.doc.date.getTime() &&
          e.doc.amount === r.doc.amount &&
          (r.doc.merchant?.trim() || e.doc.merchant?.trim()
            ? sameText(e.doc.merchant, r.doc.merchant)
            : e.doc.categoryId === r.doc.categoryId),
      );
      if (earlier) {
        duplicates.push({
          index: r.index,
          match: {
            userName: memberName.get(earlier.doc.userId) ?? 'Someone',
            amount: earlier.doc.amount,
            merchant: earlier.doc.merchant ?? null,
            categoryName: null,
            createdAt: null,
            row: earlier.index,
          },
        });
      }
    });
    if (duplicates.length) {
      res.status(409).json({ message: 'Some rows look like expenses already added', code: 'POSSIBLE_DUPLICATES', rows: duplicates });
      return;
    }
  }

  // 4. Save all — or nothing.
  const docs = rows.map((r) => r.doc);
  const failAfter = qaFailAfter(req);
  try {
    if (failAfter !== null) {
      await Expense.insertMany(docs.slice(0, failAfter), { ordered: true });
      throw new Error('QA: forced failure part-way through the batch');
    }
    await Expense.insertMany(docs, { ordered: true });
  } catch (err) {
    await Expense.deleteMany({ _id: { $in: docs.map((d) => d._id) }, groupId });
    console.error('Expense batch failed, rows removed again:', (err as Error).message);
    res.status(500).json({ message: 'Nothing was saved — please try again' });
    return;
  }

  // v19.6 (R104 AC9): the ones in someone else's name, one row per person.
  for (const userId of new Set(docs.map((d) => d.userId).filter((id) => id !== me))) {
    const theirs = docs.filter((d) => d.userId === userId).map((d) => Expense.hydrate(d));
    await logExpenses(req, 'added', theirs, [], new Types.ObjectId(userId));
  }

  tellInYourName(req, res, 'added', docs.map((d) => Expense.hydrate(d))); // R105 AC4

  // R28 AC4: budget alerts for every month the batch touched.
  for (const month of new Set(docs.map((d) => toIsoDate(d.date).slice(0, 7)))) {
    budgetAlertsAfterResponse(res, groupId, month);
  }
  tripAlertsAfterResponse(res, groupId, docs); // R114 AC12
  res.status(201).json({ ids: docs.map((d) => String(d._id)), batchId: String(batch.id) });
}

/** Undo of Add several works this long after the batch was saved. */
const BATCH_UNDO_MS = 10 * 60 * 1000;

/**
 * DELETE /api/expenses/batch/:batchId — Undo of Add several (R55 AC7, design §25.8 as changed in T196): soft-deletes
 * the batch's active rows, Paid by anyone — but only for the member who added the batch and only within 10 minutes,
 * so it is an Undo and not a way round R23. Nothing to undo (unknown id, someone else's, too late) → 404.
 */
export async function undoExpenseBatch(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const filter = {
    groupId,
    deletedAt: null,
    'batch.id': new Types.ObjectId(req.params.batchId as string),
    'batch.by': req.user!._id,
    createdAt: { $gte: new Date(Date.now() - BATCH_UNDO_MS) },
  };
  const docs = await Expense.find(filter).lean();
  const result = await Expense.updateMany({ ...filter, _id: { $in: docs.map((d) => d._id) } }, { $set: { deletedAt: new Date() } });
  if (!result.modifiedCount) throw new HttpError(404, 'Nothing to undo');
  await logExpenses(req, 'deleted', docs); // R104 AC9
  res.json({ removed: result.modifiedCount });
}
