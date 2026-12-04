import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { keyMatches } from '../services/secret';
import { HttpError } from './error-handler';

/**
 * Guards /api/backup/* (R29 AC5, design §17.2). No session — the Google Apps Script sends the backup key.
 * Feature off (no BACKUP_KEY on this server) → 404, as if the route didn't exist; wrong / missing key → 401.
 */
export function backupKeyGuard(req: Request, _res: Response, next: NextFunction): void {
  if (!env.BACKUP_KEY) return next(new HttpError(404, 'Not found'));
  if (!keyMatches(req.get('x-backup-key'), env.BACKUP_KEY)) return next(new HttpError(401, 'Wrong or missing backup key'));
  next();
}
