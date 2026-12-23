import { useEffect, useState } from 'react'
import { Download, RotateCcw, Trash2 } from 'lucide-react'
import type { Backend, Version } from '../backend'
import type { Node } from '../data'
import { bytes } from './bits'
import { Dialog } from './Dialogs'

/** A file's saved versions: open an older one, make it current again, or delete it. */
export function VersionsDialog({ node, backend, onClose, onError }: { node: Node; backend: Backend; onClose: () => void; onError: (e: Error) => void }) {
  const [list, setList] = useState<Version[] | null>(null)
  const load = () => backend.versions!(node.id).then(setList, onError)
  useEffect(() => { load() }, [node.id, node.revisionId])
  const act = (work: () => Promise<unknown>) => work().then(load, onError)
  const save = async (v: Version) => {
    const blob = await (backend as { open(id: string, p?: unknown, rev?: string): Promise<Blob> }).open(node.id, undefined, v.id)
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = node.name; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
  }
  // The size shown is the encrypted size: older versions' own sizes are sealed inside their manifests
  return (
    <Dialog title={`Versions of “${node.name}”`} onClose={onClose}>
      {!list ? <p className="muted">Loading…</p> : (
        <ul className="versions">
          {list.map((v) => (
            <li key={v.id}>
              <span className="grow">
                <b>{new Date(v.committedAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}{v.current ? ' · current' : ''}</b>
                <span className="muted truncate">{bytes(v.size)} encrypted{v.author ? ` · ${v.author}` : ''}</span>
              </span>
              <button className="icon-btn" aria-label={`Download the version from ${v.committedAt}`} onClick={() => save(v).catch(onError)}><Download size={16} /></button>
              {!v.current && <button className="icon-btn" aria-label="Make this the current version" title="Make current" onClick={() => act(() => backend.restoreVersion!(node.id, v.id))}><RotateCcw size={16} /></button>}
              {!v.current && <button className="icon-btn" aria-label="Delete this version" title="Delete" onClick={() => act(() => backend.deleteVersion!(node.id, v.id))}><Trash2 size={16} /></button>}
            </li>
          ))}
        </ul>
      )}
      <p className="hint">Uploading a file with the same name into the same folder saves a new version. The 25 newest are kept.</p>
      <div className="dialog-actions"><button className="btn btn-secondary" onClick={onClose}>Done</button></div>
    </Dialog>
  )
}
