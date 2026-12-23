import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Deps } from './app.ts'
import { signedIn } from './auth.ts'
import { HttpError } from './errors.ts'
import { drainGarbage, dropRevisions } from './purge.ts'
import { chunkPrefix } from './storage.ts'
import { lockAccount, measure } from './usage.ts'
import { chunkSizes, envelope, epochField, fresh, id, metaField, need, nodeKeyField, notFound, readNode, signatureField, tx, type Q, type Role } from './util.ts'
import { insertNode, openFolder } from './tree.ts'

const manifestField = envelope(8_000_000)    // ~25,000 chunks' hashes and sizes, comfortably
const thumbnailField = envelope(700_000)     // a small preview image
const indices = z.array(z.number().int().min(0)).min(1).max(100)
const hash = z.string().regex(/^[A-Za-z0-9_-]{43}$/)   // SHA-256 of an encrypted chunk, base64url
const hashBytes = (h: string) => Buffer.from(h, 'base64url')
const hashAt = (all: Buffer, i: number) => all.subarray(i * 32, i * 32 + 32).toString('base64url')

export function fileRoutes(app: FastifyInstance, deps: Deps) {
  const auth = signedIn(deps.cloud)
  const me = (request: { account?: { id: string } }) => request.account!.id

  /** An upload this account started (into their own drive, or into one shared with them). */
  async function upload(q: Q, userId: string, revisionId: string) {
    const { rows } = await q.query(`SELECT * FROM revisions WHERE id = $1 AND uploader = $2 AND state = 'uploading'`, [revisionId, userId])
    if (!rows.length) throw new HttpError(404, 'no_upload', "That upload doesn't exist or has expired. Start it again.")
    return rows[0]
  }

  /** The copies S3 really holds at the right size. A chunk with none still has to be sent. */
  async function stored(r: Record<string, any>) {
    const want = chunkSizes(Number(r.size), r.chunk_count)!
    const all = await deps.storage.list(chunkPrefix(r.user_id, r.file_id, r.id))
    const good = all.filter((c) => c.index < r.chunk_count && c.size === want(c.index))
    const have = new Set(good.map((c) => c.index))
    const missing: number[] = []
    for (let i = 0; i < r.chunk_count; i++) if (!have.has(i)) missing.push(i)
    return { all, good, missing }
  }

  // Start an upload: a new file (with its sealed key and metadata) or a new version of one. The space is checked and
  // held now, before any bytes move. The file shows up only when the upload is committed.
  app.post('/v1/uploads', { preHandler: auth }, async (request, reply) => {
    const body = z.object({
      revisionId: id, fileId: id,
      size: z.number().int().min(29), chunkCount: z.number().int().min(1),
      newFile: z.object({ parentId: id, parentEpoch: epochField, nodeKey: nodeKeyField, meta: metaField }).strict().optional(),
      /** A new version: which of the file's keys it's encrypted with */
      keyEpoch: epochField.optional(),
    }).strict().refine((b) => (b.newFile === undefined) !== (b.keyEpoch === undefined), 'a new file has newFile; a new version has keyEpoch').parse(request.body)
    if (!chunkSizes(body.size, body.chunkCount)) throw new HttpError(400, 'bad_layout', "Those sizes don't match 4 MiB chunks.")
    const plainSize = body.size - body.chunkCount * 29
    if (plainSize > deps.config.MAX_FILE_BYTES) throw new HttpError(413, 'file_too_big', 'That file is bigger than Drive allows.')
    const account = request.account!

    const started = await tx(deps.db, async (q) => {
      const { rowCount: taken } = await q.query('SELECT 1 FROM revisions WHERE id = $1', [body.revisionId])
      if (taken) throw new HttpError(409, 'id_taken', 'That id is already used. Make a new one.')
      // It goes into the owner's drive and counts towards the owner's storage
      let ownerId: string
      if (body.newFile) {
        ownerId = (await openFolder(q, account, body.newFile.parentId)).ownerId
        await fresh(q, body.newFile.parentId, body.newFile.parentEpoch)
        const { rowCount: exists } = await q.query('SELECT 1 FROM nodes WHERE id = $1', [body.fileId])
        const { rowCount: pending } = await q.query(`SELECT 1 FROM revisions WHERE file_id = $1 AND state = 'uploading' AND new_file IS NOT NULL`, [body.fileId])
        if (exists || pending) throw new HttpError(409, 'id_taken', 'That id is already used. Make a new one.')
      } else {
        const a = await need(q, account, body.fileId, 'edit')
        if (a.chain[0].kind !== 'file') throw new HttpError(400, 'not_a_file', "That's a folder, not a file.")
        if (a.chain.some((n) => n.trashed_at)) throw new HttpError(409, 'in_trash', 'That file is in Trash.')
        ownerId = a.ownerId
        await fresh(q, body.fileId, body.keyEpoch!)
      }
      await lockAccount(q, ownerId)
      const usage = await measure(q, deps.config, ownerId)
      if (plainSize > usage.maxFile) {
        throw new HttpError(413, 'file_too_big', ownerId === account.id
          ? `Files on the free plan can be up to ${Math.round(usage.maxFile / 1024 ** 3)} GB.`
          : "That file is bigger than the owner's plan allows.", { maxFile: usage.maxFile })
      }
      const needs = body.size + (body.newFile ? JSON.stringify(body.newFile).length : 0)
      if (usage.used + needs > usage.limit) {
        if (ownerId !== account.id) throw new HttpError(413, 'owner_storage_full', "The owner's storage is full.", { needs })
        throw new HttpError(413, 'storage_full', 'Not enough storage for this file.', { needs, available: Math.max(0, usage.limit - usage.used), usage })
      }
      const { rows } = await q.query(
        `INSERT INTO revisions (id, file_id, user_id, uploader, state, size, chunk_count, new_file, expires_at)
         VALUES ($1, $2, $3, $8, 'uploading', $4, $5, $6, now() + make_interval(hours => $7)) RETURNING expires_at`,
        [body.revisionId, body.fileId, ownerId, body.size, body.chunkCount, body.newFile ?? null, deps.config.UPLOAD_HOURS, account.id])
      return { expiresAt: rows[0].expires_at }
    })
    return reply.code(201).send({ id: body.revisionId, fileId: body.fileId, size: body.size, chunkCount: body.chunkCount, expiresAt: started.expiresAt })
  })

  // Where an upload stands, read from S3 itself: resume by sending what's missing.
  app.get('/v1/uploads/:id', { preHandler: auth }, async (request) => {
    const { id: revisionId } = z.object({ id }).parse(request.params)
    const r = await upload(deps.db, me(request), revisionId)
    const { good, missing } = await stored(r)
    return {
      id: r.id, fileId: r.file_id, size: Number(r.size), chunkCount: r.chunk_count, expiresAt: r.expires_at,
      received: r.chunk_count - missing.length, missing,
      // Which copies arrived: a device resuming keeps a chunk only if the copy it means to commit is here
      stored: good.map((c) => ({ index: c.index, hash: c.hash })),
    }
  })

  // Signed URLs to send encrypted chunks straight to storage. Each accepts only that chunk (its number and the hash
  // of its bytes), at exactly its size.
  app.post('/v1/uploads/:id/urls', { preHandler: auth }, async (request) => {
    const { id: revisionId } = z.object({ id }).parse(request.params)
    const body = z.object({ chunks: z.array(z.object({ index: z.number().int().min(0), hash }).strict()).min(1).max(100) }).strict().parse(request.body)
    const r = await upload(deps.db, me(request), revisionId)
    const size = chunkSizes(Number(r.size), r.chunk_count)!
    if (body.chunks.some((c) => c.index >= r.chunk_count)) throw new HttpError(400, 'bad_index', 'That chunk is past the end of the file.')
    const prefix = chunkPrefix(r.user_id, r.file_id, r.id)
    return { urls: await Promise.all(body.chunks.map(async (c) => ({ index: c.index, hash: c.hash, size: size(c.index), url: await deps.storage.uploadUrl(prefix, c.index, c.hash, size(c.index)) }))) }
  })

  // Every chunk is in: save the sealed manifest and signature, and the file (or its new version) appears.
  app.post('/v1/uploads/:id/commit', { preHandler: auth }, async (request) => {
    const { id: revisionId } = z.object({ id }).parse(request.params)
    const body = z.object({
      manifest: manifestField, signature: signatureField, author: z.string().max(254), thumbnail: thumbnailField.optional(),
      /** A new version of a file: its metadata again (the new size), sealed with the file's key */
      meta: metaField.optional(),
      /** The copy of each chunk this version is made of: the same hashes as in the sealed manifest. */
      chunks: z.array(hash).min(1).max(1_000_000),
    }).strict().parse(request.body)
    const account = request.account!
    const author = body.author.trim().toLowerCase()
    if (!account.addresses.some((a) => a.active && a.address === author)) throw new HttpError(403, 'not_your_address', "That address isn't one of yours.")

    const first = await upload(deps.db, account.id, revisionId)
    if (body.chunks.length !== first.chunk_count) throw new HttpError(400, 'bad_layout', `This upload has ${first.chunk_count} chunks.`)
    const { all, good } = await stored(first)
    const have = new Set(good.map((c) => `${c.index}.${c.hash}`))
    const todo = body.chunks.flatMap((h, i) => (have.has(`${i}.${h}`) ? [] : [i]))
    if (todo.length) throw new HttpError(409, 'upload_incomplete', `${todo.length} of ${first.chunk_count} chunks haven't arrived yet.`, { missing: todo.slice(0, 1000) })
    const chosen = new Set(body.chunks.map((h, i) => `${i}.${h}`))
    const strays = all.filter((c) => !chosen.has(`${c.index}.${c.hash}`)).map((c) => c.key)

    const node = await tx(deps.db, async (q) => {
      await lockAccount(q, first.user_id)
      const { rows } = await q.query(`SELECT * FROM revisions WHERE id = $1 AND state = 'uploading' FOR UPDATE`, [revisionId])
      if (!rows.length) throw new HttpError(404, 'no_upload', "That upload doesn't exist or has expired. Start it again.")
      const r = rows[0]
      // The version was written with the file's current key (new keys after removing someone cancel uploads inside)
      let epoch = 0
      if (!r.new_file) {
        const a = await need(q, account, r.file_id, 'edit')
        if (a.chain.some((n) => n.trashed_at)) throw new HttpError(409, 'in_trash', 'That file is in Trash.')
        epoch = (await q.query('SELECT key_epoch FROM nodes WHERE id = $1', [r.file_id])).rows[0].key_epoch
      }
      // Counted as stored: the chunks, the sealed manifest and the thumbnail
      await q.query(
        `UPDATE revisions SET state = 'committed', manifest = $2, signature = $3, author = $4, thumbnail = $5, chunk_hashes = $6,
           stored = size + octet_length($2::jsonb::text) + COALESCE(octet_length($5::jsonb::text), 0),
           new_file = NULL, expires_at = NULL, committed_at = now(), key_epoch = $7 WHERE id = $1`,
        [revisionId, body.manifest, body.signature, author, body.thumbnail ?? null, Buffer.concat(body.chunks.map(hashBytes)), epoch])
      if (r.new_file) {
        const parent = await openFolder(q, account, r.new_file.parentId)
        if (parent.ownerId !== r.user_id) throw notFound()
        await insertNode(q, { id: r.file_id, userId: r.user_id, parentId: r.new_file.parentId, kind: 'file', nodeKey: r.new_file.nodeKey, meta: r.new_file.meta, currentRevision: revisionId })
      } else {
        await q.query(`UPDATE nodes SET current_revision = $2, meta = COALESCE($3, meta), seq = nextval('node_seq'), updated_at = now() WHERE id = $1`,
          [r.file_id, revisionId, body.meta ?? null])
        // Versions beyond the limit go, oldest first
        const { rows: old } = await q.query(
          `SELECT id, file_id FROM revisions WHERE file_id = $1 AND state = 'committed' AND id <> $2
           ORDER BY committed_at DESC OFFSET $3`, [r.file_id, revisionId, deps.config.MAX_REVISIONS - 1])
        await dropRevisions(q, r.user_id, old)
      }
      return readNode(q, r.file_id)
    })
    // Copies that aren't part of the version (resent chunks, late arrivals) go now
    if (strays.length) await deps.storage.deleteKeys(strays).catch(() => {})
    await drainGarbage(deps)
    return { node, usage: await measure(deps.db, deps.config, account.id) }
  })

  app.delete('/v1/uploads/:id', { preHandler: auth }, async (request) => {
    const { id: revisionId } = z.object({ id }).parse(request.params)
    const userId = me(request)
    await tx(deps.db, async (q) => {
      const r = await upload(q, userId, revisionId)
      await dropRevisions(q, r.user_id, [r])
    })
    await drainGarbage(deps)
    return { usage: await measure(deps.db, deps.config, userId) }
  })

  /** A version of a file this account can see (or change, or own, as `role` asks). */
  async function revision(q: Q, account: Parameters<typeof need>[1], revisionId: string, role: Role = 'view') {
    const { rows } = await q.query(`SELECT * FROM revisions WHERE id = $1 AND state = 'committed'`, [revisionId])
    if (!rows.length) throw new HttpError(404, 'not_found', "That version doesn't exist.")
    await need(q, account, rows[0].file_id, role, "That version doesn't exist.")
    return rows[0]
  }
  const revisionOut = (r: Record<string, any>, current?: string | null) => ({
    id: r.id, fileId: r.file_id, size: Number(r.size), chunkCount: r.chunk_count, author: r.author, keyEpoch: r.key_epoch,
    committedAt: r.committed_at, ...(current !== undefined ? { current: r.id === current } : {}),
  })

  // Everything needed to open a version: the sealed manifest and thumbnail, and who signed it.
  app.get('/v1/revisions/:id', { preHandler: auth }, async (request) => {
    const { id: revisionId } = z.object({ id }).parse(request.params)
    const r = await revision(deps.db, request.account!, revisionId)
    return { ...revisionOut(r), manifest: r.manifest, signature: r.signature, thumbnail: r.thumbnail }
  })

  // Just the sealed thumbnail, for grids (the manifest of a big file is much larger).
  app.get('/v1/revisions/:id/thumbnail', { preHandler: auth }, async (request) => {
    const { id: revisionId } = z.object({ id }).parse(request.params)
    const r = await revision(deps.db, request.account!, revisionId)
    if (!r.thumbnail) throw new HttpError(404, 'no_thumbnail', 'That version has no thumbnail.')
    return { thumbnail: r.thumbnail }
  })

  // Signed URLs to fetch chunks straight from storage.
  app.post('/v1/revisions/:id/urls', { preHandler: auth }, async (request) => {
    const { id: revisionId } = z.object({ id }).parse(request.params)
    const body = z.object({ indices }).strict().parse(request.body)
    const r = await revision(deps.db, request.account!, revisionId)
    if (body.indices.some((i) => i >= r.chunk_count)) throw new HttpError(400, 'bad_index', 'That chunk is past the end of the file.')
    const prefix = chunkPrefix(r.user_id, r.file_id, r.id)
    return { urls: await Promise.all(body.indices.map(async (i) => ({ index: i, url: await deps.storage.downloadUrl(prefix, i, hashAt(r.chunk_hashes, i)) }))) }
  })

  // A file's earlier keys, each sealed with the one after it: older versions open with the current key.
  app.get('/v1/nodes/:id/prior-keys', { preHandler: auth }, async (request) => {
    const { id: nodeId } = z.object({ id }).parse(request.params)
    await need(deps.db, request.account!, nodeId, 'view')
    const { rows: [n] } = await deps.db.query('SELECT key_epoch FROM nodes WHERE id = $1', [nodeId])
    const { rows } = await deps.db.query('SELECT epoch, sealed FROM prior_keys WHERE node_id = $1 ORDER BY epoch', [nodeId])
    return { keyEpoch: n.key_epoch, prior: rows.map((r) => ({ epoch: r.epoch, sealed: r.sealed })) }
  })

  app.get('/v1/files/:id/revisions', { preHandler: auth }, async (request) => {
    const { id: fileId } = z.object({ id }).parse(request.params)
    const a = await need(deps.db, request.account!, fileId, 'view')
    if (a.chain[0].kind !== 'file') throw notFound()
    const node = await readNode(deps.db, fileId)
    const { rows } = await deps.db.query(`SELECT * FROM revisions WHERE file_id = $1 AND state = 'committed' ORDER BY committed_at DESC`, [fileId])
    return { revisions: rows.map((r) => revisionOut(r, node.revision?.id ?? null)), keep: deps.config.MAX_REVISIONS }
  })

  // Make an older version the current one again.
  app.put('/v1/files/:id/current', { preHandler: auth }, async (request) => {
    const { id: fileId } = z.object({ id }).parse(request.params)
    const { revisionId } = z.object({ revisionId: id }).strict().parse(request.body)
    return tx(deps.db, async (q) => {
      const r = await revision(q, request.account!, revisionId, 'edit')
      if (r.file_id !== fileId) throw new HttpError(400, 'other_file', "That version belongs to another file.")
      await q.query(`UPDATE nodes SET current_revision = $2, seq = nextval('node_seq'), updated_at = now() WHERE id = $1`, [fileId, revisionId])
      return { node: await readNode(q, fileId) }
    })
  })

  app.delete('/v1/revisions/:id', { preHandler: auth }, async (request) => {
    const { id: revisionId } = z.object({ id }).parse(request.params)
    const userId = me(request)
    await tx(deps.db, async (q) => {
      await lockAccount(q, userId)
      const r = await revision(q, request.account!, revisionId, 'owner')
      const node = await readNode(q, r.file_id)
      if (node.revision?.id === revisionId) throw new HttpError(409, 'current_version', "That's the current version. Make another one current first.")
      await dropRevisions(q, userId, [r])
    })
    await drainGarbage(deps)
    return { usage: await measure(deps.db, deps.config, userId) }
  })
}
