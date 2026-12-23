import { useEffect, useState } from 'react'
import { AccountError, nameFormatProblem, nameProblemText, type Domain, type SignedIn } from '../account'
import { Logo } from '../ui/bits'
import { accounts } from './api'

const DOMAINS: Domain[] = ['vaultspecmail.com', 'vaultspec.me']
type NameCheck = { state: 'idle' | 'checking' } | { state: 'ok'; address: string } | { state: 'bad'; text: string }
type Made = SignedIn & { recoveryKey: string }

/**
 * A VaultSpec account made here, the same as in Pass: a username, a password that never leaves this device, and
 * keys made on it. The username comes with an address on both domains. The recovery key is shown once.
 */
export function SignUp({ onDone, onSignIn }: { onDone: (s: SignedIn) => Promise<void>; onSignIn: () => void }) {
  const [name, setName] = useState('')
  const [domain, setDomain] = useState<Domain>('vaultspecmail.com')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [check, setCheck] = useState<NameCheck>({ state: 'idle' })
  const [step, setStep] = useState('')
  const [error, setError] = useState('')
  const [made, setMade] = useState<Made | null>(null)

  useEffect(() => {
    const typed = name.trim()
    if (!typed) return setCheck({ state: 'idle' })
    const problem = nameFormatProblem(typed)
    if (problem) return setCheck({ state: 'bad', text: nameProblemText[problem] })
    setCheck({ state: 'checking' })
    let live = true
    const timer = setTimeout(async () => {
      try {
        const r = await accounts.checkName(typed)
        if (!live) return
        setCheck(r.status === 'available' ? { state: 'ok', address: `${r.name}@${domain}` }
          : r.status === 'taken' ? { state: 'bad', text: 'That name is taken. Try another.' }
          : { state: 'bad', text: nameProblemText[r.problem] })
      } catch {
        if (live) setCheck({ state: 'idle' })
      }
    }, 350)
    return () => { live = false; clearTimeout(timer) }
  }, [name, domain])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (password.length < 10) return setError('Use at least 10 characters.')
    if (password !== confirm) return setError('The passwords don’t match.')
    setError('')
    try {
      const r = await accounts.signUp({
        name: name.trim(), domain, password,
        onStep: (s) => setStep(s === 'checking' ? 'Checking you’re not a bot…' : s === 'keys' ? 'Making your keys…' : 'Creating your account…'),
      })
      setMade(r)
    } catch (err) {
      const status = err instanceof AccountError ? err.status : 0
      setError(status === 429 ? 'Too many tries. Wait a minute and try again.'
        : status === 409 ? 'That name was just taken. Try another.'
        : (err as Error).message || 'Something went wrong. Try again.')
    } finally { setStep('') }
  }

  if (made) return <RecoveryKey made={made} onDone={onDone} />

  const other = DOMAINS.find((d) => d !== domain)!
  const lower = name.trim().toLowerCase()
  return (
    <main className="auth">
      <div className="auth-card">
        <div className="brand"><Logo size={34} /><span>VaultSpec Drive</span></div>
        <form onSubmit={submit} className="auth-form">
          <h1>Create your address</h1>
          <p className="muted">One VaultSpec account for Drive, Mail, Pass and Authenticator. Your keys are made on this device.</p>
          <label htmlFor="su-name">Username</label>
          <div className="name-field">
            <input id="su-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="yourname"
              autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={32} autoFocus required />
            <span className="name-at" aria-hidden="true">@</span>
            <select className="input" value={domain} onChange={(e) => setDomain(e.target.value as Domain)} aria-label="Domain">
              {DOMAINS.map((d) => <option key={d}>{d}</option>)}
            </select>
          </div>
          <p className={`field-hint${check.state === 'ok' ? ' ok' : check.state === 'bad' ? ' bad' : ''}`} aria-live="polite">
            {check.state === 'ok' ? <>{check.address} is yours to take. {lower}@{other} comes with it.</>
              : check.state === 'bad' ? check.text
              : check.state === 'checking' ? 'Checking…'
              : 'Letters, digits and . - _ · 3 to 32 characters.'}
          </p>
          <label htmlFor="su-password">Password</label>
          <input id="su-password" className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          <p className="field-hint">At least 10 characters. It never reaches VaultSpec, so we can’t reset it.</p>
          <label htmlFor="su-confirm">Type it again</label>
          <input id="su-confirm" className="input" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
          {error && <p className="auth-error" role="alert">{error}</p>}
          <button className="btn btn-primary" disabled={!!step || check.state !== 'ok' || !password || !confirm}>{step || 'Create account'}</button>
          <p className="field-hint center">By creating an account, you agree to the <a className="link" href="https://vaultspec.me/terms/" target="_blank" rel="noreferrer">terms</a> and <a className="link" href="https://vaultspec.me/privacy/" target="_blank" rel="noreferrer">privacy policy</a>.</p>
        </form>
        <p className="auth-switch">Already have an account? <button className="link" onClick={onSignIn}>Sign in</button></p>
      </div>
    </main>
  )
}

/** Shown once: the only way back in without the password. Nothing continues until it's saved. */
function RecoveryKey({ made, onDone }: { made: Made; onDone: (s: SignedIn) => Promise<void> }) {
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const address = made.account.addresses.find((a) => a.main)?.address ?? made.account.username ?? ''

  const download = () => {
    const text = `VaultSpec recovery kit\n\nAccount: ${address}\nRecovery key: ${made.recoveryKey}\n\nKeep this somewhere safe and offline. If you forget your password, it gets you back into your VaultSpec account and every VaultSpec app, your files included.\n`
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    a.download = 'VaultSpec Recovery Kit.txt'
    a.click()
    URL.revokeObjectURL(a.href)
  }
  const copy = async () => { await navigator.clipboard.writeText(made.recoveryKey); setCopied(true); setTimeout(() => setCopied(false), 1600) }
  const finish = async () => {
    setBusy(true); setError('')
    try { await onDone(made) } catch (e) { setError((e as Error).message || 'Something went wrong. Try again.'); setBusy(false) }
  }

  return (
    <main className="auth">
      <div className="auth-card">
        <div className="brand"><Logo size={34} /><span>VaultSpec Drive</span></div>
        <div className="auth-form">
          <h1>Save your recovery key</h1>
          <p className="muted">If you forget your password, this key gets you back into <b>{address}</b>. We can’t reset it for you.</p>
          <div className="recovery-key" aria-label="Recovery key">{made.recoveryKey}</div>
          <div className="recovery-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={download}>Download</button>
          </div>
          <label className="check">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
            <span>I’ve saved my recovery key somewhere safe.</span>
          </label>
          {error && <p className="auth-error" role="alert">{error}</p>}
          <button className="btn btn-primary" disabled={!saved || busy} onClick={finish}>{busy ? 'Opening your files…' : 'Open my files'}</button>
        </div>
      </div>
    </main>
  )
}
