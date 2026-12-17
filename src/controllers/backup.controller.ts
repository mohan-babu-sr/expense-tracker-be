import type { Request, Response } from 'express';
import { HttpError } from '../middleware/error-handler';
import { Group } from '../models/group.model';
import { env } from '../config/env';
import { backupKeyFromHex, encodeBackup, encryptBackup, fullBackup } from '../services/backup';
import { familySheet } from '../services/family-sheet';
import { todayIso } from '../services/date-utils';
import type { SheetQuery } from '../validators/backup.schema';

/**
 * GET /api/backup/full (R29 AC2, R78 AC6) — the whole database minus secrets, gzipped EJSON, encrypted with
 * BACKUP_ENCRYPTION_KEY (design §38.7), as a download. No key → 503: plain data is never sent, and the Apps Script's
 * failure makes Google email the owner. The X-Backup-Key check happens in `backupKeyGuard` before this runs.
 */
export async function getFullBackup(_req: Request, res: Response): Promise<void> {
  if (!env.BACKUP_ENCRYPTION_KEY) throw new HttpError(503, 'Backup encryption key is not set');
  const { file } = await fullBackup();
  const body = encryptBackup(encodeBackup(file), backupKeyFromHex(env.BACKUP_ENCRYPTION_KEY));
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="expense-tracker-backup-${todayIso()}.json.gz.enc"`);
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
