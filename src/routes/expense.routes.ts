import { Router } from 'express';
import { createExpenseBatch, undoExpenseBatch } from '../controllers/expense-batch.controller';
import { bulkExpenses } from '../controllers/expense-bulk.controller';
import { labelExpenses } from '../controllers/expense-labels.controller';
import {
  createExpense,
  deleteExpense,
  exportExpenses,
  getExpense,
  getHints,
  listExpenses,
  listMerchants,
  restoreExpense,
  updateExpense,
} from '../controllers/expense.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { validate } from '../middleware/validate';
import {
  expenseBatchSchema,
  expenseBulkSchema,
  expenseBodySchema,
  newExpenseBodySchema,
  expenseExportSchema,
  expenseFilterSchema,
  expenseListQuerySchema,
  hintsQuerySchema,
  merchantQuerySchema,
  refundSchema,
} from '../validators/expense.schema';
import { removeRefund, setRefund } from '../controllers/expense-refund.controller';
import { expenseLabelsSchema } from '../validators/label.schema';
import { byMember, makeLimiter } from '../middleware/rate-limit';

export const expenseRouter = Router();
expenseRouter.param('id', objectIdParam); // v13.4: malformed id → 404

expenseRouter.get('/', validate(expenseListQuerySchema, 'query'), asyncHandler(listExpenses));
expenseRouter.post('/', validate(newExpenseBodySchema), asyncHandler(createExpense));

/**
 * Add several (R55 AC6, design §25.8): 20 batches a minute per member — each can hold 100 rows. Keyed by user, not
 * IP (behind the Vercel rewrite every family shares Vercel's IPs).
 */
const batchLimiter = makeLimiter({
  windowMs: 60_000,
  limit: 20,
  keyGenerator: byMember,
  message: 'Too many saves — wait a minute',
});
expenseRouter.post('/batch', batchLimiter, validate(expenseBatchSchema), asyncHandler(createExpenseBatch));
expenseRouter.param('batchId', objectIdParam);
expenseRouter.delete('/batch/:batchId', asyncHandler(undoExpenseBatch)); // before '/:id'
// Select many (R58, design §25.11): change / delete / restore up to 100 of my expenses at once. Same per-member limit.
const bulkLimiter = makeLimiter({
  windowMs: 60_000,
  limit: 30,
  keyGenerator: byMember,
  message: 'Too many changes — wait a minute',
});
expenseRouter.post('/bulk', bulkLimiter, validate(expenseBulkSchema), asyncHandler(bulkExpenses));
expenseRouter.post('/labels', bulkLimiter, validate(expenseLabelsSchema), asyncHandler(labelExpenses)); // R114 AC7, AC16

// Must be registered BEFORE '/:id' — otherwise Express matches "merchants" / "export" as an id.
expenseRouter.get('/merchants', validate(merchantQuerySchema, 'query'), asyncHandler(listMerchants));
expenseRouter.get('/hints', validate(hintsQuerySchema, 'query'), asyncHandler(getHints));
const exportLimiter = makeLimiter({
  windowMs: 60_000,
  limit: 20,
  keyGenerator: byMember,
  message: 'Too many exports — wait a minute',
});
expenseRouter.post('/export', exportLimiter, validate(expenseExportSchema), asyncHandler(exportExpenses)); // R95
expenseRouter.get('/export', exportLimiter, validate(expenseFilterSchema, 'query'), asyncHandler(exportExpenses)); // R95 AC9

expenseRouter.get('/:id', asyncHandler(getExpense));
expenseRouter.put('/:id', validate(expenseBodySchema), asyncHandler(updateExpense));
expenseRouter.delete('/:id', asyncHandler(deleteExpense));
expenseRouter.post('/:id/restore', asyncHandler(restoreExpense));
expenseRouter.put('/:id/refund', validate(refundSchema), asyncHandler(setRefund)); // v26.0 (R123)
expenseRouter.delete('/:id/refund', asyncHandler(removeRefund));
