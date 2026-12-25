import type { Request, Response } from 'express';
import { Types, type HydratedDocument } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { EXPENSE_POPULATE, Expense } from '../models/expense.model';
import { DEFAULT_REMIND_DAYS, REPEAT_MONTHS, Upcoming, type IUpcoming, type Outcome } from '../models/upcoming.model';
import { budgetAlertsAfterResponse } from '../services/budget-alerts';
import { categoryNames, changesOf, factsOf, logChange, remindText, withFacts, type Facts } from '../services/changes';
import { excludedCategoryOf } from '../services/counted';
import { addMonthsClamped, parseIsoDate, toIsoDate } from '../services/date-utils';
import { assertNotDuplicate } from '../services/duplicates';
import { tellInYourName } from '../services/expense-news';
import { REPEAT_LABELS } from '../services/family-sheet';
import { round2 } from '../services/money';
import { assertSalaryEntered } from '../services/plan';
import { entryToTick, monthRows, regularMatcher } from '../services/regular-match';
import { saveOnce } from '../services/save-once';
import { finishDone, finishLeftovers, untick } from '../services/upcoming-done';
import type { UpcomingBody, UpcomingDoneBody, UpcomingQuery } from '../validators/upcoming.schema';
import { toExpenseFields } from './expense.controller';
import { openIn } from '../services/coming-up';

/*
 * Upcoming (R14, design §9.2). Every query includes groupId (R14 AC7, design §8.2): another group's id → 404.
 * An expense is added only when the person marking it done asks for it (R87 AC2).
 */


/** For the list of changes (v19.6, R104). */
const RECORD = { area: 'regular', thing: 'upcoming' } as const;
const OUTCOME_LABELS: Record<Outcome, string> = {
  added: 'Added to expenses',
  not_counted: 'Added, not counted',
  not_added: 'Not added',
  skipped: 'Skipped',
  regular: 'Already in Regular',
};
const upcomingFacts = async (u: IUpcoming): Promise<Facts> => ({
  amount: u.amount,
  name: u.title,
  dueDate: toIsoDate(u.dueDate),
  category: (await categoryNames([u.categoryId]))(u.categoryId),
  repeat: REPEAT_LABELS[u.repeat],
  remind: remindText(u.remindDays),
  note: u.note,
});

async function toFields(req: Request, body: UpcomingBody, existing?: IUpcoming) {
  const groupId = groupIdOf(req);
  if (!(await Category.exists({ _id: body.categoryId, groupId }))) {
    throw new HttpError(400, 'Validation failed', { categoryId: 'Category not found' });
  }
  const dueDate = parseIsoDate(body.dueDate);
  const sameDate = existing?.dueDate.getTime() === dueDate.getTime();
  return {
    groupId,
    title: body.title,
    categoryId: body.categoryId,
    amount: round2(body.amount),
    dueDate,
    dueDay: (sameDate && existing?.dueDay) || dueDate.getUTCDate(), // R89 AC2: a new date sets a new wanted day
    repeat: body.repeat,
    note: body.note, // undefined clears it on PUT
    remindDays: body.remindDays ?? existing?.remindDays ?? DEFAULT_REMIND_DAYS, // R87 AC6
  };
}

/** Active (not deleted) item of the caller's group, or 404. */
async function findActiveOr404(req: Request) {
  const item = await Upcoming.findOne({ _id: req.params.id as string, groupId: groupIdOf(req), deletedAt: null });
  if (!item) throw new HttpError(404, 'Upcoming item not found');
  return item;
}

/** Active and still open: a done one is history — its next one is the payment to change (R89 AC4). */
async function findOpenOr409(req: Request) {
  const item = await findActiveOr404(req);
  if (item.doneAt) throw alreadyDone();
  return item;
}

const alreadyDone = () => new HttpError(409, 'This payment is already marked done', undefined, { code: 'ALREADY_DONE' });

/** GET /api/upcoming?status=open|done — open: due date ascending; done: latest 50 first (R14 AC2, AC5).
 * Open ones say when the same bill is in Plan › Regular (R89 AC11, R105 AC5): `regular: { name, canTick, month, amount, paid } | null`.
 * Done ones the caller may still undo carry `undoUntil` (v18.3, R90 AC1). */
export async function listUpcoming(req: Request, res: Response): Promise<void> {
  const { status } = req.query as unknown as UpcomingQuery;
  const groupId = groupIdOf(req);
  await finishLeftovers(groupId); // R89 AC5
  const query =
    status === 'done'
      ? Upcoming.find({ groupId, deletedAt: null, doneAt: { $ne: null } }).sort({ doneAt: -1 }).limit(50)
      : Upcoming.find(openIn(groupId)).sort({ dueDate: 1, _id: 1 });
  const items = await query.populate('category');
  if (status === 'done') {
    const me = req.user!._id;
    res.json(
      items.map((item) => {
        const until = item.doneAt!.getTime() + UNDO_MS;
        return { ...item.toJSON(), ...(item.doneBy?.equals(me) && until > Date.now() && { undoUntil: new Date(until) }) };
      }),
    );
    return;
  }
  const matchOf = await regularMatcher(groupId);
  const matches = items.map(matchOf);
  const rowOf = await monthRows(groupId, matches.filter((m) => m !== null));
  res.json(
    items.map((item, i) => {
      const match = matches[i];
      return { ...item.toJSON(), regular: match ? { name: match.name, canTick: match.canTick, month: match.month, ...rowOf(match) } : null };
    }),
  );
}

/** POST /api/upcoming → 201 (R14 AC1). */
export async function createUpcoming(req: Request, res: Response): Promise<void> {
  const item = await saveOnce(req, Upcoming, await toFields(req, req.body as UpcomingBody)); // R103
  await logChange(req, { ...RECORD, id: item._id, action: 'added', name: item.title, lines: factsOf(await upcomingFacts(item)) });
  await item.populate('category');
  res.status(201).json(item);
}

/** PUT /api/upcoming/:id — full replace, same body as POST (R14 AC4). */
export async function updateUpcoming(req: Request, res: Response): Promise<void> {
  const item = await findOpenOr409(req);
  const { note, ...fields } = await toFields(req, req.body as UpcomingBody, item);
  const saved = await Upcoming.findOneAndUpdate(
    { _id: item._id, ...openIn(item.groupId) }, // v19.2 (R100 AC7): not if somebody marked it done meanwhile
    note === undefined ? { $set: fields, $unset: { note: 1 } } : { $set: { ...fields, note } }, // no note = cleared
    { returnDocument: 'after', runValidators: true },
  ).populate('category');
  if (!saved) throw alreadyDone();
  const now = await upcomingFacts(saved);
  const lines = changesOf(await upcomingFacts(item), now);
  await logChange(req, { ...RECORD, action: 'changed', name: saved.title, lines: lines.length ? withFacts(lines, { dueDate: now.dueDate }) : [] });
  res.json(saved);
}

/** DELETE /api/upcoming/:id → 204. Soft delete so Undo can restore it (R14 AC4). */
export async function deleteUpcoming(req: Request, res: Response): Promise<void> {
  const item = await findOpenOr409(req);
  const { matchedCount } = await Upcoming.updateOne({ _id: item._id, ...openIn(item.groupId) }, { $set: { deletedAt: new Date() } });
  if (!matchedCount) throw alreadyDone();
  await logChange(req, { ...RECORD, action: 'deleted', name: item.title, lines: factsOf(await upcomingFacts(item)) });
  res.status(204).end();
}

/** POST /api/upcoming/:id/restore — Undo. Restoring an active item is a no-op. */
export async function restoreUpcoming(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const item = await Upcoming.findOne({ _id: req.params.id as string, groupId });
  if (!item) throw new HttpError(404, 'Upcoming item not found');
  const wasDeleted = !!item.deletedAt;
  item.deletedAt = null;
  // Same rule as expenses: its category may have been deleted meanwhile → "Other".
  if (!(await Category.exists({ _id: item.categoryId, groupId }))) {
    const other = await Category.findOne({ groupId, isSystem: true });
    if (other) item.categoryId = other._id;
  }
  await item.save();
  if (wasDeleted) await logChange(req, { ...RECORD, action: 'restored', name: item.title, lines: factsOf(await upcomingFacts(item)) });
  await item.populate('category');
  res.json(item);
}

/** The expense's shop can hold 50 letters, a payment's title 60: a longer title is cut and kept whole in the note. */
const SHOP_MAX = 50;
const NOTE_MAX = 200;

/** "Add to Expenses" / "Add, not counted" (R87 AC3): the checked expense, not saved yet. Same rules as Add expense. */
async function expenseFor(req: Request, item: IUpcoming, body: UpcomingDoneBody, excluded: Types.ObjectId | null) {
  const paid = body.expense!;
  const long = item.title.length > SHOP_MAX;
  const fields = await toExpenseFields(req, {
    amount: paid.amount,
    date: paid.date,
    userId: paid.userId,
    categoryId: String(body.outcome === 'not_counted' ? excluded : item.categoryId),
    merchant: item.title.slice(0, SHOP_MAX).trim(),
    note: long ? [item.title, item.note].filter(Boolean).join(' · ').slice(0, NOTE_MAX) : item.note,
  });
  await assertSalaryEntered(fields.groupId, fields.userId, fields.date); // R17 AC3
  if (!paid.allowDuplicate) await assertNotDuplicate(fields); // R30
  return fields;
}

/**
 * POST /api/upcoming/:id/done → { done, next | null, expense | null } (R14 AC5, R87 AC2–AC4, design §47.2).
 * Marks the item done with what happened to the money; `added` / `not_counted` also save the expense. A repeating item
 * gets its next one (month-end clamped: 31 Jan + 1 month → 28/29 Feb), whatever the outcome. `regular` ticks the same bill in
 * Plan › Regular instead of adding an expense (R89 AC11).
 * Everything is checked first, then the item is claimed in one step — already done → 409, so a double tap can't
 * create two expenses or two "next" items. The claim also stores what is still to be made (services/upcoming-done.ts).
 */
export async function markUpcomingDone(req: Request, res: Response): Promise<void> {
  const body = req.body as UpcomingDoneBody;
  const found = await findActiveOr404(req);
  if (found.doneAt) throw alreadyDone();

  let outcome = body.outcome;
  let fields: Awaited<ReturnType<typeof expenseFor>> | null = null;
  if (outcome === 'added' || outcome === 'not_counted') {
    const excluded = await excludedCategoryOf(found.groupId);
    if (outcome === 'not_counted' && !excluded) {
      throw new HttpError(400, 'Your group has no not-counted category any more. Choose another option.');
    }
    fields = await expenseFor(req, found, body, excluded);
    if (excluded?.equals(found.categoryId)) outcome = 'not_counted'; // the Done list says what really happened
  }

  let ticked: Awaited<ReturnType<typeof entryToTick>> = null;
  if (outcome === 'regular') {
    const match = (await regularMatcher(found.groupId))(found);
    if (!match) throw new HttpError(400, 'This payment is not in Plan › Regular any more. Choose another option.');
    ticked = await entryToTick(found.groupId, match);
  }
  // R105 AC5: another amount than planned, for that month only.
  const paid = ticked && body.regularAmount !== undefined ? round2(body.regularAmount) : null;
  const differs = paid !== null && paid !== ticked!.amount;

  const making: IUpcoming['making'] = { tick: !!ticked };
  if (fields) making.expense = { _id: new Types.ObjectId(), ...fields };
  if (found.repeat !== 'none') {
    const dueDay = found.dueDay ?? found.dueDate.getUTCDate();
    making.next = {
      _id: new Types.ObjectId(),
      groupId: found.groupId,
      title: found.title,
      categoryId: found.categoryId,
      amount: found.amount,
      dueDate: addMonthsClamped(found.dueDate, REPEAT_MONTHS[found.repeat], dueDay),
      dueDay,
      repeat: found.repeat,
      note: found.note,
      remindDays: found.remindDays,
    };
  }

  const item = await Upcoming.findOneAndUpdate(
    { _id: found._id, groupId: found.groupId, deletedAt: null, doneAt: null },
    {
      $set: {
        doneAt: new Date(),
        doneBy: req.user!._id,
        making,
        ...(outcome && { outcome }),
        ...(fields && { paidAmount: fields.amount }),
        ...(making.expense && { expenseId: making.expense._id }),
        ...(making.next && { nextId: making.next._id }),
        ...(ticked && { tickedEntryId: ticked._id }),
        ...(differs && { paidAmount: paid, tickedAmount: ticked!.amount }),
      },
    },
    { returnDocument: 'after' },
  );
  if (!item) throw alreadyDone();

  const { expense, next } = await finishDone(item).catch(async (err: unknown) => {
    await takeBack(item);
    throw err;
  });

  await logChange(req, {
    ...RECORD,
    action: 'done',
    name: item.title,
    lines: factsOf({ amount: item.paidAmount ?? item.amount, outcome: outcome && OUTCOME_LABELS[outcome], date: fields && toIsoDate(fields.date), paidBy: fields?.userId, dueDate: toIsoDate(item.dueDate) }),
  });
  await Promise.all([item.populate('category'), next?.populate('category'), expense?.populate(EXPENSE_POPULATE)]);
  if (expense) tellInYourName(req, res, 'added', [expense]); // R105 AC4
  if (fields) budgetAlertsAfterResponse(res, fields.groupId, toIsoDate(fields.date).slice(0, 7)); // R28 AC4
  res.json({ done: item, next, expense });
}

/**
 * All or nothing: removes what was made and opens the item again — in that order, so if this is cut off too, `making` is
 * still there and finishLeftovers completes the payment instead of leaving it half done.
 */
async function takeBack(item: HydratedDocument<IUpcoming>): Promise<void> {
  if (item.expenseId) await Expense.deleteOne({ _id: item.expenseId, groupId: item.groupId });
  if (item.nextId) await Upcoming.deleteOne({ _id: item.nextId, groupId: item.groupId });
  await untick(item);
  await Upcoming.updateOne({ _id: item._id }, REOPEN);
}

const REOPEN = {
  $set: { doneAt: null },
  $unset: { outcome: 1, paidAmount: 1, doneBy: 1, expenseId: 1, nextId: 1, tickedEntryId: 1, tickedAmount: 1, making: 1 },
} as const;

/** Undo of Mark done works this long (the same as Add several's, §25.8). */
const UNDO_MS = 10 * 60 * 1000;

/**
 * POST /api/upcoming/:id/undo → the item, open again (R87 AC5). Takes the added expense and the next one back out
 * (soft delete). Only for the member who marked it done and only within 10 minutes, so it isn't a way round R23.
 * Nothing to undo (unknown id, someone else's, too late, twice) → 404.
 */
export async function undoUpcomingDone(req: Request, res: Response): Promise<void> {
  const mine = {
    _id: req.params.id as string,
    groupId: groupIdOf(req),
    deletedAt: null,
    doneBy: req.user!._id,
    doneAt: { $gte: new Date(Date.now() - UNDO_MS) },
  };
  const item = await Upcoming.findOne(mine);
  if (!item) throw new HttpError(404, 'Nothing to undo');
  if (item.making) await finishDone(item); // cut off half-way: complete first, then take all of it back
  const deleted = { $set: { deletedAt: new Date() } };

  if (item.nextId) {
    const taken = await Upcoming.updateOne({ _id: item.nextId, groupId: item.groupId, doneAt: null, deletedAt: null }, deleted);
    // Not open any more: fine when someone deleted it, not when it was marked done in the meantime.
    if (!taken.matchedCount && (await Upcoming.exists({ _id: item.nextId, deletedAt: null, doneAt: { $ne: null } }))) {
      throw new HttpError(409, "The next one is already done, so this can't be undone");
    }
  }
  if (item.expenseId) await Expense.updateOne({ _id: item.expenseId, groupId: item.groupId, deletedAt: null }, deleted);
  await untick(item);
  const open = await Upcoming.findOneAndUpdate(mine, REOPEN, { returnDocument: 'after' }).populate('category');
  if (!open) throw new HttpError(404, 'Nothing to undo');
  await logChange(req, { ...RECORD, action: 'reopened', name: open.title, lines: factsOf({ amount: open.amount, dueDate: toIsoDate(open.dueDate) }) });
  res.json(open);
}
