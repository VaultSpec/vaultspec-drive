// A shared link, opened by anyone: no account. The key is the part of the address after #, which the browser never
// sends; everything is decrypted here.
import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Download, Eye, Folder, Lock } from 'lucide-react'
import { contentKey, keyForEpoch, linkKey, linkPasswordKey, openLinkNodeKey, openManifest, openMeta, openNodeKey, type Meta } from '../crypto/vsd'
import { unb64, type Envelope } from '../crypto/vsp'
import type { Node } from '../data'
import { Logo, FileIcon, bytes } from '../ui/bits'
import { Preview } from '../ui/Preview'
import { Crypto } from './drive'

const API = '/drive-api'
interface PublicRow { id: string; parentId: string | null; kind: 'folder' | 'file'; nodeKey: Envelope | null; meta: Envelope; revision: { id: string; size: number; committedAt: string } | null; updatedAt: string }
interface Info { link: { id: string; salt: string | null; expiresAt: string | null; downloadsLeft: number | null }; node: PublicRow; nodeKey: Envelope }
interface Item { row: PublicRow; key: Uint8Array; meta: Meta }

class LinkError extends Error { constructor(public status: number, public code: string, message: string) { super(message) } }

async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(API + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const out = await r.json().catch(() => ({}))
  if (!r.ok) throw new LinkError(r.status, out.error ?? 'error', out.message ?? 'Something went wrong.')
  return out as T
}

/** Reads /s/<id>#<secret> from the address bar. */
function fromAddress(): { id: string; secret: Uint8Array } | null {
  const m = /^\/s\/([0-9a-f-]{36})$/.exec(location.pathname)
  try {
    const secret = unb64(location.hash.slice(1))
    return m && secret.length === 32 ? { id: m[1], secret } : null
  } catch { return null }
}

export function PublicLink() {
  const at = useMemo(fromAddress, [])
  const [info, setInfo] = useState<Info | null>(null)
  const [problem, setProblem] = useState<string | null>(at ? null : 'This link is incomplete. Make sure you copied all of it, including the part after #.')
  const [root, setRoot] = useState<Item | null>(null)
  const [password, setPassword] = useState('')
  const [unlocking, setUnlocking] = useState(false)
  const [wrong, setWrong] = useState(false)
  const crypto = useRef<Crypto | null>(null)

  useEffect(() => {
    if (!at) return
    call<Info>(`/v1/public/links/${at.id}`).then((i) => {
      setInfo(i)
      if (!i.link.salt) unlock(i, undefined)
    }, (e) => setProblem(message(e)))
    return () => crypto.current?.stop()
  }, [])

  async function unlock(i: Info, pw: string | undefined) {
    setUnlocking(true); setWrong(false)
    // Let "Unlocking…" paint: the password key takes a moment (Argon2id, 64 MiB) on purpose
    await new Promise((r) => setTimeout(r, 30))
    try {
      const key = linkKey(at!.secret, at!.id, i.link.salt ? linkPasswordKey(pw ?? '', unb64(i.link.salt)) : undefined)
      const nodeKey = await openLinkNodeKey(key, i.nodeKey, at!.id, i.node.id)
      setRoot({ row: i.node, key: nodeKey, meta: await openMeta(nodeKey, i.node.meta, i.node.id) })
    } catch {
      if (i.link.salt) setWrong(true)
      else setProblem('This link doesn’t open. Make sure you copied all of it, including the part after #.')
    } finally { setUnlocking(false) }
  }

  if (!crypto.current && root) crypto.current = new Crypto()

  return (
    <main className="auth public">
      <div className="auth-card public-card">
        <div className="brand"><Logo size={30} /><b>VaultSpec Drive</b></div>
        {problem ? <>
          <h1>This link doesn’t work</h1>
          <p className="muted">{problem}</p>
        </> : !info ? <p className="muted">Opening…</p> : !root ? (
          <form className="auth-form" onSubmit={(e) => { e.preventDefault(); unlock(info, password) }}>
            <h1>This link needs a password</h1>
            <p className="muted">Ask the person who sent it. The password is part of the key, so we can’t check it or reset it.</p>
            <label className="field"><span>Password</span>
              <input className="input" type="password" autoFocus autoComplete="off" value={password} aria-invalid={wrong}
                onChange={(e) => { setPassword(e.target.value); setWrong(false) }} /></label>
            {wrong && <p className="auth-error" role="alert">That password doesn’t open it.</p>}
            <button className="btn btn-primary" disabled={!password || unlocking}>{unlocking ? 'Unlocking…' : 'Open'}</button>
          </form>
        ) : root.row.kind === 'file'
          ? <FileView linkId={at!.id} item={root} crypto={crypto.current!} downloadsLeft={info.link.downloadsLeft} expiresAt={info.link.expiresAt} />
          : <FolderView linkId={at!.id} root={root} crypto={crypto.current!} downloadsLeft={info.link.downloadsLeft} expiresAt={info.link.expiresAt} />}
        <p className="hint public-foot"><Lock size={12} /> Decrypted in this browser. The key is the part of the link after #, which never reaches our server.</p>
      </div>
    </main>
  )
}

const message = (e: unknown) => {
  if (e instanceof LinkError) {
    if (e.code === 'link_expired') return 'This link has expired. Ask the person who sent it for a new one.'
    if (e.code === 'link_used_up') return 'This link has been opened as many times as it allows. Ask the person who sent it for a new one.'
    if (e.status === 404) return 'It may have been turned off, or what it shared was deleted.'
    return e.message
  }
  return 'Something went wrong. Try again.'
}

/** Downloads and decrypts the current version of a file in the link (counts one download). */
async function fetchFile(linkId: string, item: Item, crypto: Crypto, progress: (n: number) => void) {
  const fileId = item.row.id
  const opened = await call<{ revision: { id: string; keyEpoch: number; manifest: Envelope }; priorKeys: { epoch: number; sealed: Envelope }[]; grant: string; downloadsLeft: number | null }>(
    `/v1/public/links/${linkId}/files/${fileId}/open`, {})
  const r = opened.revision
  const nodeEpoch = Math.max(r.keyEpoch, ...opened.priorKeys.map((p) => p.epoch + 1))
  const fileKey = await keyForEpoch(item.key, nodeEpoch, r.keyEpoch, fileId, new Map(opened.priorKeys.map((p) => [p.epoch, p.sealed])))
  const { manifest } = await openManifest(contentKey(fileKey, fileId, r.id), r.manifest, fileId, r.id)
  const n = manifest.chunks.length
  const parts: ArrayBuffer[] = new Array(n)
  let got = 0
  for (let from = 0; from < n; from += 16) {
    const indices = [...Array(Math.min(16, n - from)).keys()].map((k) => from + k)
    const { urls } = await call<{ urls: { index: number; url: string }[] }>(`/v1/public/links/${linkId}/urls`, { grant: opened.grant, indices })
    await Promise.all(urls.map(async (u) => {
      const res = await fetch(u.url)
      if (!res.ok) throw new Error('Couldn’t fetch part of the file. Try again.')
      const blob = await res.arrayBuffer()
      const done = await crypto.run({ op: 'decrypt', blob, hash: manifest.chunks[u.index].hash, fileKey, fileId, revisionId: r.id, index: u.index, last: u.index === n - 1 }, [blob])
      parts[u.index] = done.plain!
      got += done.plain!.byteLength
      progress(got)
    }))
  }
  if (got !== manifest.size) throw new Error('The file came back the wrong size.')
  return { blob: new Blob(parts, { type: item.meta.type || 'application/octet-stream' }), downloadsLeft: opened.downloadsLeft }
}

const asNode = (i: Item): Node => ({ id: i.row.id, parent: null, kind: i.row.kind, name: i.meta.name, type: i.meta.type, size: i.meta.size, modified: i.row.revision?.committedAt ?? i.row.updatedAt })
const viewable = (t = '') => /^(image|video|audio)\//.test(t) || t === 'application/pdf' || t.startsWith('text/')
const save = (blob: Blob, name: string) => {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}
const left = (n: number | null, expiresAt: string | null) => [
  n === null ? null : n === 0 ? 'No downloads left' : `${n} ${n === 1 ? 'download' : 'downloads'} left`,
  expiresAt ? `expires ${new Date(expiresAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}` : null,
].filter(Boolean).join(' · ')

function useFetcher(linkId: string, crypto: Crypto, start: number | null) {
  const [state, setState] = useState<{ id: string; done: number; size: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [remaining, setRemaining] = useState(start)
  const get = async (item: Item) => {
    setError(null)
    setState({ id: item.row.id, done: 0, size: item.meta.size ?? 0 })
    try {
      const out = await fetchFile(linkId, item, crypto, (done) => setState({ id: item.row.id, done, size: item.meta.size ?? 0 }))
      setRemaining(out.downloadsLeft)
      return out.blob
    } catch (e) { setError(message(e) || (e as Error).message); return null } finally { setState(null) }
  }
  return { state, error, remaining, get }
}

function FileView({ linkId, item, crypto, downloadsLeft, expiresAt }: { linkId: string; item: Item; crypto: Crypto; downloadsLeft: number | null; expiresAt: string | null }) {
  const f = useFetcher(linkId, crypto, downloadsLeft)
  const [viewing, setViewing] = useState<Blob | null>(null)
  const node = asNode(item)
  const out = f.remaining === 0
  return <>
    <div className="public-file">
      <FileIcon node={node} size={40} />
      <div className="grow"><h1 className="truncate">{item.meta.name}</h1><p className="muted">{bytes(item.meta.size ?? 0)}{left(f.remaining, expiresAt) ? ` · ${left(f.remaining, expiresAt)}` : ''}</p></div>
    </div>
    {f.state && <Progress done={f.state.done} size={f.state.size} />}
    {f.error && <p className="auth-error" role="alert">{f.error}</p>}
    <div className="public-actions">
      {viewable(item.meta.type) && <button className="btn btn-secondary" disabled={!!f.state || out} onClick={async () => { const b = await f.get(item); if (b) setViewing(b) }}><Eye size={16} />View</button>}
      <button className="btn btn-primary" disabled={!!f.state || out} onClick={async () => { const b = await f.get(item); if (b) save(b, item.meta.name) }}><Download size={16} />{f.state ? 'Decrypting…' : 'Download'}</button>
    </div>
    {downloadsLeft !== null && <p className="hint">Viewing and downloading each count as one.</p>}
    {viewing && <Preview node={{ ...node, blob: viewing }} siblings={[]} onClose={() => setViewing(null)} onGo={() => {}} onDownload={() => save(viewing, item.meta.name)} />}
  </>
}

function FolderView({ linkId, root, crypto, downloadsLeft, expiresAt }: { linkId: string; root: Item; crypto: Crypto; downloadsLeft: number | null; expiresAt: string | null }) {
  const [trail, setTrail] = useState<Item[]>([root])
  const [items, setItems] = useState<Item[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const f = useFetcher(linkId, crypto, downloadsLeft)
  const here = trail[trail.length - 1]
  useEffect(() => {
    setItems(null)
    call<{ nodes: PublicRow[] }>(`/v1/public/links/${linkId}/folders/${here.row.id}/children`).then(async ({ nodes }) => {
      const out: Item[] = []
      for (const row of nodes) {
        try {
          const key = await openNodeKey(here.key, row.nodeKey!, row.id, here.row.id)
          out.push({ row, key, meta: await openMeta(key, row.meta, row.id) })
        } catch { /* not openable with this link: skip */ }
      }
      out.sort((a, b) => (a.row.kind === b.row.kind ? a.meta.name.localeCompare(b.meta.name, undefined, { numeric: true }) : a.row.kind === 'folder' ? -1 : 1))
      setItems(out)
    }, (e) => setError(message(e)))
  }, [here])
  const out = f.remaining === 0
  return <>
    <div className="public-file">
      {trail.length > 1 ? <button className="icon-btn" aria-label="Up one folder" onClick={() => setTrail(trail.slice(0, -1))}><ArrowLeft size={18} /></button> : <Folder size={36} className="folder-ic" />}
      <div className="grow"><h1 className="truncate">{trail.map((t) => t.meta.name).join(' / ')}</h1><p className="muted">{left(f.remaining, expiresAt) || 'Shared folder'}</p></div>
    </div>
    {error && <p className="auth-error" role="alert">{error}</p>}
    {f.error && <p className="auth-error" role="alert">{f.error}</p>}
    {!items ? <p className="muted">Opening…</p> : items.length === 0 ? <p className="muted">This folder is empty.</p> : (
      <ul className="public-list">
        {items.map((i) => (
          <li key={i.row.id}>
            <FileIcon node={asNode(i)} />
            {i.row.kind === 'folder'
              ? <button className="name truncate grow" onClick={() => setTrail([...trail, i])}>{i.meta.name}</button>
              : <span className="truncate grow">{i.meta.name}</span>}
            <span className="muted num">{i.row.kind === 'file' ? bytes(i.meta.size ?? 0) : ''}</span>
            {i.row.kind === 'file' && <button className="icon-btn" aria-label={`Download ${i.meta.name}`} disabled={!!f.state || out}
              onClick={async () => { const b = await f.get(i); if (b) save(b, i.meta.name) }}><Download size={16} /></button>}
          </li>
        ))}
      </ul>
    )}
    {f.state && <Progress done={f.state.done} size={f.state.size} />}
  </>
}

function Progress({ done, size }: { done: number; size: number }) {
  return <div className="public-progress" role="status"><span className="bar"><span style={{ width: `${size ? (done / size) * 100 : 100}%` }} /></span><span className="muted">Decrypting {bytes(done)} of {bytes(size)}</span></div>
}
