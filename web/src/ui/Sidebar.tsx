import { Clock, FolderClosed, Link2, LogOut, Monitor, Moon, Plus, Star, Sun, Trash2, Users } from 'lucide-react'
import type { Person } from '../data'
import { bytes } from './bits'

export type View =
  | { kind: 'files'; folder: string }
  | { kind: 'recent' } | { kind: 'starred' } | { kind: 'shared' } | { kind: 'links' } | { kind: 'trash' }

export function Sidebar({ view, go, used, mail, total, plan, onPlans, theme, setTheme, onNew, counts, live, me, onSignOut }: {
  view: View; go: (v: View) => void; used: number; mail: number; total: number; live: boolean; me: Person; onSignOut?: () => void
  /** The plan's name, e.g. Free or 1 TB */
  plan: string
  /** Opens the plans (only when they can be bought) */
  onPlans?: () => void
  theme: 'system' | 'light' | 'dark'; setTheme: (t: 'system' | 'light' | 'dark') => void
  onNew: (r: DOMRect) => void; counts: { shared: number; trash: number }
}) {
  const places: [View, string, React.ReactNode, number?][] = [
    [{ kind: 'files', folder: 'root' }, 'My files', <FolderClosed size={17} />],
    [{ kind: 'recent' }, 'Recent', <Clock size={17} />],
    [{ kind: 'starred' }, 'Starred', <Star size={17} />],
    [{ kind: 'shared' }, 'Shared with me', <Users size={17} />, counts.shared],
    [{ kind: 'links' }, 'Shared by me', <Link2 size={17} />],
    [{ kind: 'trash' }, 'Trash', <Trash2 size={17} />],
  ]
  // Starring isn't kept for your real drive yet
  const items = places.filter(([v]) => !live || v.kind !== 'starred')
  const all = used + mail
  const pct = Math.min(100, (all / total) * 100)
  const level = pct >= 100 ? 'full' : pct >= 80 ? 'warn' : ''
  return (
    <aside className="side" aria-label="Drive">
      <div className="brand"><img src="/logo.svg" width="28" height="28" alt="" />VaultSpec Drive</div>
      <button className="btn btn-primary" aria-haspopup="menu" onClick={(e) => onNew(e.currentTarget.getBoundingClientRect())}><Plus size={17} />New</button>
      <nav aria-label="Places">
        {items.map(([v, label, icon, count]) => (
          <button key={label} className="nav" aria-current={view.kind === v.kind ? 'page' : undefined} onClick={() => go(v)}>
            {icon}<span>{label}</span>{count ? <span className="count">{count}</span> : null}
          </button>
        ))}
      </nav>
      <div className="side-foot">
        <div className={`storage ${level}`} aria-label="Storage">
          <div className="storage-top"><b>Storage</b><span className="muted num">{bytes(all)} of {bytes(total)}</span></div>
          <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={total} aria-valuenow={all} aria-label={`${bytes(all)} of ${bytes(total)} used`}>
            <span className="m-drive" style={{ width: `${Math.min(100, (used / total) * 100)}%` }} />
            <span className="m-mail" style={{ width: `${Math.min(100 - (used / total) * 100, (mail / total) * 100)}%` }} />
          </div>
          <div className="legend"><span><i className="m-drive" />Drive {bytes(used)}</span><span><i className="m-mail" />Mail {bytes(mail)}</span></div>
          <p className="faint">{total ? `${plan} plan. Drive and Mail share one storage pool.` : ''}</p>
          {onPlans && <button className="btn btn-sm btn-secondary plans-btn" onClick={onPlans}>{level ? 'Get more storage' : 'Storage plans'}</button>}
        </div>
        <div className="addr">
          <span className="avatar" style={{ background: '#3b6ea5' }}>{initials(me.name)}</span>
          <span className="grow"><b className="truncate">{me.name}</b><span className="muted truncate">{me.email}</span></span>
          {onSignOut && <button className="icon-btn" aria-label="Sign out" title="Sign out" onClick={onSignOut}><LogOut size={16} /></button>}
        </div>
        <div className="appearance">Appearance
          <div className="seg" role="group" aria-label="Appearance">
            <button aria-pressed={theme === 'system'} aria-label="Same as system" onClick={() => setTheme('system')}><Monitor size={13} /></button>
            <button aria-pressed={theme === 'light'} aria-label="Light" onClick={() => setTheme('light')}><Sun size={13} /></button>
            <button aria-pressed={theme === 'dark'} aria-label="Dark" onClick={() => setTheme('dark')}><Moon size={13} /></button>
          </div>
        </div>
      </div>
    </aside>
  )
}

const initials = (name: string) => name.split(/[\s.@_-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?'
