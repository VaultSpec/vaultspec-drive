import { createHmac } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.ts'
import { renewals } from '../src/billing.ts'
import { addressKeys, ApiError, DriveClient } from './client.ts'
import { internalHeaders, setup } from './helpers.ts'

const KB = 1024, GiB = 1024 ** 3
const SECRET = 'test-cashfree-secret'
const PLANS = {
  '500gb': { month: { INR: { id: 'vs-500-m', amount: 14900 } }, year: { INR: { id: 'vs-500-y', amount: 149000 } } },
  '1tb': { month: { INR: { id: 'vs-1t-m', amount: 24900 } } },
  '2tb': { month: { INR: { id: 'vs-2t-m', amount: 44900 } } },
}

/** A stand-in for Cashfree's subscription API: subscriptions a test can approve, renew and cancel */
class FakeCashfree {
  subs = new Map<string, any>()
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname.replace('/pg/', ''), method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
    const headers = new Headers(init?.headers)
    if (headers.get('x-client-secret') !== SECRET || headers.get('x-api-version') !== '2025-01-01') return json({ message: 'authentication failed' }, 401)
    let m
    if (path === 'subscriptions' && method === 'POST') {
      if (this.subs.has(body.subscription_id)) return json({ message: 'subscription already exists' }, 409)
      const s = { ...body, subscription_status: 'INITIALIZED', subscription_session_id: `session_${body.subscription_id}`, next_schedule_date: body.subscription_first_charge_time }
      this.subs.set(body.subscription_id, s)
      return json(s)
    }
    if ((m = /^subscriptions\/(\w+)\/manage$/.exec(path))) {
      const s = this.subs.get(m[1])
      if (body.action === 'CANCEL') s.subscription_status = 'CANCELLED'
      if (body.action === 'CHANGE_PLAN') s.plan_details = { plan_id: body.action_details.plan_id }
      return json(s)
    }
    if ((m = /^subscriptions\/(\w+)$/.exec(path))) return this.subs.has(m[1]) ? json(this.subs.get(m[1])) : json({ message: 'not found' }, 404)
    return json({ message: 'unknown' }, 404)
  }
  approve(id: string) { this.subs.get(id).subscription_status = 'ACTIVE' }
  /** Cashfree took the next payment: the next debit moves a period on */
  renew(id: string, days = 30) { this.subs.get(id).next_schedule_date = new Date(Date.now() + days * 86_400_000).toISOString() }
}

const cf = new FakeCashfree()
let t: Awaited<ReturnType<typeof setup>>
beforeAll(async () => {
  t = await setup({
    FREE_BYTES: String(200 * KB), FREE_MAX_FILE_BYTES: String(100 * KB), PLANS_ENABLED: 'true',
    CASHFREE_CLIENT_ID: 'TEST_ID', CASHFREE_CLIENT_SECRET: SECRET, CASHFREE_PLANS: JSON.stringify(PLANS),
  }, cf.fetch)
})
afterAll(async () => { await t?.close() })

async function user(name = `u${Math.random().toString(36).slice(2, 8)}`) {
  const token = `token-${name}`
  const account = t.cloud.add(token, name)
  const c = new DriveClient(t.url, token, account.addresses[0].address, addressKeys().priv)
  return { c, account, ...(await c.setup(account.id)) }
}
const fails = async (p: Promise<unknown>) => { try { await p } catch (e) { return e as ApiError } throw new Error('expected a failure') }
const internal = async (method: string, path: string, body?: unknown) => (await fetch(t.url + path, { method, headers: internalHeaders, body: body === undefined ? undefined : JSON.stringify(body) })).json()

describe('plans and limits', () => {
  it('the free plan caps single files; a plan set by support lifts the limit everywhere, and clearing it goes back', async () => {
    const u = await user()
    const big = new Uint8Array(150 * KB)
    const e = await fails(u.c.uploadBytes(big, { parentId: u.rootId, parentKey: u.rootKey, name: 'big.bin' }))
    expect(e.body.error).toBe('file_too_big')
    expect(e.body.message).toMatch(/free plan/)

    const set = await internal('PUT', `/internal/accounts/${u.account.id}/plan`, { plan: '1tb' })
    expect(set).toMatchObject({ plan: '1tb', limit: 1024 * GiB })
    expect(await u.c.call('GET', '/v1/usage')).toMatchObject({ plan: '1tb', limit: 1024 * GiB })
    expect((await internal('GET', `/internal/usage/${u.account.id}`)).limit).toBe(1024 * GiB)   // what Mail reads
    await u.c.uploadBytes(big, { parentId: u.rootId, parentKey: u.rootKey, name: 'big.bin' })
    expect((await u.c.call('GET', '/v1/billing')).setBySupport).toBe(true)

    const back = await internal('PUT', `/internal/accounts/${u.account.id}/plan`, { plan: null })
    expect(back).toMatchObject({ plan: 'free', limit: 200 * KB })
    // Over the free limit now: files stay readable, nothing new goes in
    expect((await fails(u.c.uploadBytes(new Uint8Array(60 * KB), { parentId: u.rootId, parentKey: u.rootKey, name: 'x' }))).body.error).toBe('storage_full')
    expect((await u.c.list(u.rootId, u.rootKey)).map((n) => n.name)).toEqual(['big.bin'])
    expect((await internal('PUT', `/internal/accounts/${u.account.id}/plan`, { plan: 'huge' })).error).toBe('invalid_request')
  })

  it('Mail keeps receiving for the grace period after the pool fills, then bounces until there is space', async () => {
    const u = await user()
    let s = await internal('GET', `/internal/usage/${u.account.id}`)
    expect(s).toMatchObject({ fullSince: null, mailAccepts: true })
    s = await internal('PUT', `/internal/usage/${u.account.id}/mail`, { bytes: 250 * KB })
    expect(s.fullSince).not.toBeNull()
    expect((await internal('GET', `/internal/usage/${u.account.id}`)).mailAccepts).toBe(true)
    expect(new Date(s.mailBouncesFrom).getTime() - new Date(s.fullSince).getTime()).toBe(14 * 86_400_000)

    await t.db.query(`UPDATE storage_accounts SET full_since = now() - interval '15 days' WHERE user_id = $1`, [u.account.id])
    expect((await internal('GET', `/internal/usage/${u.account.id}`)).mailAccepts).toBe(false)
    // Reporting again doesn't restart the grace period
    await internal('PUT', `/internal/usage/${u.account.id}/mail`, { bytes: 260 * KB })
    expect((await internal('GET', `/internal/usage/${u.account.id}`)).mailAccepts).toBe(false)

    s = await internal('PUT', `/internal/usage/${u.account.id}/mail`, { bytes: 10 * KB })
    expect(s).toMatchObject({ fullSince: null, mailBouncesFrom: null })
    expect((await internal('GET', `/internal/usage/${u.account.id}`)).mailAccepts).toBe(true)
  })
})

describe('buying a plan (Cashfree stand-in)', () => {
  const pay = (payUrl: string) => {
    const local = payUrl.replace('http://localhost:8098', t.url)
    const post = (phone: string) => fetch(local + '/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone }) })
    return { id: payUrl.split('/').at(-2)!, local, post, done: async () => (await fetch(local + '/done')).text() }
  }

  it('pays on the API’s own page, starting Cashfree’s checkout, and takes the plan from what Cashfree says', async () => {
    const u = await user()
    const b = await u.c.call('GET', '/v1/billing')
    expect(b).toMatchObject({ enabled: true, plan: 'free', subscription: null })
    expect(b.plans.map((p: any) => [p.id, p.price])).toEqual([
      ['500gb', { INR: { month: 14900, year: 149000 } }], ['1tb', { INR: { month: 24900 } }], ['2tb', { INR: { month: 44900 } }]])
    expect((await fails(u.c.call('POST', '/v1/billing/subscribe', { plan: '2tb', cycle: 'month', currency: 'USD' }))).body.error).toBe('not_offered')

    const { payUrl } = await u.c.call('POST', '/v1/billing/subscribe', { plan: '500gb', cycle: 'month', currency: 'INR' })
    expect(payUrl).toMatch(/^http:\/\/localhost:8098\/pay\/vsd_[0-9a-f]{24}\/[0-9a-f]{40}$/)
    const p = pay(payUrl)
    const page = await fetch(p.local)
    expect(page.headers.get('content-security-policy')).toContain('script-src')
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    const html = await page.text()
    expect(html).toContain('₹149')
    expect(html).toContain('500 GB for Drive and Mail')
    expect(html).toContain('https://sdk.cashfree.com/js/v3/cashfree.js')
    expect((await fetch(p.local.replace(/[0-9a-f]{40}$/, '0'.repeat(40)))).status).toBe(404)
    expect(cf.subs.has(p.id)).toBe(false)   // nothing at Cashfree until someone starts paying

    expect((await (await p.post('12345')).json()).error).toBe('bad_phone')
    const started = await (await p.post('+91 98765 43210')).json()
    expect(started).toEqual({ sessionId: `session_${p.id}`, mode: 'sandbox' })
    const made = cf.subs.get(p.id)
    expect(made).toMatchObject({
      plan_details: { plan_id: 'vs-500-m' }, customer_details: { customer_phone: '9876543210', customer_email: u.account.addresses[0].address },
      authorization_details: { authorization_amount: 149, authorization_amount_refund: false },
      subscription_meta: { return_url: payUrl + '/done' },
    })
    expect((await (await p.post('9876543210')).json()).sessionId).toBe(started.sessionId)   // a second click reuses it
    // The phone number isn't kept here
    expect(JSON.stringify((await t.db.query('SELECT * FROM subscriptions WHERE id = $1', [p.id])).rows[0])).not.toContain('98765')

    // Coming back proves nothing: only Cashfree's answer counts
    expect(await p.done()).toContain('wasn’t approved')
    expect((await u.c.call('GET', '/v1/usage')).plan).toBe('free')
    cf.approve(p.id)
    expect(await p.done()).toContain('Your 500 GB plan is active')
    // Cashfree comes back with a form POST
    const back = await fetch(p.local + '/done', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'cf_subReferenceId=1', redirect: 'manual' })
    expect(back.status).toBe(303)
    expect(back.headers.get('location')).toBe(new URL(p.local).pathname + '/done')
    expect(await u.c.call('GET', '/v1/usage')).toMatchObject({ plan: '500gb', limit: 500 * GiB })
    expect(await (await fetch(p.local)).text()).toContain('already approved')

    // A change takes effect at the next renewal (Cashfree doesn't split a period); another cycle needs a cancel first
    let now = await u.c.call('POST', '/v1/billing/subscribe', { plan: '1tb', cycle: 'month', currency: 'INR' })
    expect(now).toMatchObject({ plan: '500gb', subscription: { plan: '500gb', nextPlan: '1tb' } })
    expect(cf.subs.get(p.id).plan_details.plan_id).toBe('vs-1t-m')
    expect((await fails(u.c.call('POST', '/v1/billing/subscribe', { plan: '500gb', cycle: 'year', currency: 'INR' }))).body.error).toBe('change_cycle')
    await t.db.query(`UPDATE subscriptions SET next_plan_from = now() - interval '1 minute' WHERE id = $1`, [p.id])
    cf.renew(p.id, 60)
    now = await u.c.call('POST', '/v1/billing/refresh')
    expect(now).toMatchObject({ plan: '1tb', subscription: { plan: '1tb', nextPlan: null } })

    // Cancelled: kept until the paid time ends (and a few days for a debit to clear), then free
    now = await u.c.call('POST', '/v1/billing/cancel')
    expect(now).toMatchObject({ plan: '1tb', subscription: null, ending: { plan: '1tb' } })
    await t.db.query(`UPDATE subscriptions SET paid_until = now() - interval '5 days' WHERE id = $1`, [p.id])
    await t.db.query(`UPDATE storage_accounts SET plan_until = now() - interval '1 minute' WHERE user_id = $1`, [u.account.id])
    expect(await renewals(t.deps, t.deps.cashfree!)).toBeGreaterThanOrEqual(1)
    expect(await u.c.call('GET', '/v1/usage')).toMatchObject({ plan: 'free', limit: 200 * KB })
  })

  it('a new plan chosen while a cancelled one is still paid for starts when that one ends, with nothing charged now', async () => {
    const u = await user()
    const first = pay((await u.c.call('POST', '/v1/billing/subscribe', { plan: '2tb', cycle: 'month', currency: 'INR' })).payUrl)
    await first.post('9876543210')
    cf.approve(first.id)
    await first.done()
    await u.c.call('POST', '/v1/billing/cancel')
    const paidUntil = cf.subs.get(first.id).next_schedule_date

    const next = pay((await u.c.call('POST', '/v1/billing/subscribe', { plan: '500gb', cycle: 'month', currency: 'INR' })).payUrl)
    expect(await (await fetch(next.local)).text()).toContain('Nothing is charged now')
    await next.post('9876543210')
    expect(cf.subs.get(next.id)).toMatchObject({ authorization_details: { authorization_amount: 1, authorization_amount_refund: true } })
    expect(new Date(cf.subs.get(next.id).subscription_first_charge_time).getTime()).toBe(new Date(paidUntil).getTime())
    cf.approve(next.id)
    expect(await next.done()).toContain('starts on')
    expect((await u.c.call('GET', '/v1/usage')).plan).toBe('2tb')
  })

  it('Cashfree’s webhook is checked (signature and time) and moves the plan', async () => {
    const u = await user()
    const p = pay((await u.c.call('POST', '/v1/billing/subscribe', { plan: '500gb', cycle: 'year', currency: 'INR' })).payUrl)
    await p.post('9876543210')
    cf.approve(p.id)
    const raw = JSON.stringify({ type: 'SUBSCRIPTION_STATUS_CHANGED', data: { subscription_details: { subscription_id: p.id, subscription_status: 'ACTIVE' } } })
    const post = (ts: string, sig: string) => fetch(`${t.url}/v1/billing/cashfree`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-timestamp': ts, 'x-webhook-signature': sig }, body: raw })
    const sign = (ts: string) => createHmac('sha256', SECRET).update(ts + raw).digest('base64')
    const ts = String(Date.now()), old = String(Date.now() - 10 * 60_000)
    expect((await post(ts, 'bad')).status).toBe(400)
    expect((await post(old, sign(old))).status).toBe(400)
    expect((await u.c.call('GET', '/v1/usage')).plan).toBe('free')
    expect((await post(ts, sign(ts))).status).toBe(200)
    expect((await u.c.call('GET', '/v1/usage')).plan).toBe('500gb')
  })
})

describe('plans switched off', () => {
  it('hides buying but keeps the limits', async () => {
    const app = buildApp({ ...t.deps, config: { ...t.config, PLANS_ENABLED: false } })
    const url = await app.listen({ host: '127.0.0.1', port: 0 })
    try {
      const account = t.cloud.add('token-off', 'off')
      const c = new DriveClient(url, 'token-off', account.addresses[0].address, addressKeys().priv)
      await c.setup(account.id)
      expect(await c.call('GET', '/v1/billing')).toMatchObject({ enabled: false, plans: [], plan: 'free' })
      expect((await fails(c.call('POST', '/v1/billing/subscribe', { plan: '500gb', cycle: 'month', currency: 'INR' }))).body.error).toBe('plans_off')
    } finally { await app.close() }
  })
})
