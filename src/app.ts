import cookieParser from 'cookie-parser';
import express from 'express';
import morgan from 'morgan';
import { errorHandler } from './middleware/error-handler';
import { notFound } from './middleware/not-found';
import { apiRouter } from './routes';

/**
 * Builds the Express app (no `listen` here), so index.ts controls start-up order:
 * env → DB → seed → listen.
 */
export function createApp(): express.Express {
  const app = express();

  // No CORS (design §8.1): the browser only ever calls its own origin — Vercel rewrites /api to Render in
  // production, proxy.conf.json does it in dev. Without CORS headers, other websites' scripts can't read the API.
  // (REST clients like the VS Code extension aren't browsers, so they still work.)

  // Render sits behind one load balancer; trusting 1 hop lets Express read X-Forwarded-Proto/-For from it.
  app.set('trust proxy', 1);

  // v13.3 (SEC-API-001): don't advertise the framework, and stop browsers guessing content types. The full header
  // set (CSP etc.) for the pages is in client/vercel.json; the API only serves JSON, so these two are enough here.
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  // R44 month notes can be up to ~200 kB of HTML (design §22.2). Only this path gets the bigger limit; once it has
  // parsed the body, the global parser below sees it's done and skips. Everything else keeps the 100 kB default.
  app.use('/api/plan/notes', express.json({ limit: '300kb' }));
  app.use(express.json());
  app.use(cookieParser()); // fills req.cookies — the session cookie (design §8.1)
  // Skip the health check: the keep-awake pinger (design §8.5, T40) calls it every 10 min and would bury the
  // real requests in Render's logs.
  // v19.2 (R100): the path only — after the `?` come searches and mobile numbers, which don't belong in a log.
  morgan.token('path', (req) => ((req as express.Request).originalUrl ?? req.url ?? '').split('?')[0]);
  app.use(morgan(':method :path :status :response-time ms - :res[content-length]', { skip: (req) => req.originalUrl === '/api/health' }));

  app.use('/api', apiRouter);

  app.use(notFound); // must come after all routes
  app.use(errorHandler); // must be last

  return app;
}
