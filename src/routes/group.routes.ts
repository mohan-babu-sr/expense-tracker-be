import { Router } from 'express';
import { approvePending, getCurrentGroup, rejectPending, updateGroupSettings } from '../controllers/group.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { validate } from '../middleware/validate';
import { groupSettingsSchema } from '../validators/group.schema';

/** /api/groups — mounted behind requireAuth + requireMember in routes/index.ts. */
export const groupRouter = Router();
groupRouter.param('userId', objectIdParam); // v13.4: malformed id → 404

groupRouter.get('/current', asyncHandler(getCurrentGroup));
groupRouter.post('/current/pending/:userId/approve', asyncHandler(approvePending));
groupRouter.post('/current/pending/:userId/reject', asyncHandler(rejectPending));
// R43 AC1 (v12): owner only — members get 403 (checked in the controller, with its own message).
groupRouter.put('/current/settings', validate(groupSettingsSchema), asyncHandler(updateGroupSettings));
