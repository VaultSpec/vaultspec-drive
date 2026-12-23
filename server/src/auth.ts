import { timingSafeEqual } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import type { CloudAccount, CloudAccounts } from './cloud.ts'
import { HttpError } from './errors.ts'

declare module 'fastify' {
  interface FastifyRequest { account?: CloudAccount }
}

function bearer(request: FastifyRequest): string | null {
  const h = request.headers.authorization
  return h?.startsWith('Bearer ') ? h.slice(7) : null
}

/** A signed-in version 2 VaultSpec account. */
export function signedIn(cloud: CloudAccounts) {
  return async (request: FastifyRequest) => {
    const token = bearer(request)
    if (!token) throw new HttpError(401, 'unauthorized', 'Sign in again.')
    const account = await cloud.account(token, request.ip)
    if (account.version < 2) throw new HttpError(403, 'drive_needs_v2', 'VaultSpec Drive needs a VaultSpec account with an address.')
    request.account = account
  }
}

/** Other VaultSpec services → Drive, inside the private network only. */
export function internal(token: string) {
  const expected = Buffer.from(token)
  return async (request: FastifyRequest) => {
    const given = Buffer.from(bearer(request) ?? '')
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(401, 'unauthorized', 'Not allowed.')
  }
}
