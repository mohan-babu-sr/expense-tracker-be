import type { Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { RegularItem, type IRegularItem } from '../models/regular-item.model';
import { changesOf, factsOf, logChange, remindText, withFacts, type Facts } from '../services/changes';
import { currentMonth, parseIsoDate, todayIso } from '../services/date-utils';
import { addMonths } from '../services/date-utils';
import { ensureEntriesRange, nextDueMonth, planStartOf, syncCurrentEntry } from '../services/plan';
import { round2 } from '../services/money';
import { saveOnce } from '../services/save-once';
import type { RegularItemBody } from '../validators/plan.schema';

/* Regular item templates — R18, design §12.3–12.4. Every member may manage them (R18 AC5); group-scoped. */

/** Item JSON + `nextDue` ('YYYY-MM' or null when it has ended) for the Regular items tab. */
function withNextDue(item: { toJSON(): unknown } & Pick<IRegularItem, 'startMonth' | 'endMonth' | 'every'>) {
  return { ...(item.toJSON() as object), nextDue: nextDueMonth(item, currentMonth()) };
}

/** What the list of changes says about it (v19.6, R104). */
const itemFacts = (i: IRegularItem): Facts => ({
  amount: i.amount,
  name: i.name,
  every: i.every === 1 ? 'Every month' : i.every === 12 ? 'Every year' : `Every ${i.every} months`,
  starts: i.startMonth,
  ends: i.endMonth,
  dueDay: i.dueDay ? String(i.dueDay) : undefined,
  remind: !i.dueDay ? undefined : remindText(i.remindDays),
  auto: i.auto ? 'On' : 'Off',
  note: i.note,
});
const wholeFacts = (i: IRegularItem): Facts => ({ ...itemFacts(i), auto: i.auto ? 'On' : undefined });

const fieldsOf = (b: RegularItemBody) => ({
  name: b.name,
  amount: round2(b.amount),
  every: b.every,
  startMonth: b.startMonth,
  endMonth: b.endMonth,
  note: b.note,
  ...(b.dueDay !== undefined && { dueDay: b.dueDay }),
  ...(b.remindDays !== undefined && { remindDays: b.remindDays }),
});

/** v26.2 (R126 AC12): on from today, only with a due day. Another day counts from today too, so no past one is ticked by surprise. */
function setAuto(item: IRegularItem, auto: boolean | undefined, dayBefore?: number | null): void {
  const was = !!item.auto;
  if (auto !== undefined) item.auto = auto;
  if (!item.dueDay) item.auto = false;
  if (!item.auto) item.autoFrom = null;
  else if (!was || item.dueDay !== dayBefore) item.autoFrom = parseIsoDate(todayIso());
}

async function findOr404(req: Request) {
  const id = req.params.id as string;
  const item = isValidObjectId(id) ? await RegularItem.findOne({ _id: id, groupId: groupIdOf(req), deletedAt: null }) : null;
  if (!item) throw new HttpError(404, 'Regular item not found');
  return item;
}

/** GET /api/regular-items — not deleted, by name. */
export async function listRegularItems(req: Request, res: Response): Promise<void> {
  const items = await RegularItem.find({ groupId: groupIdOf(req), deletedAt: null }).collation({ locale: 'en' }).sort({ name: 1 });
  res.json(items.map(withNextDue));
}

/**
 * Before a template changes or goes: create its still-missing entries of past plan months from the OLD template,
 * so months nobody opened keep what they had (R18 AC5 v13.3).
 */
async function keepPast(item: InstanceType<typeof RegularItem>): Promise<void> {
  const start = await planStartOf(item.groupId);
  await ensureEntriesRange(item.groupId, start, start ?? currentMonth(), addMonths(currentMonth(), -1), [item.toObject()]);
}

/**
 * POST /api/regular-items → 201. The next GET /plan creates this month's entry if it's due. v13.3 (R18 AC5, owner
 * decision Q5): a past start month only sets the rhythm — entries start at the current month (`entriesFrom`), so
 * closed months keep what they had.
 */
export async function createRegularItem(req: Request, res: Response): Promise<void> {
  const body = req.body as RegularItemBody;
  const auto = !!body.auto && !!body.dueDay;
  const fields = { groupId: groupIdOf(req), ...fieldsOf(body), auto, autoFrom: auto ? parseIsoDate(todayIso()) : null, entriesFrom: currentMonth() };
  const item = await saveOnce(req, RegularItem, fields, { ignore: ['entriesFrom', 'autoFrom'] }); // R103
  await logChange(req, { id: item._id, area: 'regular', thing: 'regular', action: 'added', name: item.name, lines: factsOf(wholeFacts(item)) });
  res.status(201).json(withNextDue(item));
}

/** PUT /api/regular-items/:id — current & future months follow; past and paid entries stay (R18 AC5). */
export async function updateRegularItem(req: Request, res: Response): Promise<void> {
  const item = await findOr404(req);
  const was = itemFacts(item);
  const before = { amount: item.amount, schedule: `${item.startMonth}/${item.every}/${item.endMonth}` };
  await keepPast(item);
  const dayBefore = item.dueDay;
  item.set(fieldsOf(req.body as RegularItemBody));
  setAuto(item, (req.body as RegularItemBody).auto, dayBefore);
  // A new schedule never reaches back into closed months (R18 AC5 v13.3).
  if (`${item.startMonth}/${item.every}/${item.endMonth}` !== before.schedule) {
    const now = currentMonth();
    if (!item.entriesFrom || item.entriesFrom < now) item.entriesFrom = now;
  }
  await item.save();
  await syncCurrentEntry(item, before.amount);
  const lines = changesOf(was, itemFacts(item));
  await logChange(req, { area: 'regular', thing: 'regular', action: 'changed', name: item.name, lines: lines.length ? withFacts(lines, { every: itemFacts(item).every }) : [] });
  res.json(withNextDue(item));
}

/** DELETE /api/regular-items/:id → 204. Soft delete; removes this month's unpaid entry, past months keep theirs. */
export async function deleteRegularItem(req: Request, res: Response): Promise<void> {
  const item = await findOr404(req);
  await keepPast(item);
  item.deletedAt = new Date();
  await item.save();
  await syncCurrentEntry(item);
  await logChange(req, { area: 'regular', thing: 'regular', action: 'deleted', name: item.name, lines: factsOf(wholeFacts(item)) });
  res.status(204).end();
}
