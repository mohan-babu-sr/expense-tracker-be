import { z } from 'zod';
import { CHANGE_AREAS } from '../models/change.model';

/** GET /changes?area=&before=<iso>_<id> — `before` = the `next` of the page shown (Load more). */
export const changeListQuerySchema = z.strictObject({
  area: z.enum(CHANGE_AREAS).optional(),
  before: z
    .string()
    .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z_[0-9a-f]{24}$/, 'Must be the next of a page')
    .optional(),
});
export type ChangeListQuery = z.infer<typeof changeListQuerySchema>;
