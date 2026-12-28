import { useEffect, useState } from 'react'
import { AccountError, type PhoneApproval, type SignedIn } from '../account'
import { Logo } from '../ui/bits'
import { accounts } from './api'

type Complete = (code: string) => Promise<SignedIn>
type AskPhone = () => Promise<PhoneApproval | null>
type Step = { kind: 'password' } | { kind: 'code'; complete: Complete; askPhone?: AskPhone }
  | { kind: 'phone'; phone: PhoneApproval; complete: Complete; askPhone: AskPhone }

export function SignIn({ onSignedIn, onSignUp, onSample }: { onSignedIn: (s: SignedIn) => Promise<void>; onSignUp: () => void; onSample: () => void }) {
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [step, setStep] = useState<Step>({ kind: 'password' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await work() } catch (e) {
      const status = e instanceof AccountError ? e.status : (e as { status?: number }).status
      const code = e instanceof AccountError ? e.code : (e as { code?: string }).code
      setError(code === 'drive_needs_v2' || code === 'mail_needs_v2' ? 'Drive needs your account on the new sign-in. Open Pass or the Authenticator app once to move it over, then come back.'
        : status === 429 ? 'Too many tries. Wait a minute and try again.'
        : status === 401 || code === 'invalid_code' ? 'That code didn’t work. Try the newest one.'
        : (e as Error).message || 'Something went wrong. Try again.')
    } finally { setBusy(false) }
  }

  const submitPassword = (e: React.FormEvent) => {
    e.preventDefault()
    run(async () => {
      const r = await accounts.signIn(name.trim(), password)
      if (r.status === 'failed') { setError(r.legacy ? 'Drive needs a VaultSpec address. Sign in with your username, or move your account over in Pass first.' : 'That name or password isn’t right.'); return }
      if (r.status === 'two_factor_required') {
        // The phone first when one is set up for it; a problem asking it leaves the code
        const phone = await r.askPhone().catch(() => null)
        setStep(phone ? { kind: 'phone', phone, complete: r.complete, askPhone: r.askPhone } : { kind: 'code', complete: r.complete, askPhone: r.askPhone })
        return
      }
      await onSignedIn(r)
    })
  }

  const submitCode = (e: React.FormEvent) => {
    e.preventDefault()
    if (step.kind !== 'code') return
    run(async () => onSignedIn(await step.complete(code.replace(/\s/g, ''))))
  }

  return (
    <main className="auth">
      <div className="auth-card">
        <div className="brand"><Logo size={34} /><span>VaultSpec Drive</span></div>
        {step.kind === 'password' ? (
          <form onSubmit={submitPassword} className="auth-form">
            <h1>Sign in</h1>
            <p className="muted">Your files are encrypted for keys only your devices hold. Signing in opens them here.</p>
            <label htmlFor="name">Username or address</label>
            <input id="name" className="input" autoComplete="username" value={name} onChange={(e) => setName(e.target.value)} placeholder="you@vaultspecmail.com" autoFocus required />
            <label htmlFor="password">Password</label>
            <input id="password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            {error && <p className="auth-error" role="alert">{error}</p>}
            <button className="btn btn-primary" disabled={busy || !name.trim() || !password}>{busy ? 'Opening your files…' : 'Sign in'}</button>
          </form>
        ) : step.kind === 'phone' ? (
          <ApprovePhone key={step.phone.requestId} name={name.trim()} phone={step.phone}
            onApproved={() => run(async () => onSignedIn(await step.complete(step.phone.code)))}
            onAgain={() => run(async () => {
              const phone = await step.askPhone()
              setStep(phone ? { ...step, phone } : { kind: 'code', complete: step.complete })
            })}
            onCode={() => { setStep({ kind: 'code', complete: step.complete, askPhone: step.askPhone }); setError('') }}
            onBack={() => { setStep({ kind: 'password' }); setError('') }}
            busy={busy} error={error} />
        ) : (
          <form onSubmit={submitCode} className="auth-form">
            <h1>Two-step sign-in</h1>
            <p className="muted">Enter the code from your authenticator app, or one of your recovery codes.</p>
            <label htmlFor="code">Code</label>
            <input id="code" className="input" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} autoFocus required />
            {error && <p className="auth-error" role="alert">{error}</p>}
            <button className="btn btn-primary" disabled={busy || !code.trim()}>{busy ? 'Checking…' : 'Continue'}</button>
            <button type="button" className="btn btn-secondary" onClick={() => { setStep({ kind: 'password' }); setCode(''); setError('') }}>Back</button>
          </form>
        )}
        {step.kind === 'password' && <p className="auth-switch">New to VaultSpec? <button className="link" onClick={onSignUp}>Create your address</button></p>}
        <button className="link auth-sample" onClick={onSample}>Look around with sample files instead</button>
      </div>
    </main>
  )
}

/** Waiting for the phone: VaultSpec Authenticator shows three numbers, and the person taps this one. */
function ApprovePhone({ name, phone, onApproved, onAgain, onCode, onBack, busy, error }: {
  name: string; phone: PhoneApproval; onApproved: () => void; onAgain: () => void; onCode: () => void; onBack: () => void
  busy: boolean; error: string
}) {
  const secondsLeft = () => Math.max(0, Math.round((Date.parse(phone.expiresAt) - Date.now()) / 1000))
  const [left, setLeft] = useState(secondsLeft)
  const [problem, setProblem] = useState('')

  useEffect(() => {
    let stopped = false
    let late = 0
    let timer: ReturnType<typeof setTimeout>
    const check = async () => {
      try {
        if (await phone.approved()) { if (!stopped) onApproved(); return }
      } catch (e) {
        const code = e instanceof AccountError ? e.code : ''
        // Denied or expired end the wait; anything else (offline, say) asks again
        if (code === 'approval_denied' || code === 'approval_expired' || code === 'login_expired') {
          if (!stopped) setProblem(code === 'approval_denied' ? 'The sign-in was denied on your phone.' : 'The request expired before it was approved.')
          return
        }
      }
      if (stopped) return
      if (Date.now() >= Date.parse(phone.expiresAt) && ++late > 5) { setProblem('The request expired before it was approved.'); return }
      timer = setTimeout(check, 2000)
    }
    timer = setTimeout(check, 1500)
    const tick = setInterval(() => setLeft(secondsLeft()), 1000)
    return () => { stopped = true; clearTimeout(timer); clearInterval(tick) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone.requestId])

  return (
    <div className="auth-form">
      <h1>{problem ? 'Not approved' : 'Approve on your phone'}</h1>
      <p className="muted">{problem || <>Open the notification from <b>VaultSpec Authenticator</b> and tap this number to sign in to VaultSpec Drive as <b>{name}</b>.</>}</p>
      {!problem && (
        <>
          <div aria-label={`Number ${phone.number}`} style={{ fontSize: 64, fontWeight: 650, letterSpacing: '-0.03em', textAlign: 'center', margin: '8px 0 0', fontVariantNumeric: 'tabular-nums' }}>{phone.number}</div>
          <p className="muted" aria-live="polite" style={{ textAlign: 'center' }}>{busy ? 'Signing in…' : `Waiting for your phone · ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`}</p>
        </>
      )}
      {error && <p className="auth-error" role="alert">{error}</p>}
      {problem && <button className="btn btn-primary" disabled={busy} onClick={onAgain}>Send a new request</button>}
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onCode}>Use a code instead</button>
      <button type="button" className="link" onClick={onBack}>Use a different account</button>
    </div>
  )
}
