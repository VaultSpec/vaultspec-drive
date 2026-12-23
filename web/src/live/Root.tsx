import { useEffect, useMemo, useState } from 'react'
import { App } from '../App'
import type { SignedIn } from '../account'
import { SampleDrive } from '../sample'
import { LiveDrive } from './drive'
import { PublicLink } from './PublicLink'
import { SignIn } from './SignIn'
import { SignUp } from './SignUp'

type Mode = { kind: 'loading' } | { kind: 'signin' } | { kind: 'signup' } | { kind: 'sample' } | { kind: 'live'; drive: LiveDrive }

const SAMPLE = 'vaultspec-drive-sample'

export function Root() {
  // A shared link opens on its own: no account, nothing from this browser's session
  if (location.pathname.startsWith('/s/')) return <PublicLink />
  return <App_ />
}

function App_() {
  const [mode, setMode] = useState<Mode>({ kind: 'loading' })
  const sample = useMemo(() => new SampleDrive(), [])

  useEffect(() => {
    if (location.hash === '#signup') sessionStorage.removeItem(SAMPLE)
    LiveDrive.resume().then((drive) => setMode(drive ? { kind: 'live', drive } : sessionStorage.getItem(SAMPLE) ? { kind: 'sample' } : { kind: location.hash === '#signup' ? 'signup' : 'signin' }))
  }, [])

  if (mode.kind === 'loading') return <main className="auth"><p className="muted">Opening…</p></main>
  const open = async (signedIn: SignedIn) => { history.replaceState(null, '', location.pathname); setMode({ kind: 'live', drive: await LiveDrive.start(signedIn) }) }
  if (mode.kind === 'signup') return <SignUp onDone={open} onSignIn={() => { history.replaceState(null, '', location.pathname); setMode({ kind: 'signin' }) }} />
  if (mode.kind === 'signin') return (
    <SignIn
      onSignedIn={open}
      onSignUp={() => { history.replaceState(null, '', '#signup'); setMode({ kind: 'signup' }) }}
      onSample={() => { sessionStorage.setItem(SAMPLE, '1'); setMode({ kind: 'sample' }) }}
    />
  )
  if (mode.kind === 'sample') return <App backend={sample} onSignOut={() => { sessionStorage.removeItem(SAMPLE); location.reload() }} />
  return <App key={mode.drive.account.id} backend={mode.drive} onSignOut={async () => { await mode.drive.signOut(); location.reload() }} />
}
