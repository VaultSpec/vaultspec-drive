import type pg from 'pg'
import { z } from 'zod'
import type { Db } from './db.ts'
import { HttpError } from './errors.ts'

export type Q = pg.PoolClient | Db

/** The vsd v1 chunk layout: 4 MiB of content, sealed as 0x01 | nonce (12) | ciphertext | tag (16). */
export const CHUNK_SIZE = 4 * 1024 * 1024
export const BLOB_OVERHEAD = 29
export const BLOB_SIZE = CHUNK_SIZE + BLOB_OVERHEAD

/** Sizes each chunk blob must have, for a file of `size` encrypted bytes in `count` chunks; null if no such layout. */
export function chunkSizes(size: number, count: number): ((i: number) => number) | null {
  if (!Number.isSafeInteger(size) || !Number.isInteger(count) || count < 1) return null
  const last = size - (count - 1) * BLOB_SIZE
  if (last < BLOB_OVERHEAD || last > BLOB_SIZE) return null
  return (i) => (i === count - 1 ? last : BLOB_SIZE)
}

export const id = z.uuid()
const b64url = z.string().regex(/^[A-Za-z0-9_-]*$/)
/** A sealed envelope from the device. `max` bounds the ciphertext's base64url length. */
export const envelope = (max: number) => z.object({ v: z.literal(1), n: b64url.length(16), c: b64url.min(22).max(max) }).strict()
export const nodeKeyField = envelope(128)     // a 32-byte key and its tag: 64 characters
export const metaField = envelope(16_384)
export const epochField = z.number().int().min(0)
export const signatureField = z.object({ v: z.literal(1), ed25519: b64url.max(128), mldsa65: b64url.max(4800) }).strict()

export async function tx<T>(db: Db, fn: (q: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

export const notFound = () => new HttpError(404, 'not_found', "That file or folder doesn't exist.")

/** A node and the folders above it, nearest first. Empty if it doesn't exist or isn't this account's. */
export async function chain(q: Q, userId: string, nodeId: string) {
  const { rows } = await q.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, kind, user_id, trashed_at, purged_at, 0 AS depth FROM nodes WHERE id = $1
       UNION ALL
       SELECT n.id, n.parent_id, n.kind, n.user_id, n.trashed_at, n.purged_at, up.depth + 1 FROM nodes n JOIN up ON n.id = up.parent_id
     ) SELECT id, parent_id, kind, user_id, trashed_at, purged_at FROM up ORDER BY depth`,
    [nodeId],
  )
  if (!rows.length || rows[0].user_id !== userId || rows[0].purged_at) return []
  return rows as { id: string; parent_id: string | null; kind: 'folder' | 'file'; trashed_at: Date | null }[]
}

/** A folder new things can go into: this account's, not in Trash. */
export async function liveFolder(q: Q, userId: string, folderId: string) {
  const c = await chain(q, userId, folderId)
  if (!c.length) throw new HttpError(404, 'not_found', "That folder doesn't exist.")
  if (c[0].kind !== 'folder') throw new HttpError(400, 'not_a_folder', "That's a file, not a folder.")
  if (c.some((n) => n.trashed_at)) throw new HttpError(409, 'in_trash', 'That folder is in Trash.')
  return c
}

export type Role = 'owner' | 'edit' | 'view'
export interface Access {
  role: Role
  /** Whose drive it's in (whose storage it counts towards). */
  ownerId: string
  chain: { id: string; parent_id: string | null; kind: 'folder' | 'file'; trashed_at: Date | null }[]
  /** For people it's shared with: the share that lets them in, and the node it's on. */
  share?: { id: string; nodeId: string }
}
interface Account { id: string; addresses: { address: string; active: boolean }[] }

/**
 * What this account may do with a node: everything in their own drive; inside something shared with one of their
 * addresses, what the share allows, as long as nothing above it (up to the owner's top folder) is in Trash.
 */
export async function access(q: Q, account: Account, nodeId: string): Promise<Access | null> {
  const { rows } = await q.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, kind, user_id, trashed_at, purged_at, 0 AS depth FROM nodes WHERE id = $1
       UNION ALL
       SELECT n.id, n.parent_id, n.kind, n.user_id, n.trashed_at, n.purged_at, up.depth + 1 FROM nodes n JOIN up ON n.id = up.parent_id
     ) SELECT id, parent_id, kind, user_id, trashed_at, purged_at FROM up ORDER BY depth`,
    [nodeId],
  )
  if (!rows.length || rows[0].purged_at) return null
  const chain = rows as Access['chain']
  const ownerId = rows[0].user_id as string
  if (ownerId === account.id) return { role: 'owner', ownerId, chain }
  const mine = account.addresses.filter((a) => a.active).map((a) => a.address.toLowerCase())
  if (!mine.length || chain.some((n) => n.trashed_at)) return null
  const { rows: shares } = await q.query(
    `SELECT id, node_id, role FROM shares WHERE node_id = ANY($1::uuid[]) AND address = ANY($2::text[])`,
    [chain.map((n) => n.id), mine])
  if (!shares.length) return null
  const best = shares.find((s) => s.role === 'edit') ?? shares[0]
  return { role: best.role, ownerId, chain, share: { id: best.id, nodeId: best.node_id } }
}

/** Things sealed with a node's key must use its current key: refuse ones made just before it was replaced. */
export async function fresh(q: Q, nodeId: string, epoch: number) {
  const { rows } = await q.query('SELECT key_epoch FROM nodes WHERE id = $1 FOR SHARE', [nodeId])
  if (!rows.length) throw notFound()
  if (rows[0].key_epoch !== epoch) throw new HttpError(409, 'keys_changed', 'Its keys were just changed. Try again.')
}

const rank: Record<Role, number> = { view: 1, edit: 2, owner: 3 }
/** access(), or 404 if they can't see it, or 403 if they can see it but not do this. */
export async function need(q: Q, account: Account, nodeId: string, role: Role, what = "That file or folder doesn't exist.") {
  const a = await access(q, account, nodeId)
  if (!a) throw new HttpError(404, 'not_found', what)
  if (rank[a.role] < rank[role]) {
    throw new HttpError(403, role === 'owner' ? 'owner_only' : 'view_only', role === 'owner' ? 'Only the owner can do that.' : 'You can view this, not change it.')
  }
  return a
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))

export const NODE_COLUMNS = `n.id, n.parent_id, n.kind, n.node_key, n.meta, n.current_revision, n.seq, n.created_at, n.updated_at,
  n.trashed_at, n.purged_at, n.key_epoch, n.rekey_needed, r.key_epoch AS r_epoch, r.size AS r_size, r.chunk_count AS r_chunks, r.author AS r_author, r.committed_at AS r_at, r.thumbnail IS NOT NULL AS r_thumb`
export const NODE_FROM = 'nodes n LEFT JOIN revisions r ON r.id = n.current_revision'

export function nodeOut(r: Record<string, any>) {
  return {
    id: r.id as string, parentId: r.parent_id as string | null, kind: r.kind as string,
    nodeKey: r.node_key, meta: r.meta, seq: Number(r.seq), keyEpoch: r.key_epoch as number, rekeyNeeded: Boolean(r.rekey_needed),
    createdAt: r.created_at, updatedAt: r.updated_at, trashedAt: r.trashed_at, purged: Boolean(r.purged_at),
    revision: r.current_revision
      ? { id: r.current_revision as string, size: num(r.r_size), chunkCount: num(r.r_chunks), author: r.r_author, committedAt: r.r_at, thumbnail: Boolean(r.r_thumb), keyEpoch: r.r_epoch as number }
      : null,
  }
}

export async function readNode(q: Q, nodeId: string) {
  const { rows } = await q.query(`SELECT ${NODE_COLUMNS} FROM ${NODE_FROM} WHERE n.id = $1`, [nodeId])
  return nodeOut(rows[0])
}
