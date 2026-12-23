import { useState } from 'react'
import { AccountError, type SignedIn } from '../account'
import { Logo } from '../ui/bits'
import { accounts } from './api'

type Step = { kind: 'password' } | { kind: 'code'; complete: (code: string) => Promise<SignedIn> }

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
      if (r.status === 'two_factor_required') { setStep({ kind: 'code', complete: r.complete }); return }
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
