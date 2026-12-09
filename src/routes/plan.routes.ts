import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { getNote, putNote } from '../controllers/note.controller';
import { getPlan, getSalaryStatus, setSalary, updateRegularEntry } from '../controllers/plan.controller';
import {
  createRegularItem,
  deleteRegularItem,
  listRegularItems,
  updateRegularItem,
} from '../controllers/regular-item.controller';
import {
  createExtraIncome,
  createWithdrawal,
  deleteExtraIncome,
  deleteSavingsGoal,
  deleteWithdrawal,
  getSavingsSummary,
  putSavingsGoal,
} from '../controllers/savings.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { validate } from '../middleware/validate';
import {
  extraIncomeBodySchema,
  planQuerySchema,
  salaryStatusQuerySchema,
  regularEntryBodySchema,
  regularItemBodySchema,
  salaryBodySchema,
  savingsGoalBodySchema,
  withdrawalBodySchema,
} from '../validators/plan.schema';
import { noteBodySchema, noteQuerySchema } from '../validators/note.schema';

/** /api/plan — monthly plan (R17–R19, design §12.4). Every member, no owner guard (R17 AC2, R18 AC5). */
export const planRouter = Router();
planRouter.param('id', objectIdParam); // v13.4: malformed id → 404
planRouter.param('userId', objectIdParam); // v13.4: malformed id → 404

planRouter.get('/', validate(planQuerySchema, 'query'), asyncHandler(getPlan));
planRouter.get('/salary-status', validate(salaryStatusQuerySchema, 'query'), asyncHandler(getSalaryStatus));
planRouter.put(
  '/salaries/:userId',
  validate(planQuerySchema, 'query'),
  validate(salaryBodySchema),
  asyncHandler(setSalary),
);
planRouter.put('/regular-entries/:id', validate(regularEntryBodySchema), asyncHandler(updateRegularEntry));
// R44 month notes (design §22.2): shared or the caller's own private note. Larger JSON limit — see app.ts.
planRouter.get('/notes/:month', validate(noteQuerySchema, 'query'), asyncHandler(getNote));
/**
 * R44 AC1 v13.2 (design §22.2): 60 note saves a minute per member — autosave (1.5 s after typing stops) never gets
 * near it. Keyed by user, not IP: behind the Vercel rewrite every family shares Vercel's IPs.
 */
const noteSaveLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  keyGenerator: (req) => String(req.user!._id),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many saves — wait a minute' },
});

planRouter.put(
  '/notes/:month',
  noteSaveLimiter,
  validate(noteQuerySchema, 'query'),
  validate(noteBodySchema),
  asyncHandler(putNote),
);

/** /api/regular-items — templates (R18). */
export const regularItemRouter = Router();
regularItemRouter.param('id', objectIdParam); // v13.4: malformed id → 404

regularItemRouter.get('/', asyncHandler(listRegularItems));
regularItemRouter.post('/', validate(regularItemBodySchema), asyncHandler(createRegularItem));
regularItemRouter.put('/:id', validate(regularItemBodySchema), asyncHandler(updateRegularItem));
regularItemRouter.delete('/:id', asyncHandler(deleteRegularItem));

/** /api/savings — savings tracker, withdrawals (R19 AC4–AC6) & extra income (R20). */
export const savingsRouter = Router();
savingsRouter.param('id', objectIdParam); // v13.4: malformed id → 404

savingsRouter.get('/', asyncHandler(getSavingsSummary));
savingsRouter.post('/withdrawals', validate(withdrawalBodySchema), asyncHandler(createWithdrawal));
savingsRouter.delete('/withdrawals/:id', asyncHandler(deleteWithdrawal));
savingsRouter.post('/extra-income', validate(extraIncomeBodySchema), asyncHandler(createExtraIncome));
savingsRouter.delete('/extra-income/:id', asyncHandler(deleteExtraIncome));
savingsRouter.put('/goal', validate(savingsGoalBodySchema), asyncHandler(putSavingsGoal)); // R37
savingsRouter.delete('/goal', asyncHandler(deleteSavingsGoal));
