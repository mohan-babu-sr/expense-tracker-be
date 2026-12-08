import { z } from 'zod';

/** PUT /groups/current/settings (R43 AC1, design §21.3) — owner only. */
export const groupSettingsSchema = z.strictObject({ excludeNotCounted: z.boolean() });
export type GroupSettingsBody = z.infer<typeof groupSettingsSchema>;
