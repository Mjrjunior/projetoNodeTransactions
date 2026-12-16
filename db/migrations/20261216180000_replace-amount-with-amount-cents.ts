import { Knex } from 'knex'
import {
  LEGACY_DECIMAL_10_2_MAX_CENTS_BIGINT,
  centsToDecimalString,
  parseAmountToCents,
  parseCentsToBigInt,
} from '../../src/utils/money'

interface LegacySqliteTransactionRow {
  id: string
  session_id: string | null
  title: string
  amount: number | string | null
  amount_type: string
  amount_text: string | null
  created_at: string
}

interface LegacyPgTransactionRow {
  id: string
  amount: number | string | null
}

interface CurrentTransactionRow {
  id: string
  session_id: string | null
  title: string
  amount_cents: string | number | null
  created_at: string
}

const INSERT_BATCH_SIZE = 100
const MAX_REPORTED_INVALID_ROWS = 20

function isSqliteClient(knex: Knex): boolean {
  const client = String(knex.client.config.client ?? '')

  return (
    client === 'sqlite' || client === 'sqlite3' || client === 'better-sqlite3'
  )
}

function resolveLegacySqliteAmount(
  row: LegacySqliteTransactionRow,
): number | string | null {
  if (row.amount_type === 'integer') {
    return row.amount_text
  }

  if (row.amount_type === 'real' || row.amount_type === 'text') {
    return row.amount
  }

  return null
}

function formatInvalidRowsError(
  direction: 'up' | 'down',
  failures: Array<{ id: string; rawValue: unknown; reason: string }>,
): Error {
  const preview = failures
    .slice(0, MAX_REPORTED_INVALID_ROWS)
    .map(
      (failure) =>
        `id=${failure.id} value=${JSON.stringify(failure.rawValue)} (${
          failure.reason
        })`,
    )
    .join('; ')

  const suffix =
    failures.length > MAX_REPORTED_INVALID_ROWS
      ? ` ... and ${failures.length - MAX_REPORTED_INVALID_ROWS} more`
      : ''

  return new Error(
    `Migration (${direction}) aborted: ${failures.length} transaction(s) cannot be converted without precision loss or overflow: ${preview}${suffix}`,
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
  if (isSqliteClient(knex)) {
    const rows = (await knex('transactions').select(
      'id',
      'session_id',
      'title',
      'amount',
      knex.raw('typeof(amount) as amount_type'),
      knex.raw('CAST(amount AS TEXT) as amount_text'),
      'created_at',
    )) as LegacySqliteTransactionRow[]

    const convertedRows: Array<{
      id: string
      session_id: string | null
      title: string
      amount_cents: number
      created_at: string
    }> = []
    const failures: Array<{ id: string; rawValue: unknown; reason: string }> =
      []

    for (const row of rows) {
      const rawValue = resolveLegacySqliteAmount(row)

      try {
        if (rawValue === null || rawValue === undefined) {
          throw new Error('Legacy amount is NULL or unsupported SQLite type.')
        }

        const amountCents = parseAmountToCents(rawValue)

        convertedRows.push({
          id: row.id,
          session_id: row.session_id,
          title: row.title,
          amount_cents: amountCents,
          created_at: row.created_at,
        })
      } catch (error) {
        failures.push({
          id: row.id,
          rawValue,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    }

    if (failures.length > 0) {
      throw formatInvalidRowsError('up', failures)
    }

    await knex.schema.createTable('transactions_cents_migration', (table) => {
      table.uuid('id').primary()
      table.uuid('session_id')
      table.text('title').notNullable()
      table.bigInteger('amount_cents').notNullable()
      table.timestamp('created_at').defaultTo(knex.fn.now()).notNullable()
    })

    await insertInBatches(knex, 'transactions_cents_migration', convertedRows)
    await knex.schema.dropTable('transactions')
    await knex.schema.renameTable(
      'transactions_cents_migration',
      'transactions',
    )
    await knex.schema.alterTable('transactions', (table) => {
      table.index(['session_id'])
    })

    return
  }

  // Acquire ACCESS EXCLUSIVE lock before reading rows so no concurrent write
  // can slip between validation, schema alteration, and backfill.
  await knex.raw('LOCK TABLE "transactions" IN ACCESS EXCLUSIVE MODE')

  const rows = (await knex('transactions').select(
    'id',
    'amount',
  )) as LegacyPgTransactionRow[]

  const failures: Array<{ id: string; rawValue: unknown; reason: string }> = []

  for (const row of rows) {
    try {
      if (row.amount === null || row.amount === undefined) {
        throw new Error('Legacy amount is NULL.')
      }

      parseAmountToCents(row.amount)
    } catch (error) {
      failures.push({
        id: row.id,
        rawValue: row.amount,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (failures.length > 0) {
    throw formatInvalidRowsError('up', failures)
  }

  await knex.schema.alterTable('transactions', (table) => {
    table.bigInteger('amount_cents').nullable()
  })

  await knex.raw(
    'UPDATE "transactions" SET "amount_cents" = CAST(ROUND(CAST("amount" AS NUMERIC) * 100) AS BIGINT)',
  )

  await knex.schema.alterTable('transactions', (table) => {
    table.bigInteger('amount_cents').notNullable().alter()
  })

  await knex.schema.alterTable('transactions', (table) => {
    table.dropColumn('amount')
  })
}

export async function down(knex: Knex): Promise<void> {
  const sqlite = isSqliteClient(knex)

  if (!sqlite) {
    await knex.raw('LOCK TABLE "transactions" IN ACCESS EXCLUSIVE MODE')
  }

  const rows = (await knex('transactions').select(
    'id',
    'session_id',
    'title',
    knex.raw('CAST(amount_cents AS TEXT) as amount_cents'),
    'created_at',
  )) as CurrentTransactionRow[]

  const convertedRows: Array<{
    id: string
    session_id: string | null
    title: string
    amount: string
    created_at: string
  }> = []
  const failures: Array<{ id: string; rawValue: unknown; reason: string }> = []

  for (const row of rows) {
    try {
      if (row.amount_cents === null || row.amount_cents === undefined) {
        throw new Error('Stored amount_cents is NULL.')
      }

      const cents = parseCentsToBigInt(row.amount_cents)
      const absCents = cents < BigInt(0) ? -cents : cents

      if (absCents > LEGACY_DECIMAL_10_2_MAX_CENTS_BIGINT) {
        throw new Error(
          `Value (${cents.toString()} cents) exceeds legacy decimal(10, 2) range.`,
        )
      }

      if (sqlite) {
        convertedRows.push({
          id: row.id,
          session_id: row.session_id,
          title: row.title,
          amount: centsToDecimalString(cents),
          created_at: row.created_at,
        })
      }
    } catch (error) {
      failures.push({
        id: row.id,
        rawValue: row.amount_cents,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (failures.length > 0) {
    throw formatInvalidRowsError('down', failures)
  }

  if (sqlite) {
    await knex.schema.createTable('transactions_decimal_rollback', (table) => {
      table.uuid('id').primary()
      table.uuid('session_id')
      table.text('title').notNullable()
      table.decimal('amount', 10, 2).notNullable()
      table.timestamp('created_at').defaultTo(knex.fn.now()).notNullable()
    })

    await insertInBatches(knex, 'transactions_decimal_rollback', convertedRows)
    await knex.schema.dropTable('transactions')
    await knex.schema.renameTable(
      'transactions_decimal_rollback',
      'transactions',
    )
    await knex.schema.alterTable('transactions', (table) => {
      table.index(['session_id'])
    })

    return
  }

  await knex.schema.alterTable('transactions', (table) => {
    table.decimal('amount', 10, 2).nullable()
  })

  await knex.raw(
    'UPDATE "transactions" SET "amount" = CAST("amount_cents" AS NUMERIC) / 100',
  )

  await knex.schema.alterTable('transactions', (table) => {
    table.decimal('amount', 10, 2).notNullable().alter()
  })

  await knex.schema.alterTable('transactions', (table) => {
    table.dropColumn('amount_cents')
  })
}
