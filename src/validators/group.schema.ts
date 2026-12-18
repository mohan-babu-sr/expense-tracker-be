import { z } from 'zod';
import { groupCode, groupName } from './auth.schema';

/** PUT /groups/current/settings (R43 AC1, design §21.3) — owner only. */
export const groupSettingsSchema = z.strictObject({ excludeNotCounted: z.boolean() });
export type GroupSettingsBody = z.infer<typeof groupSettingsSchema>;

/** v17.6 owner tools (R81 AC1–AC2, design §41.3): the same rules as at sign-up. */
export const groupNameSchema = z.strictObject({ name: groupName });
export type GroupNameBody = z.infer<typeof groupNameSchema>;
export const groupCodeSchema = z.strictObject({ code: groupCode });
export type GroupCodeBody = z.infer<typeof groupCodeSchema>;
