import { Knex } from 'knex'
import {
  LEGACY_SESSION_TRANSITION_TTL_SECONDS,
  computeSessionExpiresAt,
  hashSessionToken,
  isLegacySessionRecord,
  isValidUuid,
} from '../../src/utils/session'

const INSERT_BATCH_SIZE = 100
const MAX_REPORTED_SESSIONS = 20

function isSqliteClient(knex: Knex): boolean {
  const client = String(knex.client.config.client ?? '')

  return (
    client === 'sqlite' || client === 'sqlite3' || client === 'better-sqlite3'
  )
}

async function insertInBatches(
  knex: Knex,
  tableName: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  for (let index = 0; index < rows.length; index += INSERT_BATCH_SIZE) {
    const batch = rows.slice(index, index + INSERT_BATCH_SIZE)

    if (batch.length > 0) {
      await knex(tableName).insert(batch)
    }
  }
}

export async function up(knex: Knex): Promise<void> {
  const sqlite = isSqliteClient(knex)

  await knex.schema.createTable('sessions', (table) => {
    table.uuid('id').primary()
    table.string('token_hash', 64).notNullable().unique()
    table
      .timestamp('created_at', { useTz: true })
      .defaultTo(knex.fn.now())
      .notNullable()
    table.timestamp('expires_at', { useTz: true }).notNullable().index()
  })

  if (!sqlite) {
    // Lock transactions before reading distinct legacy session_ids so no
    // concurrent write can insert an unbackfilled session_id before the FK.
    await knex.raw('LOCK TABLE "transactions" IN ACCESS EXCLUSIVE MODE')
  }

  const distinctRows = (await knex('transactions')
    .distinct('session_id')
    .whereNotNull('session_id')) as Array<{ session_id: string }>

  const transitionExpiresAt = computeSessionExpiresAt(
    Date.now(),
    LEGACY_SESSION_TRANSITION_TTL_SECONDS,
  )

  const seenIds = new Set<string>()
  const legacySessions: Array<{
    id: string
    token_hash: string
    expires_at: string
  }> = []

  for (const row of distinctRows) {
    const sessionId = row.session_id

    if (
      typeof sessionId !== 'string' ||
      !isValidUuid(sessionId) ||
      seenIds.has(sessionId)
    ) {
      continue
    }

    seenIds.add(sessionId)
    legacySessions.push({
      id: sessionId,
      token_hash: hashSessionToken(sessionId),
      expires_at: transitionExpiresAt,
    })
  }

  await insertInBatches(knex, 'sessions', legacySessions)

  if (!sqlite) {
    await knex.schema.alterTable('transactions', (table) => {
      table
        .foreign('session_id')
        .references('id')
        .inTable('sessions')
        .onDelete('RESTRICT')
    })
  }
}

export async function down(knex: Knex): Promise<void> {
  const sqlite = isSqliteClient(knex)

  if (!sqlite) {
    // Exclude concurrent writes to both transactions and sessions during
    // rollback safety verification and DDL.
    await knex.raw(
      'LOCK TABLE "transactions", "sessions" IN ACCESS EXCLUSIVE MODE',
    )
  }

  const linkedSessions = (await knex('sessions')
    .innerJoin('transactions', 'transactions.session_id', 'sessions.id')
    .distinct('sessions.id', 'sessions.token_hash')) as Array<{
    id: string
    token_hash: string
  }>

  const nonRecoverableSessions = linkedSessions.filter(
    (session) => !isLegacySessionRecord(session.id, session.token_hash),
  )

  if (nonRecoverableSessions.length > 0) {
    const preview = nonRecoverableSessions
      .slice(0, MAX_REPORTED_SESSIONS)
      .map((session) => session.id)
      .join(', ')
    const suffix =
      nonRecoverableSessions.length > MAX_REPORTED_SESSIONS
        ? ` ... and ${
            nonRecoverableSessions.length - MAX_REPORTED_SESSIONS
          } more`
        : ''

    throw new Error(
      `Migration (down) aborted: ${nonRecoverableSessions.length} opaque-token session(s) have linked transactions whose client credentials cannot be recovered after dropping sessions: ${preview}${suffix}`,
    )
  }

  if (!sqlite) {
    await knex.schema.alterTable('transactions', (table) => {
      table.dropForeign(['session_id'])
    })
  }

  await knex.schema.dropTable('sessions')
}
