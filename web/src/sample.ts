// The sample files: everything happens in this tab. Uploads really are encrypted with the Drive format, then kept in
// memory; nothing is sent anywhere.
import type { Backend, Usage } from './backend'
import { CHUNK_SIZE, contentKey, encryptChunk, newKey } from './crypto/vsd'
import { FREE_BYTES, MAIL_BYTES, ME, ROOT, SAMPLE, type Node } from './data'

export class SampleDrive implements Backend {
  readonly live = false
  readonly me = ME
  private list: Node[] = SAMPLE.map((n) => ({ ...n }))
  private listeners = new Set<() => void>()

  nodes() { return this.list }
  usage(): Usage {
    const drive = this.list.filter((n) => n.kind === 'file' && !n.from).reduce((s, n) => s + (n.size ?? 0), 0)
    return { drive, mail: MAIL_BYTES, reserved: 0, limit: FREE_BYTES }
  }
  free() { const u = this.usage(); return u.limit - u.drive - u.mail }
  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  async refresh() {}
  private set(list: Node[]) { this.list = list; for (const fn of this.listeners) fn() }
  private patch(ids: string[], f: (n: Node) => Partial<Node>) { this.set(this.list.map((n) => (ids.includes(n.id) ? { ...n, ...f(n) } : n))) }

  async createFolder(parent: string, name: string) {
    const id = `f-${crypto.randomUUID()}`
    this.set([...this.list, { id, parent, kind: 'folder', name, modified: new Date().toISOString() }])
    return id
  }
  async ensureFolders(parent: string, path: string[]) {
    let at = parent
    for (const name of path) {
      const found = this.list.find((n) => n.parent === at && n.kind === 'folder' && !n.trashed && n.name === name)
      at = found ? found.id : await this.createFolder(at, name)
    }
    return at
  }
  async rename(id: string, name: string) { this.patch([id], () => ({ name, modified: new Date().toISOString() })) }
  async move(ids: string[], to: string) { this.patch(ids, () => ({ parent: to, trashed: null })) }
  async trash(ids: string[]) { const at = new Date().toISOString(); this.patch(ids, () => ({ trashed: at })) }
  async restore(ids: string[]) { this.patch(ids, () => ({ trashed: null })) }
  async erase(ids: string[]) {
    const gone = new Set<string>()
    const add = (id: string) => { gone.add(id); this.list.filter((n) => n.parent === id).forEach((n) => add(n.id)) }
    ids.forEach(add)
    this.set(this.list.filter((n) => !gone.has(n.id)))
  }
  async emptyTrash() { await this.erase(this.list.filter((n) => n.trashed).map((n) => n.id)) }
  async star(id: string, on: boolean) { this.patch([id], () => ({ starred: on })) }
  /** The sample share sheet's changes (sharing for real comes with D3). */
  annotate(id: string, p: Partial<Node>) { this.patch([id], () => p) }

  async upload(file: File, parent: string, progress: (bytes: number) => void, signal?: AbortSignal) {
    if (file.size > this.free()) throw new Error('Not enough storage for this file.')
    const fileId = crypto.randomUUID(), rev = crypto.randomUUID()
    const fileKey = newKey()
    const key = contentKey(fileKey, fileId, rev)
    const count = Math.max(1, Math.ceil(file.size / CHUNK_SIZE))
    for (let i = 0; i < count; i++) {
      signal?.throwIfAborted()
      const part = new Uint8Array(await file.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE).arrayBuffer())
      await encryptChunk(key, part, fileId, rev, i, i === count - 1)
      await new Promise((r) => setTimeout(r, 120))   // stands in for sending, so progress shows on small files
      progress(Math.min(file.size, (i + 1) * CHUNK_SIZE))
    }
    fileKey.fill(0)
    this.set([...this.list, { id: fileId, parent, kind: 'file', name: file.name, type: file.type || 'application/octet-stream', size: file.size, modified: new Date().toISOString(), blob: file, chunks: count }])
    return count
  }

  async open(id: string) {
    const n = this.list.find((x) => x.id === id)
    if (n?.blob) return n.blob
    if (n?.text) return new Blob([n.text], { type: 'text/plain' })
    throw new Error('Sample file: nothing to download. Files you upload here can be downloaded.')
  }
  async thumbnail() { return null }
}

export { ROOT }
