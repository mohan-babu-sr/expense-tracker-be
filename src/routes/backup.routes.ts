import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { reportBackup } from '../controllers/activity.controller';
import { getFamilySheet, getFullBackup } from '../controllers/backup.controller';
import { asyncHandler } from '../middleware/async-handler';
import { backupKeyGuard } from '../middleware/backup-key';
import { validate } from '../middleware/validate';
import { backupReportSchema } from '../validators/activity.schema';
import { sheetQuerySchema } from '../validators/backup.schema';

/**
 * A weekly run (backup + sheet + report: at most 8 calls, retries 10–30 s apart) + a manual run fit easily; also slows
 * down key guessing (R29 AC5).
 */
const backupLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many requests. Please wait a minute and try again.' },
});

/** /api/backup — no session: the Google Apps Script sends `X-Backup-Key` (R29, design §17.2). */
export const backupRouter = Router();

backupRouter.use(backupLimiter, backupKeyGuard);
backupRouter.get('/full', asyncHandler(getFullBackup));
backupRouter.get('/sheet', validate(sheetQuerySchema, 'query'), asyncHandler(getFamilySheet));
// v17.8 (R83 AC10, design §43.2): the Google script says it saved the backup, and which tries couldn't reach us.
backupRouter.post('/report', validate(backupReportSchema), asyncHandler(reportBackup));
