import { FastifyReply, FastifyRequest } from 'fastify'
import { knex } from '../database'
import { env } from '../env'
import {
  SESSION_COOKIE_NAME,
  findActiveSessionByToken,
  getClearSessionCookieOptions,
} from '../utils/session'

export async function authenticatePresentSessionCookie(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<string | null> {
  const sessionToken = request.cookies[SESSION_COOKIE_NAME]
  const session = await findActiveSessionByToken(knex, sessionToken)

  if (!session) {
    reply.cookie(
      SESSION_COOKIE_NAME,
      '',
      getClearSessionCookieOptions(env.NODE_ENV === 'production'),
    )
    reply.status(401).send({
      error: 'Unauthorized',
    })
    return null
  }

  request.sessionId = session.id
  return session.id
}

export async function checkSessionIdExists(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (request.cookies[SESSION_COOKIE_NAME] === undefined) {
    return reply.status(401).send({
      error: 'Unauthorized',
    })
  }

  const sessionId = await authenticatePresentSessionCookie(request, reply)

  if (!sessionId) {
    return reply
  }
}
