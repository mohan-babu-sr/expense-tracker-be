import { Router } from 'express';
import {
  createCategory,
  deleteCategory,
  listCategories,
  updateCategory,
} from '../controllers/category.controller';
import { asyncHandler } from '../middleware/async-handler';
import { objectIdParam } from '../middleware/object-id-param';
import { validate } from '../middleware/validate';
import { categoryBodySchema, deleteCategoryQuerySchema } from '../validators/category.schema';

export const categoryRouter = Router();
categoryRouter.param('id', objectIdParam); // v13.4: malformed id → 404

categoryRouter.get('/', asyncHandler(listCategories));
categoryRouter.post('/', validate(categoryBodySchema), asyncHandler(createCategory));
categoryRouter.put('/:id', validate(categoryBodySchema), asyncHandler(updateCategory));
categoryRouter.delete('/:id', validate(deleteCategoryQuerySchema, 'query'), asyncHandler(deleteCategory));
