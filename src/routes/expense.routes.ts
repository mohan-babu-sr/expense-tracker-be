import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { createExpenseBatch, undoExpenseBatch } from '../controllers/expense-batch.controller';
import { bulkExpenses } from '../controllers/expense-bulk.controller';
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
  expenseFilterSchema,
  expenseListQuerySchema,
  hintsQuerySchema,
  merchantQuerySchema,
} from '../validators/expense.schema';

export const expenseRouter = Router();
expenseRouter.param('id', objectIdParam); // v13.4: malformed id → 404

expenseRouter.get('/', validate(expenseListQuerySchema, 'query'), asyncHandler(listExpenses));
expenseRouter.post('/', validate(newExpenseBodySchema), asyncHandler(createExpense));

/**
 * Add several (R55 AC6, design §25.8): 20 batches a minute per member — each can hold 100 rows. Keyed by user, not
 * IP (behind the Vercel rewrite every family shares Vercel's IPs).
 */
const batchLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  keyGenerator: (req) => String(req.user!._id),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many saves — wait a minute' },
});
expenseRouter.post('/batch', batchLimiter, validate(expenseBatchSchema), asyncHandler(createExpenseBatch));
expenseRouter.param('batchId', objectIdParam);
expenseRouter.delete('/batch/:batchId', asyncHandler(undoExpenseBatch)); // before '/:id'
// Select many (R58, design §25.11): change / delete / restore up to 100 of my expenses at once. Same per-member limit.
const bulkLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  keyGenerator: (req) => String(req.user!._id),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many changes — wait a minute' },
});
expenseRouter.post('/bulk', bulkLimiter, validate(expenseBulkSchema), asyncHandler(bulkExpenses));

// Must be registered BEFORE '/:id' — otherwise Express matches "merchants" / "export" as an id.
expenseRouter.get('/merchants', validate(merchantQuerySchema, 'query'), asyncHandler(listMerchants));
expenseRouter.get('/hints', validate(hintsQuerySchema, 'query'), asyncHandler(getHints));
expenseRouter.get('/export', validate(expenseFilterSchema, 'query'), asyncHandler(exportExpenses));

expenseRouter.get('/:id', asyncHandler(getExpense));
expenseRouter.put('/:id', validate(expenseBodySchema), asyncHandler(updateExpense));
expenseRouter.delete('/:id', asyncHandler(deleteExpense));
expenseRouter.post('/:id/restore', asyncHandler(restoreExpense));
