import type { Request } from 'express';
import { Types, type HydratedDocument, type Model } from 'mongoose';
import { HttpError } from '../middleware/error-handler';

/*
 * Saving again never saves twice (v19.5, R103, design §62). The app chooses the new record's id when a form opens and sends it with every
 * try. When the answer to the first try got lost, the second one finds the record instead of making another.
 */

export const REQUEST_ID_HEADER = 'Idempotency-Key';
const DUPLICATE_KEY = 11000;

/** The id the app chose; null = an app from before v19.5. */
function requestIdOf(req: Request): Types.ObjectId | null {
  const value = req.get(REQUEST_ID_HEADER);
  if (value === undefined) return null;
  if (!/^[0-9a-f]{24}$/.test(value)) throw new HttpError(400, "This request can't be read");
  return new Types.ObjectId(value);
}

const alreadySaved = () =>
  new HttpError(409, 'This was already saved, with the earlier details. Check the list.', undefined, { code: 'ALREADY_SAVED' });

/**
 * Creates the record, or returns it when an earlier try already did. `fields` must hold the group: a record of another group never matches.
 * `check` runs only for a new one. `ignore`: fields that may differ between two tries.
 */
export async function saveOnce<T>(
  req: Request,
  model: Model<T>,
  fields: Record<string, unknown> & { groupId: Types.ObjectId },
  { check, ignore = [] }: { check?: () => Promise<void>; ignore?: readonly string[] } = {},
): Promise<HydratedDocument<T>> {
  const _id = requestIdOf(req);

  const earlier = async (): Promise<HydratedDocument<T> | null> => {
    const saved = _id && ((await model.findById(_id)) as HydratedDocument<T> | null);
    if (!saved) return null;
    // Both as the model stores them (trimmed, defaults filled in), so only real differences count.
    const wanted = new model(fields as never);
    const text = (doc: { get(path: string): unknown }, key: string) => JSON.stringify(doc.get(key) ?? null);
    const same = Object.keys(fields).every((key) => ignore.includes(key) || text(saved, key) === text(wanted, key));
    if (!same || saved.get('deletedAt')) throw alreadySaved();
    return saved;
  };

  const found = await earlier();
  if (found) return found;
  try {
    await check?.();
  } catch (err) {
    // The same try at the same moment may have been saved since: its own money must not make the check fail (v22.0).
    const other = await earlier();
    if (!other) throw err;
    return other;
  }
  try {
    return (await model.create({ ...fields, ...(_id && { _id }) } as never)) as unknown as HydratedDocument<T>;
  } catch (err) {
    // The same try twice at the same moment: the other one was first.
    const other = (err as { code?: unknown }).code === DUPLICATE_KEY ? await earlier() : null;
    if (!other) throw err;
    return other;
  }
}
