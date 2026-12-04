import { Router } from 'express';
import { getDashboard, getRecap } from '../controllers/dashboard.controller';
import { asyncHandler } from '../middleware/async-handler';
import { validate } from '../middleware/validate';
import { dashboardQuerySchema, recapQuerySchema } from '../validators/dashboard.schema';

export const dashboardRouter = Router();

dashboardRouter.get('/', validate(dashboardQuerySchema, 'query'), asyncHandler(getDashboard));
dashboardRouter.get('/recap', validate(recapQuerySchema, 'query'), asyncHandler(getRecap)); // R32 (v10)
