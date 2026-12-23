import { useRef, useState } from 'react'
import { AlertCircle, Check, ChevronDown, Lock, X } from 'lucide-react'
import type { Backend } from '../backend'
import { bytes } from './bits'

interface Item { id: string; name: string; size: number; done: number; state: 'waiting' | 'encrypting' | 'done' | 'error'; chunks: number; problem?: string }
export interface UploadState { items: Item[]; add: (files: { file: File; path: string[] }[], parent: string) => void; clear: () => void; live: boolean }

/** One file at a time, each encrypted on this device and sent in chunks (several chunks in flight). */
export function useUploads(backend: Backend): UploadState {
  const [items, setItems] = useState<Item[]>([])
  const queue = useRef<Promise<void>>(Promise.resolve())
  const set = (id: string, p: Partial<Item>) => setItems((all) => all.map((i) => (i.id === id ? { ...i, ...p } : i)))

  const add = (files: { file: File; path: string[] }[], parent: string) => {
    const fresh = files.map((f) => ({ ...f, item: { id: crypto.randomUUID(), name: [...f.path, f.file.name].join('/'), size: f.file.size, done: 0, state: 'waiting' as const, chunks: 0 } }))
    setItems((all) => [...all.filter((i) => i.state !== 'done'), ...fresh.map((x) => x.item)])
    for (const { file, path, item } of fresh) {
      queue.current = queue.current.then(async () => {
        const maxFile = backend.usage().maxFile
        if (maxFile && file.size > maxFile) {
          set(item.id, { state: 'error', problem: `Files on the ${backend.usage().plan === 'free' ? 'free plan' : 'your plan'} can be up to ${bytes(maxFile)}.` })
          return
        }
        if (file.size > backend.free()) {
          set(item.id, { state: 'error', problem: `Not enough storage: needs ${bytes(file.size)}, ${bytes(backend.free())} left.` })
          return
        }
        set(item.id, { state: 'encrypting' })
        try {
          const into = path.length ? await backend.ensureFolders(parent, path) : parent
          const chunks = await backend.upload(file, into, (done) => set(item.id, { done }))
          set(item.id, { state: 'done', done: file.size, chunks })
        } catch (e) {
          const err = e as { code?: string; message?: string }
          set(item.id, { state: 'error', problem: err.code === 'storage_full' ? 'Not enough storage for this file.' : err.message || 'Couldn’t add this file.' })
        }
      })
    }
  }
  return { items, add, live: backend.live, clear: () => setItems((all) => all.filter((i) => i.state === 'waiting' || i.state === 'encrypting')) }
}

export function Uploads({ state }: { state: UploadState }) {
  const [folded, setFolded] = useState(false)
  if (!state.items.length) return null
  const busy = state.items.filter((i) => i.state === 'waiting' || i.state === 'encrypting').length
  const failed = state.items.filter((i) => i.state === 'error').length
  return (
    <section className="tray" aria-label="Uploads" aria-live="polite">
      <div className="tray-h">
        <b>{busy ? `${state.live ? 'Uploading' : 'Encrypting'} ${busy} ${busy === 1 ? 'file' : 'files'}` : failed ? `${failed} couldn’t be added` : state.live ? 'Encrypted and uploaded' : 'Added and encrypted'}</b>
        <button className="icon-btn" aria-label={folded ? 'Show uploads' : 'Hide uploads'} aria-expanded={!folded} onClick={() => setFolded(!folded)}><ChevronDown size={16} style={{ rotate: folded ? '180deg' : '0deg' }} /></button>
        {!busy && <button className="icon-btn" aria-label="Close" onClick={state.clear}><X size={16} /></button>}
      </div>
      {!folded && <ul>
        {state.items.map((i) => (
          <li key={i.id}>
            <span className="grow">
              <span className="truncate" title={i.name}>{i.name}</span>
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
