import type { Config } from './config.ts'
import type { Q } from './util.ts'

export interface Usage {
  /** Encrypted bytes of committed files (every version, Trash included) and sealed metadata */
  drive: number
  /** Space held for uploads in progress */
  reserved: number
  mail: number
  used: number
  limit: number
}

/** Takes this account's storage lock until the transaction ends, so two uploads can't both fit in the same space. */
export async function lockAccount(q: Q, userId: string) {
  await q.query('INSERT INTO storage_accounts (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId])
  await q.query('SELECT 1 FROM storage_accounts WHERE user_id = $1 FOR UPDATE', [userId])
}

/** The one storage number: Drive and Mail together, against the account's plan. */
export async function measure(q: Q, config: Config, userId: string): Promise<Usage> {
  const { rows } = await q.query(
    `SELECT
       (SELECT COALESCE(SUM(stored), 0) FROM revisions WHERE user_id = $1 AND state = 'committed') AS files,
       (SELECT COALESCE(SUM(octet_length(meta::text) + octet_length(node_key::text)), 0) FROM nodes WHERE user_id = $1 AND purged_at IS NULL) AS meta,
       (SELECT COALESCE(SUM(size + COALESCE(octet_length(new_file::text), 0)), 0) FROM revisions WHERE user_id = $1 AND state = 'uploading') AS reserved,
       a.mail_bytes, a.limit_bytes
     FROM (SELECT 1) one LEFT JOIN storage_accounts a ON a.user_id = $1`,
    [userId],
  )
  const r = rows[0]
  const drive = Number(r.files) + Number(r.meta)
  const reserved = Number(r.reserved)
  const mail = Number(r.mail_bytes ?? 0)
  return { drive, reserved, mail, used: drive + reserved + mail, limit: r.limit_bytes === null || r.limit_bytes === undefined ? config.FREE_BYTES : Number(r.limit_bytes) }
}
