import { z } from 'zod';
import { groupCode } from './auth.schema';

/** GET /backup/sheet?group=<code> (R29 AC4) — same code rules as joining a group. */
export const sheetQuerySchema = z.object({ group: groupCode });
export type SheetQuery = z.infer<typeof sheetQuerySchema>;
