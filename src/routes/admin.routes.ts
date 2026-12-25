import { Router } from 'express';
import {
  adminCreateGroup,
  adminCreateUser,
  adminDeleteGroup,
  adminDeleteUser,
  adminUpdateUser,
  approveUser,
  changeAdminPassword,
  changeAdminUsername,
  disableUser,
  enableUser,
  listGroups,
  listUsers,
  previewDeleteUser,
  rejectUser,
  removeUserEmail,
  removeUserPasskeys,
  resetUserPin,
} from '../controllers/admin.controller';
import { getActivity, getActivityUnseen, readActivity, readAllActivity } from '../controllers/activity.controller';
import { deleteFeedback, listFeedback, markFeedbackRead } from '../controllers/feedback.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { validate } from '../middleware/validate';
import {
  changeAdminPasswordSchema,
  changeAdminUsernameSchema,
  createGroupSchema,
  createUserSchema,
  deleteUserQuerySchema,
  listUsersQuerySchema,
  resetPinSchema,
  updateUserSchema,
} from '../validators/admin.schema';
import { activityQuerySchema, activityReadSchema } from '../validators/activity.schema';
import { feedbackListQuerySchema, feedbackReadSchema } from '../validators/feedback.schema';

/** /api/admin — design §8.3, R13 AC5–AC6. */
export const adminRouter = Router();
adminRouter.param('id', objectIdParam); // v13.4: malformed id → 404

adminRouter.use(requireAuth);

// The ONE thing an admin with the initial password may do (R13 AC5). Registered before the general guard.
adminRouter.put(
  '/password',
  requireAdmin({ allowMustChange: true }),
  validate(changeAdminPasswordSchema),
  asyncHandler(changeAdminPassword),
);

// Everything else: admin who has already changed the initial password.
adminRouter.use(requireAdmin());

adminRouter.put('/username', validate(changeAdminUsernameSchema), asyncHandler(changeAdminUsername)); // R106 AC3

adminRouter.get('/groups', asyncHandler(listGroups));
adminRouter.post('/groups', validate(createGroupSchema), asyncHandler(adminCreateGroup));
adminRouter.delete('/groups/:id', asyncHandler(adminDeleteGroup)); // R91 AC3

adminRouter.get('/users', validate(listUsersQuerySchema, 'query'), asyncHandler(listUsers));
adminRouter.post('/users', validate(createUserSchema), asyncHandler(adminCreateUser));
adminRouter.put('/users/:id', validate(updateUserSchema), asyncHandler(adminUpdateUser));
adminRouter.get('/users/:id/delete-preview', asyncHandler(previewDeleteUser)); // R91 AC4
adminRouter.delete('/users/:id', validate(deleteUserQuerySchema, 'query'), asyncHandler(adminDeleteUser));
adminRouter.post('/users/:id/reset-pin', validate(resetPinSchema), asyncHandler(resetUserPin));
adminRouter.post('/users/:id/approve', asyncHandler(approveUser));
adminRouter.post('/users/:id/reject', asyncHandler(rejectUser));
adminRouter.post('/users/:id/disable', asyncHandler(disableUser));
adminRouter.post('/users/:id/enable', asyncHandler(enableUser));
adminRouter.delete('/users/:id/passkeys', asyncHandler(removeUserPasskeys)); // R26 AC9
adminRouter.delete('/users/:id/email', asyncHandler(removeUserEmail)); // R61 AC9

// v17.7 (R82 AC8, design §42.4): what people sent with Send feedback. The tab's unread badge comes from the list.
adminRouter.get('/feedback', validate(feedbackListQuerySchema, 'query'), asyncHandler(listFeedback));
adminRouter.post('/feedback/read', validate(feedbackReadSchema), asyncHandler(markFeedbackRead));
adminRouter.delete('/feedback/:id', asyncHandler(deleteFeedback));
// v17.8 (R83 AC7–AC9, design §43.8): Activity — backups, daily reminders, exports and server errors.
adminRouter.get('/activity', validate(activityQuerySchema, 'query'), asyncHandler(getActivity));
adminRouter.get('/activity/unseen', asyncHandler(getActivityUnseen));
// v17.9 (R84 AC8, design §44.3): a problem stays unread until its details are opened, or Mark all read.
adminRouter.post('/activity/read', validate(activityReadSchema), asyncHandler(readActivity));
adminRouter.post('/activity/read-all', asyncHandler(readAllActivity));
