import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Deps } from './app.ts'
import { internal } from './auth.ts'
import { drainGarbage, dropRevisions } from './purge.ts'
import { userPrefix } from './storage.ts'
import { lockAccount, measure } from './usage.ts'
import { id, tx } from './util.ts'

export function internalRoutes(app: FastifyInstance, deps: Deps) {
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

  app.get('/internal/usage/:userId', { preHandler: only }, async (request) => {
    const { userId } = z.object({ userId: id }).parse(request.params)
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
