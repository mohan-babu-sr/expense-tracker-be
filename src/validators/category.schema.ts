import { z } from 'zod';
import { objectIdSchema } from './common.schema';

/** Body for POST/PUT /categories — same rules as the Angular form (R5 AC2, NFR3). */
export const categoryBodySchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(30, 'Name must be at most 30 characters'),
  icon: z
    .string()
    .trim()
    .min(1, 'Icon is required')
    .max(50)
    .regex(/^[a-z0-9_]+$/, 'Icon must be a Material icon name, e.g. "pets"'),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Color must be a hex value like #E57373'),
  /**
   * R42 AC1 (v12, design §21.3): false = make this THE not-counted category, true = count it again.
   * Omitted = leave as is (older apps and members' ordinary edits).
   */
  countInTotals: z.boolean().optional(),
  /** R42 AC2: the user confirmed "Switch" — another category stops being the not-counted one. */
  replaceNotCounted: z.boolean().optional(),
});

export type CategoryBody = z.infer<typeof categoryBodySchema>;

/** DELETE /categories/:id?moveTo= (v18.2, R89 AC12). */
export const deleteCategoryQuerySchema = z.object({ moveTo: objectIdSchema.optional() });
export type DeleteCategoryQuery = z.infer<typeof deleteCategoryQuerySchema>;
