import { z } from 'zod';
import { NOTE_MAX_HTML } from '../models/month-note.model';
import { addMonths, currentMonth } from '../services/date-utils';
import { monthSchema } from './common.schema';

/** `:month` — R44 AC1: any past month, up to 12 months ahead (same window as Plan → Month). */
export const noteParamsSchema = z.object({
  month: monthSchema.refine((m) => m <= addMonths(currentMonth(), 12), {
    message: 'Notes go up to 12 months ahead',
  }),
});

/** `?scope=shared|private` (default shared) — R44 AC2. Whose private note is decided by the session, never the client. */
export const noteQuerySchema = z.object({
  scope: z.enum(['shared', 'private'], { error: 'Scope must be shared or private' }).default('shared'),
});
export type NoteQuery = z.infer<typeof noteQuerySchema>;

/** PUT body — design §22.2. `baseVersion` = the version the client started editing from (0 = no note yet). */
export const noteBodySchema = z
  .object({
    html: z.string({ error: 'Note is required' }).max(NOTE_MAX_HTML, 'This note is too long'),
    baseVersion: z.number({ error: 'baseVersion is required' }).int().min(0),
  })
  .strict();
export type NoteBody = z.infer<typeof noteBodySchema>;
