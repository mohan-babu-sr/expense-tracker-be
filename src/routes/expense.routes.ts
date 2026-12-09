import { Router } from 'express';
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
  expenseBodySchema,
  expenseFilterSchema,
  expenseListQuerySchema,
  hintsQuerySchema,
  merchantQuerySchema,
} from '../validators/expense.schema';

export const expenseRouter = Router();
expenseRouter.param('id', objectIdParam); // v13.4: malformed id → 404

expenseRouter.get('/', validate(expenseListQuerySchema, 'query'), asyncHandler(listExpenses));
expenseRouter.post('/', validate(expenseBodySchema), asyncHandler(createExpense));

// Must be registered BEFORE '/:id' — otherwise Express matches "merchants" / "export" as an id.
expenseRouter.get('/merchants', validate(merchantQuerySchema, 'query'), asyncHandler(listMerchants));
expenseRouter.get('/hints', validate(hintsQuerySchema, 'query'), asyncHandler(getHints));
expenseRouter.get('/export', validate(expenseFilterSchema, 'query'), asyncHandler(exportExpenses));

expenseRouter.get('/:id', asyncHandler(getExpense));
expenseRouter.put('/:id', validate(expenseBodySchema), asyncHandler(updateExpense));
expenseRouter.delete('/:id', asyncHandler(deleteExpense));
expenseRouter.post('/:id/restore', asyncHandler(restoreExpense));
