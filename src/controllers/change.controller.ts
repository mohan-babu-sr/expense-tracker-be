import type { Request, Response } from 'express';
import { Types, type QueryFilter } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { Change, type IChange } from '../models/change.model';
import { toViews } from '../services/changes';
import type { ChangeListQuery } from '../validators/change.schema';

/** 30 rows a page, as Notifications. */
export const CHANGES_PAGE = 30;

/** GET /api/changes?area=&before= → { items, next } (v19.6, R104 AC8, AC11): every member of the group, nothing to write. */
export async function listChanges(req: Request, res: Response): Promise<void> {
  const { area, before } = req.query as ChangeListQuery;
  const query: QueryFilter<IChange> = { groupId: groupIdOf(req) };
  if (area) query.area = area;
  if (before) {
    const [iso, id] = before.split('_') as [string, string];
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) throw new HttpError(400, 'Validation failed', { before: 'Must be the next of a page' });
    query.$or = [{ at: { $lt: at } }, { at, _id: { $lt: new Types.ObjectId(id) } }]; // two rows can have the same moment
  }
  const rows = await Change.find(query).sort({ at: -1, _id: -1 }).limit(CHANGES_PAGE + 1).lean();
  const shown = rows.slice(0, CHANGES_PAGE);
  const last = shown.at(-1);
  res.json({
    items: await toViews(shown, req.user!.id as string),
    next: rows.length > CHANGES_PAGE && last ? `${last.at.toISOString()}_${last._id.toString()}` : null,
  });
}
