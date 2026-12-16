import cookie from '@fastify/cookie'
import fastify from 'fastify'
import { ZodError } from 'zod'
import { transationsRoutes } from './routes/transations'
import {
  InvalidMonetaryAmountError,
  MonetaryOverflowError,
} from './utils/money'

export const app = fastify()

app.setErrorHandler((error, _request, reply) => {
  if (error instanceof ZodError) {
    return reply.status(400).send({
      error: 'ValidationError',
      message: 'Invalid request payload.',
      issues: error.issues,
    })
  }

  if (error instanceof InvalidMonetaryAmountError) {
    return reply.status(error.statusCode).send({
      error: error.code,
      message: error.message,
    })
  }

  if (error instanceof MonetaryOverflowError) {
    return reply.status(error.statusCode).send({
      error: error.code,
      message: error.message,
    })
  }

  return reply.send(error)
})

app.register(cookie)
app.register(transationsRoutes, {
  prefix: 'transactions',
})
