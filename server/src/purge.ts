import type { Deps } from './app.ts'
import { chunkPrefix, filePrefix } from './storage.ts'
import type { Q } from './util.ts'

/**
 * Deletes nodes for good, with everything inside them: their versions go, their chunks are queued for deletion from
 * S3, and the nodes stay only as tombstones (no keys, no metadata) so other devices learn they're gone.
 */
export async function purge(q: Q, userId: string, nodeIds: string[]) {
  if (!nodeIds.length) return 0
  const { rows } = await q.query(
    `WITH RECURSIVE down AS (
       SELECT id, kind FROM nodes WHERE id = ANY($1::uuid[]) AND user_id = $2 AND purged_at IS NULL
       UNION
       SELECT n.id, n.kind FROM nodes n JOIN down ON n.parent_id = down.id WHERE n.purged_at IS NULL
     ) SELECT id, kind FROM down`,
    [nodeIds, userId],
  )
  if (!rows.length) return 0
  const all = rows.map((r) => r.id as string)
  const files = rows.filter((r) => r.kind === 'file').map((r) => r.id as string)
  if (files.length) {
    await q.query('INSERT INTO garbage (prefix) SELECT unnest($1::text[])', [files.map((f) => filePrefix(userId, f))])
    await q.query('DELETE FROM revisions WHERE file_id = ANY($1::uuid[]) AND user_id = $2', [files, userId])
  }
  // Nobody can be given what's gone: its shares, links and earlier keys go with it
  await q.query('DELETE FROM shares WHERE node_id = ANY($1::uuid[])', [all])
  await q.query('DELETE FROM links WHERE node_id = ANY($1::uuid[])', [all])
  await q.query('DELETE FROM prior_keys WHERE node_id = ANY($1::uuid[])', [all])
  await q.query(
    `UPDATE nodes SET purged_at = now(), node_key = NULL, meta = NULL, current_revision = NULL, trashed_at = NULL, rekey_needed = false,
       seq = nextval('node_seq'), updated_at = now() WHERE id = ANY($1::uuid[])`,
    [all],
  )
  return all.length
}

/** Forgets revisions and queues their chunks for deletion. */
export async function dropRevisions(q: Q, userId: string, revs: { id: string; file_id: string }[]) {
  if (!revs.length) return
  await q.query('INSERT INTO garbage (prefix) SELECT unnest($1::text[])', [revs.map((r) => chunkPrefix(userId, r.file_id, r.id))])
  await q.query('DELETE FROM revisions WHERE id = ANY($1::uuid[])', [revs.map((r) => r.id)])
}

/** Deletes queued S3 objects. What fails stays queued for the next sweep. */
export async function drainGarbage(deps: Pick<Deps, 'db' | 'storage'>, max = 500) {
  const { rows } = await deps.db.query('SELECT id, prefix FROM garbage ORDER BY id LIMIT $1', [max])
  let done = 0
  for (const r of rows) {
    try {
      await deps.storage.deletePrefix(r.prefix)
      await deps.db.query('DELETE FROM garbage WHERE id = $1', [r.id])
      done++
    } catch { /* S3 unavailable: next sweep */ }
  }
  return done
}

/** The periodic clean-up: Trash past its days, uploads never finished, then the S3 deletions. */
export async function sweep(deps: Deps, now = new Date()) {
  const trashBefore = new Date(now.getTime() - deps.config.TRASH_DAYS * 86_400_000)
  const { rows: old } = await deps.db.query(
    'SELECT id, user_id FROM nodes WHERE trashed_at < $1 AND purged_at IS NULL ORDER BY trashed_at LIMIT 1000', [trashBefore])
  const byUser = new Map<string, string[]>()
  for (const r of old) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r.id])
  let purged = 0
  for (const [userId, ids] of byUser) {
    const client = await deps.db.connect()
    try {
      await client.query('BEGIN')
      purged += await purge(client, userId, ids)
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }
  const { rows: stale } = await deps.db.query(
    `SELECT id, file_id, user_id FROM revisions WHERE state = 'uploading' AND expires_at < $1 LIMIT 1000`, [now])
  for (const r of stale) await dropRevisions(deps.db, r.user_id, [r])
  const deleted = await drainGarbage(deps)
  return { purged, expiredUploads: stale.length, deleted }
}
