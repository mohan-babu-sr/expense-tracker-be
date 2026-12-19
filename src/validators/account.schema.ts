import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { z } from 'zod';
import { enteredSecret, groupCode, groupName } from './auth.schema';
import { appVersionSchema as appVersion } from './feedback.schema';
import { credentialResponse } from './webauthn.schema';

/**
 * POST /me/delete (R80 AC1, design §40.1): confirmed with the PIN **or** a Face ID / fingerprint answer to the
 * "verify" challenge — exactly one of them (strict: both, neither or extra fields → 400).
 */
export const deleteAccountSchema = z.union([
  z.strictObject({ pin: enteredSecret }),
  z.strictObject({ passkey: credentialResponse }),
]);
export type ConfirmBody = { pin: string } | { passkey: AuthenticationResponseJSON };
export type DeleteAccountBody = ConfirmBody;

/**
 * POST /me/leave (v17.6 R81 AC5, design §41.4): `{}` — or the same PIN / passkey confirmation, which only the last
 * active member must send (their leave deletes the group). Extra fields → 400.
 */
export const leaveGroupSchema = z.union([z.strictObject({}), ...deleteAccountSchema.options]);
export type LeaveGroupBody = Record<string, never> | ConfirmBody;

/** PUT /me/join-request (R80 AC4, design §40.2): send the waiting request to another group. */
export const joinRequestSchema = z.strictObject({ code: groupCode });
export type JoinRequestBody = z.infer<typeof joinRequestSchema>;

/**
 * POST /me/group (v17.6 R81 AC7, design §41.5): someone with no group joins one or creates one — the register
 * form's group part, strict (extra fields → 400).
 */
export const groupChoiceSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('create'), name: groupName, code: groupCode }),
  z.strictObject({ mode: z.literal('join'), code: groupCode }),
]);
export type GroupChoiceBody = z.infer<typeof groupChoiceSchema>;

/**
 * POST /me/export (v17.7 R82 AC1, design §42.3): the same PIN / passkey confirmation **plus** the app version the
 * client runs (for the file's About tab). Strict: extra fields → 400.
 */
export const exportSchema = z.union([
  z.strictObject({ pin: enteredSecret, appVersion }),
  z.strictObject({ passkey: credentialResponse, appVersion }),
]);
export type ExportBody = ConfirmBody & { appVersion: string };
