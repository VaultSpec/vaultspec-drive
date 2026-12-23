import { useMemo, useState } from 'react'
import { Copy, Link2, Lock, X } from 'lucide-react'
import { linkUrl, newLinkSecret } from '../crypto/vsd'
import type { Link, Node, Share } from '../data'
import { Dialog } from './Dialogs'

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const VAULTSPEC = /@(vaultspecmail\.com|vaultspec\.me)$/i
/** Addresses the sample directory knows; anything else at our domains "doesn't exist" here. */
const DIRECTORY = ['ravi@vaultspec.me', 'meera@vaultspecmail.com', 'kabir@vaultspecmail.com', 'priya@vaultspecmail.com', 'dev@vaultspec.me']

export function ShareDialog({ node, onClose, onChange, onCopied }: {
  node: Node; onClose: () => void; onChange: (p: Partial<Node>) => void; onCopied: () => void
}) {
  const [typing, setTyping] = useState('')
  const [role, setRole] = useState<Share['role']>('view')
  const [problem, setProblem] = useState<string | null>(null)
  const shares = node.shares ?? []
  const link = node.link ?? null
  const secret = useMemo(() => newLinkSecret(), [])
  const [password, setPassword] = useState('')

  const invite = () => {
    const email = typing.trim().toLowerCase()
    if (!EMAIL.test(email)) { setProblem('That isn’t an email address.'); return }
    if (!VAULTSPEC.test(email)) { setProblem('Only VaultSpec addresses can be invited, because the file is encrypted to their keys. Make a link instead and send it to them.'); return }
    if (!DIRECTORY.includes(email)) { setProblem(`${email} doesn’t exist.`); return }
    if (shares.some((s) => s.person.email === email)) { setProblem('Already shared with them.'); return }
    onChange({ shares: [...shares, { person: { name: email.split('@')[0], email }, role }] })
    setTyping(''); setProblem(null)
  }
  const setLink = (p: Partial<Link> | null) =>
    onChange({ link: p === null ? null : { id: link?.id ?? crypto.randomUUID(), secret: link?.secret ?? 'new', password: false, expires: null, downloads: null, opened: 0, ...link, ...p } })
  const url = link ? linkUrl('https://drive.vaultspec.me', link.id, secret) : ''

  return (
    <Dialog title={`Share “${node.name}”`} onClose={onClose} wide>
      <section className="share-sec" aria-label="People">
        <h3>People</h3>
        <form className="invite" onSubmit={(e) => { e.preventDefault(); invite() }}>
          <input className="input grow" placeholder="name@vaultspecmail.com" value={typing} aria-label="Address to share with" aria-invalid={!!problem}
            onChange={(e) => { setTyping(e.target.value); setProblem(null) }} />
          <select className="input role" aria-label="Their access" value={role} onChange={(e) => setRole(e.target.value as Share['role'])}>
            <option value="view">Can view</option><option value="edit">Can edit</option>
          </select>
          <button className="btn btn-primary" disabled={!typing.trim()}>Share</button>
        </form>
        {problem && <p className="problem" role="alert">{problem}</p>}
        <p className="hint"><Lock size={12} /> {node.kind === 'folder' ? 'The folder’s' : 'The file’s'} key is encrypted to their post-quantum address key, checked against its signature first. We can’t open it.</p>
        <ul className="people">
          <li><span className="avatar sm" style={{ background: '#3b6ea5' }}>AV</span><span className="grow"><b>You</b><span className="muted">Owner</span></span></li>
          {shares.map((s) => (
            <li key={s.person.email}>
              <span className="avatar sm" style={{ background: '#5b6478' }}>{s.person.name.slice(0, 2).toUpperCase()}</span>
              <span className="grow"><b className="truncate">{s.person.name}</b><span className="muted truncate">{s.person.email}</span></span>
              <select className="input role" aria-label={`${s.person.name}’s access`} value={s.role}
                onChange={(e) => onChange({ shares: shares.map((x) => x === s ? { ...x, role: e.target.value as Share['role'] } : x) })}>
                <option value="view">Can view</option><option value="edit">Can edit</option>
              </select>
              <button className="icon-btn" aria-label={`Stop sharing with ${s.person.name}`} onClick={() => onChange({ shares: shares.filter((x) => x !== s) })}><X size={15} /></button>
            </li>
          ))}
        </ul>
        {shares.length > 0 && <p className="hint">Removing someone stops new changes reaching them. Anything they already downloaded stays with them.</p>}
      </section>

      <section className="share-sec" aria-label="Link">
        <div className="row-between">
          <h3><Link2 size={15} /> Anyone with the link</h3>
          <button className="toggle" role="switch" aria-checked={!!link} aria-label="Anyone with the link" onClick={() => setLink(link ? null : {})} />
        </div>
        {link ? <>
          <div className="linkbox">
            <code className="truncate" title={url}>drive.vaultspec.me/s/{link.id.slice(0, 8)}…<b>#{url.split('#')[1].slice(0, 12)}…</b></code>
            <button className="btn btn-sm btn-secondary" onClick={() => { navigator.clipboard?.writeText(url); onCopied() }}><Copy size={14} />Copy link</button>
          </div>
          <p className="hint"><Lock size={12} /> The key is the part after #. Browsers never send it to our server, so only people with the whole link can open it.</p>
          <div className="link-opts">
            <label className="field"><span>Password <i className="faint">(optional)</i></span>
              <input className="input" type="password" autoComplete="new-password" placeholder="Add a password" value={password}
                onChange={(e) => { setPassword(e.target.value); setLink({ password: e.target.value.length > 0 }) }} /></label>
            <label className="field"><span>Expires</span>
              <select className="input" value={link.expires ? 'set' : 'never'} onChange={(e) => setLink({ expires: e.target.value === 'never' ? null : new Date(Date.now() + Number(e.target.value) * 864e5).toISOString() })}>
                <option value="never">Never</option><option value="1">In 1 day</option><option value="7">In 7 days</option><option value="30">In 30 days</option>
                {link.expires && <option value="set" disabled>On {new Date(link.expires).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</option>}
              </select></label>
            <label className="field"><span>Download limit</span>
              <select className="input" value={link.downloads ?? 0} onChange={(e) => setLink({ downloads: Number(e.target.value) || null })}>
                <option value={0}>No limit</option><option value={1}>1 download</option><option value={5}>5 downloads</option><option value={25}>25 downloads</option>
              </select></label>
          </div>
          {link.opened > 0 && <p className="hint">Opened {link.opened} {link.opened === 1 ? 'time' : 'times'}.</p>}
        </> : <p className="hint">Make a link to share with anyone, including people without VaultSpec.</p>}
      </section>
      <div className="dialog-actions"><button className="btn btn-secondary" onClick={onClose}>Done</button></div>
    </Dialog>
  )
}
