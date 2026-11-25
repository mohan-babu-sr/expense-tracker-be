import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { getFamilySheet, getFullBackup } from '../controllers/backup.controller';
import { asyncHandler } from '../middleware/async-handler';
import { backupKeyGuard } from '../middleware/backup-key';
import { validate } from '../middleware/validate';
import { sheetQuerySchema } from '../validators/backup.schema';

/** A monthly run + retries + a manual run fit easily; also slows down key guessing (R29 AC5). */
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
