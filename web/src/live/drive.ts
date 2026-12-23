// Your drive on this device: the drive key, the decrypted tree (names exist only here), and every upload and download,
// encrypted and decrypted in a worker. The server only ever sees sealed keys, sealed names and encrypted chunks.
import type { Session, SignedIn } from '../account'
import type { Backend, Biller, Billing, LinkOptions, Sharer, Usage, Version } from '../backend'
import { addressKeyMessage, addressPrivateKeysLabel } from '../crypto/address'
import {
  CHUNK_SIZE, contentKey, keyForEpoch, linkKey, linkPasswordKey, linkUrl, newKey, newLinkSecret, openLinkOwner, openManifest, openMeta,
  openNodeKey, openRootKey, openThumbnail, sealLinkNodeKey, sealLinkOwner, sealManifest, sealMeta, sealNodeKey, sealPriorKey, sealRootKey,
  sealThumbnail, signRevision, unwrapShareKey, verifyRevision, wrapShareKey, type Manifest, type Meta, type WrappedShareKey,
} from '../crypto/vsd'
import { b64, decryptJSON, encryptJSON, keysFromJSON, keysToJSON, publicKeysOf, random, sign, unb64, utf8, verify, type Envelope, type KeysJSON, type PrivateKeys, type PublicKeys } from '../crypto/vsp'
import { ROOT, type Link, type Node, type Person, type Share } from '../data'
import { accounts, Api, ApiError } from './api'
import type { Done, Job } from './crypto.worker'

const STORE = 'vaultspec-drive-session'
const PARALLEL = 3

interface Row {
  id: string; parentId: string | null; kind: 'folder' | 'file'; nodeKey: Envelope | null; meta: Envelope | null; seq: number
  createdAt: string; updatedAt: string; trashedAt: string | null; purged: boolean; keyEpoch: number; rekeyNeeded: boolean
  revision: { id: string; size: number; chunkCount: number; author: string; committedAt: string; thumbnail: boolean; keyEpoch: number } | null
}
interface ShareRow { id: string; nodeId: string; address: string; from: string; role: 'view' | 'edit'; wrapped: WrappedShareKey; createdAt: string }
interface LinkRow { id: string; nodeId: string; ownerRecord: Envelope; password: boolean; expiresAt: string | null; maxDownloads: number | null; downloads: number }
/** Something shared with you: where it starts, who shared it, what you may do. */
interface SharedRoot { share: ShareRow; from: Person }
interface Who { id: string; username: string | null; addresses: { address: string; active: boolean; main: boolean }[] }
interface AddressKey { id: string; address: string; priv: PrivateKeys; active: boolean }

export class DriveError extends Error {}

/** Runs crypto jobs on a worker; each job gets its answer back by id. */
export class Crypto {
  private worker = new Worker(new URL('./crypto.worker.ts', import.meta.url), { type: 'module' })
  private waiting = new Map<number, (d: Done) => void>()
  private next = 1
  constructor() { this.worker.onmessage = (e: MessageEvent<Done>) => { this.waiting.get(e.data.id)?.(e.data); this.waiting.delete(e.data.id) } }
  run(job: Job extends infer J ? (J extends Job ? Omit<J, 'id'> : never) : never, transfer: Transferable[] = []): Promise<Done & { ok: true }> {
    const id = this.next++
    return new Promise((resolve, reject) => {
      this.waiting.set(id, (d) => (d.ok ? resolve(d) : reject(new DriveError(d.error))))
      this.worker.postMessage({ ...job, id } as Job, transfer)
    })
  }
  stop() { this.worker.terminate() }
}

export class LiveDrive implements Backend {
  readonly live = true
  readonly drive: Api
  readonly mail: Api
  private rows = new Map<string, Row>()
  private keys = new Map<string, Uint8Array>()
  private names = new Map<string, Meta>()
  private view: Node[] = []
  private use: Usage = { drive: 0, mail: 0, reserved: 0, limit: 0 }
  private cursor = 0
  private rootId = ''
  private listeners = new Set<() => void>()
  private addressKeys = new Map<string, AddressKey>()
  private directory = new Map<string, PublicKeys[]>()
  private crypto = new Crypto()
  /** Yours, shared with others. */
  private outgoing: { shares: ShareRow[]; links: LinkRow[] } = { shares: [], links: [] }
  /** Shared with you: the share roots, and every node of theirs you can see. */
  private incoming = new Map<string, SharedRoot>()
  private theirs = new Set<string>()
  private rekeying = false
  readonly billing: Biller = {
    load: () => this.drive.json<Billing>('GET', '/v1/billing'),
    choose: async (plan, cycle, currency) => {
      const out = await this.drive.json<{ payUrl: string } | Billing>('POST', '/v1/billing/subscribe', { plan, cycle, currency })
      if (!('payUrl' in out)) this.gotBilling(out)
      return out
    },
    cancel: async () => this.gotBilling(await this.drive.json<Billing>('POST', '/v1/billing/cancel')),
    refresh: async () => this.gotBilling(await this.drive.json<Billing>('POST', '/v1/billing/refresh')),
  }
  /** A billing answer carries the usage too: the limit may have changed */
  private gotBilling(b: Billing & { usage?: Usage }) {
    if (b.usage) { this.use = b.usage; this.emit() }
    return b
  }
  readonly sharing: Sharer = {
    shareWith: (id, address, role) => this.shareWith(id, address, role),
    setRole: (id, address, role) => this.setRole(id, address, role),
    unshare: (id, address) => this.unshare(id, address),
    makeLink: (id, o) => this.makeLink(id, o),
    linkUrl: (id) => this.linkUrlOf(id),
    updateLink: (id, o) => this.updateLink(id, o),
    removeLink: (id) => this.removeLink(id),
  }

  private constructor(public session: Session, public account: Who, private driveKey: Uint8Array, private mailKey: Uint8Array) {
    const renewed = (s: Session) => { this.session = s; this.save() }
    this.drive = new Api('/drive-api', () => this.session, renewed)
    this.mail = new Api('/mail-api', () => this.session, renewed)
  }

  get me(): Person {
    const main = this.account.addresses.find((a) => a.main && a.active) ?? this.account.addresses.find((a) => a.active)
    return { name: this.account.username ?? main?.address ?? '', email: main?.address ?? '' }
  }

  /** After sign-in: open (or make, the first time) the drive and Mail keys, the address keys, and the drive itself. */
  static async start(signedIn: SignedIn): Promise<LiveDrive> {
    let account = signedIn.account
    let driveKey = accounts.openProductKey(signedIn, 'drive')
    if (!driveKey) { driveKey = random(32); account = await accounts.setProductKey({ ...signedIn, account }, 'drive', driveKey) }
    let mailKey = accounts.openProductKey({ ...signedIn, account }, 'mail')
    if (!mailKey) { mailKey = random(32); account = await accounts.setProductKey({ ...signedIn, account }, 'mail', mailKey) }
    const d = new LiveDrive(signedIn.session, { id: account.id, username: account.username, addresses: account.addresses }, driveKey, mailKey)
    await d.loadAddressKeys()
    await d.ensureAddressKeys()
    await d.ensureDrive()
    d.save()
    await d.refresh()
    return d
  }

  /** The same tab after a reload. Gone when the tab closes. */
  static async resume(): Promise<LiveDrive | null> {
    const saved = sessionStorage.getItem(STORE)
    if (!saved) return null
    try {
      const s = JSON.parse(saved) as { session: Session; account: Who; driveKey: string; mailKey: string }
      const d = new LiveDrive(s.session, s.account, unb64(s.driveKey), unb64(s.mailKey))
      await d.loadAddressKeys()
      await d.ensureDrive()
      await d.refresh()
      return d
    } catch {
      sessionStorage.removeItem(STORE)
      return null
    }
  }

  private save() {
    sessionStorage.setItem(STORE, JSON.stringify({ session: this.session, account: this.account, driveKey: b64(this.driveKey), mailKey: b64(this.mailKey) }))
  }

  async signOut() {
    sessionStorage.removeItem(STORE)
    this.crypto.stop()
    this.driveKey.fill(0); this.mailKey.fill(0)
    await accounts.signOut(this.session).catch(() => {})
  }

  // ─── Keys ──────────────────────────────────────────────────────────────

  private async loadAddressKeys() {
    const { keys } = await this.mail.json<{ keys: { id: string; address: string; privateKeys: Envelope; active: boolean }[] }>('GET', '/v1/keys')
    for (const k of keys) {
      const json = await decryptJSON<KeysJSON>(this.mailKey, k.privateKeys, addressPrivateKeysLabel(k.address))
      this.addressKeys.set(k.id, { id: k.id, address: k.address, priv: keysFromJSON(json), active: k.active })
    }
  }

  /** The same as Mail does the first time: every address gets keys, published with their own signature. */
  private async ensureAddressKeys() {
    for (const a of this.account.addresses.filter((x) => x.active)) {
      if ([...this.addressKeys.values()].some((k) => k.address === a.address && k.active)) continue
      const priv: PrivateKeys = { xwing: random(32), ed25519: random(32), mldsa65: random(32) }
      const pub = publicKeysOf(priv)
      const res = await this.mail.json<{ id: string }>('PUT', `/v1/addresses/${encodeURIComponent(a.address)}/key`, {
        publicKeys: keysToJSON(pub), signature: sign(priv, addressKeyMessage(a.address, pub)),
        privateKeys: await encryptJSON(this.mailKey, keysToJSON(priv), addressPrivateKeysLabel(a.address)),
      })
      this.addressKeys.set(res.id, { id: res.id, address: a.address, priv, active: true })
    }
  }

  private signer() {
    const k = [...this.addressKeys.values()].find((x) => x.active && x.address === this.me.email) ?? [...this.addressKeys.values()].find((x) => x.active)
    if (!k) throw new DriveError('This account has no address key yet.')
    return k
  }

  /** The key an address publishes in the Mail directory, checked against its own signature (as Mail does). */
  private async lookup(address: string): Promise<{ keyId: string; pub: PublicKeys } | null> {
    try {
      const d = await this.mail.json<{ id: string; publicKeys: KeysJSON; signature: { v: number; ed25519: string; mldsa65: string } }>('GET', `/v1/directory?address=${encodeURIComponent(address)}`)
      const pub = { xwing: unb64(d.publicKeys.xwing), ed25519: unb64(d.publicKeys.ed25519), mldsa65: unb64(d.publicKeys.mldsa65) }
      return verify(pub, addressKeyMessage(address, pub), d.signature) ? { keyId: d.id, pub } : null
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null
      throw e
    }
  }

  /** Who could have signed as this address: your own keys (old ones included), or the key it publishes now. */
  private async authorKeys(address: string): Promise<PublicKeys[]> {
    const own = [...this.addressKeys.values()].filter((k) => k.address === address).map((k) => publicKeysOf(k.priv))
    if (own.length) return own
    const known = this.directory.get(address)
    if (known) return known
    const found = await this.lookup(address).then((d) => (d ? [d.pub] : []), () => [])
    this.directory.set(address, found)
    return found
  }

  private async ensureDrive() {
    try {
      const { root } = await this.drive.json<{ root: Row }>('GET', '/v1/drive')
      this.rootId = root.id
      this.keys.set(root.id, await openRootKey(this.driveKey, root.nodeKey!, this.account.id))
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'no_drive') throw e
      const rootId = crypto.randomUUID(), rootKey = newKey()
      await this.drive.json('PUT', '/v1/drive', {
        rootId, rootKey: await sealRootKey(this.driveKey, rootKey, this.account.id),
        meta: await sealMeta(rootKey, { v: 1, name: 'My files', kind: 'folder' }, rootId),
      })
      this.rootId = rootId
      this.keys.set(rootId, rootKey)
    }
  }

  // ─── The tree ──────────────────────────────────────────────────────────

  nodes() { return this.view }
  usage() { return this.use }
  free() { return Math.max(0, this.use.limit - this.use.drive - this.use.mail - this.use.reserved) }
  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  private emit() { for (const fn of this.listeners) fn() }

  private ui = (id: string) => (id === this.rootId ? ROOT : id)
  private server = (id: string) => (id === ROOT ? this.rootId : id)

  /** Everything changed since the last look, decrypted here. */
  async refresh() {
    for (;;) {
      const page = await this.drive.json<{ nodes: Row[]; cursor: number; more: boolean }>('GET', `/v1/changes?since=${this.cursor}&limit=1000`)
      for (const r of page.nodes) {
        if (r.purged) { this.rows.delete(r.id); this.keys.delete(r.id); this.names.delete(r.id); continue }
        // A changed node may have a new key (after someone was removed from a share): open it again
        const before = this.rows.get(r.id)
        if (before && r.id !== this.rootId && (before.keyEpoch !== r.keyEpoch || before.parentId !== r.parentId)) this.forgetKeys(r.id)
        this.rows.set(r.id, r)
        this.names.delete(r.id)
      }
      this.cursor = page.cursor
      if (!page.more) break
    }
    const [usage, outgoing] = await Promise.all([
      this.drive.json<Usage>('GET', '/v1/usage'),
      this.drive.json<{ shares: ShareRow[]; links: LinkRow[] }>('GET', '/v1/sharing'),
    ])
    this.use = usage
    this.outgoing = outgoing
    await this.loadShared()
    await this.rebuild()
    this.finishRemovals()
  }

  /** A node's cached key and those below it (their keys are sealed under it). */
  private forgetKeys(id: string) {
    this.keys.delete(id)
    for (const r of this.rows.values()) if (r.parentId === id && this.keys.has(r.id)) this.forgetKeys(r.id)
  }

  /** Shared with you: open each share with your address key, then walk what's inside it. */
  private async loadShared() {
    const { shared } = await this.drive.json<{ shared: { share: ShareRow; node: Row }[] }>('GET', '/v1/shared')
    for (const id of this.theirs) { this.rows.delete(id); this.names.delete(id); this.keys.delete(id) }
    this.theirs.clear()
    this.incoming.clear()
    let budget = 5000
    for (const { share, node } of shared) {
      const k = this.addressKeys.get(share.wrapped.keyId)
      if (!k) continue
      try { this.keys.set(node.id, await unwrapShareKey(k.priv.xwing, share.wrapped, share.id)) } catch { continue }
      this.incoming.set(node.id, { share, from: { name: share.from, email: share.from } })
      this.rows.set(node.id, node); this.theirs.add(node.id)
      const folders = node.kind === 'folder' ? [node.id] : []
      while (folders.length && budget > 0) {
        const at = folders.shift()!
        const { nodes } = await this.drive.json<{ nodes: Row[] }>('GET', `/v1/folders/${at}/children`)
        for (const c of nodes) {
          if (--budget < 0) break
          this.rows.set(c.id, c); this.theirs.add(c.id)
          if (c.kind === 'folder') folders.push(c.id)
        }
      }
    }
  }

  /** The share above a node of someone else's, if it's shared with you. */
  private shareAbove(id: string): SharedRoot | null {
    for (let at = this.rows.get(id); at; at = at.parentId ? this.rows.get(at.parentId) : undefined) {
      const s = this.incoming.get(at.id)
      if (s) return s
    }
    return null
  }

  /** Who you've shared a node of yours with, and its link. */
  private sharedOut(id: string): Pick<Node, 'shares' | 'link'> {
    const shares: Share[] = this.outgoing.shares.filter((s) => s.nodeId === id).map((s) => ({ person: { name: s.address.split('@')[0], email: s.address }, role: s.role }))
    const l = this.outgoing.links.find((x) => x.nodeId === id)
    const link: Link | null = l ? { id: l.id, secret: '', password: l.password, expires: l.expiresAt, downloads: l.maxDownloads, opened: l.downloads } : null
    return { ...(shares.length ? { shares } : {}), link }
  }

  private async keyOf(id: string, seen = new Set<string>()): Promise<Uint8Array | null> {
    const known = this.keys.get(id)
    if (known) return known
    const r = this.rows.get(id)
    if (!r || !r.parentId || !r.nodeKey || seen.has(id)) return null
    seen.add(id)
    const parentKey = await this.keyOf(r.parentId, seen)
    if (!parentKey) return null
    try {
      const key = await openNodeKey(parentKey, r.nodeKey, id, r.parentId)
      this.keys.set(id, key)
      return key
    } catch { return null }
  }

  private async rebuild() {
    const out: Node[] = []
    for (const r of this.rows.values()) {
      if (r.id === this.rootId || !r.parentId) continue
      const key = await this.keyOf(r.id)
      if (!key) continue
      let meta = this.names.get(r.id)
      if (!meta) {
        try { meta = await openMeta(key, r.meta!, r.id); this.names.set(r.id, meta) } catch { continue }
      }
      const theirs = this.theirs.has(r.id)
      const root = theirs ? this.incoming.get(r.id) : undefined
      out.push({
        id: r.id, parent: root ? null : this.ui(r.parentId), kind: r.kind, name: meta.name, type: meta.type,
        size: r.kind === 'file' ? meta.size ?? 0 : undefined,
        modified: r.revision?.committedAt ?? r.updatedAt, trashed: theirs ? null : r.trashedAt,
        thumb: r.revision?.thumbnail ?? false, revisionId: r.revision?.id, chunks: r.revision?.chunkCount,
        ...(theirs ? { from: root?.from, role: this.shareAbove(r.id)?.share.role ?? 'view' } : this.sharedOut(r.id)),
      })
    }
    this.view = out
    this.emit()
  }

  private async after() { await this.refresh() }
  private epoch = (id: string) => this.rows.get(id)?.keyEpoch ?? 0

  async createFolder(parent: string, name: string) {
    const parentId = this.server(parent)
    const parentKey = await this.keyOf(parentId)
    if (!parentKey) throw new DriveError('That folder can’t be opened on this device.')
    const id = crypto.randomUUID(), key = newKey()
    await this.drive.json('POST', '/v1/folders', { id, parentId, parentEpoch: this.epoch(parentId), nodeKey: await sealNodeKey(parentKey, key, id, parentId), meta: await sealMeta(key, { v: 1, name, kind: 'folder' }, id) })
    this.keys.set(id, key)
    await this.after()
    return id
  }

  async ensureFolders(parent: string, path: string[]) {
    let at = parent
    for (const name of path) {
      const found = this.view.find((n) => n.parent === at && n.kind === 'folder' && !n.trashed && n.name === name)
      at = found ? found.id : await this.createFolder(at, name)
    }
    return at
  }

  async rename(id: string, name: string) {
    const key = await this.keyOf(id)
    const meta = this.names.get(id)
    if (!key || !meta) throw new DriveError('That can’t be opened on this device.')
    await this.drive.json('PATCH', `/v1/nodes/${id}`, { meta: await sealMeta(key, { ...meta, name }, id), keyEpoch: this.epoch(id) })
    await this.after()
  }

  async move(ids: string[], to: string) {
    const parentId = this.server(to)
    const parentKey = await this.keyOf(parentId)
    if (!parentKey) throw new DriveError('That folder can’t be opened on this device.')
    for (const id of ids) {
      const key = await this.keyOf(id)
      if (!key) continue
      await this.drive.json('PATCH', `/v1/nodes/${id}`, { parentId, parentEpoch: this.epoch(parentId), nodeKey: await sealNodeKey(parentKey, key, id, parentId) })
    }
    await this.after()
  }

  async trash(ids: string[]) { for (const id of ids) await this.drive.json('POST', `/v1/nodes/${id}/trash`); await this.after() }
  async restore(ids: string[]) { for (const id of ids) await this.drive.json('POST', `/v1/nodes/${id}/restore`); await this.after() }
  async erase(ids: string[]) { for (const id of ids) await this.drive.json('DELETE', `/v1/nodes/${id}`); await this.after() }
  async emptyTrash() { await this.drive.json('DELETE', '/v1/trash'); await this.after() }

  // ─── Files ─────────────────────────────────────────────────────────────

  async upload(file: File, parent: string, progress: (bytes: number) => void, signal?: AbortSignal) {
    const parentId = this.server(parent)
    const parentKey = await this.keyOf(parentId)
    if (!parentKey) throw new DriveError('That folder can’t be opened on this device.')
    const same = this.view.find((n) => n.parent === parent && n.kind === 'file' && !n.trashed && n.name === file.name)
    const fileId = same?.id ?? crypto.randomUUID()
    const fileKey = same ? (await this.keyOf(same.id))! : newKey()
    const revisionId = crypto.randomUUID()
    const count = Math.max(1, Math.ceil(file.size / CHUNK_SIZE))
    const size = file.size + count * 29
    const meta: Meta = { v: 1, name: file.name, kind: 'file', type: file.type || 'application/octet-stream', size: file.size, modified: new Date(file.lastModified || Date.now()).toISOString() }

    await this.drive.json('POST', '/v1/uploads', {
      revisionId, fileId, size, chunkCount: count,
      ...(same ? { keyEpoch: this.epoch(fileId) } : { newFile: { parentId, parentEpoch: this.epoch(parentId), nodeKey: await sealNodeKey(parentKey, fileKey, fileId, parentId), meta: await sealMeta(fileKey, meta, fileId) } }),
    })
    try {
      const hashes: string[] = new Array(count)
      let sent = 0
      const queue = [...Array(count).keys()]
      const worker = async () => {
        while (queue.length) {
          const index = queue.shift()!
          signal?.throwIfAborted()
          for (let attempt = 1; ; attempt++) {
            try {
              const done = await this.crypto.run({ op: 'encrypt', file, fileKey, fileId, revisionId, index, last: index === count - 1 })
              hashes[index] = done.hash!
              const { urls: [u] } = await this.drive.json<{ urls: { url: string }[] }>('POST', `/v1/uploads/${revisionId}/urls`, { chunks: [{ index, hash: done.hash }] })
              const r = await fetch(u.url, { method: 'PUT', body: done.blob!, signal })
              if (!r.ok) throw new DriveError(`Storage refused a chunk (${r.status}).`)
              break
            } catch (e) {
              if (signal?.aborted || attempt >= 3) throw e
              await new Promise((r) => setTimeout(r, 800 * attempt))
            }
          }
          sent += Math.min(CHUNK_SIZE, file.size - index * CHUNK_SIZE)
          progress(sent)
        }
      }
      await Promise.all(Array.from({ length: Math.min(PARALLEL, count) }, worker))

      const signer = this.signer()
      const manifest: Manifest = { v: 1, size: file.size, chunks: hashes.map((hash, i) => ({ size: i === count - 1 ? size - (count - 1) * (CHUNK_SIZE + 29) : CHUNK_SIZE + 29, hash })), author: signer.address, created: new Date().toISOString() }
      const key = contentKey(fileKey, fileId, revisionId)
      const thumb = await thumbnailOf(file)
      await this.drive.json('POST', `/v1/uploads/${revisionId}/commit`, {
        manifest: await sealManifest(key, manifest, fileId, revisionId),
        signature: signRevision(signer.priv, fileId, revisionId, utf8(JSON.stringify(manifest))),
        author: signer.address, chunks: hashes,
        ...(thumb ? { thumbnail: await sealThumbnail(fileKey, thumb, fileId, revisionId) } : {}),
        // A new version: the name stays, the size and type are the new file's
        ...(same ? { meta: await sealMeta(fileKey, meta, fileId) } : {}),
      })
      this.keys.set(fileId, fileKey)
    } catch (e) {
      await this.drive.json('DELETE', `/v1/uploads/${revisionId}`).catch(() => {})
      throw e
    }
    await this.after()
    return count
  }

  /** Downloads a version chunk by chunk; each chunk is checked against the signed manifest, then decrypted in the worker. */
  async open(id: string, progress?: (bytes: number) => void, revisionId?: string) {
    const node = this.view.find((n) => n.id === id)
    const current = await this.keyOf(id)
    const rev = revisionId ?? node?.revisionId
    if (!node || !current || !rev) throw new DriveError('That file can’t be opened on this device.')
    const r = await this.drive.json<{ manifest: Envelope; signature: { v: number; ed25519: string; mldsa65: string }; author: string; chunkCount: number; keyEpoch: number }>('GET', `/v1/revisions/${rev}`)
    const fileKey = await this.keyAt(id, current, r.keyEpoch)
    const { manifest, bytes } = await openManifest(contentKey(fileKey, id, rev), r.manifest, id, rev)
    const signers = await this.authorKeys(r.author)
    if (manifest.author !== r.author || !signers.some((pub) => verifyRevision(pub, id, rev, bytes, r.signature))) {
      throw new DriveError(`This version isn’t signed by ${r.author}. It wasn’t opened.`)
    }
    const n = manifest.chunks.length
    const parts: ArrayBuffer[] = new Array(n)
    let got = 0
    for (let from = 0; from < n; from += 16) {
      const batch = [...Array(Math.min(16, n - from)).keys()].map((k) => from + k)
      const { urls } = await this.drive.json<{ urls: { index: number; url: string }[] }>('POST', `/v1/revisions/${rev}/urls`, { indices: batch })
      const q = [...urls]
      await Promise.all(Array.from({ length: Math.min(4, q.length) }, async () => {
        while (q.length) {
          const u = q.shift()!
          const res = await fetch(u.url)
          if (!res.ok) throw new DriveError(`Couldn’t fetch part of the file (${res.status}).`)
          const blob = await res.arrayBuffer()
          const done = await this.crypto.run({ op: 'decrypt', blob, hash: manifest.chunks[u.index].hash, fileKey, fileId: id, revisionId: rev, index: u.index, last: u.index === n - 1 }, [blob])
          parts[u.index] = done.plain!
          got += done.plain!.byteLength
          progress?.(got)
        }
      }))
    }
    if (got !== manifest.size) throw new DriveError('The file came back the wrong size. It wasn’t opened.')
    return new Blob(parts, { type: node.type || 'application/octet-stream' })
  }

  async thumbnail(id: string) {
    const node = this.view.find((n) => n.id === id)
    const current = await this.keyOf(id)
    const row = this.rows.get(id)
    if (!node?.thumb || !node.revisionId || !current || !row?.revision) return null
    const fileKey = await this.keyAt(id, current, row.revision.keyEpoch)
    const { thumbnail } = await this.drive.json<{ thumbnail: Envelope }>('GET', `/v1/revisions/${node.revisionId}/thumbnail`)
    return new Blob([await openThumbnail(fileKey, thumbnail, id, node.revisionId) as BlobPart], { type: 'image/jpeg' })
  }

  async versions(id: string): Promise<Version[]> {
    const { revisions } = await this.drive.json<{ revisions: Version[] }>('GET', `/v1/files/${id}/revisions`)
    return revisions
  }
  async restoreVersion(id: string, revisionId: string) { await this.drive.json('PUT', `/v1/files/${id}/current`, { revisionId }); await this.after() }
  async deleteVersion(_id: string, revisionId: string) { await this.drive.json('DELETE', `/v1/revisions/${revisionId}`); await this.after() }

  /** The file key a version was written with: older versions open through the earlier keys, each sealed with the next. */
  private async keyAt(id: string, current: Uint8Array, epoch: number) {
    const now = this.rows.get(id)?.keyEpoch ?? 0
    if (epoch >= now) return current
    const { prior } = await this.drive.json<{ prior: { epoch: number; sealed: Envelope }[] }>('GET', `/v1/nodes/${id}/prior-keys`)
    return keyForEpoch(current, now, epoch, id, new Map(prior.map((p) => [p.epoch, p.sealed])))
  }

  // ─── Sharing ───────────────────────────────────────────────────────────

  private mine(id: string) {
    const r = this.rows.get(id)
    if (!r || this.theirs.has(id)) throw new DriveError('Only the owner can share this.')
    return r
  }

  private async shareWith(id: string, address: string, role: 'view' | 'edit') {
    address = address.trim().toLowerCase()
    this.mine(id)
    if (this.account.addresses.some((a) => a.address.toLowerCase() === address)) throw new DriveError('That’s one of your own addresses.')
    const found = await this.lookup(address)
    if (!found) throw new DriveError(`${address} doesn’t have a VaultSpec address key yet, so it can’t be shared with them. Make a link instead.`)
    const key = await this.keyOf(id)
    if (!key) throw new DriveError('That can’t be opened on this device.')
    const shareId = crypto.randomUUID()
    await this.drive.json('POST', '/v1/shares', {
      id: shareId, nodeId: id, keyEpoch: this.epoch(id), address, from: this.me.email, role,
      wrapped: await wrapShareKey(found.pub.xwing, key, shareId, found.keyId),
    })
    await this.after()
  }

  private shareRow(id: string, address: string) {
    const s = this.outgoing.shares.find((x) => x.nodeId === id && x.address === address.toLowerCase())
    if (!s) throw new DriveError('It isn’t shared with that address.')
    return s
  }

  private async setRole(id: string, address: string, role: 'view' | 'edit') {
    await this.drive.json('PATCH', `/v1/shares/${this.shareRow(id, address).id}`, { role })
    await this.after()
  }

  /** Stop sharing, then give it and everything inside new keys, so what's written next can't be opened with what they kept. */
  private async unshare(id: string, address: string) {
    await this.drive.json('DELETE', `/v1/shares/${this.shareRow(id, address).id}`)
    await this.refresh()   // finishes the new keys (finishRemovals) and shows the result
    await this.rekeyPending
  }

  private rekeyPending: Promise<void> = Promise.resolve()
  /** Someone was removed and the new keys aren't made yet (perhaps another tab closed first): make them now. */
  private finishRemovals() {
    if (this.rekeying) return
    const pending = [...this.rows.values()].filter((r) => r.rekeyNeeded && !this.theirs.has(r.id) && !r.purged)
    // The highest one first: new keys for it cover everything below
    const tops = pending.filter((r) => !pending.some((o) => o !== r && this.isBelow(r.id, o.id)))
    if (!tops.length) return
    this.rekeying = true
    this.rekeyPending = (async () => {
      try {
        for (const r of tops) {
          for (let attempt = 0; ; attempt++) {
            try { await this.rekey(r.id); break } catch (e) {
              if (attempt >= 2 || !(e instanceof ApiError && e.code === 'tree_changed')) throw e
              await this.refreshTree()
            }
          }
        }
      } finally { this.rekeying = false }
      await this.refresh()
    })().catch(() => { this.rekeying = false })
  }

  private isBelow(id: string, ancestor: string) {
    for (let at = this.rows.get(id)?.parentId; at; at = this.rows.get(at)?.parentId ?? null) if (at === ancestor) return true
    return false
  }

  /** Just the tree, without the sharing lists (used between attempts at new keys). */
  private async refreshTree() {
    for (;;) {
      const page = await this.drive.json<{ nodes: Row[]; cursor: number; more: boolean }>('GET', `/v1/changes?since=${this.cursor}&limit=1000`)
      for (const r of page.nodes) {
        if (r.purged) { this.rows.delete(r.id); this.keys.delete(r.id); continue }
        this.rows.set(r.id, r); this.names.delete(r.id)
      }
      this.cursor = page.cursor
      if (!page.more) break
    }
    this.outgoing = await this.drive.json('GET', '/v1/sharing')
  }

  /** New keys for a node and everything below it, its other shares and links re-wrapped, swapped in at once. */
  private async rekey(id: string) {
    const top = this.rows.get(id)!
    const parentKey = await this.keyOf(top.parentId!)
    if (!parentKey) throw new DriveError('That folder can’t be opened on this device.')
    const fresh = new Map<string, Uint8Array>()
    const nodes: unknown[] = []
    const walk = async (r: Row, newParentKey: Uint8Array) => {
      const old = await this.keyOf(r.id)
      if (!old) throw new DriveError('Part of it can’t be opened on this device, so it can’t get new keys.')
      const key = newKey()
      fresh.set(r.id, key)
      const meta = await openMeta(old, r.meta!, r.id)
      nodes.push({
        id: r.id, keyEpoch: r.keyEpoch, nodeKey: await sealNodeKey(newParentKey, key, r.id, r.parentId!), meta: await sealMeta(key, meta, r.id),
        ...(r.kind === 'file' ? { priorKey: await sealPriorKey(key, old, r.id, r.keyEpoch) } : {}),
      })
      for (const c of this.rows.values()) if (c.parentId === r.id && !c.purged && !this.theirs.has(c.id)) await walk(c, key)
    }
    await walk(top, parentKey)
    const shares = await Promise.all(this.outgoing.shares.filter((s) => fresh.has(s.nodeId)).map(async (s) => {
      const found = await this.lookup(s.address)
      if (!found) throw new DriveError(`${s.address} no longer has an address key. Stop sharing with them first.`)
      return { id: s.id, wrapped: await wrapShareKey(found.pub.xwing, fresh.get(s.nodeId)!, s.id, found.keyId) }
    }))
    const rootKey = this.keys.get(this.rootId)!
    const links = await Promise.all(this.outgoing.links.filter((l) => fresh.has(l.nodeId)).map(async (l) => {
      const rec = await openLinkOwner(rootKey, l.ownerRecord, l.id)
      return { id: l.id, nodeKey: await sealLinkNodeKey(rec.key, fresh.get(l.nodeId)!, l.id, l.nodeId) }
    }))
    await this.drive.json('POST', `/v1/nodes/${id}/rekey`, { nodes, shares, links })
    for (const [nid, key] of fresh) this.keys.set(nid, key)
  }

  // ─── Links ─────────────────────────────────────────────────────────────

  private linkRow(id: string) {
    const l = this.outgoing.links.find((x) => x.nodeId === id)
    if (!l) throw new DriveError('It has no link.')
    return l
  }

  private async makeLink(id: string, o: LinkOptions) {
    this.mine(id)
    const nodeKey = await this.keyOf(id)
    if (!nodeKey) throw new DriveError('That can’t be opened on this device.')
    const linkId = crypto.randomUUID(), secret = newLinkSecret()
    const salt = o.password ? random(16) : undefined
    // Argon2id (64 MiB) for a password: a moment's work here, so guessing passwords is slow too
    const key = linkKey(secret, linkId, salt ? await new Promise<Uint8Array>((ok) => setTimeout(() => ok(linkPasswordKey(o.password!, salt)), 0)) : undefined)
    await this.drive.json('POST', '/v1/links', {
      id: linkId, nodeId: id, keyEpoch: this.epoch(id), nodeKey: await sealLinkNodeKey(key, nodeKey, linkId, id),
      ownerRecord: await sealLinkOwner(this.keys.get(this.rootId)!, { secret, key }, linkId),
      ...(salt ? { salt: b64(salt) } : {}), ...(o.expiresAt ? { expiresAt: o.expiresAt } : {}), ...(o.maxDownloads ? { maxDownloads: o.maxDownloads } : {}),
    })
    await this.after()
    return linkUrl(location.origin, linkId, secret)
  }

  private async linkUrlOf(id: string) {
    const l = this.linkRow(id)
    const rec = await openLinkOwner(this.keys.get(this.rootId)!, l.ownerRecord, l.id)
    return linkUrl(location.origin, l.id, rec.secret)
  }

  private async updateLink(id: string, o: Omit<LinkOptions, 'password'>) {
    await this.drive.json('PATCH', `/v1/links/${this.linkRow(id).id}`, o)
    await this.after()
  }

  private async removeLink(id: string) {
    await this.drive.json('DELETE', `/v1/links/${this.linkRow(id).id}`)
    await this.after()
  }
}

/** A small JPEG preview of an image, made here and sealed like the file. */
async function thumbnailOf(file: File): Promise<Uint8Array | null> {
  if (!/^image\/(jpeg|png|webp|gif|avif|bmp)$/.test(file.type) || file.size > 40 * 1024 * 1024) return null
  try {
    const img = await createImageBitmap(file)
    const scale = Math.min(1, 480 / Math.max(img.width, img.height))
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)))
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
    img.close()
    return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.72 })).arrayBuffer())
  } catch { return null }
}
