import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Deps } from './app.ts'
import { internal } from './auth.ts'
import { drainGarbage, dropRevisions } from './purge.ts'
import { userPrefix } from './storage.ts'
import { settle } from './billing.ts'
import { isPlan, PLAN_IDS } from './plans.ts'
import type { Cashfree } from './cashfree.ts'
import { lockAccount, mailAccepts, measure } from './usage.ts'
import { id, tx } from './util.ts'

export function internalRoutes(app: FastifyInstance, deps: Deps, cashfree: Cashfree) {
  const only = internal(deps.config.INTERNAL_TOKEN)

  // Mail reports how much it stores for an account (its encrypted messages), so both count in one number.
  app.put('/internal/usage/:userId/mail', { preHandler: only }, async (request) => {
    const { userId } = z.object({ userId: id }).parse(request.params)
    const { bytes } = z.object({ bytes: z.number().int().min(0) }).strict().parse(request.body)
    await tx(deps.db, async (q) => {
      await lockAccount(q, userId)
      await q.query('UPDATE storage_accounts SET mail_bytes = $2, mail_reported_at = now() WHERE user_id = $1', [userId, bytes])
    })
    return measure(deps.db, deps.config, userId)
  })

  // Mail asks this at RCPT time (cached briefly): mailAccepts is false once the pool has been full past the grace period
  app.get('/internal/usage/:userId', { preHandler: only }, async (request) => {
    const { userId } = z.object({ userId: id }).parse(request.params)
    const usage = await measure(deps.db, deps.config, userId)
    return { ...usage, mailAccepts: mailAccepts(usage) }
  })

  // VaultSpec support sets an account's plan (null goes back to what billing gives it). It changes the limit for
  // Drive and Mail at once, since both read it from here.
  app.put('/internal/accounts/:userId/plan', { preHandler: only }, async (request) => {
    const { userId } = z.object({ userId: id }).parse(request.params)
    const { plan } = z.object({ plan: z.enum(PLAN_IDS).nullable() }).strict().parse(request.body)
    await tx(deps.db, async (q) => {
      await lockAccount(q, userId)
      await q.query('UPDATE storage_accounts SET plan_override = $2 WHERE user_id = $1', [userId, isPlan(plan) ? plan : null])
    })
    if (plan === null) await settle(deps, cashfree, userId)
    return measure(deps.db, deps.config, userId)
  })

  // The account was deleted: erase every file, version, upload and tombstone, and the chunks in storage.
  app.delete('/internal/accounts/:userId', { preHandler: only }, async (request) => {
    const { userId } = z.object({ userId: id }).parse(request.params)
    const counts = await tx(deps.db, async (q) => {
      await q.query('INSERT INTO garbage (prefix) VALUES ($1)', [userPrefix(userId)])
      // Uploads they'd started into drives shared with them
      const { rows: theirs } = await q.query(`SELECT id, file_id, user_id FROM revisions WHERE uploader = $1 AND user_id <> $1`, [userId])
      for (const r of theirs) await dropRevisions(q, r.user_id, [r])
      const mine = `SELECT id FROM nodes WHERE user_id = $1`
      await q.query(`DELETE FROM links WHERE node_id IN (${mine})`, [userId])
      await q.query(`DELETE FROM shares WHERE node_id IN (${mine})`, [userId])
      await q.query(`DELETE FROM prior_keys WHERE node_id IN (${mine})`, [userId])
      const revisions = (await q.query('DELETE FROM revisions WHERE user_id = $1', [userId])).rowCount
      const nodes = (await q.query('DELETE FROM nodes WHERE user_id = $1', [userId])).rowCount
      await q.query('DELETE FROM storage_accounts WHERE user_id = $1', [userId])
      return { nodes, revisions }
    })
    await drainGarbage(deps)
    return counts
  })
}
