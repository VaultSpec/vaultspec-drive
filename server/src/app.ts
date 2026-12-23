import Fastify from 'fastify'
import { ZodError } from 'zod'
import type { CloudAccounts } from './cloud.ts'
import type { Config } from './config.ts'
import type { Db } from './db.ts'
import { HttpError } from './errors.ts'
import { billingRoutes } from './billing.ts'
import { fileRoutes } from './files.ts'
import { sharingRoutes } from './sharing.ts'
import { internalRoutes } from './internal.ts'
import { Cashfree } from './cashfree.ts'
import type { Storage } from './storage.ts'
import { treeRoutes } from './tree.ts'

export interface Deps { config: Config; db: Db; storage: Storage; cloud: CloudAccounts; cashfree?: Cashfree }

export function buildApp(deps: Deps) {
  // trustProxy: only the proxy on the same host reaches the API. File content never passes through here (signed
  // URLs go straight to S3), so requests stay small: the largest is a big file's sealed manifest.
  const app = Fastify({ logger: { level: deps.config.LOG_LEVEL }, trustProxy: true, bodyLimit: 10 * 1024 * 1024 })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) return reply.code(error.status).send({ error: error.code, message: error.message, ...error.details })
    if (error instanceof ZodError) return reply.code(400).send({ error: 'invalid_request', message: 'Check the request and try again.' })
    const status = (error as { statusCode?: number }).statusCode
    if (status && status < 500) return reply.code(status).send({ error: 'invalid_request', message: (error as Error).message })
    request.log.error({ err: error }, 'request failed')
    return reply.code(500).send({ error: 'server_error', message: 'Something went wrong. Try again.' })
  })

  app.get('/health', async (_req, reply) => {
    try {
      await deps.db.query('SELECT 1')
      await deps.storage.ping()
      return { ok: true }
    } catch {
      return reply.code(503).send({ ok: false })
    }
  })

  treeRoutes(app, deps)
  fileRoutes(app, deps)
  sharingRoutes(app, deps)
  const cashfree = deps.cashfree ?? new Cashfree(deps.config)
  billingRoutes(app, deps, cashfree)
  internalRoutes(app, deps, cashfree)
  return app
}
