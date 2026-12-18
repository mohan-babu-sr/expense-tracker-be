import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { z } from 'zod';
import { enteredSecret, groupCode } from './auth.schema';
import { credentialResponse } from './webauthn.schema';

/**
 * POST /me/delete (R80 AC1, design §40.1): confirmed with the PIN **or** a Face ID / fingerprint answer to the
 * "verify" challenge — exactly one of them (strict: both, neither or extra fields → 400).
 */
export const deleteAccountSchema = z.union([
  z.strictObject({ pin: enteredSecret }),
  z.strictObject({ passkey: credentialResponse }),
]);
export type DeleteAccountBody = { pin: string } | { passkey: AuthenticationResponseJSON };

/** PUT /me/join-request (R80 AC4, design §40.2): send the waiting request to another group. */
export const joinRequestSchema = z.strictObject({ code: groupCode });
export type JoinRequestBody = z.infer<typeof joinRequestSchema>;
