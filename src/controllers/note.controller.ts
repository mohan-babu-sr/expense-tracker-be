import type { Request, Response } from 'express';
import type { Types } from 'mongoose';
import { groupIdOf } from '../middleware/auth';
import { HttpError } from '../middleware/error-handler';
import { MonthNote, NOTE_MAX_TEXT } from '../models/month-note.model';
import type { UserDoc } from '../models/user.model';
import { addMonths } from '../services/date-utils';
import { monthLabel, planStartOf } from '../services/plan';
import { cleanNoteHtml, noteText } from '../services/note-html';
import { type NoteBody, type NoteQuery, noteParamsSchema } from '../validators/note.schema';

/*
 * Month notes — R44, design §22.2. Every member; group-scoped. The client only says shared or private; WHOSE
 * private note is always the signed-in member's (ownerId from the session), so nobody can read another's.
 */

interface NoteKey {
  groupId: Types.ObjectId;
  month: string;
  ownerId: Types.ObjectId | null;
}

function keyOf(req: Request, month = monthOf(req)): NoteKey {
  const { scope } = req.query as unknown as NoteQuery;
  return { groupId: groupIdOf(req), month, ownerId: scope === 'private' ? req.user!._id : null };
}

function monthOf(req: Request): string {
  const parsed = noteParamsSchema.safeParse(req.params);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid month';
    throw new HttpError(400, message, { month: message });
  }
  return parsed.data.month;
}

/** The note as the client sees it; version 0 + empty html when there is none yet. */
async function view(key: NoteKey, scope: string) {
  const note = await MonthNote.findOne(key).populate<{ updatedBy: UserDoc | null }>('updatedBy', 'name');
  return {
    month: key.month,
    scope,
    html: note?.html ?? '',
    version: note?.version ?? 0,
    updatedBy: note?.updatedBy ? { id: note.updatedBy.id as string, name: note.updatedBy.name } : null,
    updatedAt: note ? (note as unknown as { updatedAt: Date }).updatedAt.toISOString() : null,
  };
}

/** GET /api/plan/notes/:month?scope= → the note + whether last month's note of the same kind has text (R44 AC7). */
export async function getNote(req: Request, res: Response): Promise<void> {
  const key = keyOf(req);
  const { scope } = req.query as unknown as NoteQuery;
  const [note, previous] = await Promise.all([
    view(key, scope),
    MonthNote.exists({ ...key, month: addMonths(key.month, -1), text: { $ne: '' } }),
  ]);
  res.json({ ...note, previousHasText: !!previous });
}

/**
 * PUT /api/plan/notes/:month?scope= → the saved note. Optimistic concurrency (R44 AC6): the write only happens if
 * the stored version still equals `baseVersion`, checked INSIDE the same database operation (no read-then-write
 * race). Otherwise 409 NOTE_CONFLICT with the current note, so the client can show who changed it.
 */
export async function putNote(req: Request, res: Response): Promise<void> {
  const key = keyOf(req);
  const { scope } = req.query as unknown as NoteQuery;
  const body = req.body as NoteBody;

  // R44 AC1 v13.2 (design §22.2): saves start at the plan start month (a note that already exists stays editable),
  // so nobody can fill the shared database with notes for the year 0001.
  const start = await planStartOf(key.groupId);
  if (start && key.month < start && !(await MonthNote.exists(key))) {
    const message = `Notes start from ${monthLabel(start)}`;
    throw new HttpError(400, message, { month: message });
  }

  const html = cleanNoteHtml(body.html);
  const { lines, length } = noteText(html);
  if (length > NOTE_MAX_TEXT) {
    const message = `A note can have at most ${NOTE_MAX_TEXT.toLocaleString('en-IN')} characters`;
    throw new HttpError(400, message, { html: message });
  }
  const change = { html, text: lines.join('\n'), updatedBy: req.user!._id };

  let saved = false;
  if (body.baseVersion === 0) {
    try {
      await MonthNote.create({ ...key, ...change, version: 1 });
      saved = true;
    } catch (err) {
      // Someone created it first (unique index) → a conflict, not an error.
      if ((err as { code?: unknown }).code !== 11000) throw err;
    }
  } else {
    const updated = await MonthNote.findOneAndUpdate(
      { ...key, version: body.baseVersion },
      { $set: change, $inc: { version: 1 } },
      { runValidators: true },
    );
    saved = !!updated;
  }

  const note = await view(key, scope);
  // v18.2 (R89 AC6): the save arrived but its answer got lost, and the app sent the same text again.
  if (!saved) saved = !!(await MonthNote.exists({ ...key, html, updatedBy: req.user!._id }));
  if (!saved) {
    const who = note.updatedBy?.name ?? 'Someone';
    throw new HttpError(409, `${who} changed this note while you were editing`, undefined, {
      code: 'NOTE_CONFLICT',
      note,
    });
  }
  res.json(note);
}
