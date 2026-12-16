import { FastifyInstance } from 'fastify'
import {
  LosslessNumber,
  isLosslessNumber,
  parse as parseLosslessJson,
} from 'lossless-json'
import { z } from 'zod'
import { randomUUID } from 'crypto'
import { knex } from '../database'
import { env } from '../env'
import {
  authenticatePresentSessionCookie,
  checkSessionIdExists,
} from '../middleware/check-session-id-exists'
import {
  MonetaryOverflowError,
  centsToAmount,
  isDatabaseIntegerOverflowError,
  parseAmountToCents,
} from '../utils/money'
import {
  SESSION_COOKIE_NAME,
  createSessionCredentials,
  getSessionCookieOptions,
  toIsoUtcTimestamp,
} from '../utils/session'

const MAX_TRANSACTION_TITLE_LENGTH = 200

const TRANSACTION_NOT_FOUND_BODY = {
  error: 'Transaction not found',
} as const

const transactionParamsSchema = z.object({
  id: z.string().uuid(),
})

const createTransactionBodySchema = z.object({
  title: z.string().trim().min(1).max(MAX_TRANSACTION_TITLE_LENGTH),
  amount: z.custom<LosslessNumber>(
    (value) => isLosslessNumber(value),
    'Expected number.',
  ),
  type: z.enum(['credit', 'debit']),
})

interface TransactionRow {
  id: string
  title: string
  amount_cents: string | number
  created_at: string | Date
}

interface TransactionResponse {
  id: string
  title: string
  amount: number
  created_at: string
}

interface SummaryRow {
  amount_cents: string | number | null
}

function selectSessionTransactions(sessionId: string) {
  return knex<TransactionRow>('transactions')
    .where('session_id', sessionId)
    .select(
      'id',
      'title',
      knex.raw('CAST(amount_cents AS TEXT) AS amount_cents'),
      'created_at',
    )
}

function serializeTransaction(row: TransactionRow): TransactionResponse {
  const { amount_cents: amountCents, created_at: createdAt, ...rest } = row

  return {
    ...rest,
    amount: centsToAmount(amountCents),
    created_at: toIsoUtcTimestamp(createdAt),
  }
}

export async function transationsRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: [checkSessionIdExists] }, async (request) => {
    const sessionId = request.sessionId!

    const rows = (await selectSessionTransactions(
      sessionId,
    )) as unknown as TransactionRow[]

    return {
      transactions: rows.map(serializeTransaction),
    }
  })

  app.get(
    '/:id',
    { preHandler: [checkSessionIdExists] },
    async (request, reply) => {
      const sessionId = request.sessionId!
      const { id } = transactionParamsSchema.parse(request.params)

      const row = (await selectSessionTransactions(sessionId)
        .andWhere('id', id)
        .first()) as TransactionRow | undefined

      if (!row) {
        return reply.status(404).send(TRANSACTION_NOT_FOUND_BODY)
      }

      return {
        transaction: serializeTransaction(row),
      }
    },
  )

  app.get(
    '/summary',
    { preHandler: [checkSessionIdExists] },
    async (request) => {
      const sessionId = request.sessionId!

      let summaryRow: SummaryRow | undefined

      try {
        summaryRow = (await knex('transactions')
          .where('session_id', sessionId)
          .select(
            knex.raw(
              'CAST(COALESCE(SUM(amount_cents), 0) AS TEXT) AS amount_cents',
            ),
          )
          .first()) as SummaryRow | undefined
      } catch (error) {
        if (isDatabaseIntegerOverflowError(error)) {
          throw new MonetaryOverflowError(
            'Summary balance overflowed database integer precision.',
          )
        }

        throw error
      }

      const amount = centsToAmount(summaryRow?.amount_cents ?? '0')

      return {
        summary: {
          amount,
        },
      }
    },
  )

  app.register(async (createScope) => {
    const defaultJsonParser = createScope.getDefaultJsonParser('error', 'error')

    createScope.addContentTypeParser(
      'application/json',
      { parseAs: 'string' },
      (request, rawBody, done) => {
        const body =
          typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8')

        defaultJsonParser(request, body, (defaultError) => {
          if (defaultError) {
            return done(defaultError, undefined)
          }

          try {
            return done(null, parseLosslessJson(body))
          } catch (parseError) {
            const error =
              parseError instanceof Error
                ? parseError
                : new SyntaxError(String(parseError))
            ;(error as Error & { statusCode?: number }).statusCode = 400
            return done(error, undefined)
          }
        })
      },
    )

    createScope.post('/', async (request, reply) => {
      let verifiedSessionId: string | undefined

      if (request.cookies[SESSION_COOKIE_NAME] !== undefined) {
        const sessionId = await authenticatePresentSessionCookie(request, reply)

        if (!sessionId) {
          return reply
        }

        verifiedSessionId = sessionId
      }

      const { title, amount, type } = createTransactionBodySchema.parse(
        request.body,
      )

      const positiveAmountCents = parseAmountToCents(amount.value, {
        requirePositive: true,
      })
      const signedAmountCents =
        type === 'credit' ? positiveAmountCents : -positiveAmountCents

      if (verifiedSessionId) {
        await knex('transactions').insert({
          id: randomUUID(),
          title,
          amount_cents: signedAmountCents,
          session_id: verifiedSessionId,
        })

        return reply.status(201).send()
      }

      const credentials = createSessionCredentials()

      await knex.transaction(async (trx) => {
        await trx('sessions').insert({
          id: credentials.id,
          token_hash: credentials.tokenHash,
          expires_at: credentials.expiresAt,
        })

        await trx('transactions').insert({
          id: randomUUID(),
          title,
          amount_cents: signedAmountCents,
          session_id: credentials.id,
        })
      })

      reply.cookie(
        SESSION_COOKIE_NAME,
        credentials.token,
        getSessionCookieOptions(env.NODE_ENV === 'production'),
      )

      return reply.status(201).send()
    })
  })

  app.delete(
    '/:id',
    { preHandler: [checkSessionIdExists] },
    async (request, reply) => {
      const sessionId = request.sessionId!
      const { id } = transactionParamsSchema.parse(request.params)

      const deletedCount = await knex('transactions')
        .where('id', id)
        .andWhere('session_id', sessionId)
        .delete()

      if (deletedCount === 0) {
        return reply.status(404).send(TRANSACTION_NOT_FOUND_BODY)
      }

      return reply.status(204).send()
    },
  )
}
