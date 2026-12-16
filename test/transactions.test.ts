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
  vi,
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
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  SESSION_TTL_SECONDS,
  createSessionCredentials,
  hashSessionToken,
  parseTimestampMs,
  toIsoUtcTimestamp,
} from '../src/utils/session'
import {
  down as migrateDownAmountCents,
  up as migrateUpAmountCents,
} from '../db/migrations/20261216180000_replace-amount-with-amount-cents'
import { down as migrateDownSessions } from '../db/migrations/20261216190000_create-sessions-and-backfill-legacy-sessions'

if (process.env.TEST_DB_ISOLATED !== 'true') {
  throw new Error(
    'Refusing to run destructive test suite outside an isolated disposable database. Run via "npm test" (or with TEST_DATABASE_URL for PostgreSQL).',
  )
}

const isSqlite = String(knex.client.config.client ?? '').includes('sqlite')
const ISO_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const NOT_FOUND_ERROR_BODY = { error: 'Transaction not found' }

const MIGRATIONS = {
  createTransactions: '20230909004249_create-transactions.ts',
  addSessionId: '20230909182317_add-session-id-to-transactions.ts',
  amountCents: '20261216180000_replace-amount-with-amount-cents.ts',
  sessions: '20261216190000_create-sessions-and-backfill-legacy-sessions.ts',
} as const

function runKnex(...args: string[]): string {
  return execFileSync('npm', ['run', 'knex', '--', ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      SKIP_DOTENV: 'true',
    },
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

async function clearTablesIfPresent() {
  if (await knex.schema.hasTable('transactions')) {
    await knex('transactions').delete()
  }

  if (await knex.schema.hasTable('sessions')) {
    await knex('sessions').delete()
  }
}

async function resetDatabaseToMigrations(migrationNames: readonly string[]) {
  await clearTablesIfPresent()
  runKnex('migrate:rollback', '--all')

  for (const name of migrationNames) {
    runKnex('migrate:up', name)
  }
}

async function resetDatabaseToLatest() {
  await clearTablesIfPresent()
  runKnex('migrate:rollback', '--all')
  runKnex('migrate:latest')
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

function extractSessionToken(
  setCookieHeader: string[] | undefined,
): string | undefined {
  const cookieLine = setCookieHeader?.find((cookie) =>
    cookie.startsWith(`${SESSION_COOKIE_NAME}=`),
  )
  if (!cookieLine) {
    return undefined
  }

  const [pair] = cookieLine.split(';')
  return pair.slice(`${SESSION_COOKIE_NAME}=`.length)
}

async function createSessionFixture(overrides?: { expiresAt?: string }) {
  const credentials = createSessionCredentials()
  const expiresAt = overrides?.expiresAt ?? credentials.expiresAt

  await knex('sessions').insert({
    id: credentials.id,
    token_hash: credentials.tokenHash,
    expires_at: expiresAt,
  })

  return {
    id: credentials.id,
    token: credentials.token,
    tokenHash: credentials.tokenHash,
    expiresAt,
    cookieHeader: `${SESSION_COOKIE_NAME}=${credentials.token}`,
  }
}

async function createTransactionViaApi(
  payload: { title: string; amount: number; type: 'credit' | 'debit' },
  cookies?: string | string[],
) {
  const req = request(app.server).post('/transactions')

  if (cookies) {
    req.set('Cookie', Array.isArray(cookies) ? cookies : [cookies])
  }

  return req.send(payload)
}

function expectNoInternalFields(obj: Record<string, unknown>) {
  expect(obj).not.toHaveProperty('amount_cents')
  expect(obj).not.toHaveProperty('session_id')
  expect(obj).not.toHaveProperty('token')
  expect(obj).not.toHaveProperty('token_hash')
}

function expectClearingSessionCookie(
  setCookieHeader: string[] | undefined,
  options: { expectSecure: boolean },
) {
  expect(setCookieHeader).toBeDefined()
  const cookieLine = setCookieHeader!.find((line) =>
    line.startsWith(`${SESSION_COOKIE_NAME}=`),
  )
  expect(cookieLine).toBeDefined()
  expect(cookieLine).toContain(`${SESSION_COOKIE_NAME}=;`)
  expect(cookieLine).toContain('Max-Age=0')
  expect(cookieLine).toContain('Path=/')
  expect(cookieLine).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
  expect(cookieLine).toContain('HttpOnly')
  expect(cookieLine).toContain('SameSite=Lax')

  if (options.expectSecure) {
    expect(cookieLine).toContain('Secure')
  } else {
    expect(cookieLine).not.toContain('Secure')
  }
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
    await clearTablesIfPresent()
  })

  test('user can create a new transaction', async () => {
    await createTransactionViaApi({
      title: 'New Transaction',
      amount: 5000,
      type: 'credit',
    }).then((response) => {
      expect(response.status).toBe(201)
    })
  })

  test('list all transactions', async () => {
    const createTransactionResponse = await createTransactionViaApi({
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
    expectNoInternalFields(listTransactionsResponse.body.transactions[0])
  })

  it('shoud be able to get a specifc transaction', async () => {
    const createTransactionResponse = await createTransactionViaApi({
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
    expectNoInternalFields(getTransactionsResponse.body.transaction)
  })

  it('shoud be able to get the summary', async () => {
    const createTransactionResponse = await createTransactionViaApi({
      title: 'New Transaction credit',
      amount: 5000,
      type: 'credit',
    })
    const cookies = createTransactionResponse.get('Set-Cookie')

    await createTransactionViaApi(
      {
        title: 'New Transaction debit',
        amount: 2000,
        type: 'debit',
      },
      cookies,
    )

    const summaryResponse = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', cookies)
      .expect(200)

    expect(summaryResponse.body.summary).toEqual({
      amount: 3000,
    })
    expect(typeof summaryResponse.body.summary.amount).toBe('number')
    expectNoInternalFields(summaryResponse.body.summary)
  })

  it('should be able to delete a transaction', async () => {
    const createTransactionResponse = await createTransactionViaApi({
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

    const deleteResponse = await request(app.server)
      .delete(`/transactions/${idTransaction}`)
      .set('Cookie', cookies)
      .expect(204)

    expect(deleteResponse.text).toBe('')

    // Repeating delete on an already-deleted UUID returns 404.
    const secondDeleteResponse = await request(app.server)
      .delete(`/transactions/${idTransaction}`)
      .set('Cookie', cookies)
      .expect(404)

    expect(secondDeleteResponse.body).toEqual(NOT_FOUND_ERROR_BODY)

    const listTransactionsResponse1 = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)

    expect(listTransactionsResponse1.body.transactions).toEqual([])
  })

  it('validates malformed UUIDs with 400 on GET and DELETE when authenticated and preserves 401 when unauthenticated', async () => {
    const session = await createSessionFixture()

    const badGet = await request(app.server)
      .get('/transactions/not-a-uuid')
      .set('Cookie', session.cookieHeader)
      .expect(400)
    expect(badGet.body.error).toBe('ValidationError')

    const badDelete = await request(app.server)
      .delete('/transactions/not-a-uuid')
      .set('Cookie', session.cookieHeader)
      .expect(400)
    expect(badDelete.body.error).toBe('ValidationError')

    const staleCookie = `${SESSION_COOKIE_NAME}=${randomUUID()}`

    const unauthGet = await request(app.server)
      .get('/transactions/not-a-uuid')
      .set('Cookie', staleCookie)
      .expect(401)
    expectClearingSessionCookie(unauthGet.get('Set-Cookie'), {
      expectSecure: false,
    })

    const unauthDelete = await request(app.server)
      .delete('/transactions/not-a-uuid')
      .set('Cookie', staleCookie)
      .expect(401)
    expectClearingSessionCookie(unauthDelete.get('Set-Cookie'), {
      expectSecure: false,
    })
  })

  it('trims valid titles up to 200 characters and rejects empty, whitespace-only, or oversized titles with 400', async () => {
    for (const invalidTitle of ['', '   \t\n  ', 'a'.repeat(201)]) {
      const invalidRes = await createTransactionViaApi({
        title: invalidTitle,
        amount: 10,
        type: 'credit',
      })
      expect(invalidRes.status).toBe(400)
      expect(invalidRes.body.error).toBe('ValidationError')
      expect(invalidRes.get('Set-Cookie')).toBeUndefined()
    }

    expect(await knex('transactions').select('id')).toHaveLength(0)
    expect(await knex('sessions').select('id')).toHaveLength(0)

    const trimmedRes = await createTransactionViaApi({
      title: '  Salary bonus  ',
      amount: 100,
      type: 'credit',
    })
    expect(trimmedRes.status).toBe(201)
    const cookies = trimmedRes.get('Set-Cookie')

    const maxTitle = 'b'.repeat(200)
    const boundaryRes = await createTransactionViaApi(
      {
        title: `  ${maxTitle}  `,
        amount: 20,
        type: 'credit',
      },
      cookies,
    )
    expect(boundaryRes.status).toBe(201)

    const listRes = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)

    expect(
      listRes.body.transactions.map((tx: { title: string }) => tx.title),
    ).toEqual(expect.arrayContaining(['Salary bonus', maxTitle]))
  })

  it('normalizes created_at to ISO 8601 UTC consistently across list and detail for new and pre-existing timestamps', async () => {
    const createRes = await createTransactionViaApi({
      title: 'Fresh timestamp tx',
      amount: 42,
      type: 'credit',
    })
    expect(createRes.status).toBe(201)
    const cookies = createRes.get('Set-Cookie')

    const listRes = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)
    const createdTx = listRes.body.transactions[0]
    expect(createdTx.created_at).toMatch(ISO_UTC_TIMESTAMP_REGEX)

    const detailRes = await request(app.server)
      .get(`/transactions/${createdTx.id}`)
      .set('Cookie', cookies)
      .expect(200)
    expect(detailRes.body.transaction.created_at).toBe(createdTx.created_at)

    // Pre-existing timestamp stored in SQLite format / UTC timestamp normalizes identically.
    const session = await createSessionFixture()
    const legacyTsTxId = randomUUID()
    await knex('transactions').insert({
      id: legacyTsTxId,
      session_id: session.id,
      title: 'Pre-existing timestamp tx',
      amount_cents: 1500,
      created_at: isSqlite ? '2024-01-15 10:30:00' : '2024-01-15T10:30:00.000Z',
    })

    const legacyList = await request(app.server)
      .get('/transactions')
      .set('Cookie', session.cookieHeader)
      .expect(200)
    expect(legacyList.body.transactions[0].created_at).toBe(
      '2024-01-15T10:30:00.000Z',
    )

    const legacyDetail = await request(app.server)
      .get(`/transactions/${legacyTsTxId}`)
      .set('Cookie', session.cookieHeader)
      .expect(200)
    expect(legacyDetail.body.transaction.created_at).toBe(
      '2024-01-15T10:30:00.000Z',
    )

    expect(() => toIsoUtcTimestamp('not-a-timestamp')).toThrow(
      /not a valid timestamp/,
    )
  })

  it('sums 0.10 + 0.20 as exact 0.3 using integer cents without floating-point drift', async () => {
    const firstResponse = await createTransactionViaApi({
      title: 'Ten cents',
      amount: 0.1,
      type: 'credit',
    })
    expect(firstResponse.status).toBe(201)

    const cookies = firstResponse.get('Set-Cookie')

    await createTransactionViaApi(
      {
        title: 'Twenty cents',
        amount: 0.2,
        type: 'credit',
      },
      cookies,
    ).then((res) => expect(res.status).toBe(201))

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

    await createTransactionViaApi(
      {
        title: 'Debit 2.60',
        amount: 2.6,
        type: 'debit',
      },
      cookies,
    ).then((res) => expect(res.status).toBe(201))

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
      expectNoInternalFields(tx)
    }

    const debitTx = listResponse.body.transactions.find(
      (tx: { title: string }) => tx.title === 'Debit 2.60',
    )

    const detailResponse = await request(app.server)
      .get(`/transactions/${debitTx.id}`)
      .set('Cookie', cookies)
      .expect(200)

    expect(detailResponse.body.transaction.amount).toBe(-2.6)
    expectNoInternalFields(detailResponse.body.transaction)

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

  it('returns zero as a number for an empty valid session', async () => {
    const emptySession = await createSessionFixture()

    const emptySummaryResponse = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', emptySession.cookieHeader)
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
      expect(response.get('Set-Cookie')).toBeUndefined()

      expect(await knex('transactions').select('id')).toHaveLength(0)
      expect(await knex('sessions').select('id')).toHaveLength(0)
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

    expect(await knex('transactions').select('id')).toHaveLength(0)
    expect(await knex('sessions').select('id')).toHaveLength(0)
  })

  it('supports minimum positive amount and maximum documented amount exactly', async () => {
    const minRes = await createTransactionViaApi({
      title: 'Minimum',
      amount: MIN_POSITIVE_AMOUNT,
      type: 'credit',
    })
    expect(minRes.status).toBe(201)

    const minSummary = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', minRes.get('Set-Cookie'))
      .expect(200)

    expect(minSummary.body.summary.amount).toBe(0.01)

    const maxRes = await createTransactionViaApi({
      title: 'Maximum credit',
      amount: MAX_AMOUNT,
      type: 'credit',
    })
    expect(maxRes.status).toBe(201)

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
    const first = await createTransactionViaApi({
      title: 'Max 1',
      amount: MAX_AMOUNT,
      type: 'credit',
    })
    expect(first.status).toBe(201)

    const cookies = first.get('Set-Cookie')

    await createTransactionViaApi(
      {
        title: 'Max 2',
        amount: MAX_AMOUNT,
        type: 'credit',
      },
      cookies,
    ).then((res) => expect(res.status).toBe(201))

    const positiveOverflow = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', cookies)
      .expect(422)

    expect(positiveOverflow.body.error).toBe('MONETARY_OVERFLOW')

    const overflowSession = await createSessionFixture()
    const overflowTransactionId = randomUUID()

    await knex('transactions').insert({
      id: overflowTransactionId,
      title: 'Out-of-range stored row',
      amount_cents: MAX_AMOUNT_CENTS + 1,
      session_id: overflowSession.id,
    })

    const detailResponse = await request(app.server)
      .get(`/transactions/${overflowTransactionId}`)
      .set('Cookie', overflowSession.cookieHeader)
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

describe('Server-verified anonymous sessions and isolation', () => {
  beforeAll(async () => {
    await resetDatabaseToLatest()
  })

  beforeEach(async () => {
    await clearTablesIfPresent()
  })

  it('issues a secure 7-day opaque cookie separate from internal session id, stores only its hash, and reuses the session', async () => {
    const beforeMs = Date.now()
    const firstResponse = await createTransactionViaApi({
      title: 'First tx',
      amount: 100,
      type: 'credit',
    })
    const afterMs = Date.now()

    expect(firstResponse.status).toBe(201)

    const setCookieHeader = firstResponse.get('Set-Cookie')
    expect(setCookieHeader).toBeDefined()
    const cookieLine = setCookieHeader![0]
    const rawToken = extractSessionToken(setCookieHeader)

    expect(rawToken).toBeDefined()
    expect(rawToken!.length).toBeGreaterThanOrEqual(32)
    expect(cookieLine).toContain(`Max-Age=${SESSION_TTL_SECONDS}`)
    expect(cookieLine).toContain('Path=/')
    expect(cookieLine).toContain('HttpOnly')
    expect(cookieLine).toContain('SameSite=Lax')
    // Non-production HTTP flow must omit Secure.
    expect(cookieLine).not.toContain('Secure')

    const sessions = await knex('sessions').select('*')
    expect(sessions).toHaveLength(1)
    expect(sessions[0].id).not.toBe(rawToken)
    expect(sessions[0].token_hash).toBe(hashSessionToken(rawToken!))
    expect(sessions[0].token_hash).not.toBe(rawToken)

    const expiresAtMs = parseTimestampMs(sessions[0].expires_at)
    expect(expiresAtMs).toBeGreaterThanOrEqual(beforeMs + SESSION_TTL_MS - 2000)
    expect(expiresAtMs).toBeLessThanOrEqual(afterMs + SESSION_TTL_MS + 2000)

    // Subsequent POST reuses the existing verified session without creating a new one.
    const secondResponse = await createTransactionViaApi(
      {
        title: 'Second tx',
        amount: 25.5,
        type: 'debit',
      },
      setCookieHeader,
    )
    expect(secondResponse.status).toBe(201)
    expect(secondResponse.get('Set-Cookie')).toBeUndefined()
    expect(await knex('sessions').select('id')).toHaveLength(1)

    const listResponse = await request(app.server)
      .get('/transactions')
      .set('Cookie', setCookieHeader)
      .expect(200)

    expect(listResponse.body.transactions).toHaveLength(2)
    expect(JSON.stringify(listResponse.body)).not.toContain(rawToken!)
    expect(JSON.stringify(listResponse.body)).not.toContain(sessions[0].id)
    expect(JSON.stringify(listResponse.body)).not.toContain(
      sessions[0].token_hash,
    )
    for (const tx of listResponse.body.transactions) {
      expectNoInternalFields(tx)
    }
  })

  it('rejects missing, forged, empty, and expired sessions with 401 across all endpoints and allows a fresh POST without cookie', async () => {
    const validSession = await createSessionFixture()
    const expiredSession = await createSessionFixture({
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    })

    const txId = randomUUID()
    await knex('transactions').insert({
      id: txId,
      title: 'Protected tx',
      amount_cents: 1000,
      session_id: validSession.id,
    })

    // Missing cookie on all protected routes (including DELETE) returns plain 401 without Set-Cookie.
    for (const missingRes of [
      await request(app.server).get('/transactions').expect(401),
      await request(app.server).get(`/transactions/${txId}`).expect(401),
      await request(app.server).get('/transactions/summary').expect(401),
      await request(app.server).delete(`/transactions/${txId}`).expect(401),
    ]) {
      expect(missingRes.get('Set-Cookie')).toBeUndefined()
    }

    // Forged UUID, empty cookie, and expired session across ALL endpoints (including POST)
    // return 401 AND emit a clearing Set-Cookie so browsers drop the stale cookie.
    const rejectedCookies = [
      `${SESSION_COOKIE_NAME}=${randomUUID()}`,
      `${SESSION_COOKIE_NAME}=`,
      expiredSession.cookieHeader,
    ]

    for (const badCookie of rejectedCookies) {
      const getListRes = await request(app.server)
        .get('/transactions')
        .set('Cookie', badCookie)
        .expect(401)
      expectClearingSessionCookie(getListRes.get('Set-Cookie'), {
        expectSecure: false,
      })

      const getDetailRes = await request(app.server)
        .get(`/transactions/${txId}`)
        .set('Cookie', badCookie)
        .expect(401)
      expectClearingSessionCookie(getDetailRes.get('Set-Cookie'), {
        expectSecure: false,
      })

      const getSummaryRes = await request(app.server)
        .get('/transactions/summary')
        .set('Cookie', badCookie)
        .expect(401)
      expectClearingSessionCookie(getSummaryRes.get('Set-Cookie'), {
        expectSecure: false,
      })

      const deleteRes = await request(app.server)
        .delete(`/transactions/${txId}`)
        .set('Cookie', badCookie)
        .expect(401)
      expectClearingSessionCookie(deleteRes.get('Set-Cookie'), {
        expectSecure: false,
      })

      const postRes = await createTransactionViaApi(
        { title: 'Should fail', amount: 10, type: 'credit' },
        badCookie,
      )
      expect(postRes.status).toBe(401)
      expectClearingSessionCookie(postRes.get('Set-Cookie'), {
        expectSecure: false,
      })
    }

    // Protected transaction was never deleted and no extra session was created by rejected requests.
    const stillPresent = await knex('transactions').where('id', txId).first()
    expect(stillPresent).toBeDefined()
    expect(await knex('sessions').select('id')).toHaveLength(2)

    // After browser drops cleared cookie, subsequent POST without cookie opens a brand-new valid session.
    const freshResponse = await createTransactionViaApi({
      title: 'Fresh session tx',
      amount: 75,
      type: 'credit',
    })
    expect(freshResponse.status).toBe(201)
    const freshCookies = freshResponse.get('Set-Cookie')
    expect(freshCookies).toBeDefined()

    const freshSummary = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', freshCookies)
      .expect(200)
    expect(freshSummary.body).toEqual({ summary: { amount: 75 } })
  })

  it.each([
    { nodeEnv: 'development', expectSecure: false },
    { nodeEnv: 'production', expectSecure: true },
  ])(
    'emits real route Set-Cookie flags on creation and removal for NODE_ENV=$nodeEnv',
    async ({ nodeEnv, expectSecure }) => {
      const originalNodeEnv = process.env.NODE_ENV
      let isolatedApp: Awaited<typeof import('../src/app')>['app'] | undefined
      let isolatedKnex:
        | Awaited<typeof import('../src/database')>['knex']
        | undefined

      try {
        process.env.NODE_ENV = nodeEnv
        vi.resetModules()

        const appModule = await import('../src/app')
        const dbModule = await import('../src/database')
        isolatedApp = appModule.app
        isolatedKnex = dbModule.knex
        await isolatedApp.ready()

        const createRes = await request(isolatedApp.server)
          .post('/transactions')
          .send({
            title: `Env ${nodeEnv} tx`,
            amount: 33.5,
            type: 'credit',
          })
          .expect(201)

        const createSetCookie = createRes.get('Set-Cookie')
        expect(createSetCookie).toBeDefined()
        const createLine = createSetCookie![0]
        expect(createLine).toContain(`Max-Age=${SESSION_TTL_SECONDS}`)
        expect(createLine).toContain('Path=/')
        expect(createLine).toContain('HttpOnly')
        expect(createLine).toContain('SameSite=Lax')

        if (expectSecure) {
          expect(createLine).toContain('Secure')
        } else {
          expect(createLine).not.toContain('Secure')
          // Validate full HTTP reuse flow in development.
          const listRes = await request(isolatedApp.server)
            .get('/transactions')
            .set('Cookie', createSetCookie!)
            .expect(200)
          expect(listRes.body.transactions).toHaveLength(1)
        }

        // Validate Set-Cookie removal attributes on both protected route and POST.
        const staleCookie = `${SESSION_COOKIE_NAME}=${randomUUID()}`

        const getRejected = await request(isolatedApp.server)
          .get('/transactions')
          .set('Cookie', staleCookie)
          .expect(401)
        expectClearingSessionCookie(getRejected.get('Set-Cookie'), {
          expectSecure,
        })

        const postRejected = await request(isolatedApp.server)
          .post('/transactions')
          .set('Cookie', staleCookie)
          .send({
            title: 'Rejected in env',
            amount: 10,
            type: 'credit',
          })
          .expect(401)
        expectClearingSessionCookie(postRejected.get('Set-Cookie'), {
          expectSecure,
        })
      } finally {
        if (isolatedApp) {
          await isolatedApp.close()
        }
        if (isolatedKnex) {
          await isolatedKnex.destroy()
        }
        process.env.NODE_ENV = originalNodeEnv
        vi.resetModules()
      }
    },
  )

  it('strictly isolates list, detail, summary, and deletion between two active sessions', async () => {
    const resA = await createTransactionViaApi({
      title: 'Session A credit',
      amount: 500,
      type: 'credit',
    })
    expect(resA.status).toBe(201)
    const cookiesA = resA.get('Set-Cookie')

    const resB = await createTransactionViaApi({
      title: 'Session B credit',
      amount: 120,
      type: 'credit',
    })
    expect(resB.status).toBe(201)
    const cookiesB = resB.get('Set-Cookie')

    const listA = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookiesA)
      .expect(200)
    expect(listA.body.transactions).toHaveLength(1)
    expect(listA.body.transactions[0].title).toBe('Session A credit')

    const txIdA = listA.body.transactions[0].id

    const listB = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookiesB)
      .expect(200)
    expect(listB.body.transactions).toHaveLength(1)
    expect(listB.body.transactions[0].title).toBe('Session B credit')

    const nonexistentId = randomUUID()

    // Session B gets identical 404 responses for Session A's UUID and a nonexistent UUID.
    const crossDetail = await request(app.server)
      .get(`/transactions/${txIdA}`)
      .set('Cookie', cookiesB)
      .expect(404)
    const missingDetail = await request(app.server)
      .get(`/transactions/${nonexistentId}`)
      .set('Cookie', cookiesB)
      .expect(404)
    expect(crossDetail.body).toEqual(NOT_FOUND_ERROR_BODY)
    expect(crossDetail.body).toEqual(missingDetail.body)

    const summaryB = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', cookiesB)
      .expect(200)
    expect(summaryB.body).toEqual({ summary: { amount: 120 } })

    // Session B gets identical 404 on DELETE and cannot remove Session A's transaction.
    const crossDelete = await request(app.server)
      .delete(`/transactions/${txIdA}`)
      .set('Cookie', cookiesB)
      .expect(404)
    const missingDelete = await request(app.server)
      .delete(`/transactions/${nonexistentId}`)
      .set('Cookie', cookiesB)
      .expect(404)
    expect(crossDelete.body).toEqual(NOT_FOUND_ERROR_BODY)
    expect(crossDelete.body).toEqual(missingDelete.body)

    const detailAAfterCrossDelete = await request(app.server)
      .get(`/transactions/${txIdA}`)
      .set('Cookie', cookiesA)
      .expect(200)
    expect(detailAAfterCrossDelete.body.transaction).toEqual(
      expect.objectContaining({
        id: txIdA,
        title: 'Session A credit',
        amount: 500,
      }),
    )
  })

  it('rolls back session creation atomically and emits no cookie when inserting the first transaction fails', async () => {
    const sentinelTitle = '__FORCE_TX_FAILURE__'

    if (isSqlite) {
      await knex.raw(`
        CREATE TRIGGER fail_first_tx_insert
        BEFORE INSERT ON transactions
        WHEN NEW.title = '${sentinelTitle}'
        BEGIN
          SELECT RAISE(ABORT, 'Simulated transaction insert failure');
        END
      `)
    } else {
      await knex.raw(`
        CREATE OR REPLACE FUNCTION fail_first_tx_insert_fn() RETURNS trigger AS $$
        BEGIN
          IF NEW.title = '${sentinelTitle}' THEN
            RAISE EXCEPTION 'Simulated transaction insert failure';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
      `)
      await knex.raw(`
        CREATE TRIGGER fail_first_tx_insert
        BEFORE INSERT ON transactions
        FOR EACH ROW EXECUTE FUNCTION fail_first_tx_insert_fn()
      `)
    }

    try {
      const response = await createTransactionViaApi({
        title: sentinelTitle,
        amount: 50,
        type: 'credit',
      })

      expect(response.status).toBe(500)
      expect(response.get('Set-Cookie')).toBeUndefined()
      expect(await knex('sessions').select('id')).toHaveLength(0)
      expect(await knex('transactions').select('id')).toHaveLength(0)
    } finally {
      if (isSqlite) {
        await knex.raw('DROP TRIGGER IF EXISTS fail_first_tx_insert')
      } else {
        await knex.raw(
          'DROP TRIGGER IF EXISTS fail_first_tx_insert ON transactions',
        )
        await knex.raw('DROP FUNCTION IF EXISTS fail_first_tx_insert_fn()')
      }
    }
  })
})

describe('Monetary migration compatibility (pre-existing database)', () => {
  afterAll(async () => {
    await resetDatabaseToLatest()
  })

  it('preserves records, signs, IDs, nullable session_id, created_at, and index when applying amount_cents migration explicitly', async () => {
    await resetDatabaseToMigrations([
      MIGRATIONS.createTransactions,
      MIGRATIONS.addSessionId,
    ])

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

    runKnex('migrate:up', MIGRATIONS.amountCents)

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

    // Apply sessions migration next and verify migrated totals through HTTP API.
    runKnex('migrate:up', MIGRATIONS.sessions)

    const summaryA = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${sessionA}`)
      .expect(200)

    // 5000.00 + 0.10 - 2000.55 = 2999.55
    expect(summaryA.body).toEqual({
      summary: {
        amount: 2999.55,
      },
    })

    const summaryB = await request(app.server)
      .get('/transactions/summary')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${sessionB}`)
      .expect(200)

    expect(summaryB.body).toEqual({
      summary: {
        amount: 0,
      },
    })
  })

  it('aborts amount_cents migration explicitly without silent rounding when legacy data has sub-cent precision', async () => {
    await resetDatabaseToMigrations([
      MIGRATIONS.createTransactions,
      MIGRATIONS.addSessionId,
    ])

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
      ['migrate:up', MIGRATIONS.amountCents],
      new RegExp(
        `Migration \\(up\\) aborted.*${invalidId}.*precision exceeds 2 decimal places`,
      ),
    )

    expect(await knex.schema.hasColumn('transactions', 'amount')).toBe(true)
    expect(await knex.schema.hasColumn('transactions', 'amount_cents')).toBe(
      false,
    )

    expect(await knex('transactions').select('id')).toHaveLength(
      legacyRows.length,
    )
  })

  it('aborts amount_cents migration explicitly without silent truncation when legacy data exceeds supported range', async () => {
    await resetDatabaseToMigrations([
      MIGRATIONS.createTransactions,
      MIGRATIONS.addSessionId,
    ])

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
      ['migrate:up', MIGRATIONS.amountCents],
      new RegExp(`Migration \\(up\\) aborted.*${outOfRangeId}.*exceeds`),
    )

    expect(await knex.schema.hasColumn('transactions', 'amount')).toBe(true)
    expect(await knex.schema.hasColumn('transactions', 'amount_cents')).toBe(
      false,
    )

    expect(await knex('transactions').select('id')).toHaveLength(1)
  })

  it('rolls back amount_cents migration cleanly within decimal(10,2) range and aborts rollback when a row would overflow decimal(10,2)', async () => {
    await resetDatabaseToMigrations([
      MIGRATIONS.createTransactions,
      MIGRATIONS.addSessionId,
      MIGRATIONS.amountCents,
    ])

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

    runKnex('migrate:down', MIGRATIONS.amountCents)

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

    runKnex('migrate:up', MIGRATIONS.amountCents)

    const exceedsLegacyId = randomUUID()
    await knex('transactions').insert({
      id: exceedsLegacyId,
      session_id: sessionId,
      title: 'Exceeds legacy decimal(10,2)',
      amount_cents: 10_000_000_000, // 100,000,000.00 > 99,999,999.99
    })

    expectKnexFailure(
      ['migrate:down', MIGRATIONS.amountCents],
      new RegExp(
        `Migration \\(down\\) aborted.*${exceedsLegacyId}.*legacy decimal\\(10, 2\\)`,
      ),
    )

    expect(await knex.schema.hasColumn('transactions', 'amount_cents')).toBe(
      true,
    )
  })

  it.skipIf(isSqlite)(
    'blocks concurrent PostgreSQL writes during amount_cents up and down migrations via ACCESS EXCLUSIVE lock',
    async () => {
      await resetDatabaseToMigrations([
        MIGRATIONS.createTransactions,
        MIGRATIONS.addSessionId,
      ])

      const rowId = randomUUID()
      const sessionId = randomUUID()

      await knex<Record<string, unknown>>('transactions').insert({
        id: rowId,
        session_id: sessionId,
        title: 'Concurrent target',
        amount: '10.00',
      })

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

describe('Sessions migration compatibility (pre-existing database)', () => {
  afterAll(async () => {
    await resetDatabaseToLatest()
  })

  it('backfills valid legacy UUID sessions with hashed tokens and limited TTL while preserving null/historical rows and supporting legacy-only rollback', async () => {
    await resetDatabaseToMigrations([
      MIGRATIONS.createTransactions,
      MIGRATIONS.addSessionId,
      MIGRATIONS.amountCents,
    ])

    const legacySessionA = randomUUID()
    const legacySessionB = randomUUID()
    const txAId = randomUUID()
    const txBId = randomUUID()
    const nullSessionTxId = randomUUID()
    const invalidLegacyTxId = randomUUID()

    const preExistingRows: Array<Record<string, unknown>> = [
      {
        id: txAId,
        session_id: legacySessionA,
        title: 'Legacy A',
        amount_cents: 15000,
      },
      {
        id: txBId,
        session_id: legacySessionB,
        title: 'Legacy B',
        amount_cents: -4000,
      },
      {
        id: nullSessionTxId,
        session_id: null,
        title: 'Historical null session',
        amount_cents: 9900,
      },
    ]

    if (isSqlite) {
      preExistingRows.push({
        id: invalidLegacyTxId,
        session_id: 'legacy-non-uuid-id',
        title: 'Historical malformed session',
        amount_cents: 1200,
      })
    }

    await knex<Record<string, unknown>>('transactions').insert(preExistingRows)

    const beforeMigrationMs = Date.now()
    runKnex('migrate:up', MIGRATIONS.sessions)
    const afterMigrationMs = Date.now()

    expect(await knex.schema.hasTable('sessions')).toBe(true)

    const backfilledSessions = await knex('sessions').select('*')
    expect(backfilledSessions).toHaveLength(2)

    const sessionRowA = backfilledSessions.find((s) => s.id === legacySessionA)
    const sessionRowB = backfilledSessions.find((s) => s.id === legacySessionB)
    expect(sessionRowA).toBeDefined()
    expect(sessionRowB).toBeDefined()
    expect(sessionRowA!.token_hash).toBe(hashSessionToken(legacySessionA))
    expect(sessionRowA!.token_hash).not.toBe(legacySessionA)

    const expiresAtMs = parseTimestampMs(sessionRowA!.expires_at)
    expect(expiresAtMs).toBeGreaterThanOrEqual(
      beforeMigrationMs + SESSION_TTL_MS - 2000,
    )
    expect(expiresAtMs).toBeLessThanOrEqual(
      afterMigrationMs + SESSION_TTL_MS + 2000,
    )

    // Null/historical rows remain untouched and unassigned.
    const nullRowAfterMigration = await knex('transactions')
      .where('id', nullSessionTxId)
      .first()
    expect(nullRowAfterMigration).toBeDefined()
    expect(nullRowAfterMigration!.session_id).toBeNull()

    if (isSqlite) {
      const malformedRow = await knex('transactions')
        .where('id', invalidLegacyTxId)
        .first()
      expect(malformedRow).toBeDefined()
      expect(malformedRow!.session_id).toBe('legacy-non-uuid-id')
    }

    // Legacy UUID cookie associated with transactions works during transition window.
    const legacyListA = await request(app.server)
      .get('/transactions')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${legacySessionA}`)
      .expect(200)
    expect(legacyListA.body.transactions).toEqual([
      expect.objectContaining({ id: txAId, title: 'Legacy A', amount: 150 }),
    ])
    expectNoInternalFields(legacyListA.body.transactions[0])

    // Unassociated forged UUID cookie is rejected with 401 and cleared.
    const forgedRes = await request(app.server)
      .get('/transactions')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${randomUUID()}`)
      .expect(401)
    expectClearingSessionCookie(forgedRes.get('Set-Cookie'), {
      expectSecure: false,
    })

    // Once transition window expires, legacy UUID cookie returns 401 and emits clearing Set-Cookie.
    await knex('sessions')
      .where('id', legacySessionA)
      .update({ expires_at: new Date(Date.now() - 1000).toISOString() })

    const expiredLegacyRes = await request(app.server)
      .get('/transactions')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${legacySessionA}`)
      .expect(401)
    expectClearingSessionCookie(expiredLegacyRes.get('Set-Cookie'), {
      expectSecure: false,
    })

    // Rollback succeeds cleanly when only legacy-compatible transactions exist, preserving all history.
    runKnex('migrate:down', MIGRATIONS.sessions)

    expect(await knex.schema.hasTable('sessions')).toBe(false)
    const remainingTransactions = await knex('transactions').select(
      'id',
      'session_id',
    )
    expect(remainingTransactions).toHaveLength(preExistingRows.length)
    expect(
      remainingTransactions.find((row) => row.id === nullSessionTxId)
        ?.session_id,
    ).toBeNull()
  })

  it('aborts sessions migration rollback without losing schema, credentials, or rows when opaque-token sessions own transactions', async () => {
    await resetDatabaseToLatest()

    // Also include a legacy null-session historical row to verify it stays intact too.
    const nullTxId = randomUUID()
    await knex('transactions').insert({
      id: nullTxId,
      session_id: null,
      title: 'Historical null row',
      amount_cents: 500,
    })

    // Create a new anonymous session with opaque token + transaction via API.
    const createRes = await createTransactionViaApi({
      title: 'Opaque session tx',
      amount: 88.5,
      type: 'credit',
    })
    expect(createRes.status).toBe(201)
    const cookies = createRes.get('Set-Cookie')!

    const [opaqueSession] = await knex('sessions').select('*')
    expect(opaqueSession).toBeDefined()

    // New user must not inherit historical null-session row.
    const listBeforeRollback = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)
    expect(listBeforeRollback.body.transactions).toHaveLength(1)
    expect(listBeforeRollback.body.transactions[0].title).toBe(
      'Opaque session tx',
    )

    // Rollback must refuse to drop sessions because opaque-token client credentials cannot be recovered.
    expectKnexFailure(
      ['migrate:down', MIGRATIONS.sessions],
      new RegExp(
        `Migration \\(down\\) aborted.*opaque-token session.*${opaqueSession.id}`,
      ),
    )

    // Schema, credentials, and rows must all remain intact and usable after refusal.
    expect(await knex.schema.hasTable('sessions')).toBe(true)
    expect(await knex('sessions').select('id')).toHaveLength(1)
    expect(await knex('transactions').select('id')).toHaveLength(2)

    const listAfterRefusal = await request(app.server)
      .get('/transactions')
      .set('Cookie', cookies)
      .expect(200)
    expect(listAfterRefusal.body.transactions).toEqual([
      expect.objectContaining({
        title: 'Opaque session tx',
        amount: 88.5,
      }),
    ])
  })

  it.skipIf(isSqlite)(
    'blocks concurrent PostgreSQL writes to both transactions and sessions during sessions down migration',
    async () => {
      await resetDatabaseToMigrations([
        MIGRATIONS.createTransactions,
        MIGRATIONS.addSessionId,
        MIGRATIONS.amountCents,
      ])

      const legacySessionId = randomUUID()
      const txId = randomUUID()
      await knex('transactions').insert({
        id: txId,
        session_id: legacySessionId,
        title: 'Legacy row for lock test',
        amount_cents: 1000,
      })

      runKnex('migrate:up', MIGRATIONS.sessions)

      const downTrx = await knex.transaction()
      try {
        await migrateDownSessions(downTrx)

        let txLockErrorCode: string | undefined
        try {
          await knex.transaction(async (concurrentTrx) => {
            await concurrentTrx.raw("SET LOCAL lock_timeout = '150ms'")
            await concurrentTrx('transactions')
              .where('id', txId)
              .update({ title: 'Concurrent write' })
          })
        } catch (error) {
          txLockErrorCode = (error as { code?: string }).code
        }
        expect(txLockErrorCode).toBe('55P03')

        let sessionsLockErrorCode: string | undefined
        try {
          await knex.transaction(async (concurrentTrx) => {
            await concurrentTrx.raw("SET LOCAL lock_timeout = '150ms'")
            const creds = createSessionCredentials()
            await concurrentTrx('sessions').insert({
              id: creds.id,
              token_hash: creds.tokenHash,
              expires_at: creds.expiresAt,
            })
          })
        } catch (error) {
          sessionsLockErrorCode = (error as { code?: string }).code
        }
        expect(sessionsLockErrorCode).toBe('55P03')

        await downTrx.commit()
        await knex('knex_migrations')
          .where('name', MIGRATIONS.sessions)
          .delete()
      } catch (error) {
        if (!downTrx.isCompleted()) {
          await downTrx.rollback()
        }
        throw error
      }

      expect(await knex.schema.hasTable('sessions')).toBe(false)
      expect(await knex('transactions').where('id', txId).first()).toBeDefined()
    },
  )
})
