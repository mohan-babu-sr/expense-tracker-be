import type { NextFunction, Request, Response } from 'express';
import { alert, maskWhere } from '../services/alerts';

/**
 * An error that carries an HTTP status (e.g. 404, 409) and optional field errors.
 * Throw it from controllers/services; the error handler turns it into JSON.
 */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly errors?: Record<string, string>,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** The database didn't answer (v18.4, R91 AC1): the driver's network / timeout errors, or Mongoose waiting for a connection. */
function isDatabaseDown(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /^Mongo(Network|ServerSelection|WaitQueueTimeout|PoolCleared|NotConnected|Topology)/.test(err.name) || /buffering timed out/.test(err.message);
}

/**
 * Central error handler — design §2 "Validation & errors".
 * Response shape: `{ message, errors?: { field: msg } }`.
 * Unexpected errors are logged and hidden behind a generic 500 message.
 * Express recognises error middleware by its 4 parameters, so `_next` must stay.
 */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ message: err.message, errors: err.errors, ...err.extra });
    return;
  }

  // Malformed JSON body (thrown by express.json()).
  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({ message: 'Invalid JSON in request body' });
    return;
  }

  // Body over express.json()'s limit (100 kB; 300 kB for month notes, R44) — was a generic 500 before v13.
  if (typeof err === 'object' && err !== null && (err as { type?: unknown }).type === 'entity.too.large') {
    res.status(413).json({ message: 'This is too large to save' });
    return;
  }

  // v19.2 (R100 AC6): anything else express.json() refuses (unknown encoding or charset, a cut-off upload) is the request's
  // fault, not the server's: its own 4xx, and no alert to the owner.
  const { type, status } = (typeof err === 'object' && err !== null ? err : {}) as { type?: unknown; status?: unknown };
  if (typeof type === 'string' && typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ message: "This request can't be read" });
    return;
  }

  // v19.2 (R100 AC7): somebody deleted it between reading and saving it.
  if (err instanceof Error && err.name === 'DocumentNotFoundError') {
    res.status(404).json({ message: 'This was just deleted' });
    return;
  }

  // Mongoose: invalid ObjectId in a query. Ids in the URL are checked first (objectIdParam → 404); this is the
  // fallback, also 404 (v13.4, ARCH-PLAN-004): a malformed id is just an id that doesn't exist.
  if (err instanceof Error && err.name === 'CastError') {
    res.status(404).json({ message: 'Not found' });
    return;
  }

  // MongoDB unique-index violation (e.g. two requests creating the same category at once).
  if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000) {
    res.status(409).json({ message: 'This item already exists' });
    return;
  }

  // v17.8 (R83 AC5): the owner hears about it — logged, an Activity row, and an email once an hour per error.
  void alert('Server error', err, maskWhere(req.method, req.originalUrl));
  if (isDatabaseDown(err)) {
    res.status(503).json({ message: "Can't reach the data right now. Please try again in a moment." });
    return;
  }
  res.status(500).json({ message: 'Something went wrong. Please try again.' });
}
