import { useEffect, useRef, useState } from 'react'
import { ChevronRight, FolderClosed, X } from 'lucide-react'
import { ROOT, type Node } from '../data'

/** A modal dialog on the native <dialog> element: focus is trapped and Escape closes it. */
export function Dialog({ title, onClose, wide, children }: { title: string; onClose: () => void; wide?: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { const d = ref.current; d?.showModal(); return () => d?.close() }, [])
  return (
    <dialog ref={ref} className={`dialog${wide ? ' wide' : ''}`} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose() }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="dialog-in">
        <div className="dialog-h"><h2>{title}</h2><button className="icon-btn" aria-label="Close" onClick={onClose}><X size={17} /></button></div>
        {children}
      </div>
    </dialog>
  )
}

export function MoveDialog({ nodes, moving, onClose, onMove }: { nodes: Node[]; moving: string[]; onClose: () => void; onMove: (to: string) => void }) {
  const [at, setAt] = useState(ROOT)
  const byId = new Map(nodes.map((n) => [n.id, n]))
  // A folder can't go inside itself or its own subfolders
  const blocked = new Set<string>()
  const block = (id: string) => { blocked.add(id); nodes.filter((n) => n.parent === id).forEach((n) => block(n.id)) }
  moving.forEach(block)
  const folders = nodes.filter((n) => n.kind === 'folder' && !n.trashed && !n.from && n.parent === at && !blocked.has(n.id))
  const trail: Node[] = []
  for (let n = byId.get(at); n; n = n.parent ? byId.get(n.parent) : undefined) trail.unshift(n)
  const same = moving.every((id) => (byId.get(id)?.parent ?? ROOT) === at)
  return (
    <Dialog title={moving.length === 1 ? `Move “${byId.get(moving[0])?.name}”` : `Move ${moving.length} items`} onClose={onClose}>
      <nav className="crumbs small" aria-label="Destination">
        <button className="crumb" onClick={() => setAt(ROOT)}>My files</button>
        {trail.map((n) => <span key={n.id} className="crumb-wrap"><ChevronRight size={14} className="faint" /><button className="crumb" onClick={() => setAt(n.id)}>{n.name}</button></span>)}
      </nav>
      <ul className="picker">
        {folders.length === 0 && <li className="faint pad">No folders inside.</li>}
        {folders.map((f) => <li key={f.id}><button className="mi" onClick={() => setAt(f.id)}><FolderClosed size={16} style={{ color: 'var(--folder)' }} />{f.name}<ChevronRight size={15} className="faint push" /></button></li>)}
      </ul>
      <p className="hint">Moving re-encrypts only the item’s key for its new folder; the file itself doesn’t move or re-upload.</p>
      <div className="dialog-actions">
        <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={same} onClick={() => onMove(at)}>Move here</button>
      </div>
    </Dialog>
  )
}
