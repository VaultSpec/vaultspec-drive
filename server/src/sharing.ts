import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Deps } from './app.ts'
import { signedIn } from './auth.ts'
import { HttpError } from './errors.ts'
import { drainGarbage, dropRevisions } from './purge.ts'
import { chunkPrefix } from './storage.ts'
import { lockAccount } from './usage.ts'
import { NODE_COLUMNS, NODE_FROM, type Q, chain, envelope, id, metaField, need, nodeKeyField, nodeOut, notFound, readNode, tx } from './util.ts'

const b64url = z.string().regex(/^[A-Za-z0-9_-]*$/)
/** A node key wrapped to someone's address key with X-Wing: {v, keyId, kem, n, c} (spec: Sharing). */
const wrappedField = z.object({ v: z.literal(1), keyId: z.string().min(1).max(64), kem: b64url.min(1000).max(2000), n: b64url.length(16), c: b64url.min(22).max(128) }).strict()
const address = z.string().trim().toLowerCase().pipe(z.email().max(254))
const role = z.enum(['view', 'edit'])
const ownerRecordField = envelope(256)           // the link's secret and key: 64 bytes and a tag
const saltField = b64url.length(22)              // 16 bytes
const GRANT_MINUTES = 60
const hashAt = (all: Buffer, i: number) => all.subarray(i * 32, i * 32 + 32).toString('base64url')
const sha = (b: Buffer) => createHash('sha256').update(b).digest()

/** A node and everything below it that isn't deleted for good (Trash included), locked against changes. */
async function subtree(q: Q, nodeId: string) {
  const { rows } = await q.query(
    `WITH RECURSIVE down AS (
       SELECT id, kind FROM nodes WHERE id = $1 AND purged_at IS NULL
       UNION
       SELECT n.id, n.kind FROM nodes n JOIN down ON n.parent_id = down.id WHERE n.purged_at IS NULL
     ) SELECT id, kind FROM down`, [nodeId])
  if (rows.length) await q.query('SELECT 1 FROM nodes WHERE id = ANY($1::uuid[]) FOR UPDATE', [rows.map((r) => r.id)])
  return rows as { id: string; kind: 'folder' | 'file' }[]
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x))

const shareOut = (s: Record<string, any>) => ({
  id: s.id, nodeId: s.node_id, address: s.address, from: s.from_address, role: s.role, wrapped: s.wrapped, createdAt: s.created_at,
})
const linkOut = (l: Record<string, any>) => ({
  id: l.id, nodeId: l.node_id, ownerRecord: l.owner_record, password: Boolean(l.salt), expiresAt: l.expires_at,
  maxDownloads: l.max_downloads, downloads: l.downloads, createdAt: l.created_at,
})

export function sharingRoutes(app: FastifyInstance, deps: Deps) {
  const auth = signedIn(deps.cloud)

  /** Something of yours that can be shared: not your top folder, not in Trash. */
  async function shareable(q: Q, userId: string, nodeId: string) {
    const c = await chain(q, userId, nodeId)
    if (!c.length) throw notFound()
    if (c[0].parent_id === null) throw new HttpError(400, 'root', 'Share a folder inside My files instead.')
    if (c.some((n) => n.trashed_at)) throw new HttpError(409, 'in_trash', "It's in Trash.")
    const { rows: [n] } = await q.query('SELECT key_epoch, rekey_needed FROM nodes WHERE id = $1 FOR SHARE', [nodeId])
    return n as { key_epoch: number; rekey_needed: boolean }
  }
  /** New wraps are made with the node's current key: refuse ones made with a key that has just been replaced. */
  const fresh = (n: { key_epoch: number }, epoch: number) => {
    if (n.key_epoch !== epoch) throw new HttpError(409, 'keys_changed', 'Its keys were just changed. Try again.')
  }

  // ─── Sharing with people ──────────────────────────────────────────────

  app.post('/v1/shares', { preHandler: auth }, async (request, reply) => {
    const body = z.object({ id, nodeId: id, keyEpoch: z.number().int().min(0), address, from: address, role, wrapped: wrappedField }).strict().parse(request.body)
    const account = request.account!
    const mine = account.addresses.filter((a) => a.active).map((a) => a.address.toLowerCase())
    if (!mine.includes(body.from)) throw new HttpError(403, 'not_your_address', "That address isn't one of yours.")
    if (account.addresses.some((a) => a.address.toLowerCase() === body.address)) throw new HttpError(400, 'yourself', "That's one of your own addresses.")
    const share = await tx(deps.db, async (q) => {
      fresh(await shareable(q, account.id, body.nodeId), body.keyEpoch)
      const { rowCount } = await q.query('SELECT 1 FROM shares WHERE id = $1 OR (node_id = $2 AND address = $3)', [body.id, body.nodeId, body.address])
      if (rowCount) throw new HttpError(409, 'already_shared', 'It’s already shared with that address.')
      const { rows } = await q.query(
        `INSERT INTO shares (id, node_id, owner_id, address, from_address, role, wrapped) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [body.id, body.nodeId, account.id, body.address, body.from, body.role, body.wrapped])
      return shareOut(rows[0])
    })
    return reply.code(201).send({ share })
  })

  // Everything you've shared, with people and by link.
  app.get('/v1/sharing', { preHandler: auth }, async (request) => {
    const userId = request.account!.id
    const shares = await deps.db.query('SELECT * FROM shares WHERE owner_id = $1 ORDER BY created_at', [userId])
    const links = await deps.db.query('SELECT * FROM links WHERE owner_id = $1 ORDER BY created_at', [userId])
    return { shares: shares.rows.map(shareOut), links: links.rows.map(linkOut) }
  })

  // Shared with you: the share (its wrapped key opens the node) and the node, unless the owner put it in Trash.
  app.get('/v1/shared', { preHandler: auth }, async (request) => {
    const account = request.account!
    const mine = account.addresses.filter((a) => a.active).map((a) => a.address.toLowerCase())
    const { rows } = await deps.db.query('SELECT * FROM shares WHERE address = ANY($1::text[]) ORDER BY created_at DESC', [mine])
    const out = []
    for (const s of rows) {
      if (!(await need(deps.db, account, s.node_id, 'view').catch(() => null))) continue
      out.push({ share: shareOut(s), node: await readNode(deps.db, s.node_id) })
    }
    return { shared: out }
  })

  app.patch('/v1/shares/:id', { preHandler: auth }, async (request) => {
    const { id: shareId } = z.object({ id }).parse(request.params)
    const body = z.object({ role }).strict().parse(request.body)
    const { rows } = await deps.db.query('UPDATE shares SET role = $3 WHERE id = $1 AND owner_id = $2 RETURNING *', [shareId, request.account!.id, body.role])
    if (!rows.length) throw new HttpError(404, 'not_found', "That share doesn't exist.")
    return { share: shareOut(rows[0]) }
  })

  // The owner removes someone (then their device gives the shared items new keys), or someone leaves a share.
  app.delete('/v1/shares/:id', { preHandler: auth }, async (request) => {
    const { id: shareId } = z.object({ id }).parse(request.params)
    const account = request.account!
    const mine = account.addresses.map((a) => a.address.toLowerCase())
    return tx(deps.db, async (q) => {
      const { rows: [s] } = await q.query('SELECT * FROM shares WHERE id = $1 FOR UPDATE', [shareId])
      if (!s || (s.owner_id !== account.id && !mine.includes(s.address))) throw new HttpError(404, 'not_found', "That share doesn't exist.")
      await q.query('DELETE FROM shares WHERE id = $1', [shareId])
      if (s.owner_id !== account.id) return { left: true, rekeyNeeded: false }
      await q.query(`UPDATE nodes SET rekey_needed = true, seq = nextval('node_seq'), updated_at = now() WHERE id = $1`, [s.node_id])
      return { left: false, rekeyNeeded: true, nodeId: s.node_id }
    })
  })

  // New keys for a node and everything below it (after removing someone). All of it changes in one step: the device
  // sends every node in the subtree, re-wraps every share and link in it, and seals each file's old key with its new one.
  app.post('/v1/nodes/:id/rekey', { preHandler: auth }, async (request) => {
    const { id: nodeId } = z.object({ id }).parse(request.params)
    const body = z.object({
      nodes: z.array(z.object({ id, keyEpoch: z.number().int().min(0), nodeKey: nodeKeyField, meta: metaField, priorKey: nodeKeyField.optional() }).strict()).min(1).max(100_000),
      shares: z.array(z.object({ id, wrapped: wrappedField }).strict()).max(10_000),
      links: z.array(z.object({ id, nodeKey: nodeKeyField }).strict()).max(10_000),
    }).strict().parse(request.body)
    const userId = request.account!.id
    const out = await tx(deps.db, async (q) => {
      const c = await chain(q, userId, nodeId)
      if (!c.length) throw notFound()
      if (c[0].parent_id === null) throw new HttpError(400, 'root', 'Your top folder keeps its key.')
      await lockAccount(q, userId)
      const tree = await subtree(q, nodeId)
      const ids = tree.map((n) => n.id)
      const kinds = new Map(tree.map((n) => [n.id, n.kind]))
      const changed = new HttpError(409, 'tree_changed', 'Something inside changed while new keys were being made. Try again.')
      if (!sameSet(body.nodes.map((n) => n.id), ids)) throw changed
      const { rows: epochs } = await q.query('SELECT id, key_epoch FROM nodes WHERE id = ANY($1::uuid[])', [ids])
      const epochOf = new Map(epochs.map((r) => [r.id as string, r.key_epoch as number]))
      for (const n of body.nodes) {
        if (epochOf.get(n.id) !== n.keyEpoch) throw changed
        if (kinds.get(n.id) === 'file' && !n.priorKey) throw new HttpError(400, 'prior_key', 'A file needs its old key, sealed with the new one.')
      }
      const { rows: shares } = await q.query('SELECT id FROM shares WHERE node_id = ANY($1::uuid[])', [ids])
      const { rows: links } = await q.query('SELECT id FROM links WHERE node_id = ANY($1::uuid[])', [ids])
      if (!sameSet(body.shares.map((s) => s.id), shares.map((s) => s.id)) || !sameSet(body.links.map((l) => l.id), links.map((l) => l.id))) throw changed

      for (const n of body.nodes) {
        if (n.priorKey) await q.query('INSERT INTO prior_keys (node_id, epoch, sealed) VALUES ($1, $2, $3)', [n.id, n.keyEpoch, n.priorKey])
        await q.query(
          `UPDATE nodes SET node_key = $2, meta = $3, key_epoch = key_epoch + 1, rekey_needed = false, seq = nextval('node_seq'), updated_at = now() WHERE id = $1`,
          [n.id, n.nodeKey, n.meta])
      }
      for (const s of body.shares) await q.query('UPDATE shares SET wrapped = $2 WHERE id = $1', [s.id, s.wrapped])
      for (const l of body.links) await q.query('UPDATE links SET node_key = $2 WHERE id = $1', [l.id, l.nodeKey])
      // Uploads in progress inside were encrypted with the old keys
      const { rows: uploads } = await q.query(
        `SELECT id, file_id FROM revisions WHERE state = 'uploading' AND (file_id = ANY($1::uuid[]) OR (new_file->>'parentId')::uuid = ANY($1::uuid[]))`, [ids])
      await dropRevisions(q, userId, uploads)
      return { nodes: ids.length, cancelledUploads: uploads.length, node: await readNode(q, nodeId) }
    })
    await drainGarbage(deps)
    return out
  })

  // ─── Public links ─────────────────────────────────────────────────────

  app.post('/v1/links', { preHandler: auth }, async (request, reply) => {
    const body = z.object({
      id, nodeId: id, keyEpoch: z.number().int().min(0), nodeKey: nodeKeyField, ownerRecord: ownerRecordField,
      salt: saltField.optional(), expiresAt: z.iso.datetime().optional(), maxDownloads: z.number().int().min(1).max(1_000_000).optional(),
    }).strict().parse(request.body)
    const userId = request.account!.id
    if (body.expiresAt && new Date(body.expiresAt) <= new Date()) throw new HttpError(400, 'expired', 'That date has already passed.')
    const link = await tx(deps.db, async (q) => {
      fresh(await shareable(q, userId, body.nodeId), body.keyEpoch)
      const { rowCount } = await q.query('SELECT 1 FROM links WHERE id = $1', [body.id])
      if (rowCount) throw new HttpError(409, 'id_taken', 'That id is already used. Make a new one.')
      const { rows } = await q.query(
        `INSERT INTO links (id, node_id, owner_id, node_key, owner_record, salt, expires_at, max_downloads) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [body.id, body.nodeId, userId, body.nodeKey, body.ownerRecord, body.salt ? Buffer.from(body.salt, 'base64url') : null, body.expiresAt ?? null, body.maxDownloads ?? null])
      return linkOut(rows[0])
    })
    return reply.code(201).send({ link })
  })

  app.patch('/v1/links/:id', { preHandler: auth }, async (request) => {
    const { id: linkId } = z.object({ id }).parse(request.params)
    const body = z.object({ expiresAt: z.iso.datetime().nullable().optional(), maxDownloads: z.number().int().min(1).max(1_000_000).nullable().optional() }).strict().parse(request.body)
    const sets: string[] = [], args: unknown[] = [linkId, request.account!.id]
    if (body.expiresAt !== undefined) { args.push(body.expiresAt); sets.push(`expires_at = $${args.length}`) }
    if (body.maxDownloads !== undefined) { args.push(body.maxDownloads); sets.push(`max_downloads = $${args.length}`) }
    if (!sets.length) throw new HttpError(400, 'nothing', 'Nothing to change.')
    const { rows } = await deps.db.query(`UPDATE links SET ${sets.join(', ')} WHERE id = $1 AND owner_id = $2 RETURNING *`, args)
    if (!rows.length) throw new HttpError(404, 'not_found', "That link doesn't exist.")
    return { link: linkOut(rows[0]) }
  })

  app.delete('/v1/links/:id', { preHandler: auth }, async (request) => {
    const { id: linkId } = z.object({ id }).parse(request.params)
    const { rowCount } = await deps.db.query('DELETE FROM links WHERE id = $1 AND owner_id = $2', [linkId, request.account!.id])
    if (!rowCount) throw new HttpError(404, 'not_found', "That link doesn't exist.")
    return { deleted: true }
  })

  // ─── Opening a link (no account) ──────────────────────────────────────

  const gone = () => new HttpError(404, 'no_link', "This link doesn't work. It may have been turned off.")
  /** The link, if it still opens: not turned off, its item not deleted or in Trash, not expired, downloads left. */
  async function live(q: Q, linkId: string) {
    const { rows: [l] } = await q.query('SELECT * FROM links WHERE id = $1', [linkId])
    if (!l) throw gone()
    const c = await chain(q, l.owner_id, l.node_id)
    if (!c.length || c.some((n) => n.trashed_at)) throw gone()
    if (l.expires_at && new Date(l.expires_at) <= new Date()) throw new HttpError(410, 'link_expired', 'This link has expired.')
    if (l.max_downloads !== null && l.downloads >= l.max_downloads) throw new HttpError(410, 'link_used_up', 'This link has been used as many times as it allows.')
    return l
  }
  /** A node inside what the link shares (or the shared node itself), not in Trash. */
  async function inside(q: Q, l: Record<string, any>, nodeId: string) {
    const c = await chain(q, l.owner_id, nodeId)
    const at = c.findIndex((n) => n.id === l.node_id)
    if (at < 0 || c.slice(0, at + 1).some((n) => n.trashed_at)) throw notFound()
    return c
  }
  const publicNode = (r: Record<string, any>, l: Record<string, any>) => {
    const n = nodeOut(r)
    // The shared node's own key comes sealed with the link key; the parent-sealed one is no use to visitors
    return { ...n, nodeKey: n.id === l.node_id ? null : n.nodeKey, rekeyNeeded: undefined }
  }
  async function priorKeys(q: Q, nodeId: string) {
    const { rows } = await q.query('SELECT epoch, sealed FROM prior_keys WHERE node_id = $1 ORDER BY epoch', [nodeId])
    return rows.map((r) => ({ epoch: r.epoch, sealed: r.sealed }))
  }

  app.get('/v1/public/links/:id', async (request) => {
    const { id: linkId } = z.object({ id }).parse(request.params)
    const l = await live(deps.db, linkId)
    const { rows } = await deps.db.query(`SELECT ${NODE_COLUMNS} FROM ${NODE_FROM} WHERE n.id = $1`, [l.node_id])
    return {
      link: {
        id: l.id, salt: l.salt ? Buffer.from(l.salt).toString('base64url') : null, expiresAt: l.expires_at,
        downloadsLeft: l.max_downloads === null ? null : l.max_downloads - l.downloads,
      },
      node: publicNode(rows[0], l), nodeKey: l.node_key,
    }
  })

  app.get('/v1/public/links/:id/folders/:folderId/children', async (request) => {
    const { id: linkId, folderId } = z.object({ id, folderId: id }).parse(request.params)
    const l = await live(deps.db, linkId)
    const c = await inside(deps.db, l, folderId)
    if (c[0].kind !== 'folder') throw notFound()
    const { rows } = await deps.db.query(
      `SELECT ${NODE_COLUMNS} FROM ${NODE_FROM} WHERE n.parent_id = $1 AND n.purged_at IS NULL AND n.trashed_at IS NULL ORDER BY n.created_at`, [folderId])
    return { nodes: rows.map((r) => publicNode(r, l)) }
  })

  // Opening a file counts as one download; the grant that comes back lets the visitor fetch its chunks for a while.
  app.post('/v1/public/links/:id/files/:fileId/open', async (request) => {
    const { id: linkId, fileId } = z.object({ id, fileId: id }).parse(request.params)
    return tx(deps.db, async (q) => {
      await q.query('SELECT 1 FROM links WHERE id = $1 FOR UPDATE', [linkId])
      const l = await live(q, linkId)
      const c = await inside(q, l, fileId)
      if (c[0].kind !== 'file') throw notFound()
      const { rows: [r] } = await q.query(
        `SELECT r.* FROM nodes n JOIN revisions r ON r.id = n.current_revision WHERE n.id = $1`, [fileId])
      if (!r) throw notFound()
      await q.query('UPDATE links SET downloads = downloads + 1 WHERE id = $1', [linkId])
      const token = randomBytes(32)
      await q.query(`INSERT INTO link_grants (token, link_id, revision_id, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
        [sha(token), linkId, r.id, GRANT_MINUTES])
      await q.query('DELETE FROM link_grants WHERE expires_at < now()')
      return {
        revision: { id: r.id, fileId, size: Number(r.size), chunkCount: r.chunk_count, author: r.author, keyEpoch: r.key_epoch, manifest: r.manifest, signature: r.signature },
        priorKeys: await priorKeys(q, fileId), grant: token.toString('base64url'),
        downloadsLeft: l.max_downloads === null ? null : l.max_downloads - l.downloads - 1,
      }
    })
  })

  app.post('/v1/public/links/:id/urls', async (request) => {
    const { id: linkId } = z.object({ id }).parse(request.params)
    const body = z.object({ grant: b64url.length(43), indices: z.array(z.number().int().min(0)).min(1).max(100) }).strict().parse(request.body)
    const { rows: [g] } = await deps.db.query(
      `SELECT g.revision_id, r.user_id, r.file_id, r.chunk_count, r.chunk_hashes FROM link_grants g JOIN revisions r ON r.id = g.revision_id
       WHERE g.token = $1 AND g.link_id = $2 AND g.expires_at > now() AND r.state = 'committed'`, [sha(Buffer.from(body.grant, 'base64url')), linkId])
    if (!g) throw new HttpError(403, 'no_grant', 'Open the file again.')
    if (body.indices.some((i) => i >= g.chunk_count)) throw new HttpError(400, 'bad_index', 'That chunk is past the end of the file.')
    const prefix = chunkPrefix(g.user_id, g.file_id, g.revision_id)
    return { urls: await Promise.all(body.indices.map(async (i) => ({ index: i, url: await deps.storage.downloadUrl(prefix, i, hashAt(g.chunk_hashes, i)) }))) }
  })

  // Thumbnails for a folder link's grid. Not counted as downloads.
  app.get('/v1/public/links/:id/files/:fileId/thumbnail', async (request) => {
    const { id: linkId, fileId } = z.object({ id, fileId: id }).parse(request.params)
    const l = await live(deps.db, linkId)
    await inside(deps.db, l, fileId)
    const { rows: [r] } = await deps.db.query(`SELECT r.id, r.thumbnail, r.key_epoch FROM nodes n JOIN revisions r ON r.id = n.current_revision WHERE n.id = $1`, [fileId])
    if (!r?.thumbnail) throw new HttpError(404, 'no_thumbnail', 'That file has no thumbnail.')
    return { revisionId: r.id, keyEpoch: r.key_epoch, thumbnail: r.thumbnail, priorKeys: await priorKeys(deps.db, fileId) }
  })
}
