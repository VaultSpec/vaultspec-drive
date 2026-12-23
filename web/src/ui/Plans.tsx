// Storage plans: one plan covers Drive and Mail. Paying happens on a VaultSpec page that opens Cashfree's checkout, in
// a new tab on the API's own address, so no payment script ever runs next to your decrypted files.
import { useEffect, useState } from 'react'
import { Check, Lock } from 'lucide-react'
import type { Biller, Billing, Currency, Cycle, PlanOffer } from '../backend'
import { bytes } from './bits'
import { Dialog } from './Dialogs'

const money = (n: number, c: Currency) => (c === 'INR' ? '₹' : '$') + (n / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 }).replace(/\.00$/, '')
const date = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }) : '')

export function PlansDialog({ biller, freeBytes, onClose }: { biller: Biller; freeBytes: number; onClose: () => void }) {
  const [b, setB] = useState<Billing | null>(null)
  const [cycle, setCycle] = useState<Cycle>('month')
  const [currency, setCurrency] = useState<Currency>('INR')
  const [busy, setBusy] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [paying, setPaying] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)

  const run = async (what: string, f: () => Promise<void>) => {
    setBusy(what); setProblem(null)
    try { await f() } catch (e) { setProblem((e as Error).message || 'Something went wrong. Try again.') } finally { setBusy(null) }
  }

  useEffect(() => {
    biller.load().then((got) => {
      setB(got)
      const sub = got.subscription
      if (sub) { setCycle(sub.cycle); setCurrency(sub.currency) }
      else if (!got.plans.some((p) => p.price.INR)) setCurrency('USD')
    }, (e) => setProblem((e as Error).message))
  }, [biller])

  // Back from the payment tab: ask Cashfree where it stands
  useEffect(() => {
    if (!paying) return
    const back = () => { if (document.visibilityState === 'visible') biller.refresh().then(setB, () => {}) }
    document.addEventListener('visibilitychange', back)
    return () => document.removeEventListener('visibilitychange', back)
  }, [paying, biller])

  // Paid: nothing left to finish in the other tab
  useEffect(() => { if (b?.subscription) setPaying(false) }, [b?.subscription])

  const sub = b?.subscription ?? null
  const currencies = (['INR', 'USD'] as const).filter((c) => b?.plans.some((p) => p.price[c]))
  const priceOf = (p: PlanOffer) => p.price[currency]?.[cycle]

  const choose = (p: PlanOffer) => run(p.id, async () => {
    const out = await biller.choose(p.id, cycle, currency)
    if ('payUrl' in out) {
      setPaying(true)
      window.open(out.payUrl, '_blank', 'noopener')
    } else setB(out)
  })

  const action = (p: PlanOffer) => {
    if (!sub) return 'Choose'
    if (p.id === sub.plan) return sub.nextPlan ? `Keep ${p.name}` : null
    if (p.id === sub.nextPlan) return null
    return `Switch on ${date(sub.paidUntil)}`
  }

  return (
    <Dialog title="Storage plans" onClose={onClose} wide>
      <p className="dialog-text">One plan covers Drive and Mail together. Files stay readable on every plan; when storage is full, only new uploads and versions stop.</p>
      {!b ? (problem ? <p className="problem" role="alert">{problem}</p> : <p className="muted" role="status">Loading plans…</p>) : <>
        {b.setBySupport && <p className="notice">Your plan was set by VaultSpec support. Contact support to change it.</p>}
        {sub && (
          <p className="notice">
            You’re on <b>{sub.name}</b>, {money(b.plans.find((p) => p.id === sub.plan)?.price[sub.currency]?.[sub.cycle] ?? 0, sub.currency)} each {sub.cycle}
            {sub.paidUntil ? <>, renewing on {date(sub.paidUntil)}</> : null}.
            {sub.nextPlan && <> It changes to {b.plans.find((p) => p.id === sub.nextPlan)?.name} then.</>}
            {sub.status === 'ON_HOLD' && <> The last payment didn’t go through. Your plan stays for a few days; check your bank or card.</>}
            {sub.status === 'BANK_APPROVAL_PENDING' && <> Your bank is still confirming it.</>}
          </p>
        )}
        {b.ending && <p className="notice">{b.ending.name} is cancelled and stays until {date(b.ending.paidUntil)}. A plan you choose now starts then.</p>}

        {!b.setBySupport && (
          <div className="plans-bar">
            <div className="seg text" role="group" aria-label="Billing period">
              <button aria-pressed={cycle === 'month'} disabled={!!sub} onClick={() => setCycle('month')}>Monthly</button>
              <button aria-pressed={cycle === 'year'} disabled={!!sub} onClick={() => setCycle('year')}>Yearly</button>
            </div>
            {currencies.length > 1 && (
              <select className="input currency" aria-label="Currency" value={currency} disabled={!!sub} onChange={(e) => setCurrency(e.target.value as Currency)}>
                {currencies.map((c) => <option key={c} value={c}>{c === 'INR' ? '₹ INR' : '$ USD'}</option>)}
              </select>
            )}
          </div>
        )}

        {b.plans.length > 0 && b.plans.every((p) => !Object.keys(p.price).length) && <p className="notice" role="status">Prices can’t be loaded right now, so plans can’t be chosen. Try again in a few minutes.</p>}
        <ul className="plans">
          <li className={b.plan === 'free' ? 'current' : ''}>
            <span className="grow"><b>Free</b><span className="muted">{bytes(freeBytes)}, files up to 2 GB each</span></span>
            {b.plan === 'free' && <span className="cur"><Check size={13} />Current</span>}
          </li>
          {b.plans.map((p) => {
            const price = priceOf(p)
            const label = action(p)
            const current = b.plan === p.id
            return (
              <li key={p.id} className={current ? 'current' : ''}>
                <span className="grow"><b>{p.name}</b><span className="muted">Drive and Mail together</span></span>
                <span className="price num">{price ? <>{money(price, currency)}<span className="muted"> / {cycle}</span></> : <span className="muted">{Object.keys(p.price).length ? `Not offered ${cycle === 'year' ? 'yearly' : 'monthly'}` : '—'}</span>}</span>
                {current && !label ? <span className="cur"><Check size={13} />Current</span>
                  : label && price && !b.setBySupport ? (
                    <button className={`btn btn-sm ${sub ? 'btn-secondary' : 'btn-primary'}`} disabled={!!busy} onClick={() => choose(p)}>
                      {busy === p.id ? 'Opening…' : label}
                    </button>
                  ) : null}
              </li>
            )
          })}
        </ul>

        {problem && <p className="problem" role="alert">{problem}</p>}
        {paying && (
          <p className="notice" role="status">
            Finish paying in the new tab. Your storage changes here once Cashfree confirms it.
            <button className="btn btn-sm btn-secondary" disabled={!!busy} onClick={() => run('refresh', async () => setB(await biller.refresh()))}>{busy === 'refresh' ? 'Checking…' : 'Check now'}</button>
          </p>
        )}
        {sub && !b.setBySupport && (confirmCancel ? (
          <div className="notice">
            <p>Cancel {sub.name}? You keep it until {date(sub.paidUntil)}, then you’re on Free ({bytes(freeBytes)}). If you store more than that, files stay readable but nothing new fits, and Mail bounces new messages 14 days later.</p>
            <div className="dialog-actions">
              <button className="btn btn-sm btn-secondary" onClick={() => setConfirmCancel(false)}>Keep plan</button>
              <button className="btn btn-sm btn-danger" disabled={!!busy} onClick={() => run('cancel', async () => { setB(await biller.cancel()); setConfirmCancel(false) })}>{busy === 'cancel' ? 'Cancelling…' : 'Cancel plan'}</button>
            </div>
          </div>
        ) : <button className="link-btn" onClick={() => setConfirmCancel(true)}>Cancel plan</button>)}

        <p className="hint"><Lock size={12} /> Payment happens in a new tab, on a VaultSpec page that opens Cashfree’s checkout. Card, UPI and bank details go to Cashfree, never to VaultSpec.</p>
        {sub && <p className="hint">A different plan starts when this {sub.cycle} ends, at its own price. Need more space before then? Free some by emptying Trash or deleting older versions.</p>}
      </>}
    </Dialog>
  )
}
