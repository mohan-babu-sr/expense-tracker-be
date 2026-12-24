import type { Types } from 'mongoose';

/** Filter for a group's active members: not waiting for approval, not disabled (v18.6, R93 AC4). */
export const activeIn = (groupId: Types.ObjectId) => ({ groupId, status: 'active' as const });
