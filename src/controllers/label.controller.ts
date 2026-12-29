import type { Request, Response } from 'express';
import type { HydratedDocument, Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Category } from '../models/category.model';
import { User } from '../models/user.model';
import type { ChangeAction } from '../models/change.model';
import { Expense } from '../models/expense.model';
import { LABELS_PER_GROUP, Label, type ILabel } from '../models/label.model';
import { countedOnly, excludedCategoryOf } from '../services/counted';
import { budgetLevel } from '../services/budget-status';
import { changesOf, factsOf, logChange, type Facts } from '../services/changes';
import { parseIsoDate, toIsoDate } from '../services/date-utils';
import { round2 } from '../services/money';
import { FORMER_MEMBER } from '../services/transfers';
import { rearmTrip } from '../services/trip-alerts';
import { saveOnce } from '../services/save-once';
import type { LabelBody } from '../validators/label.schema';

/* Labels and trips (v22.0, R114, design §73.2). Every member may do everything here; every query has the group. */

type LabelDoc = HydratedDocument<ILabel>;

/** Expenses with the label, and their counted total (R42) — over all dates (AC8, AC11). */
async function usesOf(groupId: Types.ObjectId, labelId?: Types.ObjectId): Promise<Map<string, { count: number; total: number }>> {
  const excluded = await excludedCategoryOf(groupId);
  const rows = await Expense.aggregate<{ _id: Types.ObjectId; count: number; total: number }>([
    { $match: { groupId, deletedAt: null, labelIds: labelId ?? { $exists: true } } },
    { $unwind: '$labelIds' },
    ...(labelId ? [{ $match: { labelIds: labelId } }] : []),
    { $group: { _id: '$labelIds', count: { $sum: 1 }, total: { $sum: { $cond: [{ $eq: ['$categoryId', excluded] }, 0, '$amount'] } } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), { count: r.count, total: round2(r.total) }]));
}

/** What the app gets: never who made it, or the internal fields. */
function toView(label: LabelDoc, uses?: { count: number; total: number }) {
  const total = uses?.total ?? 0;
  const { trip } = label.toJSON() as unknown as { trip?: { from: string; to: string; budget?: number } };
  return {
    id: label.id as string,
    name: label.name,
    trip: trip ? { ...trip, budget: trip.budget ?? null, status: trip.budget ? budgetLevel(total, trip.budget) : null } : null,
    expenseCount: uses?.count ?? 0,
    total,
  };
}

const viewOf = async (label: LabelDoc) => toView(label, (await usesOf(label.groupId, label._id)).get(label.id as string));

async function findOr404(req: Request): Promise<LabelDoc> {
  const label = await Label.findOne({ _id: req.params.id as string, groupId: groupIdOf(req), deletedAt: null });
  if (!label) throw new HttpError(404, 'Label not found. It may have been deleted');
  return label;
}

async function assertNameIsFree(groupId: Types.ObjectId, name: string, exceptId?: string): Promise<void> {
  const other = await Label.findOne({ groupId, nameLower: name.trim().toLowerCase(), deletedAt: null });
  if (other && other.id !== exceptId) {
    throw new HttpError(409, `A label named "${other.name}" already exists`, { name: 'Name already exists' });
  }
}

const tripFields = (trip: NonNullable<LabelBody['trip']>) => ({ from: parseIsoDate(trip.from), to: parseIsoDate(trip.to), budget: trip.budget });

/** AC2: trips are in Changes, plain labels are not. A label that gets or loses its dates is a trip added or deleted. */
const tripFacts = ({ name, trip }: Pick<ILabel, 'name' | 'trip'>): Facts =>
  trip ? { amount: trip.budget, name, firstDay: toIsoDate(trip.from), lastDay: toIsoDate(trip.to) } : {};

async function logTrip(req: Request, action: ChangeAction, label: LabelDoc, was?: Facts): Promise<void> {
  const now = tripFacts(label);
  const { name: _name, ...rest } = action === 'deleted' && was ? was : now; // the name is in the row's title
  const lines = action === 'changed' ? changesOf(was!, now) : factsOf(rest);
  await logChange(req, { area: 'limits', thing: 'trip', action, name: label.name, lines, ...(action === 'added' && req.method === 'POST' && { id: label._id }) });
}

/** GET /api/labels: all of the group's, A–Z. */
export async function listLabels(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const [labels, uses] = await Promise.all([Label.find({ groupId, deletedAt: null }).sort({ nameLower: 1 }), usesOf(groupId)]);
  res.json(labels.map((l) => toView(l, uses.get(l.id as string))));
}

/** POST /api/labels → 201 (R103: the same try twice makes one). */
export async function createLabel(req: Request, res: Response): Promise<void> {
  const groupId = groupIdOf(req);
  const { name, trip } = req.body as LabelBody;
  const check = async () => {
    await assertNameIsFree(groupId, name);
    if ((await Label.countDocuments({ groupId, deletedAt: null })) >= LABELS_PER_GROUP) {
      throw new HttpError(400, `A group can have at most ${LABELS_PER_GROUP} labels. Delete one you don't need`);
    }
  };
  const label = await saveOnce<ILabel>(req, Label, { groupId, name, ...(trip && { trip: tripFields(trip) }), createdBy: req.user!._id }, { check });
  if (label.trip) await logTrip(req, 'added', label);
  res.status(201).json(await viewOf(label));
}

/** PUT /api/labels/:id: rename, make it a trip, change or end the trip. */
export async function updateLabel(req: Request, res: Response): Promise<void> {
  const label = await findOr404(req);
  const { name, trip } = req.body as LabelBody;
  await assertNameIsFree(label.groupId, name, label.id as string);
  const was = tripFacts(label);
  const [hadTrip, budgetBefore] = [!!label.trip, label.trip?.budget];
  label.name = name;
  if (trip !== undefined) label.set('trip', trip ? tripFields(trip) : undefined);
  await label.save(); // save(), so nameLower follows
  if (hadTrip || label.trip) await logTrip(req, !hadTrip ? 'added' : label.trip ? 'changed' : 'deleted', label, was);
  // A higher budget, or none any more: warn again when the next level is reached.
  if (budgetBefore && (label.trip?.budget ?? Infinity) > budgetBefore) await rearmTrip(label);
  res.json(await viewOf(label));
}

/** DELETE /api/labels/:id → 204. The expenses stay as they are (AC13). */
export async function deleteLabel(req: Request, res: Response): Promise<void> {
  const label = await findOr404(req);
  label.deletedAt = new Date();
  await label.save();
  if (label.trip) await logTrip(req, 'deleted', label);
  res.status(204).end();
}

/** POST /api/labels/:id/restore: Undo. 409 when the name was used again meanwhile. */
export async function restoreLabel(req: Request, res: Response): Promise<void> {
  const label = await Label.findOne({ _id: req.params.id as string, groupId: groupIdOf(req) });
  if (!label) throw new HttpError(404, 'This label is gone');
  if (label.deletedAt) {
    await assertNameIsFree(label.groupId, label.name, label.id as string);
    label.deletedAt = null;
    await label.save();
    if (label.trip) await logTrip(req, 'restored', label);
  }
  res.json(await viewOf(label));
}


/**
 * GET /api/labels/:id/summary: the trip page (AC10). All dates, counted only, biggest first. Someone who left keeps their name;
 * a deleted account reads "Former member".
 */
export async function labelSummary(req: Request, res: Response): Promise<void> {
  const label = await findOr404(req);
  const { groupId } = label;
  const match = { groupId, deletedAt: null, labelIds: label._id, ...countedOnly(await excludedCategoryOf(groupId)) };
  const by = (field: 'categoryId' | 'userId') =>
    Expense.aggregate<{ _id: Types.ObjectId; amount: number; count: number }>([
      { $match: match },
      { $group: { _id: `$${field}`, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
      { $sort: { amount: -1, _id: 1 } },
    ]);
  const [view, categories, people] = await Promise.all([viewOf(label), by('categoryId'), by('userId')]);
  const [categoryDocs, users] = await Promise.all([
    Category.find({ _id: { $in: categories.map((c) => c._id) }, groupId }),
    User.find({ _id: { $in: people.map((p) => p._id) } }, 'name').lean(),
  ]);
  res.json({
    ...view,
    byCategory: categories.map((c) => ({
      category: categoryDocs.find((d) => d._id.equals(c._id)) ?? null,
      amount: round2(c.amount),
      count: c.count,
    })),
    byPerson: people.map((p) => ({
      user: { id: String(p._id), name: users.find((u) => u._id.equals(p._id))?.name ?? FORMER_MEMBER },
      amount: round2(p.amount),
      count: p.count,
    })),
  });
}
