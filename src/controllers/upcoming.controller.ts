import type { Request, Response } from 'express';
import { Types, type HydratedDocument } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { EXPENSE_POPULATE, Expense, PAYMENT_METHOD_LABELS } from '../models/expense.model';
import { DEFAULT_REMIND_DAYS, Upcoming, type IUpcoming } from '../models/upcoming.model';
import { User } from '../models/user.model';
import { withAuto } from '../services/automatic-view';
import { budgetAlertsAfterResponse } from '../services/budget-alerts';
import { cardToStore } from '../services/card-names';
import { categoryNames, changesOf, factsOf, logChange, remindText, withFacts, type Facts } from '../services/changes';
import { excludedCategoryOf } from '../services/counted';
import { parseIsoDate, toIsoDate, todayIso } from '../services/date-utils';
import { assertNotDuplicate } from '../services/duplicates';
import { tellInYourName } from '../services/expense-news';
import { REPEAT_LABELS } from '../services/family-sheet';
import { activeIn } from '../services/members';
import { round2 } from '../services/money';
import { assertSalaryEntered } from '../services/plan';
import { entryToTick, monthRows, regularMatcher } from '../services/regular-match';
import { saveOnce } from '../services/save-once';
import { OUTCOME_LABELS, REOPEN, finishDone, finishLeftovers, markDone, shopAndNote, untick } from '../services/upcoming-done';
import type { UpcomingBody, UpcomingDoneBody, UpcomingQuery } from '../validators/upcoming.schema';
import { toExpenseFields } from './expense.controller';
import { openIn } from '../services/coming-up';

/*
 * Upcoming (R14, design §9.2). Every query includes groupId (R14 AC7, design §8.2): another group's id → 404.
 * An expense is added only when the person marking it done asks for it (R87 AC2).
 */


/** For the list of changes (v19.6, R104). */
const RECORD = { area: 'regular', thing: 'upcoming' } as const;
const upcomingFacts = async (u: IUpcoming): Promise<Facts> => ({
  amount: u.amount,
  name: u.title,
  dueDate: toIsoDate(u.dueDate),
  category: (await categoryNames([u.categoryId]))(u.categoryId),
  repeat: REPEAT_LABELS[u.repeat],
  remind: remindText(u.remindDays),
  note: u.note,
  auto: u.auto ? 'On' : 'Off',
  ...(u.auto && { paidBy: String(u.autoPayer), payment: u.autoMethod && PAYMENT_METHOD_LABELS[u.autoMethod] }),
});
/** Of an added or deleted one: "Automatic: Off" says nothing. */
const wholeFacts = async (u: IUpcoming): Promise<Facts> => ({ ...(await upcomingFacts(u)), auto: u.auto ? 'On' : undefined });

async function toFields(req: Request, body: UpcomingBody, existing?: IUpcoming) {
  const groupId = groupIdOf(req);
  if (!(await Category.exists({ _id: body.categoryId, groupId }))) {
    throw new HttpError(400, 'Validation failed', { categoryId: 'Category not found' });
  }
  const dueDate = parseIsoDate(body.dueDate);
  const sameDate = existing?.dueDate.getTime() === dueDate.getTime();
  if (body.auto && !(existing?.auto && sameDate) && body.dueDate < todayIso()) {
    throw new HttpError(400, 'Validation failed', { dueDate: 'Automatic needs today or a later day' }); // R126 AC11
  }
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
    ...(body.auto !== undefined && (await autoFields(req, groupId, body.auto, existing))),
    // Undone, then moved to another day or switched on again: automatic as before.
    ...(existing?.autoPaused && body.auto !== undefined && (!body.auto || !sameDate) && { autoPaused: undefined }),
    ...(existing?.autoWait && { autoWait: undefined }), // looked at again tomorrow morning
  };
}

/** v26.2 (R126 AC1): who pays, and how. The card follows the rules of an expense (services/card-names.ts). */
async function autoFields(req: Request, groupId: Types.ObjectId, auto: NonNullable<UpcomingBody['auto']> | null, existing?: IUpcoming) {
  if (!auto) return { auto: undefined, autoPayer: undefined, autoMethod: undefined, autoCardId: undefined };
  const before = existing?.auto && existing.autoPayer ? { userId: existing.autoPayer, cardId: existing.autoCardId } : undefined;
  if (String(before?.userId) !== auto.userId && !(await User.exists({ _id: auto.userId, ...activeIn(groupId) }))) {
    throw new HttpError(400, 'Validation failed', { userId: 'Not a member of this group' });
  }
  return {
    auto: true,
    autoPayer: new Types.ObjectId(auto.userId),
    autoMethod: auto.method ?? undefined,
    autoCardId: await cardToStore(req.user!._id, groupId, auto.cardId, auto.method, before),
  };
}

/** One payment as an answer sends it. */
const answer = async (req: Request, item: HydratedDocument<IUpcoming>) => (await withAuto(req.user!._id, [item]))[0]!;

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
    const views = await withAuto(me, items);
    res.json(
      items.map((item, i) => {
        const until = item.doneAt!.getTime() + UNDO_MS;
        return { ...views[i], ...(item.doneBy?.equals(me) && until > Date.now() && { undoUntil: new Date(until) }) };
      }),
    );
    return;
  }
  const matchOf = await regularMatcher(groupId);
  const matches = items.map(matchOf);
  const [rowOf, views] = await Promise.all([monthRows(groupId, matches.filter((m) => m !== null)), withAuto(req.user!._id, items)]);
  res.json(
    views.map((view, i) => {
      const match = matches[i];
      return { ...view, regular: match ? { name: match.name, canTick: match.canTick, month: match.month, ...rowOf(match) } : null };
    }),
  );
}

/** GET /api/upcoming/in-regular?title=&date= → `{ name }` or null (v26.2, R126 AC4): the form asks while it is filled in. */
export async function inRegular(req: Request, res: Response): Promise<void> {
  const { title, date } = req.query as unknown as { title: string; date: string };
  const match = (await regularMatcher(groupIdOf(req)))({ title, dueDate: parseIsoDate(date) });
  res.json(match && { name: match.name });
}

/** POST /api/upcoming → 201 (R14 AC1). */
export async function createUpcoming(req: Request, res: Response): Promise<void> {
  const item = await saveOnce(req, Upcoming, await toFields(req, req.body as UpcomingBody)); // R103
  await logChange(req, { ...RECORD, id: item._id, action: 'added', name: item.title, lines: factsOf(await wholeFacts(item)) });
  await item.populate('category');
  res.status(201).json(await answer(req, item));
}

/** What has no value is cleared: no note, Automatic off. */
const split = (fields: Record<string, unknown>) => {
  const all = Object.entries(fields);
  return { set: Object.fromEntries(all.filter(([, v]) => v !== undefined)), unset: Object.fromEntries(all.filter(([, v]) => v === undefined).map(([k]) => [k, 1])) };
};

/** PUT /api/upcoming/:id — full replace, same body as POST (R14 AC4). */
export async function updateUpcoming(req: Request, res: Response): Promise<void> {
  const item = await findOpenOr409(req);
  const { set, unset } = split(await toFields(req, req.body as UpcomingBody, item));
  const saved = await Upcoming.findOneAndUpdate(
    { _id: item._id, ...openIn(item.groupId) }, // v19.2 (R100 AC7): not if somebody marked it done meanwhile
    { $set: set, ...(Object.keys(unset).length && { $unset: unset }) },
    { returnDocument: 'after', runValidators: true },
  ).populate('category');
  if (!saved) throw alreadyDone();
  const now = await upcomingFacts(saved);
  const lines = changesOf(await upcomingFacts(item), now);
  await logChange(req, { ...RECORD, action: 'changed', name: saved.title, lines: lines.length ? withFacts(lines, { dueDate: now.dueDate }) : [] });
  res.json(await answer(req, saved));
}

/** DELETE /api/upcoming/:id → 204. Soft delete so Undo can restore it (R14 AC4). */
export async function deleteUpcoming(req: Request, res: Response): Promise<void> {
  const item = await findOpenOr409(req);
  const { matchedCount } = await Upcoming.updateOne({ _id: item._id, ...openIn(item.groupId) }, { $set: { deletedAt: new Date() } });
  if (!matchedCount) throw alreadyDone();
  await logChange(req, { ...RECORD, action: 'deleted', name: item.title, lines: factsOf(await wholeFacts(item)) });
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
  if (wasDeleted) await logChange(req, { ...RECORD, action: 'restored', name: item.title, lines: factsOf(await wholeFacts(item)) });
  await item.populate('category');
  res.json(await answer(req, item));
}

/** "Add to Expenses" / "Add, not counted" (R87 AC3): the checked expense, not saved yet. Same rules as Add expense. */
async function expenseFor(req: Request, item: IUpcoming, body: UpcomingDoneBody, excluded: Types.ObjectId | null) {
  const paid = body.expense!;
  const fields = await toExpenseFields(req, {
    amount: paid.amount,
    date: paid.date,
    userId: paid.userId,
    categoryId: String(body.outcome === 'not_counted' ? excluded : item.categoryId),
    ...shopAndNote(item),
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
  const result = await markDone(found, { by: req.user!._id, outcome, fields, ticked, paid });
  if (!result) throw alreadyDone();
  const { item, expense, next } = result;

  await logChange(req, {
    ...RECORD,
    action: 'done',
    name: item.title,
    lines: factsOf({ amount: item.paidAmount ?? item.amount, outcome: outcome && OUTCOME_LABELS[outcome], date: fields && toIsoDate(fields.date), paidBy: fields?.userId, dueDate: toIsoDate(item.dueDate) }),
  });
  await Promise.all([item.populate('category'), next?.populate('category'), expense?.populate(EXPENSE_POPULATE)]);
  if (expense) tellInYourName(req, res, 'added', [expense]); // R105 AC4
  if (fields) budgetAlertsAfterResponse(res, fields.groupId, toIsoDate(fields.date).slice(0, 7)); // R28 AC4
  res.json({ done: await answer(req, item), next: next && (await answer(req, next)), expense });
}

/** Undo of Mark done works this long (the same as Add several's, §25.8). */
const UNDO_MS = 10 * 60 * 1000;

/**
 * POST /api/upcoming/:id/undo → the item, open again (R87 AC5). Takes the added expense and the next one back out
 * (soft delete). One that was automatic stays by hand this time. Only for the member who marked it done and only within 10 minutes, so it isn't a way round R23.
 * Nothing to undo (unknown id, someone else's, too late, twice) → 404.
 */
export async function undoUpcomingDone(req: Request, res: Response): Promise<void> {
  const mine = {
    _id: req.params.id as string,
    groupId: groupIdOf(req),
    deletedAt: null,
    // v26.2 (R126 AC7): what the daily run did, any member until the end of the next day: done yesterday or today.
    $or: [
      { doneBy: req.user!._id, doneAt: { $gte: new Date(Date.now() - UNDO_MS) } },
      { byItself: true, doneAt: { $gte: new Date(Date.parse(`${todayIso()}T00:00:00+05:30`) - 86_400_000) } },
    ],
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
  const open = await Upcoming.findOneAndUpdate(mine, item.byItself ? { ...REOPEN, $set: { ...REOPEN.$set, autoPaused: true } } : REOPEN, { returnDocument: 'after' }).populate('category');
  if (!open) throw new HttpError(404, 'Nothing to undo');
  await logChange(req, { ...RECORD, action: 'reopened', name: open.title, lines: factsOf({ amount: open.amount, dueDate: toIsoDate(open.dueDate) }) });
  res.json(await answer(req, open));
}
