import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  test,
} from 'vitest'
import request from 'supertest'
import { app } from '../src/app'
import { knex } from '../src/database'
import {
  InvalidMonetaryAmountError,
  MAX_AMOUNT,
  MAX_AMOUNT_CENTS,
  MIN_POSITIVE_AMOUNT,
  centsToAmount,
} from '../src/utils/money'
import {
  down as migrateDownAmountCents,
  up as migrateUpAmountCents,
} from '../db/migrations/20261216180000_replace-amount-with-amount-cents'

const isSqlite = String(knex.client.config.client ?? '').startsWith('sqlite')

function runKnex(...args: string[]): string {
  return execFileSync('npm', ['run', 'knex', '--', ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  })
}

function expectKnexFailure(args: string[], expectedPattern: RegExp) {
  let failed = false
  let combinedOutput = ''

  try {
    runKnex(...args)
  } catch (error) {
    failed = true
    const err = error as {
      stdout?: string | Buffer
      stderr?: string | Buffer
      message?: string
    }
    combinedOutput = [
      err.stdout ? String(err.stdout) : '',
      err.stderr ? String(err.stderr) : '',
      err.message ?? '',
    ].join('\n')
  }

  expect(failed).toBe(true)
  expect(combinedOutput).toMatch(expectedPattern)
}

async function resetDatabaseToLatest() {
  if (await knex.schema.hasTable('transactions')) {
    await knex('transactions').delete()
  }

  runKnex('migrate:rollback', '--all')
  runKnex('migrate:latest')
}

async function resetDatabaseToLegacySchema() {
  if (await knex.schema.hasTable('transactions')) {
    await knex('transactions').delete()
  }

  runKnex('migrate:rollback', '--all')
  runKnex('migrate:up')
  runKnex('migrate:up')
}

async function hasSessionIdIndex(): Promise<boolean> {
  if (isSqlite) {
    const result = await knex.raw(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'transactions' AND name = 'transactions_session_id_index'",
    )
    return Array.isArray(result) && result.length > 0
  }

  const result = await knex.raw(
    "SELECT indexname FROM pg_indexes WHERE tablename = 'transactions' AND indexname = 'transactions_session_id_index'",
  )
  return Array.isArray(result.rows) && result.rows.length > 0
}

function normalizeTimestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : String(value)
}

beforeAll(async () => {
  await app.ready()
})

afterAll(async () => {
  await app.close()
  await knex.destroy()
})

describe('Transactions routes', () => {
  beforeAll(async () => {
    await resetDatabaseToLatest()
  })

  beforeEach(async () => {
    await knex('transactions').delete()
  })

  test('user can create a new transaction', async () => {
    await request(app.server)
      .post('/transactions')
      .send({
        title: 'New Transaction',
        amount: 5000,
        type: 'credit',
      })
      .expect(201)
  })

  test('list all transactions', async () => {
    const createTransactionResponse = await request(app.server)
      .post('/transactions')
      .send({
        title: 'New Transaction',
        amount: 5000,
        type: 'credit',
      })
    const cookies = createTransactionResponse.get('Set-Cookie')

    const listTransactionsResponse = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)

    expect(listTransactionsResponse.body.transactions).toEqual([
      expect.objectContaining({
        title: 'New Transaction',
        amount: 5000,
      }),
    ])
    expect(typeof listTransactionsResponse.body.transactions[0].amount).toBe(
      'number',
    )
    expect(listTransactionsResponse.body.transactions[0]).not.toHaveProperty(
      'amount_cents',
    )
  })

  it('shoud be able to get a specifc transaction', async () => {
    const createTransactionResponse = await request(app.server)
      .post('/transactions')
      .send({
        title: 'New Transaction',
        amount: 5000,
        type: 'credit',
      })
    const cookies = createTransactionResponse.get('Set-Cookie')

    const listTransactionsResponse = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)

    const idTransaction = listTransactionsResponse.body.transactions[0].id

    const getTransactionsResponse = await request(app.server)
      .get(`/transactions/${idTransaction}`)
      .set('Cookie', cookies)
      .expect(200)

    expect(getTransactionsResponse.body.transaction).toEqual(
      expect.objectContaining({
        title: 'New Transaction',
        amount: 5000,
      }),
    )
    expect(typeof getTransactionsResponse.body.transaction.amount).toBe(
      'number',
    )
    expect(getTransactionsResponse.body.transaction).not.toHaveProperty(
      'amount_cents',
    )
  })

  it('shoud be able to get the summary', async () => {
    const createTransactionResponse = await request(app.server)
      .post('/transactions')
      .send({
        title: 'New Transaction credit',
        amount: 5000,
        type: 'credit',
      })
    const cookies = createTransactionResponse.get('Set-Cookie')

    await request(app.server)
      .post('/transactions')
      .set('Cookie', cookies)
      .send({
        title: 'New Transaction debit',
        amount: 2000,
        type: 'debit',
      })

    const summaryResponse = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', cookies)
      .expect(200)

    expect(summaryResponse.body.summary).toEqual({
      amount: 3000,
    })
    expect(typeof summaryResponse.body.summary.amount).toBe('number')
  })

  it('should be able to delete a transaction', async () => {
    const createTransactionResponse = await request(app.server)
      .post('/transactions')
      .send({
        title: 'New Transaction credit',
        amount: 5000,
        type: 'credit',
      })
    const cookies = createTransactionResponse.get('Set-Cookie')

    const listTransactionsResponse = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)

    const idTransaction = listTransactionsResponse.body.transactions[0].id

    await request(app.server)
      .delete(`/transactions/${idTransaction}`)
      .set('Cookie', cookies)

    const listTransactionsResponse1 = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)

    expect(listTransactionsResponse1.body.transactions).toEqual([])
  })

  it('sums 0.10 + 0.20 as exact 0.3 using integer cents without floating-point drift', async () => {
    const firstResponse = await request(app.server)
      .post('/transactions')
      .send({
        title: 'Ten cents',
        amount: 0.1,
        type: 'credit',
      })
      .expect(201)

    const cookies = firstResponse.get('Set-Cookie')

    await request(app.server)
      .post('/transactions')
      .set('Cookie', cookies)
      .send({
        title: 'Twenty cents',
        amount: 0.2,
        type: 'credit',
      })
      .expect(201)

    const storedRows = await knex('transactions')
      .select('amount_cents')
      .orderBy('amount_cents', 'asc')

    expect(storedRows.map((row) => String(row.amount_cents))).toEqual([
      '10',
      '20',
    ])

    const summaryResponse = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', cookies)
      .expect(200)

    expect(summaryResponse.body).toEqual({
      summary: {
        amount: 0.3,
      },
    })
    expect(summaryResponse.body.summary.amount).toBe(0.3)
  })

  it('handles debits, equivalent raw JSON numeric notations (1.2300, 1e-2), and negative balances consistently', async () => {
    const firstResponse = await request(app.server)
      .post('/transactions')
      .set('Content-Type', 'application/json')
      .send('{"title":"Trailing zeros","amount":1.2300,"type":"credit"}')
      .expect(201)

    const cookies = firstResponse.get('Set-Cookie')

    await request(app.server)
      .post('/transactions')
      .set('Cookie', cookies)
      .set('Content-Type', 'application/json')
      .send('{"title":"Scientific cent","amount":1e-2,"type":"credit"}')
      .expect(201)

    await request(app.server)
      .post('/transactions')
      .set('Cookie', cookies)
      .send({
        title: 'Debit 2.60',
        amount: 2.6,
        type: 'debit',
      })
      .expect(201)

    const listResponse = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)

    const amountsByTitle = Object.fromEntries(
      listResponse.body.transactions.map(
        (tx: { title: string; amount: number }) => [tx.title, tx.amount],
      ),
    )

    expect(amountsByTitle).toEqual({
      'Trailing zeros': 1.23,
      'Scientific cent': 0.01,
      'Debit 2.60': -2.6,
    })

    for (const tx of listResponse.body.transactions) {
      expect(typeof tx.amount).toBe('number')
      expect(tx).not.toHaveProperty('amount_cents')
    }

    const debitTx = listResponse.body.transactions.find(
      (tx: { title: string }) => tx.title === 'Debit 2.60',
    )

    const detailResponse = await request(app.server)
      .get(`/transactions/${debitTx.id}`)
      .set('Cookie', cookies)
      .expect(200)

    expect(detailResponse.body.transaction.amount).toBe(-2.6)
    expect(detailResponse.body.transaction).not.toHaveProperty('amount_cents')

    const summaryResponse = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', cookies)
      .expect(200)

    // (123 + 1 - 260) = -136 cents = -1.36
    expect(summaryResponse.body).toEqual({
      summary: {
        amount: -1.36,
      },
    })
  })

  it('returns zero as a number when summary has no transactions', async () => {
    const emptySessionCookie = `sessionId=${randomUUID()}`

    const emptySummaryResponse = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', emptySessionCookie)
      .expect(200)

    expect(emptySummaryResponse.body).toEqual({
      summary: {
        amount: 0,
      },
    })
    expect(typeof emptySummaryResponse.body.summary.amount).toBe('number')
    expect(Object.keys(emptySummaryResponse.body.summary)).toEqual(['amount'])
  })

  it.each([
    { label: 'zero', rawAmount: '0' },
    { label: 'negative cent', rawAmount: '-0.01' },
    { label: 'three decimal places', rawAmount: '10.123' },
    { label: 'half-cent 1.005 (must not round)', rawAmount: '1.005' },
    { label: 'scientific sub-cent 1e-3', rawAmount: '1e-3' },
    {
      label: 'IEEE-754 collapsed literal 9999999999999.991',
      rawAmount: '9999999999999.991',
    },
    {
      label: 'IEEE-754 collapsed literal 0.100000000000000001',
      rawAmount: '0.100000000000000001',
    },
    { label: 'above documented max limit', rawAmount: '10000000000000' },
    { label: 'huge exponent DoS guard', rawAmount: '1e99999999' },
    { label: 'string amount', rawAmount: '"100"' },
    { label: 'null amount', rawAmount: 'null' },
  ])(
    'rejects invalid raw JSON monetary input ($label) with 400 and persists nothing',
    async ({ rawAmount }) => {
      const response = await request(app.server)
        .post('/transactions')
        .set('Content-Type', 'application/json')
        .send(
          `{"title":"Invalid amount","amount":${rawAmount},"type":"credit"}`,
        )
        .expect(400)

      expect(response.body).toHaveProperty('error')

      const rows = await knex('transactions').select('id')
      expect(rows).toHaveLength(0)
    },
  )

  it('preserves Fastify malformed JSON, empty JSON body, and bodyLimit error handling on creation', async () => {
    await request(app.server)
      .post('/transactions')
      .set('Content-Type', 'application/json')
      .send('{"title":"Broken","amount":}')
      .expect(400)

    await request(app.server)
      .post('/transactions')
      .set('Content-Type', 'application/json')
      .send('')
      .expect(400)

    const oversizedPayload = JSON.stringify({
      title: 'a'.repeat(1024 * 1024 + 1024),
      amount: 10,
      type: 'credit',
    })

    await request(app.server)
      .post('/transactions')
      .set('Content-Type', 'application/json')
      .send(oversizedPayload)
      .expect(413)

    const rows = await knex('transactions').select('id')
    expect(rows).toHaveLength(0)
  })

  it('supports minimum positive amount and maximum documented amount exactly', async () => {
    const minRes = await request(app.server)
      .post('/transactions')
      .send({
        title: 'Minimum',
        amount: MIN_POSITIVE_AMOUNT,
        type: 'credit',
      })
      .expect(201)

    const minCookies = minRes.get('Set-Cookie')
    const minSummary = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', minCookies)
      .expect(200)

    expect(minSummary.body.summary.amount).toBe(0.01)

    const maxRes = await request(app.server)
      .post('/transactions')
      .send({
        title: 'Maximum credit',
        amount: MAX_AMOUNT,
        type: 'credit',
      })
      .expect(201)

    const maxCookies = maxRes.get('Set-Cookie')

    const maxList = await request(app.server)
      .get('/transactions')
      .set('Cookie', maxCookies)
      .expect(200)

    expect(maxList.body.transactions[0].amount).toBe(MAX_AMOUNT)

    const maxDetail = await request(app.server)
      .get(`/transactions/${maxList.body.transactions[0].id}`)
      .set('Cookie', maxCookies)
      .expect(200)

    expect(maxDetail.body.transaction.amount).toBe(MAX_AMOUNT)

    const maxSummary = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', maxCookies)
      .expect(200)

    expect(maxSummary.body.summary.amount).toBe(MAX_AMOUNT)
  })

  it('rejects summary and stored-row overflows explicitly with 422 and treats corrupted DB values as server errors', async () => {
    const first = await request(app.server)
      .post('/transactions')
      .send({
        title: 'Max 1',
        amount: MAX_AMOUNT,
        type: 'credit',
      })
      .expect(201)

    const cookies = first.get('Set-Cookie')

    await request(app.server)
      .post('/transactions')
      .set('Cookie', cookies)
      .send({
        title: 'Max 2',
        amount: MAX_AMOUNT,
        type: 'credit',
      })
      .expect(201)

    const positiveOverflow = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', cookies)
      .expect(422)

    expect(positiveOverflow.body.error).toBe('MONETARY_OVERFLOW')

    const overflowSessionId = randomUUID()
    const overflowTransactionId = randomUUID()

    await knex('transactions').insert({
      id: overflowTransactionId,
      title: 'Out-of-range stored row',
      amount_cents: MAX_AMOUNT_CENTS + 1,
      session_id: overflowSessionId,
    })

    const detailResponse = await request(app.server)
      .get(`/transactions/${overflowTransactionId}`)
      .set('Cookie', `sessionId=${overflowSessionId}`)
      .expect(422)

    expect(detailResponse.body.error).toBe('MONETARY_OVERFLOW')

    // Invalid stored value must NOT be classified as a 400 client input error.
    let thrownError: unknown
    try {
      centsToAmount('not-an-integer')
    } catch (error) {
      thrownError = error
    }
    expect(thrownError).toBeInstanceOf(Error)
    expect(thrownError).not.toBeInstanceOf(InvalidMonetaryAmountError)
  })
})

describe('Monetary migration compatibility (pre-existing database)', () => {
  afterAll(async () => {
    await resetDatabaseToLatest()
  })

  it('preserves records, signs, IDs, nullable session_id, created_at, and index when migrating up', async () => {
    await resetDatabaseToLegacySchema()

    const sessionA = randomUUID()
    const sessionB = randomUUID()
    const creditId = randomUUID()
    const decimalCreditId = randomUUID()
    const debitId = randomUUID()
    const zeroId = randomUUID()
    const nullSessionId = randomUUID()
    const createdAtA = '2024-01-15 10:30:00'
    const createdAtB = '2024-02-20 18:45:12'

    await knex<Record<string, unknown>>('transactions').insert([
      {
        id: creditId,
        session_id: sessionA,
        title: 'Legacy credit',
        amount: 5000.0,
        created_at: createdAtA,
      },
      {
        id: decimalCreditId,
        session_id: sessionA,
        title: 'Legacy decimal credit',
        amount: 0.1,
        created_at: createdAtA,
      },
      {
        id: debitId,
        session_id: sessionA,
        title: 'Legacy debit',
        amount: -2000.55,
        created_at: createdAtB,
      },
      {
        id: zeroId,
        session_id: sessionB,
        title: 'Legacy zero',
        amount: 0.0,
        created_at: createdAtB,
      },
      {
        id: nullSessionId,
        session_id: null,
        title: 'Legacy without session',
        amount: 42.75,
        created_at: createdAtA,
      },
    ])

    const beforeCreatedAtById = new Map(
      (
        (await knex('transactions').select('id', 'created_at')) as Array<{
          id: string
          created_at: string | Date
        }>
      ).map((row) => [row.id, normalizeTimestamp(row.created_at)]),
    )

    runKnex('migrate:latest')

    expect(await knex.schema.hasColumn('transactions', 'amount_cents')).toBe(
      true,
    )
    expect(await knex.schema.hasColumn('transactions', 'amount')).toBe(false)
    expect(await hasSessionIdIndex()).toBe(true)

    const migratedRows = (await knex('transactions').select(
      'id',
      'session_id',
      'title',
      knex.raw('CAST(amount_cents AS TEXT) AS amount_cents'),
      'created_at',
    )) as Array<{
      id: string
      session_id: string | null
      title: string
      amount_cents: string
      created_at: string | Date
    }>

    expect(migratedRows).toHaveLength(5)
    expect(
      migratedRows.map(
        ({ id, session_id: sessionId, title, amount_cents: amountCents }) => ({
          id,
          session_id: sessionId,
          title,
          amount_cents: amountCents,
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        {
          id: creditId,
          session_id: sessionA,
          title: 'Legacy credit',
          amount_cents: '500000',
        },
        {
          id: decimalCreditId,
          session_id: sessionA,
          title: 'Legacy decimal credit',
          amount_cents: '10',
        },
        {
          id: debitId,
          session_id: sessionA,
          title: 'Legacy debit',
          amount_cents: '-200055',
        },
        {
          id: zeroId,
          session_id: sessionB,
          title: 'Legacy zero',
          amount_cents: '0',
        },
        {
          id: nullSessionId,
          session_id: null,
          title: 'Legacy without session',
          amount_cents: '4275',
        },
      ]),
    )

    for (const row of migratedRows) {
      expect(normalizeTimestamp(row.created_at)).toBe(
        beforeCreatedAtById.get(row.id),
      )
    }

    const summaryA = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', `sessionId=${sessionA}`)
      .expect(200)

    // 5000.00 + 0.10 - 2000.55 = 2999.55
    expect(summaryA.body).toEqual({
      summary: {
        amount: 2999.55,
      },
    })

    const summaryB = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', `sessionId=${sessionB}`)
      .expect(200)

    expect(summaryB.body).toEqual({
      summary: {
        amount: 0,
      },
    })
  })

  it('aborts migration explicitly without silent rounding when legacy data has sub-cent precision', async () => {
    await resetDatabaseToLegacySchema()

    const invalidId = randomUUID()
    const extraInvalidId = randomUUID()
    const validId = randomUUID()
    const sessionId = randomUUID()

    if (!isSqlite) {
      await knex.raw(
        'ALTER TABLE transactions ALTER COLUMN amount TYPE NUMERIC(14, 4)',
      )
    }

    const legacyRows: Array<Record<string, unknown>> = [
      {
        id: validId,
        session_id: sessionId,
        title: 'Valid row',
        amount: 10.5,
      },
      {
        id: invalidId,
        session_id: sessionId,
        title: 'Sub-cent legacy row',
        amount: isSqlite ? 10.123 : '10.1234',
      },
    ]

    if (isSqlite) {
      legacyRows.push({
        id: extraInvalidId,
        session_id: sessionId,
        title: 'Float-drift legacy row',
        amount: 0.1 + 0.2,
      })
    }

    await knex<Record<string, unknown>>('transactions').insert(legacyRows)

    expectKnexFailure(
      ['migrate:latest'],
      new RegExp(
        `Migration \\(up\\) aborted.*${invalidId}.*precision exceeds 2 decimal places`,
      ),
    )

    expect(await knex.schema.hasColumn('transactions', 'amount')).toBe(true)
    expect(await knex.schema.hasColumn('transactions', 'amount_cents')).toBe(
      false,
    )

    const rowsAfterFailure = await knex('transactions').select('id')
    expect(rowsAfterFailure).toHaveLength(legacyRows.length)
  })

  it('aborts migration explicitly without silent truncation when legacy data exceeds supported range', async () => {
    await resetDatabaseToLegacySchema()

    const outOfRangeId = randomUUID()
    const sessionId = randomUUID()

    if (!isSqlite) {
      await knex.raw(
        'ALTER TABLE transactions ALTER COLUMN amount TYPE NUMERIC(20, 2)',
      )
    }

    await knex<Record<string, unknown>>('transactions').insert({
      id: outOfRangeId,
      session_id: sessionId,
      title: 'Out-of-range legacy row',
      amount: isSqlite ? 10_000_000_000_000 : '10000000000000.00',
    })

    expectKnexFailure(
      ['migrate:latest'],
      new RegExp(`Migration \\(up\\) aborted.*${outOfRangeId}.*exceeds`),
    )

    expect(await knex.schema.hasColumn('transactions', 'amount')).toBe(true)
    expect(await knex.schema.hasColumn('transactions', 'amount_cents')).toBe(
      false,
    )

    const rowsAfterFailure = await knex('transactions').select('id')
    expect(rowsAfterFailure).toHaveLength(1)
  })

  it('rolls back cleanly within decimal(10,2) range and aborts rollback when a row would overflow decimal(10,2)', async () => {
    await resetDatabaseToLatest()

    const sessionId = randomUUID()
    const withinRangeId = randomUUID()

    await knex('transactions').insert({
      id: withinRangeId,
      session_id: sessionId,
      title: 'Rollback compatible',
      amount_cents: -123456,
    })

    const beforeRollback = (await knex('transactions')
      .where('id', withinRangeId)
      .select('created_at')
      .first()) as { created_at: string | Date }

    runKnex('migrate:down')

    expect(await knex.schema.hasColumn('transactions', 'amount')).toBe(true)
    expect(await knex.schema.hasColumn('transactions', 'amount_cents')).toBe(
      false,
    )
    expect(await hasSessionIdIndex()).toBe(true)

    const rolledBackRow = (await knex('transactions')
      .where('id', withinRangeId)
      .select('id', 'session_id', 'title', 'amount', 'created_at')
      .first()) as { amount: number | string; created_at: string | Date }

    expect(Number(rolledBackRow.amount)).toBe(-1234.56)
    expect(normalizeTimestamp(rolledBackRow.created_at)).toBe(
      normalizeTimestamp(beforeRollback.created_at),
    )

    runKnex('migrate:latest')

    const exceedsLegacyId = randomUUID()
    await knex('transactions').insert({
      id: exceedsLegacyId,
      session_id: sessionId,
      title: 'Exceeds legacy decimal(10,2)',
      amount_cents: 10_000_000_000, // 100,000,000.00 > 99,999,999.99
    })

    expectKnexFailure(
      ['migrate:down'],
      new RegExp(
        `Migration \\(down\\) aborted.*${exceedsLegacyId}.*legacy decimal\\(10, 2\\)`,
      ),
    )

    expect(await knex.schema.hasColumn('transactions', 'amount_cents')).toBe(
      true,
    )
  })

  it.skipIf(isSqlite)(
    'blocks concurrent PostgreSQL writes during up and down migrations via ACCESS EXCLUSIVE lock',
    async () => {
      await resetDatabaseToLegacySchema()

      const rowId = randomUUID()
      const sessionId = randomUUID()

      await knex<Record<string, unknown>>('transactions').insert({
        id: rowId,
        session_id: sessionId,
        title: 'Concurrent target',
        amount: '10.00',
      })

      // 1. Verify up() locks transactions before reading/backfilling
      const upTrx = await knex.transaction()
      try {
        await migrateUpAmountCents(upTrx)

        let lockErrorCode: string | undefined
        try {
          await knex.transaction(async (concurrentTrx) => {
            await concurrentTrx.raw("SET LOCAL lock_timeout = '150ms'")
            await concurrentTrx<Record<string, unknown>>('transactions')
              .where('id', rowId)
              .update({ amount: '99.00' })
          })
        } catch (error) {
          lockErrorCode = (error as { code?: string }).code
        }

        expect(lockErrorCode).toBe('55P03')

        // Queue a concurrent legacy UPDATE without timeout, then commit migration:
        // it must wait for the lock and fail cleanly once amount is dropped.
        const queuedUpdatePromise = knex<Record<string, unknown>>(
          'transactions',
        )
          .where('id', rowId)
          .update({ amount: '77.00' })
          .then(
            () => ({ ok: true as const }),
            (error) => ({ ok: false as const, error }),
          )

        await new Promise((resolve) => setTimeout(resolve, 50))
        await upTrx.commit()

        const queuedResult = await queuedUpdatePromise
        expect(queuedResult.ok).toBe(false)
      } catch (error) {
        if (!upTrx.isCompleted()) {
          await upTrx.rollback()
        }
        throw error
      }

      const migratedRow = await knex('transactions')
        .where('id', rowId)
        .select('amount_cents')
        .first()
      expect(String(migratedRow?.amount_cents)).toBe('1000')
      expect(await hasSessionIdIndex()).toBe(true)

      // 2. Verify down() also locks transactions before reading/backfilling
      const downTrx = await knex.transaction()
      try {
        await migrateDownAmountCents(downTrx)

        let downLockErrorCode: string | undefined
        try {
          await knex.transaction(async (concurrentTrx) => {
            await concurrentTrx.raw("SET LOCAL lock_timeout = '150ms'")
            await concurrentTrx('transactions')
              .where('id', rowId)
              .update({ amount_cents: 5500 })
          })
        } catch (error) {
          downLockErrorCode = (error as { code?: string }).code
        }

        expect(downLockErrorCode).toBe('55P03')
        await downTrx.commit()
      } catch (error) {
        if (!downTrx.isCompleted()) {
          await downTrx.rollback()
        }
        throw error
      }

      const revertedRow = (await knex('transactions')
        .where('id', rowId)
        .select('amount')
        .first()) as { amount: string }
      expect(revertedRow.amount).toBe('10.00')
      expect(await hasSessionIdIndex()).toBe(true)
    },
  )
})
