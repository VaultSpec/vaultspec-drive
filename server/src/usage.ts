import type { Config } from './config.ts'
import { isPlan, maxFileBytes, planBytes, type PlanId } from './plans.ts'
import type { Q } from './util.ts'

export interface Usage {
  /** Encrypted bytes of committed files (every version, Trash included) and sealed metadata */
  drive: number
  /** Space held for uploads in progress */
  reserved: number
  mail: number
  used: number
  limit: number
  plan: PlanId
  /** Paid through (the plan goes back to free after this unless it renews) */
  planUntil: string | null
  /** The largest single file the plan allows */
  maxFile: number
  /** When the pool filled; null while there's space */
  fullSince: string | null
  /** From when Mail bounces new mail, if the pool stays full */
  mailBouncesFrom: string | null
}

/** Takes this account's storage lock until the transaction ends, so two uploads can't both fit in the same space. */
export async function lockAccount(q: Q, userId: string) {
  await q.query('INSERT INTO storage_accounts (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId])
  await q.query('SELECT 1 FROM storage_accounts WHERE user_id = $1 FOR UPDATE', [userId])
}

/** The one storage number: Drive and Mail together, against the account's plan. Also notes when the pool fills. */
export async function measure(q: Q, config: Config, userId: string): Promise<Usage> {
  const { rows } = await q.query(
    `SELECT
       (SELECT COALESCE(SUM(stored), 0) FROM revisions WHERE user_id = $1 AND state = 'committed') AS files,
       (SELECT COALESCE(SUM(octet_length(meta::text) + octet_length(node_key::text)), 0) FROM nodes WHERE user_id = $1 AND purged_at IS NULL) AS meta,
       (SELECT COALESCE(SUM(size + COALESCE(octet_length(new_file::text), 0)), 0) FROM revisions WHERE user_id = $1 AND state = 'uploading') AS reserved,
       a.mail_bytes, a.limit_bytes, a.plan, a.plan_override, a.plan_until, a.full_since
     FROM (SELECT 1) one LEFT JOIN storage_accounts a ON a.user_id = $1`,
    [userId],
  )
  const r = rows[0]
  const drive = Number(r.files) + Number(r.meta)
  const reserved = Number(r.reserved)
  const mail = Number(r.mail_bytes ?? 0)
  const plan: PlanId = isPlan(r.plan_override) ? r.plan_override : isPlan(r.plan) ? r.plan : 'free'
  const limit = r.limit_bytes === null || r.limit_bytes === undefined ? planBytes(config, plan) : Number(r.limit_bytes)
  const used = drive + reserved + mail
  // Uploads in progress don't count as full: they're released if they never finish
  const full = drive + mail >= limit
  let fullSince: Date | null = r.full_since ?? null
  if (full !== (fullSince !== null)) {
    fullSince = full ? new Date() : null
    await q.query(
      `INSERT INTO storage_accounts (user_id, full_since) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET full_since = CASE WHEN $2::timestamptz IS NULL THEN NULL ELSE COALESCE(storage_accounts.full_since, $2) END`,
      [userId, fullSince])
  }
  return {
    drive, reserved, mail, used, limit, plan,
    planUntil: r.plan_override ? null : r.plan_until?.toISOString() ?? null,
    maxFile: maxFileBytes(config, plan),
    fullSince: fullSince?.toISOString() ?? null,
    mailBouncesFrom: fullSince ? new Date(fullSince.getTime() + config.MAIL_GRACE_DAYS * 86_400_000).toISOString() : null,
  }
}

/** Mail asks at RCPT time: keep receiving while there's space and through the grace period, then bounce. */
export const mailAccepts = (u: Usage, now = new Date()) => !u.mailBouncesFrom || now < new Date(u.mailBouncesFrom)
