import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, Lock, Share2, X } from 'lucide-react'
import type { Node } from '../data'
import { FileIcon, bytes, look, when } from './bits'

/** Types the browser can show; anything else is offered as a download. */
const showable = (t: string, name: string) => /^(image|video|audio)\//.test(t) || t === 'application/pdf' || t.startsWith('text/') || /\.(txt|md|csv|json)$/i.test(name)
const PREVIEW_MAX = 300 * 1024 * 1024

export function Preview({ node, siblings, onClose, onGo, onDownload, onShare, load }: {
  node: Node; siblings: Node[]; onClose: () => void; onGo: (id: string) => void; onDownload: (n: Node) => void; onShare?: (n: Node) => void
  load?: (n: Node) => Promise<Blob>
}) {
  const i = siblings.findIndex((s) => s.id === node.id)
  const prev = i > 0 ? siblings[i - 1] : undefined, next = i >= 0 && i < siblings.length - 1 ? siblings[i + 1] : undefined
  const [opened, setOpened] = useState<{ id: string; blob: Blob } | { id: string; error: string } | null>(null)
  const wanted = !node.blob && !node.art && !node.text && !!load && showable(node.type ?? '', node.name) && (node.size ?? 0) <= PREVIEW_MAX
  useEffect(() => {
    if (!wanted) return
    let gone = false
    setOpened(null)
    load!(node).then((blob) => { if (!gone) setOpened({ id: node.id, blob }) }, (e) => { if (!gone) setOpened({ id: node.id, error: (e as Error).message }) })
    return () => { gone = true }
  }, [node.id, node.revisionId, wanted])
  const blob = node.blob ?? (opened && opened.id === node.id && 'blob' in opened ? opened.blob : null)
  const failed = opened && opened.id === node.id && 'error' in opened ? opened.error : null
  const url = useMemo(() => blob ? URL.createObjectURL(blob) : null, [blob])
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowLeft' && prev) onGo(prev.id)
      else if (e.key === 'ArrowRight' && next) onGo(next.id)
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [prev, next, onClose, onGo])
  const t = node.type ?? ''

  let body: React.ReactNode
  if (node.art) body = <div className="pv-img art" style={{ background: `radial-gradient(120% 90% at 20% 15%, ${node.art[0]}, ${node.art[1]})` }} role="img" aria-label={`Sample picture: ${node.name}`} />
  else if (url && t.startsWith('image/')) body = <img className="pv-img" src={url} alt={node.name} />
  else if (url && t.startsWith('video/')) body = <video className="pv-img" src={url} controls />
  else if (url && t.startsWith('audio/')) body = <audio src={url} controls />
  else if (url && t === 'application/pdf') body = <iframe className="pv-doc" src={url} title={node.name} />
  else if (node.text) body = <pre className="pv-text">{node.text}</pre>
  else if (url && blob && (t.startsWith('text/') || /\.(txt|md|csv|json)$/i.test(node.name))) body = <TextBlob blob={blob} />
  else if (failed) body = <div className="pv-none"><FileIcon node={node} size={48} /><b>Couldn’t open this file</b><span className="muted">{failed}</span></div>
  else if (wanted) body = <div className="pv-none"><span className="spinner" aria-hidden /><b>Decrypting on this device…</b></div>
  else body = <div className="pv-none"><FileIcon node={node} size={48} /><b>No preview for this {look(node).label.toLowerCase()}</b><span className="muted">Download it to open it on this device.</span></div>

  return (
    <div className="preview" role="dialog" aria-modal="true" aria-label={`Preview: ${node.name}`}>
      <header className="pv-h">
        <button className="icon-btn" aria-label="Close preview" onClick={onClose}><X size={18} /></button>
        <FileIcon node={node} />
        <span className="grow"><b className="truncate">{node.name}</b><span className="muted">{bytes(node.size ?? 0)} · {when(node.modified)}{node.chunks ? ` · ${node.chunks} encrypted ${node.chunks === 1 ? 'chunk' : 'chunks'}` : ''}</span></span>
        {onShare && !node.from && <button className="pill" onClick={() => onShare(node)}><Share2 size={15} />Share</button>}
        <button className="pill" onClick={() => onDownload(node)}><Download size={15} />Download</button>
      </header>
      <div className="pv-body">
        {prev && <button className="pv-nav l icon-btn" aria-label={`Previous: ${prev.name}`} onClick={() => onGo(prev.id)}><ChevronLeft size={22} /></button>}
        {body}
        {next && <button className="pv-nav r icon-btn" aria-label={`Next: ${next.name}`} onClick={() => onGo(next.id)}><ChevronRight size={22} /></button>}
      </div>
      <footer className="pv-f"><Lock size={12} /> Decrypted in this tab. {node.art || node.text ? 'Sample file.' : ''}</footer>
    </div>
  )
}

function TextBlob({ blob }: { blob: Blob }) {
  const text = useMemo(() => ({ v: '' }), [blob])
  return <pre className="pv-text" ref={(el) => { if (el && !text.v) blob.slice(0, 200_000).text().then((s) => { text.v = s; el.textContent = s }) }} />
}
