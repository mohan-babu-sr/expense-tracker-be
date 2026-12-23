import { Router } from 'express';
import {
  clearNotifications,
  getNotificationsUnread,
  listNotifications,
  readAllNotifications,
  readNotification,
} from '../controllers/notification.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { validate } from '../middleware/validate';
import { notificationEmptyBodySchema, notificationListQuerySchema } from '../validators/notification.schema';

/** /api/notifications — the member's own Notifications list (v17.9, R84, design §44.2). Members only (index.ts). */
export const notificationRouter = Router();
notificationRouter.param('id', objectIdParam); // malformed id → 404, like every route

notificationRouter.get('/', validate(notificationListQuerySchema, 'query'), asyncHandler(listNotifications));
notificationRouter.get('/unread', asyncHandler(getNotificationsUnread));
notificationRouter.post('/read-all', validate(notificationEmptyBodySchema), asyncHandler(readAllNotifications));
notificationRouter.post('/:id/read', validate(notificationEmptyBodySchema), asyncHandler(readNotification));
notificationRouter.delete('/', asyncHandler(clearNotifications));
