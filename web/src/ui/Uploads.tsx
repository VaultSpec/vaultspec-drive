import { useRef, useState } from 'react'
import { AlertCircle, Check, ChevronDown, Lock, X } from 'lucide-react'
import { CHUNK_SIZE, encryptChunk, newKey, contentKey } from '../crypto/vsd'
import type { Node } from '../data'
import { bytes } from './bits'

interface Item { id: string; name: string; size: number; done: number; state: 'waiting' | 'encrypting' | 'done' | 'error'; chunks: number; problem?: string }
export interface UploadState { items: Item[]; add: (files: File[], parent: string) => void; clear: () => void }

/**
 * Uploads in the prototype: each file really is encrypted here, chunk by chunk, with the Drive format (a new file key,
 * a content key per revision, 4 MiB chunks). The ciphertext is then dropped: nothing is sent anywhere.
 */
export function useUploads(onDone: (n: Node) => void, free: number): UploadState {
  const [items, setItems] = useState<Item[]>([])
  const queue = useRef<Promise<void>>(Promise.resolve())
  const left = useRef(free)
  left.current = free
  const set = (id: string, p: Partial<Item>) => setItems((all) => all.map((i) => i.id === id ? { ...i, ...p } : i))

  const add = (files: File[], parent: string) => {
    const fresh = files.map((f) => ({ f, item: { id: crypto.randomUUID(), name: f.name, size: f.size, done: 0, state: 'waiting' as const, chunks: Math.max(1, Math.ceil(f.size / CHUNK_SIZE)) } }))
    setItems((all) => [...all.filter((i) => i.state !== 'done'), ...fresh.map((x) => x.item)])
    for (const { f, item } of fresh) {
      queue.current = queue.current.then(async () => {
        if (f.size > left.current) {
          set(item.id, { state: 'error', problem: `Not enough storage: needs ${bytes(f.size)}, ${bytes(Math.max(0, left.current))} left.` })
          return
        }
        set(item.id, { state: 'encrypting' })
        try {
          const fileKey = newKey(), rev = crypto.randomUUID()
          const key = contentKey(fileKey, item.id, rev)
          for (let i = 0; i < item.chunks; i++) {
            const part = new Uint8Array(await f.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE).arrayBuffer())
            await encryptChunk(key, part, item.id, rev, i, i === item.chunks - 1)
            // Stand-in for sending the chunk, so progress is visible on small files
            await new Promise((r) => setTimeout(r, 120))
            set(item.id, { done: Math.min(f.size, (i + 1) * CHUNK_SIZE) })
          }
          fileKey.fill(0)
          left.current -= f.size
          set(item.id, { state: 'done', done: f.size })
          onDone({ id: item.id, parent, kind: 'file', name: f.name, type: f.type || 'application/octet-stream', size: f.size,
            modified: new Date().toISOString(), blob: f, chunks: item.chunks })
        } catch {
          set(item.id, { state: 'error', problem: 'Couldn’t encrypt this file.' })
        }
      })
    }
  }
  return { items, add, clear: () => setItems((all) => all.filter((i) => i.state === 'waiting' || i.state === 'encrypting')) }
}

export function Uploads({ state }: { state: UploadState }) {
  const [folded, setFolded] = useState(false)
  if (!state.items.length) return null
  const busy = state.items.filter((i) => i.state === 'waiting' || i.state === 'encrypting').length
  const failed = state.items.filter((i) => i.state === 'error').length
  return (
    <section className="tray" aria-label="Uploads" aria-live="polite">
      <div className="tray-h">
        <b>{busy ? `Encrypting ${busy} ${busy === 1 ? 'file' : 'files'}` : failed ? `${failed} couldn’t be added` : 'Added and encrypted'}</b>
        <button className="icon-btn" aria-label={folded ? 'Show uploads' : 'Hide uploads'} aria-expanded={!folded} onClick={() => setFolded(!folded)}><ChevronDown size={16} style={{ rotate: folded ? '180deg' : '0deg' }} /></button>
        {!busy && <button className="icon-btn" aria-label="Close" onClick={state.clear}><X size={16} /></button>}
      </div>
      {!folded && <ul>
        {state.items.map((i) => (
          <li key={i.id}>
            <span className="grow">
              <span className="truncate">{i.name}</span>
              <span className={i.state === 'error' ? 'problem' : 'muted'}>{
                i.state === 'waiting' ? 'Waiting' :
                i.state === 'encrypting' ? `${bytes(i.done)} of ${bytes(i.size)} · encrypting on this device` :
                i.state === 'done' ? `${bytes(i.size)} · ${i.chunks} encrypted ${i.chunks === 1 ? 'chunk' : 'chunks'}` : i.problem}</span>
              {i.state === 'encrypting' && <span className="bar"><span style={{ width: `${i.size ? (i.done / i.size) * 100 : 100}%` }} /></span>}
            </span>
            {i.state === 'done' ? <Check size={16} className="ok" aria-label="Done" /> : i.state === 'error' ? <AlertCircle size={16} className="bad" aria-label="Failed" /> : <Lock size={14} className="faint" aria-hidden />}
          </li>
        ))}
      </ul>}
    </section>
  )
}
