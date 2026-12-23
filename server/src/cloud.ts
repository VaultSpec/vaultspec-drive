import { createHash } from 'node:crypto'
import { HttpError } from './errors.ts'

export interface CloudAddress { id: string; address: string; active: boolean; main: boolean }
export interface CloudAccount { id: string; version: number; username: string | null; addresses: CloudAddress[] }

/** Whose token is this? Cloud decides; Drive never sees passwords. */
export interface CloudAccounts {
  /** clientIp: the user's address, passed on so Cloud rate-limits each user rather than this server */
  account(token: string, clientIp?: string): Promise<CloudAccount>
}

/** Restricted sessions (Authenticator) carry a scope claim; full sessions don't. Read after Cloud accepted the token. */
function scopeOf(token: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return typeof payload.scope === 'string' ? payload.scope : null
  } catch {
    return 'unreadable'
  }
}

export class HttpCloud implements CloudAccounts {
  private cache = new Map<string, { at: number; account: CloudAccount }>()
  constructor(private baseUrl: string, private ttlMs = 30_000) {}

  async account(token: string, clientIp?: string): Promise<CloudAccount> {
    const key = createHash('sha256').update(token).digest('hex')
    const hit = this.cache.get(key)
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.account

    let r: Response
    try {
      r = await fetch(`${this.baseUrl.replace(/\/$/, '')}/v2/account`, {
        headers: { authorization: `Bearer ${token}`, ...(clientIp ? { 'x-forwarded-for': clientIp } : {}) },
        signal: AbortSignal.timeout(5000),
      })
    } catch {
      throw new HttpError(503, 'cloud_unavailable', "Couldn't reach VaultSpec accounts. Try again.")
    }
    if (r.status === 401) throw new HttpError(401, 'unauthorized', 'Sign in again.')
    if (r.status === 404) throw new HttpError(403, 'drive_needs_v2', 'VaultSpec Drive needs a VaultSpec account with an address.')
    if (!r.ok) throw new HttpError(503, 'cloud_unavailable', "Couldn't reach VaultSpec accounts. Try again.")
    if (scopeOf(token) !== null) throw new HttpError(403, 'app_not_allowed', "This sign-in can't be used for Drive.")

    const body = await r.json() as CloudAccount
    const account: CloudAccount = {
      id: body.id, version: body.version, username: body.username,
      addresses: (body.addresses ?? []).map((a) => ({ id: a.id, address: a.address.toLowerCase(), active: a.active, main: a.main })),
    }
    this.cache.set(key, { at: Date.now(), account })
    if (this.cache.size > 10_000) this.cache.clear()
    return account
  }
}
