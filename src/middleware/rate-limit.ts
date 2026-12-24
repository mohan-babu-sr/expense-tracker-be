import type { Request, RequestHandler } from 'express';
import { rateLimit, type Options } from 'express-rate-limit';

/*
 * One place for request limits (v18.6, R93 AC4, design §53.1). Each limiter counts in this server's memory; a second
 * server would need a shared store, added here.
 */

type LimitOptions = Pick<Options, 'windowMs' | 'limit'> &
  Partial<Pick<Options, 'keyGenerator' | 'skip' | 'skipSuccessfulRequests' | 'skipFailedRequests' | 'handler'>> & {
    /** What the person reads when the limit is reached (429). */
    message: string;
  };

/** Without a `keyGenerator` the limit is per IP address. */
export const makeLimiter = ({ message, ...options }: LimitOptions): RequestHandler =>
  rateLimit({ ...options, standardHeaders: 'draft-8', legacyHeaders: false, message: { message } });

/** Counts per signed-in person, not per IP: behind the Vercel rewrite every family shares Vercel's IPs. */
export const byMember = (req: Request): string => String(req.user!._id);
