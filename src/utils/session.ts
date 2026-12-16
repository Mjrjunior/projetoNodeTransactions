import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { CookieSerializeOptions } from '@fastify/cookie'
import type { Knex } from 'knex'

/**
 * Anonymous server-verified session rules:
 * - Cookie name: "sessionId" (preserved for client compatibility).
 * - New sessions use an internal UUID identifier (`sessions.id`) separate from a
 *   256-bit random opaque cookie token (`base64url`). For new tokens, only the
 *   SHA-256 hex digest (`sessions.token_hash`) is persisted; raw new tokens are
 *   never stored in the database or logged.
 * - Cookie Max-Age and server-side `expires_at` both use exactly 7 days (604,800s).
 * - Cookie flags: `Path=/`, `HttpOnly`, `SameSite=Lax`, and `Secure` in production.
 * - Missing cookies on protected routes return plain HTTP 401 (no Set-Cookie).
 *   Present cookies that are invalid or expired on any route (including POST)
 *   return HTTP 401 AND emit a clearing Set-Cookie (same name, path, and
 *   environment-coherent flags) so browsers drop the stale cookie and can open a
 *   new session on the next POST without a cookie.
 * - Legacy transition and rollback policy:
 *   - Existing non-null valid UUID `transactions.session_id` values already remain
 *     persisted as the ownership identifier in `transactions.session_id` (and
 *     `sessions.id`). They are backfilled into `sessions` with
 *     `token_hash = sha256(legacy_uuid)` and a limited 7-day validity window.
 *   - Legacy NULL `session_id` rows are preserved untouched and never assigned to
 *     new sessions.
 *   - Because legacy sessions satisfy `token_hash === sha256(id)` whereas new
 *     opaque-token sessions do not, `down()` refuses to drop `sessions` if any
 *     transaction is linked to a new opaque-token session whose client credential
 *     the previous version could not recover.
 */

export const SESSION_COOKIE_NAME = 'sessionId'
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7 // 7 days (604,800 seconds)
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000
export const LEGACY_SESSION_TRANSITION_TTL_SECONDS = SESSION_TTL_SECONDS

const SESSION_TOKEN_BYTES = 32
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SQLITE_UTC_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/

export interface ActiveSession {
  id: string
  expires_at: string | Date
}

export interface NewSessionCredentials {
  id: string
  token: string
  tokenHash: string
  expiresAt: string
}

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value)
}

export function generateSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString('base64url')
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function isLegacySessionRecord(id: string, tokenHash: string): boolean {
  return isValidUuid(id) && tokenHash === hashSessionToken(id)
}

export function computeSessionExpiresAt(
  nowMs = Date.now(),
  ttlSeconds = SESSION_TTL_SECONDS,
): string {
  return new Date(nowMs + ttlSeconds * 1000).toISOString()
}

export function createSessionCredentials(
  nowMs = Date.now(),
): NewSessionCredentials {
  const id = randomUUID()
  const token = generateSessionToken()

  return {
    id,
    token,
    tokenHash: hashSessionToken(token),
    expiresAt: computeSessionExpiresAt(nowMs),
  }
}

export function getSessionCookieOptions(
  isProduction: boolean,
): CookieSerializeOptions {
  return {
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
  }
}

export function getClearSessionCookieOptions(
  isProduction: boolean,
): CookieSerializeOptions {
  return {
    ...getSessionCookieOptions(isProduction),
    maxAge: 0,
    expires: new Date(0),
  }
}

export function parseTimestampMs(value: string | Date | number): number {
  if (value instanceof Date) {
    return value.getTime()
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : Number.NaN
  }

  const trimmed = value.trim()

  if (SQLITE_UTC_TIMESTAMP_REGEX.test(trimmed)) {
    return Date.parse(`${trimmed.replace(' ', 'T')}Z`)
  }

  return Date.parse(trimmed)
}

export function toIsoUtcTimestamp(value: string | Date | number): string {
  const timestampMs = parseTimestampMs(value)

  if (Number.isNaN(timestampMs)) {
    throw new Error(
      `Stored timestamp value "${String(value)}" is not a valid timestamp.`,
    )
  }

  return new Date(timestampMs).toISOString()
}

export function isSessionExpired(
  expiresAt: string | Date | number,
  nowMs = Date.now(),
): boolean {
  const expiresAtMs = parseTimestampMs(expiresAt)

  if (Number.isNaN(expiresAtMs)) {
    return true
  }

  return expiresAtMs <= nowMs
}

export async function findActiveSessionByToken(
  db: Knex | Knex.Transaction,
  token: string | undefined,
  nowMs = Date.now(),
): Promise<ActiveSession | null> {
  if (!token || typeof token !== 'string') {
    return null
  }

  const tokenHash = hashSessionToken(token)
  const session = await db('sessions')
    .where('token_hash', tokenHash)
    .select('id', 'expires_at')
    .first()

  if (!session || isSessionExpired(session.expires_at, nowMs)) {
    return null
  }

  return session
}
