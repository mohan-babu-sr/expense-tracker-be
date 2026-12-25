import { z } from 'zod';
import { amountSchema, objectIdSchema, optionalTextSchema, pastDateSchema } from './common.schema';

/** POST / PUT /budgets/transfers (R98 AC1). */
export const transferBodySchema = z
  .object({
    fromId: objectIdSchema,
    toId: objectIdSchema,
    amount: amountSchema,
    date: pastDateSchema,
    note: optionalTextSchema(100, 'Note'),
  })
  .refine((b) => b.fromId !== b.toId, { path: ['otherId'], message: 'Choose two different people' });
export type TransferBody = z.infer<typeof transferBodySchema>;
