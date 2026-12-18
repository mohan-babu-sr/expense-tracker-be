import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  approvePending,
  changeGroupCode,
  getCurrentGroup,
  makeOwner,
  rejectPending,
  removeMember,
  renameGroup,
  updateGroupSettings,
} from '../controllers/group.controller';
import { asyncHandler } from '../middleware/async-handler';
import { requireOwner } from '../middleware/auth';
import { objectIdParam } from '../middleware/object-id-param';
import { validate } from '../middleware/validate';
import { groupCodeSchema, groupNameSchema, groupSettingsSchema } from '../validators/group.schema';

/**
 * New invite code (v17.6 R81 AC2, design §41.3): 10 tries an hour per person. EVERY request counts (not only
 * failures): "taken" answers tell which codes exist, so this also limits guessing codes.
 */
const codeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => `code:${String(req.user!._id)}`,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Too many tries. Please wait an hour and try again.' },
});

/** /api/groups — mounted behind requireAuth + requireMember in routes/index.ts. */
export const groupRouter = Router();
groupRouter.param('userId', objectIdParam); // v13.4: malformed id → 404

groupRouter.get('/current', asyncHandler(getCurrentGroup));
groupRouter.post('/current/pending/:userId/approve', asyncHandler(approvePending));
groupRouter.post('/current/pending/:userId/reject', asyncHandler(rejectPending));
// R43 AC1 (v12): owner only — members get 403 (checked in the controller, with its own message).
groupRouter.put('/current/settings', validate(groupSettingsSchema), asyncHandler(updateGroupSettings));
// v17.6 owner tools (R81 AC1–AC4): requireOwner first, so a member gets 403 NOT_OWNER whatever they send.
groupRouter.put('/current', requireOwner, validate(groupNameSchema), asyncHandler(renameGroup));
groupRouter.put('/current/code', requireOwner, codeLimiter, validate(groupCodeSchema), asyncHandler(changeGroupCode));
groupRouter.post('/current/members/:userId/make-owner', requireOwner, asyncHandler(makeOwner));
groupRouter.post('/current/members/:userId/remove', requireOwner, asyncHandler(removeMember));
