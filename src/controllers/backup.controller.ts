import type { Request, Response } from 'express';
import { HttpError } from '../middleware/error-handler';
import { Group } from '../models/group.model';
import { encodeBackup, fullBackup } from '../services/backup';
import { familySheet } from '../services/family-sheet';
import { todayIso } from '../services/date-utils';
import type { SheetQuery } from '../validators/backup.schema';

/**
 * GET /api/backup/full (R29 AC2) — the whole database minus secrets, gzipped EJSON, as a download.
 * The key check happens in `backupKeyGuard` before this runs.
 */
export async function getFullBackup(_req: Request, res: Response): Promise<void> {
  const { file } = await fullBackup();
  const body = encodeBackup(file);
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="expense-tracker-backup-${todayIso()}.json.gz"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(body);
}

/** GET /api/backup/sheet?group=<code> (R29 AC4) — the family sheet's tabs for one group, found by its code. */
export async function getFamilySheet(req: Request, res: Response): Promise<void> {
  const { group: code } = req.query as unknown as SheetQuery;
  const group = await Group.findOne({ codeLower: code.toLowerCase() }, { name: 1, code: 1 }).lean();
  if (!group) throw new HttpError(404, 'No group with that code');
  res.setHeader('Cache-Control', 'no-store');
  res.json(await familySheet(group));
}
