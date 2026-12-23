// Cashfree Subscriptions for storage plans. People approve the subscription in Cashfree's checkout, started from our
// payment page (billing.ts), which is served from this API's own address: card, UPI and bank details go to Cashfree,
// and no payment script ever runs inside the Drive web app.
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Config } from './config.ts'
import { HttpError } from './errors.ts'

export const API_VERSION = '2025-01-01'

/** Cashfree's subscription statuses, grouped by what they mean for the plan */
export const WAITING = new Set(['INITIALIZED'])
/** Approved and charging (or paused, or retrying): only one of these per account */
export const CHARGING = new Set(['BANK_APPROVAL_PENDING', 'ACTIVE', 'ON_HOLD', 'PAUSED', 'CUSTOMER_PAUSED'])
/** Gives the plan now */
export const GIVING = new Set(['BANK_APPROVAL_PENDING', 'ACTIVE'])
export const OVER = new Set(['CANCELLED', 'CUSTOMER_CANCELLED', 'COMPLETED', 'EXPIRED', 'LINK_EXPIRED', 'CARD_EXPIRED'])

export interface CfSubscription {
  id: string
  status: string
  planId: string | null
  sessionId: string | null
  /** The next debit: what's been paid lasts until then */
  nextCharge: Date | null
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
const date = (s: unknown) => (typeof s === 'string' && s ? new Date(s) : null)

export class Cashfree {
  constructor(private config: Config, private fetcher: typeof fetch = fetch) {}

  get configured() { return Boolean(this.config.CASHFREE_CLIENT_ID && this.config.CASHFREE_CLIENT_SECRET) }
  /** sandbox or production, for Cashfree's checkout script */
  get mode() { return this.config.CASHFREE_ENV }
  private get base() { return this.config.CASHFREE_ENV === 'production' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg' }

  async call(method: string, path: string, body?: unknown): Promise<any> {
    let r: Response
    try {
      r = await this.fetcher(`${this.base}/${path}`, {
        method,
        headers: {
          'x-client-id': this.config.CASHFREE_CLIENT_ID, 'x-client-secret': this.config.CASHFREE_CLIENT_SECRET,
          'x-api-version': API_VERSION, 'content-type': 'application/json',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      })
    } catch {
      throw new HttpError(503, 'payments_unavailable', "The payment service can't be reached. Try again soon.")
    }
    const out = await r.json().catch(() => ({}))
    if (r.ok) return out
    console.error(`cashfree refused ${method} ${path}: ${r.status} ${out?.code ?? ''} ${out?.message ?? ''}`)
    throw new HttpError(502, 'payments_failed', 'The payment service refused that. Try again, or contact support.')
  }

  static read(s: any): CfSubscription {
    return {
      id: s.subscription_id, status: s.subscription_status, planId: s.plan_details?.plan_id ?? null,
      sessionId: s.subscription_session_id ?? null, nextCharge: date(s.next_schedule_date),
    }
  }

  /**
   * A subscription to one of our plans. The first period is paid when it's approved (the authorisation amount), and
   * Cashfree charges each period after that. One that starts later (after a cancelled plan's paid time) authorises
   * ₹1, given back, and is first charged then.
   */
  async create(p: {
    id: string; planId: string; amount: number; currency: string; cycle: 'month' | 'year'
    email: string; phone: string; returnUrl: string; startsAt?: Date
  }): Promise<CfSubscription> {
    const later = p.startsAt && p.startsAt > new Date()
    const firstCharge = later ? p.startsAt! : addCycle(new Date(), p.cycle)
    return Cashfree.read(await this.call('POST', 'subscriptions', {
      subscription_id: p.id,
      customer_details: { customer_email: p.email, customer_phone: p.phone },
      plan_details: { plan_id: p.planId },
      authorization_details: later
        ? { authorization_amount: 1, authorization_amount_refund: true }
        : { authorization_amount: p.amount / 100, authorization_amount_refund: false },
      subscription_meta: { return_url: p.returnUrl },
      subscription_first_charge_time: firstCharge.toISOString(),
      subscription_expiry_time: addCycle(new Date(), p.cycle, p.cycle === 'month' ? 120 : 10).toISOString(),
      subscription_tags: { product: 'storage' },
    }))
  }

  async get(id: string) { return Cashfree.read(await this.call('GET', `subscriptions/${encodeURIComponent(id)}`)) }

  /** From the next charge: Cashfree doesn't split a period, so a change takes effect at renewal */
  async changePlan(id: string, planId: string) {
    await this.call('POST', `subscriptions/${encodeURIComponent(id)}/manage`, { subscription_id: id, action: 'CHANGE_PLAN', action_details: { plan_id: planId } })
  }

  /** No more charges. What was paid for still counts, until the next charge would have been. */
  async cancel(id: string) {
    await this.call('POST', `subscriptions/${encodeURIComponent(id)}/manage`, { subscription_id: id, action: 'CANCEL' })
  }

  /** A webhook really from Cashfree: base64 HMAC-SHA256 of timestamp + raw body, and recent */
  signed(raw: Buffer, signature: string, timestamp: string, now = Date.now()) {
    const secret = this.config.CASHFREE_WEBHOOK_SECRET || this.config.CASHFREE_CLIENT_SECRET
    if (!secret || !signature || !timestamp) return false
    const ts = Number(timestamp)
    const ms = ts > 1e12 ? ts : ts * 1000
    if (!Number.isFinite(ms) || Math.abs(now - ms) > 5 * 60_000) return false
    const wanted = createHmac('sha256', secret).update(timestamp).update(raw).digest('base64')
    return same(wanted, signature)
  }

  /** The secret part of a payment link: whoever has it can pay for that subscription and nothing else */
  token(subscription: string) {
    return createHmac('sha256', this.config.CASHFREE_CLIENT_SECRET).update(`vsd-checkout:${subscription}`).digest('hex').slice(0, 40)
  }
  tokenOk(subscription: string, token: string) { return same(this.token(subscription), token) }
}

export function addCycle(from: Date, cycle: 'month' | 'year', n = 1) {
  const d = new Date(from)
  if (cycle === 'month') d.setUTCMonth(d.getUTCMonth() + n)
  else d.setUTCFullYear(d.getUTCFullYear() + n)
  return d
}
