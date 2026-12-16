import { FastifyInstance } from 'fastify'
import {
  LosslessNumber,
  isLosslessNumber,
  parse as parseLosslessJson,
} from 'lossless-json'
import { z } from 'zod'
import { randomUUID } from 'crypto'
import { knex } from '../database'
import { checkSessionIdExists } from '../middleware/check-session-id-exists'
import {
  MonetaryOverflowError,
  centsToAmount,
  isDatabaseIntegerOverflowError,
  parseAmountToCents,
} from '../utils/money'

interface TransactionRow {
  id: string
  title: string
  amount_cents: string | number
  created_at: string | Date
  session_id: string | null
}

interface TransactionResponse {
  id: string
  title: string
  amount: number
  created_at: string | Date
  session_id: string | null
}

interface SummaryRow {
  amount_cents: string | number | null
}

function selectSessionTransactions(sessionId: string | undefined) {
  return knex<TransactionRow>('transactions')
    .where('session_id', sessionId)
    .select(
      'id',
      'title',
      knex.raw('CAST(amount_cents AS TEXT) AS amount_cents'),
      'created_at',
      'session_id',
    )
}

function serializeTransaction(row: TransactionRow): TransactionResponse {
  const { amount_cents: amountCents, ...rest } = row

  return {
    ...rest,
    amount: centsToAmount(amountCents),
  }
}

export async function transationsRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: [checkSessionIdExists] }, async (request) => {
    const { sessionId } = request.cookies

    const rows = (await selectSessionTransactions(
      sessionId,
    )) as unknown as TransactionRow[]

    return {
      transactions: rows.map(serializeTransaction),
    }
  })

  app.get('/:id', { preHandler: [checkSessionIdExists] }, async (request) => {
    const getTransactionParamsSchema = z.object({
      id: z.string().uuid(),
    })

    const { sessionId } = request.cookies

    const { id } = getTransactionParamsSchema.parse(request.params)

    const row = (await selectSessionTransactions(sessionId)
      .andWhere('id', id)
      .first()) as TransactionRow | undefined

    return {
      transaction: row ? serializeTransaction(row) : undefined,
    }
  })

  app.get(
    '/summary',
    { preHandler: [checkSessionIdExists] },
    async (request) => {
      const { sessionId } = request.cookies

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
      const createTransactionBodySchema = z.object({
        title: z.string(),
        amount: z.custom<LosslessNumber>(
          (value) => isLosslessNumber(value),
          'Expected number.',
        ),
        type: z.enum(['credit', 'debit']),
      })

      const { title, amount, type } = createTransactionBodySchema.parse(
        request.body,
      )

      const positiveAmountCents = parseAmountToCents(amount.value, {
        requirePositive: true,
      })
      const signedAmountCents =
        type === 'credit' ? positiveAmountCents : -positiveAmountCents

      let sessionId = request.cookies.sessionId

      if (!sessionId) {
        sessionId = randomUUID()

        reply.cookie('sessionId', sessionId, {
          path: '/',
          maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
        })
      }

      await knex('transactions').insert({
        id: randomUUID(),
        title,
        amount_cents: signedAmountCents,
        session_id: sessionId,
      })

      return reply.status(201).send()
    })
  })

  app.delete('/:id', async (request) => {
    const getTransactionParamsSchema = z.object({
      id: z.string().uuid(),
    })

    const { sessionId } = request.cookies

    const { id } = getTransactionParamsSchema.parse(request.params)

    await knex('transactions')
      .where('id', id)
      .andWhere('session_id', sessionId)
      .delete()
  })
}
