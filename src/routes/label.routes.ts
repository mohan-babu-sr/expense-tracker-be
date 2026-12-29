import { Router } from 'express';
import { createLabel, deleteLabel, labelSummary, listLabels, restoreLabel, updateLabel } from '../controllers/label.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { validate } from '../middleware/validate';
import { labelBodySchema } from '../validators/label.schema';

export const labelRouter = Router();
labelRouter.param('id', objectIdParam);

labelRouter.get('/', asyncHandler(listLabels));
labelRouter.post('/', validate(labelBodySchema), asyncHandler(createLabel));
labelRouter.get('/:id/summary', asyncHandler(labelSummary));
labelRouter.put('/:id', validate(labelBodySchema), asyncHandler(updateLabel));
labelRouter.delete('/:id', asyncHandler(deleteLabel));
labelRouter.post('/:id/restore', asyncHandler(restoreLabel));
