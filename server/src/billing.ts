// Storage plans (D4). The account's plan comes from its Cashfree subscription, or from VaultSpec support (internal.ts).
// Buying is hidden until PLANS_ENABLED; the limits work either way. Each plan's price is set once, in CASHFREE_PLANS,
// by scripts/cashfree-plans.ts, which makes the matching plan in Cashfree: what we show is what Cashfree charges.
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import type { Deps } from './app.ts'
import { signedIn } from './auth.ts'
import { Cashfree, CHARGING, GIVING, OVER, WAITING } from './cashfree.ts'
import type { Config } from './config.ts'
import { HttpError } from './errors.ts'
import { PLAN_IDS, PLAN_NAMES, planBytes, rank, type PlanId } from './plans.ts'
import { lockAccount, measure } from './usage.ts'
import { tx } from './util.ts'

type Cycle = 'month' | 'year'
type Currency = 'INR' | 'USD'
/** Each offer: Cashfree's plan id, and its price in the currency's smallest unit (paise, cents) */
const offer = z.object({ id: z.string().min(1).max(40), amount: z.number().int().positive() })
const catalogSchema = z.partialRecord(z.enum(PLAN_IDS.slice(1) as ['500gb', '1tb', '2tb']),
  z.partialRecord(z.enum(['month', 'year']), z.partialRecord(z.enum(['INR', 'USD']), offer)))
type Offer = z.infer<typeof offer>

export function catalogOf(config: Config): Partial<Record<PlanId, Partial<Record<Cycle, Partial<Record<Currency, Offer>>>>>> {
  try { return catalogSchema.parse(JSON.parse(config.CASHFREE_PLANS || '{}')) } catch {
    console.error('CASHFREE_PLANS is not valid: plans are not offered')
    return {}
  }
}

interface Row {
  id: string; user_id: string; email: string | null; plan: PlanId; next_plan: PlanId | null; next_plan_from: Date | null
  cycle: Cycle; currency: Currency; status: string; starts_at: Date | null; paid_until: Date | null; session_id: string | null; created_at: Date
}

/** After a renewal date, a debit can take a few days to clear (UPI a day, bank mandates up to four) */
const CLEARING_MS = 4 * 86_400_000

/** Gives its plan now: approved and started, or paid for until a date (plus time for the next debit to clear) */
const giving = (r: Row, now: Date) =>
  (GIVING.has(r.status) && (!r.starts_at || r.starts_at <= now)) ||
  Boolean(r.paid_until && r.paid_until.getTime() + CLEARING_MS > now.getTime() && r.status !== 'created' && !WAITING.has(r.status) &&
    (!r.starts_at || r.starts_at <= now))

/** The subscription that can charge, if any: one at a time */
const chargingOf = (rows: Row[]) => rows.find((r) => CHARGING.has(r.status))

/**
 * Asks Cashfree where each of the account's subscriptions stands, then sets the account's plan from them. Called
 * after every change, from Cashfree's webhook, when someone comes back from paying, and when a paid period ends.
 */
export async function settle(deps: Pick<Deps, 'db' | 'config'>, cashfree: Cashfree, userId: string) {
  const { rows } = await deps.db.query<Row>(
    `SELECT * FROM subscriptions WHERE user_id = $1
       AND (status NOT IN ('CANCELLED', 'CUSTOMER_CANCELLED', 'COMPLETED', 'EXPIRED', 'LINK_EXPIRED', 'CARD_EXPIRED') OR paid_until > now() - interval '5 days')
       AND NOT (status IN ('created', 'INITIALIZED') AND created_at < now() - interval '2 days')`, [userId])
  const now = new Date()
  for (const r of rows) {
    if (r.status === 'created' || !cashfree.configured) continue
    const s = await cashfree.get(r.id)
    r.status = s.status
    // While it charges, what's paid lasts until the next debit; once it stops, the last one stands
    if (s.nextCharge && CHARGING.has(s.status) && (!r.paid_until || s.nextCharge > r.paid_until)) r.paid_until = s.nextCharge
    // A plan change takes effect at the renewal after it was asked for
    if (r.next_plan && r.next_plan_from && now >= r.next_plan_from && s.status === 'ACTIVE' && r.paid_until && r.paid_until > r.next_plan_from) {
      r.plan = r.next_plan; r.next_plan = null; r.next_plan_from = null
    }
    await deps.db.query(
      `UPDATE subscriptions SET status = $2, paid_until = $3, plan = $4, next_plan = $5, next_plan_from = $6, updated_at = now() WHERE id = $1`,
      [r.id, r.status, r.paid_until, r.plan, r.next_plan, r.next_plan_from])
  }
  const best = rows.filter((r) => giving(r, now)).sort((a, b) => rank(b.plan) - rank(a.plan))[0]
  const until = best?.paid_until ? new Date(best.paid_until.getTime() + CLEARING_MS) : null
  await tx(deps.db, async (q) => {
    await lockAccount(q, userId)
    await q.query('UPDATE storage_accounts SET plan = $2, plan_until = $3 WHERE user_id = $1', [userId, best?.plan ?? 'free', until])
  })
  return best?.plan ?? 'free'
}

/** Paid periods that ended: renewed (Cashfree moved the next debit) or back to free. Run from the sweep. */
export async function renewals(deps: Pick<Deps, 'db' | 'config'>, cashfree: Cashfree) {
  const { rows } = await deps.db.query(`SELECT user_id FROM storage_accounts WHERE plan <> 'free' AND plan_until < now() LIMIT 200`)
  for (const r of rows) await settle(deps, cashfree, r.user_id)
  return rows.length
}

export function billingRoutes(app: FastifyInstance, deps: Deps, cashfree: Cashfree) {
  const auth = signedIn(deps.cloud)
  const me = (request: { account?: { id: string } }) => request.account!.id
  const enabled = () => deps.config.PLANS_ENABLED && cashfree.configured
  const base = () => deps.config.PUBLIC_URL.replace(/\/$/, '')
  const payPath = (id: string) => `/pay/${id}/${cashfree.token(id)}`

  const rowsOf = async (userId: string) =>
    (await deps.db.query<Row>('SELECT * FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC', [userId])).rows

  function offers() {
    const catalog = catalogOf(deps.config)
    return PLAN_IDS.slice(1).map((plan) => {
      const price: Partial<Record<Currency, Partial<Record<Cycle, number>>>> = {}
      for (const [cycle, currencies] of Object.entries(catalog[plan as PlanId] ?? {})) {
        for (const [currency, o] of Object.entries(currencies ?? {})) ((price[currency as Currency] ??= {})[cycle as Cycle] = o!.amount)
      }
      return { id: plan, name: PLAN_NAMES[plan as PlanId], bytes: planBytes(deps.config, plan as PlanId), price }
    })
  }

  async function billingOut(userId: string) {
    const usage = await measure(deps.db, deps.config, userId)
    const { rows: [account] } = await deps.db.query('SELECT plan_override FROM storage_accounts WHERE user_id = $1', [userId])
    const rows = await rowsOf(userId)
    const now = new Date()
    const charging = chargingOf(rows)
    const ending = rows.find((r) => OVER.has(r.status) && r.paid_until && r.paid_until > now)
    const sub = (r: Row) => ({
      id: r.id, plan: r.plan, name: PLAN_NAMES[r.plan], nextPlan: r.next_plan, cycle: r.cycle, currency: r.currency, status: r.status,
      startsAt: r.starts_at?.toISOString() ?? null, paidUntil: r.paid_until?.toISOString() ?? null,
    })
    return {
      enabled: enabled(),
      plan: usage.plan, name: PLAN_NAMES[usage.plan], setBySupport: Boolean(account?.plan_override),
      usage,
      plans: enabled() ? offers() : [],
      subscription: charging ? sub(charging) : null,
      /** A cancelled plan that's still paid for, until paidUntil */
      ending: ending && !charging ? sub(ending) : null,
    }
  }

  app.get('/v1/billing', { preHandler: auth }, async (request) => billingOut(me(request)))

  // Choose a plan. With none being paid for: a payment link, where Cashfree's checkout approves it. With one: a change
  // from its next renewal (Cashfree doesn't split a period).
  app.post('/v1/billing/subscribe', { preHandler: auth }, async (request) => {
    if (!enabled()) throw new HttpError(404, 'plans_off', "Plans aren't available yet.")
    const body = z.object({ plan: z.enum(PLAN_IDS.slice(1) as ['500gb', '1tb', '2tb']), cycle: z.enum(['month', 'year']), currency: z.enum(['INR', 'USD']) }).strict().parse(request.body)
    const userId = me(request)
    const chosen = catalogOf(deps.config)[body.plan]?.[body.cycle]?.[body.currency]
    if (!chosen) throw new HttpError(409, 'not_offered', `That plan isn't offered in ${body.currency} each ${body.cycle} yet.`)
    await settle(deps, cashfree, userId)
    const rows = await rowsOf(userId)
    const charging = chargingOf(rows)

    if (charging) {
      if (charging.cycle !== body.cycle || charging.currency !== body.currency) {
        throw new HttpError(409, 'change_cycle', 'To switch between monthly and yearly, or to another currency, cancel this plan first. It stays until its paid time ends, and the new one can start then.')
      }
      if (charging.plan === body.plan && !charging.next_plan) throw new HttpError(409, 'same_plan', "That's your plan already.")
      if (rank(body.plan) < rank(charging.plan)) {
        const usage = await measure(deps.db, deps.config, userId)
        if (usage.drive + usage.mail > planBytes(deps.config, body.plan)) {
          throw new HttpError(409, 'too_much_stored', `You store more than ${PLAN_NAMES[body.plan]}. Free some space first.`)
        }
      }
      await cashfree.changePlan(charging.id, chosen.id)
      const back = charging.plan === body.plan
      await deps.db.query('UPDATE subscriptions SET next_plan = $2, next_plan_from = $3, updated_at = now() WHERE id = $1',
        [charging.id, back ? null : body.plan, back ? null : charging.paid_until ?? new Date()])
      return billingOut(userId)
    }

    // A cancelled plan that's still paid for: the new one starts when it ends, so nothing is paid twice
    const ending = rows.find((r) => r.paid_until && r.paid_until > new Date() && !CHARGING.has(r.status))
    const id = `vsd_${randomBytes(12).toString('hex')}`
    const address = request.account!.addresses.find((a) => a.active && a.main) ?? request.account!.addresses.find((a) => a.active)
    await deps.db.query(
      `INSERT INTO subscriptions (id, user_id, email, plan, cycle, currency, status, starts_at) VALUES ($1, $2, $3, $4, $5, $6, 'created', $7)`,
      [id, userId, address?.address ?? null, body.plan, body.cycle, body.currency, ending?.paid_until ?? null])
    return { payUrl: base() + payPath(id) }
  })

  app.post('/v1/billing/cancel', { preHandler: auth }, async (request) => {
    const userId = me(request)
    await settle(deps, cashfree, userId)
    const charging = chargingOf(await rowsOf(userId))
    if (!charging) throw new HttpError(409, 'nothing_to_cancel', "There's no paid plan to cancel.")
    await cashfree.cancel(charging.id)
    await settle(deps, cashfree, userId)
    return billingOut(userId)
  })

  app.post('/v1/billing/refresh', { preHandler: auth }, async (request) => {
    await settle(deps, cashfree, me(request))
    return billingOut(me(request))
  })

  // ── The payment page, on this API's address. Nothing here needs a session: the link carries a token for one
  //    subscription, so whoever has it can pay for that subscription and nothing else.

  async function rowFor(id: string, token: string) {
    if (!cashfree.configured || !/^vsd_[0-9a-f]{24}$/.test(id) || !cashfree.tokenOk(id, token)) return null
    const { rows } = await deps.db.query<Row>('SELECT * FROM subscriptions WHERE id = $1', [id])
    return rows[0] ?? null
  }
  const params = (request: { params: unknown }) => request.params as { id: string; token: string }
  const backLink = (label: string) => `<a class="button quiet" href="${esc(deps.config.WEB_APP_URL.replace(/\/$/, '') + '/')}">${label}</a>`
  const gone = (reply: FastifyReply) => page(reply, 'This payment link isn’t valid any more.', `<p>Open Drive and choose the plan again for a new one.</p>${backLink('Open Drive')}`, null, 404)

  app.get('/pay/:id/:token', async (request, reply) => {
    const { id, token } = params(request)
    const row = await rowFor(id, token)
    if (!row) return gone(reply)
    if (row.status !== 'created' && !WAITING.has(row.status)) return page(reply, 'This plan is already approved.', backLink('Back to Drive'))
    const { rows: [latest] } = await deps.db.query(`SELECT id FROM subscriptions WHERE user_id = $1 AND status IN ('created', 'INITIALIZED') ORDER BY created_at DESC LIMIT 1`, [row.user_id])
    if (latest?.id !== id) return page(reply, 'This payment link was replaced.', backLink('Back to Drive'), null, 410)
    const o = catalogOf(deps.config)[row.plan]?.[row.cycle]?.[row.currency]
    if (!o) return page(reply, 'This plan isn’t offered any more.', backLink('Back to Drive'), null, 410)
    const later = row.starts_at && row.starts_at > new Date()
    const first = later
      ? `Nothing is charged now: your bank or card approves it with ${money(100, row.currency)}, given back, and the first payment is taken on ${day(row.starts_at!)}, when your current plan ends.`
      : `The first ${row.cycle} is paid now, when you approve it.`
    const body = `
<dl><div><dt>Plan</dt><dd>${PLAN_NAMES[row.plan]} for Drive and Mail</dd></div>
<div><dt>Each ${row.cycle}</dt><dd>${money(o.amount, row.currency)}</dd></div>
${row.email ? `<div><dt>Account</dt><dd>${esc(row.email)}</dd></div>` : ''}</dl>
<p>${first} After that Cashfree takes it each ${row.cycle} until you cancel, which you can do at any time in Drive.</p>
<form id="start">
<label for="phone">Mobile number</label>
<input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" required placeholder="98765 43210">
<p class="small">Cashfree needs it for payment alerts from your bank. It goes to Cashfree; VaultSpec doesn't keep it.</p>
<p id="message" role="status" hidden></p>
<button class="button" id="pay">Continue to Cashfree</button>
</form>
<p class="small">Card, UPI and bank details go to Cashfree, never to VaultSpec.</p>`
    return page(reply, 'Choose how to pay', body, { mode: cashfree.mode })
  })

  // The page's button: make the subscription in Cashfree (once) and hand back its checkout session
  app.post('/pay/:id/:token/start', async (request) => {
    const { id, token } = params(request)
    const row = await rowFor(id, token)
    if (!row) throw new HttpError(404, 'not_found', 'This payment link isn’t valid any more.')
    const { phone } = z.object({ phone: z.string().max(24) }).parse(request.body)
    const digits = phone.replace(/[\s()-]/g, '')
    if (!/^(\+?91)?[6-9]\d{9}$/.test(digits) && !/^\+[1-9]\d{7,14}$/.test(digits)) {
      throw new HttpError(400, 'bad_phone', 'Enter a mobile number, like 98765 43210, or with its country code, like +44 7700 900123.')
    }
    if (row.status !== 'created') {
      if (!WAITING.has(row.status) || !row.session_id) throw new HttpError(409, 'already_started', 'This plan is already approved.')
      return { sessionId: row.session_id, mode: cashfree.mode }
    }
    const o = catalogOf(deps.config)[row.plan]?.[row.cycle]?.[row.currency]
    if (!o) throw new HttpError(410, 'not_offered', 'This plan isn’t offered any more.')
    const s = await cashfree.create({
      id: row.id, planId: o.id, amount: o.amount, currency: row.currency, cycle: row.cycle,
      email: row.email ?? `${row.user_id}@users.vaultspec.me`, phone: digits.replace(/^(\+?91)(?=\d{10}$)/, ''),
      returnUrl: base() + payPath(row.id) + '/done', startsAt: row.starts_at ?? undefined,
    })
    await deps.db.query(`UPDATE subscriptions SET status = $2, session_id = $3, updated_at = now() WHERE id = $1`, [row.id, s.status, s.sessionId])
    return { sessionId: s.sessionId, mode: cashfree.mode }
  })

  // Cashfree comes back with a form POST: send it on to the page itself, so a reload doesn't post again
  app.register(async (scope) => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, _body, done) => done(null, {}))
    scope.post('/pay/:id/:token/done', async (request, reply) => {
      const { id, token } = params(request)
      return reply.redirect(`/pay/${encodeURIComponent(id)}/${encodeURIComponent(token)}/done`, 303)
    })
  })

  // Back from Cashfree's checkout. Coming back proves nothing; where it stands is what Cashfree says when asked.
  app.get('/pay/:id/:token/done', async (request, reply) => {
    const { id, token } = params(request)
    const row = await rowFor(id, token)
    if (!row) return gone(reply)
    await settle(deps, cashfree, row.user_id)
    const { rows: [now] } = await deps.db.query<Row>('SELECT * FROM subscriptions WHERE id = $1', [id])
    const retry = `<a class="button" href="${esc(payPath(id))}">Try again</a>`
    if (now.status === 'ACTIVE' && !(now.starts_at && now.starts_at > new Date())) return page(reply, 'Thank you', `<p>Your ${PLAN_NAMES[now.plan]} plan is active. Your new storage is ready in Drive and Mail.</p>${backLink('Back to Drive')}`)
    if (now.status === 'ACTIVE' || (now.status === 'BANK_APPROVAL_PENDING' && now.starts_at && now.starts_at > new Date())) {
      return page(reply, 'Thank you', `<p>Approved. ${PLAN_NAMES[now.plan]} starts on ${day(now.starts_at!)}, when your current plan ends.</p>${backLink('Back to Drive')}`)
    }
    if (now.status === 'BANK_APPROVAL_PENDING') return page(reply, 'Approved', `<p>Your bank is confirming it, which usually takes a few minutes for UPI and up to two days for a bank mandate. Your storage grows as soon as it's confirmed.</p>${backLink('Back to Drive')}`)
    return page(reply, 'It wasn’t approved', `<p>Nothing was paid. You can try again, or choose another way to pay.</p>${retry}${backLink('Back to Drive')}`)
  })

  // Cashfree's webhook. The signature covers the body exactly as sent, so this route reads it raw.
  app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))
    scope.post('/v1/billing/cashfree', async (request, reply) => {
      const raw = request.body as Buffer
      if (!cashfree.signed(raw, String(request.headers['x-webhook-signature'] ?? ''), String(request.headers['x-webhook-timestamp'] ?? ''))) {
        return reply.code(400).send({ error: 'bad_signature' })
      }
      const event = JSON.parse(raw.toString('utf8'))
      const id = event?.data?.subscription_details?.subscription_id ?? event?.data?.subscription_id
      if (typeof id === 'string') {
        const { rows } = await deps.db.query('SELECT user_id FROM subscriptions WHERE id = $1', [id])
        if (rows[0]) await settle(deps, cashfree, rows[0].user_id)
      }
      return reply.code(200).send({ ok: true })
    })
  })
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const day = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
export const money = (n: number, currency: string) =>
  (currency === 'INR' ? '₹' : currency === 'USD' ? '$' : currency + ' ') + (n / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 }).replace(/\.00$/, '')

const STYLE = readFileSync(new URL('./checkout.css', import.meta.url), 'utf8')
const SCRIPT = readFileSync(new URL('./checkout.js', import.meta.url), 'utf8')

function page(reply: FastifyReply, title: string, body: string, options: object | null = null, status = 200) {
  const nonce = randomBytes(16).toString('base64url')
  const scripts = options
    ? `<script type="application/json" id="options">${JSON.stringify(options).replace(/</g, '\\u003c')}</script>` +
      `<script src="https://sdk.cashfree.com/js/v3/cashfree.js"></script><script nonce="${nonce}">${SCRIPT}</script>`
    : ''
  const cf = 'https://*.cashfree.com'
  return reply.code(status).headers({
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}' https://sdk.cashfree.com; style-src 'unsafe-inline'; img-src data: ${cf}; font-src data: ${cf}; connect-src 'self' ${cf}; frame-src ${cf}; form-action 'self' ${cf}; base-uri 'none'; frame-ancestors 'none'`,
    'cache-control': 'no-store', 'referrer-policy': 'strict-origin', 'x-content-type-options': 'nosniff',
  }).send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Pay for VaultSpec storage</title><style>${STYLE}</style></head><body><main><p class="brand">VaultSpec</p><h1>${esc(title)}</h1>${body}</main>${scripts}</body></html>`)
}
