import type { NextFunction, Request, Response } from 'express';
import { HttpError } from './error-handler';

/**
 * `router.param('id', objectIdParam)` — v13.4 (ARCH-PLAN-004, design §23.7): a malformed id is **404**, exactly
 * like an id that doesn't exist or belongs to another group (§8.2), on every route. Before, expenses said 400
 * (CastError) while plan / regular / savings said 404.
 */
export function objectIdParam(_req: Request, _res: Response, next: NextFunction, value: unknown): void {
  if (typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value)) next();
  else next(new HttpError(404, 'Not found'));
}
