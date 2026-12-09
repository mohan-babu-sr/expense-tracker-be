import { Router } from 'express';
import {
  createUpcoming,
  deleteUpcoming,
  listUpcoming,
  markUpcomingDone,
  restoreUpcoming,
  updateUpcoming,
} from '../controllers/upcoming.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { validate } from '../middleware/validate';
import { upcomingBodySchema, upcomingQuerySchema } from '../validators/upcoming.schema';

/** /api/upcoming — R14, design §9.2. Any active member may add / edit (like expenses). */
export const upcomingRouter = Router();
upcomingRouter.param('id', objectIdParam); // v13.4: malformed id → 404

upcomingRouter.get('/', validate(upcomingQuerySchema, 'query'), asyncHandler(listUpcoming));
upcomingRouter.post('/', validate(upcomingBodySchema), asyncHandler(createUpcoming));
upcomingRouter.put('/:id', validate(upcomingBodySchema), asyncHandler(updateUpcoming));
upcomingRouter.delete('/:id', asyncHandler(deleteUpcoming));
upcomingRouter.post('/:id/restore', asyncHandler(restoreUpcoming));
upcomingRouter.post('/:id/done', asyncHandler(markUpcomingDone));
