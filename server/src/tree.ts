import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Deps } from './app.ts'
import { signedIn } from './auth.ts'
import { HttpError } from './errors.ts'
import { drainGarbage, purge } from './purge.ts'
import { lockAccount, measure } from './usage.ts'
import { NODE_COLUMNS, NODE_FROM, type Q, chain, id, liveFolder, metaField, nodeKeyField, nodeOut, notFound, readNode, tx } from './util.ts'

export function treeRoutes(app: FastifyInstance, deps: Deps) {
  const auth = signedIn(deps.cloud)
  const me = (request: { account?: { id: string } }) => request.account!.id

  // Your drive: the root folder (its key sealed with your drive key) and your storage.
  app.get('/v1/drive', { preHandler: auth }, async (request) => {
    const { rows } = await deps.db.query(`SELECT ${NODE_COLUMNS} FROM ${NODE_FROM} WHERE n.user_id = $1 AND n.parent_id IS NULL`, [me(request)])
    if (!rows.length) throw new HttpError(404, 'no_drive', "Drive isn't set up on this account yet.")
    return { root: nodeOut(rows[0]), usage: await measure(deps.db, deps.config, me(request)) }
  })

  // Set up Drive: the device made the root folder key, sealed it with the account's drive key, and sealed the root's metadata.
  app.put('/v1/drive', { preHandler: auth }, async (request, reply) => {
    const body = z.object({ rootId: id, rootKey: nodeKeyField, meta: metaField }).strict().parse(request.body)
    const userId = me(request)
    const root = await tx(deps.db, async (q) => {
      await lockAccount(q, userId)
      const { rowCount } = await q.query('SELECT 1 FROM nodes WHERE user_id = $1 AND parent_id IS NULL', [userId])
      if (rowCount) throw new HttpError(409, 'drive_exists', 'Drive is already set up on this account.')
      await insertNode(q, { id: body.rootId, userId, parentId: null, kind: 'folder', nodeKey: body.rootKey, meta: body.meta })
      return readNode(q, body.rootId)
    })
    return reply.code(201).send({ root, usage: await measure(deps.db, deps.config, userId) })
  })

  app.post('/v1/folders', { preHandler: auth }, async (request, reply) => {
    const body = z.object({ id, parentId: id, nodeKey: nodeKeyField, meta: metaField }).strict().parse(request.body)
    const userId = me(request)
    const node = await tx(deps.db, async (q) => {
      await liveFolder(q, userId, body.parentId)
      await insertNode(q, { id: body.id, userId, parentId: body.parentId, kind: 'folder', nodeKey: body.nodeKey, meta: body.meta })
      return readNode(q, body.id)
    })
    return reply.code(201).send({ node })
  })

  // What's in a folder (not in Trash). Things inside a folder that's in Trash are listed when you open it from Trash.
  app.get('/v1/folders/:id/children', { preHandler: auth }, async (request) => {
    const { id: folderId } = z.object({ id }).parse(request.params)
    const c = await chain(deps.db, me(request), folderId)
    if (!c.length || c[0].kind !== 'folder') throw notFound()
    const { rows } = await deps.db.query(
      `SELECT ${NODE_COLUMNS} FROM ${NODE_FROM} WHERE n.parent_id = $1 AND n.purged_at IS NULL AND n.trashed_at IS NULL ORDER BY n.created_at`, [folderId])
    return { nodes: rows.map(nodeOut) }
  })

  app.get('/v1/nodes/:id', { preHandler: auth }, async (request) => {
    const { id: nodeId } = z.object({ id }).parse(request.params)
    const c = await chain(deps.db, me(request), nodeId)
    if (!c.length) throw notFound()
    return { node: await readNode(deps.db, nodeId), inTrash: c.some((n) => n.trashed_at) }
  })

  // Rename (new sealed metadata) and/or move (new parent, node key re-sealed under it). Moving something out of
  // Trash into a folder that isn't in Trash also takes it out of Trash.
  app.patch('/v1/nodes/:id', { preHandler: auth }, async (request) => {
    const { id: nodeId } = z.object({ id }).parse(request.params)
    const body = z.object({ meta: metaField.optional(), parentId: id.optional(), nodeKey: nodeKeyField.optional() }).strict()
      .refine((b) => (b.parentId === undefined) === (b.nodeKey === undefined), 'parentId and nodeKey go together')
      .refine((b) => b.meta || b.parentId, 'nothing to change')
      .parse(request.body)
    const userId = me(request)
    return tx(deps.db, async (q) => {
      const c = await chain(q, userId, nodeId)
      if (!c.length) throw notFound()
      if (c[0].parent_id === null) throw new HttpError(400, 'root', "Your top folder can't be renamed or moved.")
      if (body.parentId) {
        const target = await liveFolder(q, userId, body.parentId)
        if (target.some((n) => n.id === nodeId)) throw new HttpError(400, 'into_itself', "A folder can't go inside itself.")
        await q.query(
          `UPDATE nodes SET parent_id = $2, node_key = $3, trashed_at = NULL, seq = nextval('node_seq'), updated_at = now() WHERE id = $1`,
          [nodeId, body.parentId, body.nodeKey])
      }
      if (body.meta) await q.query(`UPDATE nodes SET meta = $2, seq = nextval('node_seq'), updated_at = now() WHERE id = $1`, [nodeId, body.meta])
      return { node: await readNode(q, nodeId) }
    })
  })

  app.post('/v1/nodes/:id/trash', { preHandler: auth }, async (request) => {
    const { id: nodeId } = z.object({ id }).parse(request.params)
    return tx(deps.db, async (q) => {
      const c = await chain(q, me(request), nodeId)
      if (!c.length) throw notFound()
      if (c[0].parent_id === null) throw new HttpError(400, 'root', "Your top folder can't go to Trash.")
      if (c.some((n) => n.trashed_at)) throw new HttpError(409, 'in_trash', "It's already in Trash.")
      await q.query(`UPDATE nodes SET trashed_at = now(), seq = nextval('node_seq'), updated_at = now() WHERE id = $1`, [nodeId])
      return { node: await readNode(q, nodeId) }
    })
  })

  app.post('/v1/nodes/:id/restore', { preHandler: auth }, async (request) => {
    const { id: nodeId } = z.object({ id }).parse(request.params)
    return tx(deps.db, async (q) => {
      const c = await chain(q, me(request), nodeId)
      if (!c.length) throw notFound()
      if (!c[0].trashed_at) throw new HttpError(409, 'not_in_trash', "It isn't in Trash.")
      if (c.slice(1).some((n) => n.trashed_at)) {
        throw new HttpError(409, 'parent_in_trash', 'The folder it was in is in Trash too. Restore that folder, or move this somewhere else.')
      }
      await q.query(`UPDATE nodes SET trashed_at = NULL, seq = nextval('node_seq'), updated_at = now() WHERE id = $1`, [nodeId])
      return { node: await readNode(q, nodeId) }
    })
  })

  // What you put in Trash (not the things inside trashed folders), newest first.
  app.get('/v1/trash', { preHandler: auth }, async (request) => {
    const { rows } = await deps.db.query(
      `SELECT ${NODE_COLUMNS} FROM ${NODE_FROM} WHERE n.user_id = $1 AND n.trashed_at IS NOT NULL AND n.purged_at IS NULL ORDER BY n.trashed_at DESC`,
      [me(request)])
    return { nodes: rows.map(nodeOut), keepDays: deps.config.TRASH_DAYS }
  })

  // Delete forever: only from Trash.
  app.delete('/v1/nodes/:id', { preHandler: auth }, async (request) => {
    const { id: nodeId } = z.object({ id }).parse(request.params)
    const userId = me(request)
    const removed = await tx(deps.db, async (q) => {
      const c = await chain(q, userId, nodeId)
      if (!c.length) throw notFound()
      if (!c.some((n) => n.trashed_at)) throw new HttpError(409, 'not_in_trash', 'Move it to Trash first.')
      await lockAccount(q, userId)
      return purge(q, userId, [nodeId])
    })
    await drainGarbage(deps)
    return { removed, usage: await measure(deps.db, deps.config, userId) }
  })

  app.delete('/v1/trash', { preHandler: auth }, async (request) => {
    const userId = me(request)
    const removed = await tx(deps.db, async (q) => {
      await lockAccount(q, userId)
      const { rows } = await q.query('SELECT id FROM nodes WHERE user_id = $1 AND trashed_at IS NOT NULL AND purged_at IS NULL', [userId])
      return purge(q, userId, rows.map((r) => r.id))
    })
    await drainGarbage(deps)
    return { removed, usage: await measure(deps.db, deps.config, userId) }
  })

  // Everything that changed since a point, for devices that keep the whole tree (search runs over it on the device).
  // Purged nodes come back as tombstones; nodes inside a trashed folder keep their own state, so devices work out
  // "in Trash" from the folders above.
  app.get('/v1/changes', { preHandler: auth }, async (request) => {
    const { since, limit } = z.object({ since: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(1000).default(500) })
      .parse(request.query)
    const { rows } = await deps.db.query(
      `SELECT ${NODE_COLUMNS} FROM ${NODE_FROM} WHERE n.user_id = $1 AND n.seq > $2 ORDER BY n.seq LIMIT $3`, [me(request), since, limit + 1])
    const more = rows.length > limit
    const nodes = rows.slice(0, limit).map(nodeOut)
    return { nodes, cursor: nodes.length ? nodes[nodes.length - 1].seq : since, more }
  })

  app.get('/v1/usage', { preHandler: auth }, async (request) => measure(deps.db, deps.config, me(request)))
}

export async function insertNode(q: Q, n: { id: string; userId: string; parentId: string | null; kind: 'folder' | 'file'; nodeKey: unknown; meta: unknown; currentRevision?: string }) {
  const { rowCount } = await q.query('SELECT 1 FROM nodes WHERE id = $1', [n.id])
  if (rowCount) throw new HttpError(409, 'id_taken', 'That id is already used. Make a new one.')
  await q.query(
    'INSERT INTO nodes (id, user_id, parent_id, kind, node_key, meta, current_revision) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [n.id, n.userId, n.parentId, n.kind, n.nodeKey, n.meta, n.currentRevision ?? null],
  )
}
