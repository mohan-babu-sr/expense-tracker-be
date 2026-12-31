import { Router } from 'express';
import { getDashboard, getDashboardInsights, getDashboardRunning, getDashboardYear, getRecap, getYearDetails, getYearExport, getYearSavings } from '../controllers/dashboard.controller';
import { asyncHandler } from '../middleware/async-handler';
import { validate } from '../middleware/validate';
import { dashboardQuerySchema, recapQuerySchema, yearQuerySchema } from '../validators/dashboard.schema';

export const dashboardRouter = Router();

dashboardRouter.get('/', validate(dashboardQuerySchema, 'query'), asyncHandler(getDashboard));
dashboardRouter.get('/recap', validate(recapQuerySchema, 'query'), asyncHandler(getRecap)); // R32 (v10)
// v14.1 (design §25.5): separate calls, so a card hidden by R51 costs no query and a slow insight never delays the hero.
dashboardRouter.get('/insights', validate(dashboardQuerySchema, 'query'), asyncHandler(getDashboardInsights)); // R49
dashboardRouter.get('/running', validate(dashboardQuerySchema, 'query'), asyncHandler(getDashboardRunning)); // R50
dashboardRouter.get('/year', validate(yearQuerySchema, 'query'), asyncHandler(getDashboardYear)); // R118 (v23.3)
// v25.0 (R121, design §80.1): the Year page
dashboardRouter.get('/year/details', validate(yearQuerySchema, 'query'), asyncHandler(getYearDetails));
dashboardRouter.get('/year/savings', validate(yearQuerySchema, 'query'), asyncHandler(getYearSavings));
dashboardRouter.get('/year/export', validate(yearQuerySchema, 'query'), asyncHandler(getYearExport));
