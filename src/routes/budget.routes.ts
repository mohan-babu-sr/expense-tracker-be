import { Router } from 'express';
import { deleteBudget, listBudgets, setMemberLimit, upsertBudget } from '../controllers/budget.controller';
import { createTransfer, deleteTransfer, updateTransfer } from '../controllers/transfer.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { requireOwner } from '../middleware/auth';
import { byMember, makeLimiter } from '../middleware/rate-limit';
import { validate } from '../middleware/validate';
import { budgetBodySchema, budgetQuerySchema, memberLimitBodySchema } from '../validators/budget.schema';
import { transferBodySchema } from '../validators/transfer.schema';

export const budgetRouter = Router();
budgetRouter.param('id', objectIdParam); // v13.4: malformed id → 404
budgetRouter.param('userId', objectIdParam); // v13.4: malformed id → 404

// Reading is for every member; budgets and limits are written by the owner only (R15 AC5).
budgetRouter.get('/', validate(budgetQuerySchema, 'query'), asyncHandler(listBudgets));
budgetRouter.put('/', requireOwner, validate(budgetBodySchema), asyncHandler(upsertBudget));
budgetRouter.put(
  '/members/:userId',
  requireOwner,
  validate(budgetQuerySchema, 'query'),
  validate(memberLimitBodySchema),
  asyncHandler(setMemberLimit),
);

// v19.0 (R98 AC5): transfers belong to the two people, not to the owner. Each write notifies someone, hence the limit.
const transferLimiter = makeLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 60,
  keyGenerator: byMember,
  message: 'Too many changes to transfers. Please try again in an hour.',
});
budgetRouter.post('/transfers', transferLimiter, validate(transferBodySchema), asyncHandler(createTransfer));
budgetRouter.put('/transfers/:id', transferLimiter, validate(transferBodySchema), asyncHandler(updateTransfer));
budgetRouter.delete('/transfers/:id', transferLimiter, asyncHandler(deleteTransfer));

budgetRouter.delete('/:id', requireOwner, asyncHandler(deleteBudget));
