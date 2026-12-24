import { AsyncLocalStorage } from 'node:async_hooks';
import type { Types } from 'mongoose';
import { Group, type IGroup } from '../models/group.model';

/*
 * The group's settings, read once per request (v18.6, R93 AC1, design §53.1). Many rules need the plan start or the
 * not-counted category; each used to read the group again. AsyncLocalStorage keeps a value for everything that runs
 * inside one request, so the services don't have to pass it along.
 */

type GroupSettings = Pick<IGroup, 'planStartMonth' | 'notCountedCategoryId' | 'excludeNotCounted'>;

const thisRequest = new AsyncLocalStorage<Map<string, Promise<GroupSettings | null>>>();

/** Runs the rest of a request with its own, empty memory (requireMember). */
export const withGroupSettings = (rest: () => void): void => thisRequest.run(new Map(), rest);

/** Call after writing any of these fields, so the rest of the request reads the new values. */
export const forgetGroupSettings = (): void => thisRequest.getStore()?.clear();

/** Outside a request (daily run, backup) nothing is kept: every call reads. */
export function groupSettingsOf(groupId: Types.ObjectId): Promise<GroupSettings | null> {
  const kept = thisRequest.getStore();
  const key = groupId.toString();
  const known = kept?.get(key);
  if (known) return known;
  const read = Group.findById(groupId, 'planStartMonth notCountedCategoryId excludeNotCounted').lean<GroupSettings>().exec();
  kept?.set(key, read);
  return read;
}
