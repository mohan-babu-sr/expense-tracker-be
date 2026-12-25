import { Router } from 'express';
import { listChanges } from '../controllers/change.controller';
import { asyncHandler } from '../middleware/async-handler';
import { validate } from '../middleware/validate';
import { changeListQuerySchema } from '../validators/change.schema';

/** /api/changes — the group's list of changes (v19.6, R104). Reading only: rows are written by the changes themselves. */
export const changeRouter = Router();
changeRouter.get('/', validate(changeListQuerySchema, 'query'), asyncHandler(listChanges));
