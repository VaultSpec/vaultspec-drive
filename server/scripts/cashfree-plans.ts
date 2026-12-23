// Makes the storage plans in Cashfree and prints CASHFREE_PLANS for the server's settings. Each plan id carries its
// price, so a price change makes a new plan and old subscriptions keep theirs. Safe to repeat: an existing plan is
// used again. Sandbox unless CASHFREE_ENV=production and --live are both given.
//
//   CASHFREE_CLIENT_ID=... CASHFREE_CLIENT_SECRET=... node --import tsx scripts/cashfree-plans.ts
const PRICES: Record<string, Record<'month' | 'year', Partial<Record<'INR' | 'USD', number>>>> = {
  // In the currency's smallest unit (paise, cents). Placeholders, 23 Dec 2026: real prices aren't decided yet.
  '500gb': { month: { INR: 14900 }, year: { INR: 149000 } },
  '1tb': { month: { INR: 24900 }, year: { INR: 249000 } },
  '2tb': { month: { INR: 44900 }, year: { INR: 449000 } },
}
const NAMES: Record<string, string> = { '500gb': '500 GB', '1tb': '1 TB', '2tb': '2 TB' }

const id = process.env.CASHFREE_CLIENT_ID ?? '', secret = process.env.CASHFREE_CLIENT_SECRET ?? ''
if (!id || !secret) throw new Error('Set CASHFREE_CLIENT_ID and CASHFREE_CLIENT_SECRET first.')
const live = process.env.CASHFREE_ENV === 'production'
if (live && !process.argv.includes('--live')) throw new Error('CASHFREE_ENV is production. Add --live if you mean it.')
const base = live ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg'
const headers = { 'x-client-id': id, 'x-client-secret': secret, 'x-api-version': '2025-01-01', 'content-type': 'application/json' }

const out: Record<string, Record<string, Record<string, { id: string; amount: number }>>> = {}
for (const [plan, cycles] of Object.entries(PRICES)) {
  for (const [cycle, prices] of Object.entries(cycles)) {
    for (const [currency, amount] of Object.entries(prices)) {
      const planId = `vs-storage-${plan}-${cycle}-${currency.toLowerCase()}-${amount}`
      const r = await fetch(`${base}/plans`, {
        method: 'POST', headers, body: JSON.stringify({
          plan_id: planId, plan_name: `VaultSpec storage, ${NAMES[plan]}`, plan_type: 'PERIODIC', plan_currency: currency,
          plan_recurring_amount: amount! / 100, plan_max_amount: amount! / 100, plan_intervals: 1, plan_interval_type: cycle === 'month' ? 'MONTH' : 'YEAR',
          plan_note: `Drive and Mail storage, each ${cycle}`,
        }),
      })
      const body = await r.json().catch(() => ({})) as any
      if (!r.ok && !/already exists/i.test(String(body.message))) { console.error(`# ${planId}: ${r.status} ${body.message ?? ''}`); continue }
      ((out[plan] ??= {})[cycle] ??= {})[currency] = { id: planId, amount: amount! }
    }
  }
}
console.log(`CASHFREE_PLANS=${JSON.stringify(out)}`)
