import { useEffect, useState } from 'react'
import { Copy, Link2, Lock, X } from 'lucide-react'
import type { LinkOptions, Sharer } from '../backend'
import type { Node, Share } from '../data'
import { Dialog } from './Dialogs'

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const VAULTSPEC = /@(vaultspecmail\.com|vaultspec\.me)$/i
const DAYS = (n: number) => new Date(Date.now() + n * 864e5).toISOString()

export function ShareDialog({ node, sharer, live, onClose, onCopied }: {
  node: Node; sharer: Sharer; live: boolean; onClose: () => void; onCopied: () => void
}) {
  const [typing, setTyping] = useState('')
  const [role, setRole] = useState<Share['role']>('view')
  const [problem, setProblem] = useState<{ text: string; at: 'people' | 'link' } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const shares = node.shares ?? []
  const link = node.link ?? null
  const [url, setUrl] = useState<string | null>(null)
  // A new link's settings, before it's made (a password can only be set then)
  const [making, setMaking] = useState<LinkOptions | null>(null)

  useEffect(() => {
    if (!link) { setUrl(null); return }
    let gone = false
    sharer.linkUrl(node.id).then((u) => { if (!gone) setUrl(u) }, () => {})
    return () => { gone = true }
  }, [link?.id, node.id, sharer])

  /** Runs a change; a problem shows under the part it came from. */
  const run = async (what: string, work: () => Promise<unknown>) => {
    setBusy(what); setProblem(null)
    const at = what === 'invite' || what === 'role' || what.startsWith('remove:') ? 'people' : 'link'
    try { await work() } catch (e) { setProblem({ text: (e as Error).message || 'That didn’t work. Try again.', at }) } finally { setBusy(null) }
  }

  const invite = () => {
    const email = typing.trim().toLowerCase()
    const say = (text: string) => setProblem({ text, at: 'people' })
    if (!EMAIL.test(email)) { say('That isn’t an email address.'); return }
    if (!VAULTSPEC.test(email)) { say('Only VaultSpec addresses can be invited, because the file is encrypted to their keys. Make a link instead and send it to them.'); return }
    if (shares.some((s) => s.person.email === email)) { say('Already shared with them.'); return }
    run('invite', async () => { await sharer.shareWith(node.id, email, role); setTyping('') })
  }
  const copy = (u: string) => { navigator.clipboard?.writeText(u); onCopied() }

  const display = url ? url.replace(/^https?:\/\//, '') : ''
  const [base, key] = display.split('#')

  return (
    <Dialog title={`Share “${node.name}”`} onClose={onClose} wide>
      <section className="share-sec" aria-label="People">
        <h3>People</h3>
        <form className="invite" onSubmit={(e) => { e.preventDefault(); invite() }}>
          <input className="input grow" placeholder="name@vaultspecmail.com" value={typing} aria-label="Address to share with" aria-invalid={problem?.at === 'people'}
            onChange={(e) => { setTyping(e.target.value); setProblem(null) }} disabled={busy === 'invite'} />
          <select className="input role" aria-label="Their access" value={role} onChange={(e) => setRole(e.target.value as Share['role'])}>
            <option value="view">Can view</option><option value="edit">Can edit</option>
          </select>
          <button className="btn btn-primary" disabled={!typing.trim() || !!busy}>{busy === 'invite' ? 'Sharing…' : 'Share'}</button>
        </form>
        {problem?.at === 'people' && <p className="problem" role="alert">{problem.text}</p>}
        <p className="hint"><Lock size={12} /> {node.kind === 'folder' ? 'The folder’s' : 'The file’s'} key is encrypted to their post-quantum address key, checked against its signature first. We can’t open it.</p>
        <ul className="people">
          <li><span className="avatar sm" style={{ background: '#3b6ea5' }}>You</span><span className="grow"><b>You</b><span className="muted">Owner</span></span></li>
          {shares.map((s) => (
            <li key={s.person.email}>
              <span className="avatar sm" style={{ background: '#5b6478' }}>{s.person.name.slice(0, 2).toUpperCase()}</span>
              <span className="grow"><b className="truncate">{s.person.name}</b><span className="muted truncate">{s.person.email}</span></span>
              <select className="input role" aria-label={`${s.person.name}’s access`} value={s.role} disabled={!!busy}
                onChange={(e) => run('role', () => sharer.setRole(node.id, s.person.email, e.target.value as Share['role']))}>
                <option value="view">Can view</option><option value="edit">Can edit</option>
              </select>
              <button className="icon-btn" aria-label={`Stop sharing with ${s.person.name}`} disabled={!!busy}
                onClick={() => run(`remove:${s.person.email}`, () => sharer.unshare(node.id, s.person.email))}><X size={15} /></button>
            </li>
          ))}
        </ul>
        {busy?.startsWith('remove:') && <p className="hint" role="status">Stopping, and giving {node.kind === 'folder' ? 'the folder and everything in it' : 'the file'} new keys…</p>}
        {shares.length > 0 && !busy && <p className="hint">Removing someone stops it reaching them at once, and {live ? 'new keys are made for it on this device' : 'it gets new keys'}, so nothing written later opens with what they kept. Anything they already downloaded stays with them.</p>}
      </section>

      <section className="share-sec" aria-label="Link">
        <div className="row-between">
          <h3><Link2 size={15} /> Anyone with the link</h3>
          <button className="toggle" role="switch" aria-checked={!!link || !!making} aria-label="Anyone with the link" disabled={!!busy}
            onClick={() => { if (link) run('unlink', () => sharer.removeLink(node.id)); else setMaking(making ? null : {}) }} />
        </div>
        {link ? <>
          <div className="linkbox">
            <code className="truncate" title={url ?? ''}>{url ? <>{base.length > 34 ? `${base.slice(0, 34)}…` : base}<b>#{key.slice(0, 12)}…</b></> : 'Opening the link…'}</code>
            <button className="btn btn-sm btn-secondary" disabled={!url} onClick={() => url && copy(url)}><Copy size={14} />Copy link</button>
          </div>
          <p className="hint"><Lock size={12} /> The key is the part after #. Browsers never send it to our server, so only people with the whole link can open it.</p>
          <div className="link-opts">
            <div className="field"><span>Password</span><p className="static">{link.password ? 'Needs a password' : 'No password'}</p></div>
            <label className="field"><span>Expires</span>
              <select className="input" value={link.expires ? 'set' : 'never'} disabled={!!busy}
                onChange={(e) => run('expiry', () => sharer.updateLink(node.id, { expiresAt: e.target.value === 'never' ? null : DAYS(Number(e.target.value)) }))}>
                <option value="never">Never</option><option value="1">In 1 day</option><option value="7">In 7 days</option><option value="30">In 30 days</option>
                {link.expires && <option value="set" disabled>On {new Date(link.expires).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</option>}
              </select></label>
            <label className="field"><span>Download limit</span>
              <select className="input" value={link.downloads ?? 0} disabled={!!busy}
                onChange={(e) => run('limit', () => sharer.updateLink(node.id, { maxDownloads: Number(e.target.value) || null }))}>
                <option value={0}>No limit</option>
                {[1, 5, 25].map((n) => <option key={n} value={n}>{n} {n === 1 ? 'download' : 'downloads'}</option>)}
                {link.downloads && ![1, 5, 25].includes(link.downloads) && <option value={link.downloads}>{link.downloads} downloads</option>}
              </select></label>
          </div>
          <p className="hint">{link.opened > 0 ? `Opened ${link.opened} ${link.opened === 1 ? 'time' : 'times'}. ` : ''}To change the password, turn the link off and make a new one; the old link stops working.</p>
        </> : making ? <>
          <div className="link-opts">
            <label className="field"><span>Password <i className="faint">(optional)</i></span>
              <input className="input" type="password" autoComplete="new-password" placeholder="Add a password" value={making.password ?? ''}
                onChange={(e) => setMaking({ ...making, password: e.target.value })} /></label>
            <label className="field"><span>Expires</span>
              <select className="input" value={making.expiresAt ? String(Math.round((Date.parse(making.expiresAt) - Date.now()) / 864e5)) : 'never'}
                onChange={(e) => setMaking({ ...making, expiresAt: e.target.value === 'never' ? null : DAYS(Number(e.target.value)) })}>
                <option value="never">Never</option><option value="1">In 1 day</option><option value="7">In 7 days</option><option value="30">In 30 days</option>
              </select></label>
            <label className="field"><span>Download limit</span>
              <select className="input" value={making.maxDownloads ?? 0} onChange={(e) => setMaking({ ...making, maxDownloads: Number(e.target.value) || null })}>
                <option value={0}>No limit</option><option value={1}>1 download</option><option value={5}>5 downloads</option><option value={25}>25 downloads</option>
              </select></label>
          </div>
          <div className="row-between">
            <p className="hint">{making.password ? 'People need the password as well as the link. Send it separately.' : 'Anyone with the link can open it.'}</p>
            <button className="btn btn-primary" disabled={!!busy} onClick={() => run('link', async () => {
              const u = await sharer.makeLink(node.id, { ...making, password: making.password || undefined })
              setMaking(null); setUrl(u); copy(u)
            })}>{busy === 'link' ? (making.password ? 'Protecting…' : 'Making…') : 'Make link and copy'}</button>
          </div>
        </> : <p className="hint">Make a link to share with anyone, including people without VaultSpec.</p>}
        {problem?.at === 'link' && <p className="problem" role="alert">{problem.text}</p>}
      </section>
      <div className="dialog-actions"><button className="btn btn-secondary" onClick={onClose} disabled={busy?.startsWith('remove:')}>Done</button></div>
    </Dialog>
  )
}
