import { useEffect, useMemo, useState } from 'react'
import { File, FileArchive, FileImage, FileSpreadsheet, FileText, FileVideo, FolderClosed, FolderSymlink, Music } from 'lucide-react'
import type { Node } from '../data'

export function bytes(n: number) {
  if (n < 1024) return `${n} B`
  const u = ['KB', 'MB', 'GB', 'TB']
  let i = -1
  do { n /= 1024; i++ } while (n >= 1024 && i < u.length - 1)
  return `${n >= 10 ? Math.round(n) : n.toFixed(1).replace(/\.0$/, '')} ${u[i]}`
}

export function when(iso: string) {
  const d = new Date(iso), now = new Date()
  const same = d.toDateString() === now.toDateString()
  if (same) return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })
}

type Look = { icon: typeof File; c: string; label: string }
export function look(n: Node): Look {
  if (n.kind === 'folder') return { icon: n.from || n.shares?.length ? FolderSymlink : FolderClosed, c: 'var(--folder)', label: 'Folder' }
  const t = n.type ?? ''
  if (t.startsWith('image/')) return { icon: FileImage, c: '#e07b39', label: 'Image' }
  if (t.startsWith('video/')) return { icon: FileVideo, c: '#9b6dff', label: 'Video' }
  if (t.startsWith('audio/')) return { icon: Music, c: '#e2445c', label: 'Audio' }
  if (t === 'application/pdf') return { icon: FileText, c: '#e5484d', label: 'PDF' }
  if (t.includes('spreadsheet') || t.includes('csv')) return { icon: FileSpreadsheet, c: '#30a46c', label: 'Spreadsheet' }
  if (t.includes('zip') || t.includes('compressed')) return { icon: FileArchive, c: '#a18072', label: 'Archive' }
  if (t.startsWith('text/') || t.includes('word')) return { icon: FileText, c: '#3e8bff', label: 'Document' }
  return { icon: File, c: 'var(--muted)', label: 'File' }
}

export function FileIcon({ node, size = 18 }: { node: Node; size?: number }) {
  const l = look(node)
  const I = l.icon
  return <span className="ficon" style={{ color: l.c }} aria-hidden><I size={size} /></span>
}

/** Grid tile: the thumbnail, decrypted here (sample art in the preview), or the type icon. */
export function Thumb({ node, load }: { node: Node; load?: (id: string) => Promise<Blob | null> }) {
  if (node.thumb && load) return <SealedThumb node={node} load={load} />
  if (node.art) return <span className="thumb art" style={{ background: `radial-gradient(120% 90% at 20% 15%, ${node.art[0]}, ${node.art[1]})` }} aria-hidden />
  if (node.blob && node.type?.startsWith('image/')) return <BlobImage blob={node.blob} />
  return <span className="thumb"><FileIcon node={node} size={34} /></span>
}

function BlobImage({ blob }: { blob: Blob }) {
  const url = useMemo(() => URL.createObjectURL(blob), [blob])
  useEffect(() => () => URL.revokeObjectURL(url), [url])
  return <span className="thumb"><img src={url} alt="" /></span>
}

export function Logo({ size = 30 }: { size?: number }) {
  return <img src="/logo.svg" width={size} height={size} alt="" style={{ borderRadius: size * 0.23 }} />
}

function SealedThumb({ node, load }: { node: Node; load: (id: string) => Promise<Blob | null> }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let gone = false, made: string | null = null
    load(node.id).then((b) => { if (b && !gone) { made = URL.createObjectURL(b); setUrl(made) } }).catch(() => {})
    return () => { gone = true; if (made) URL.revokeObjectURL(made) }
  }, [node.id, node.revisionId, load])
  return url ? <span className="thumb"><img src={url} alt="" /></span> : <span className="thumb"><FileIcon node={node} size={34} /></span>
}
