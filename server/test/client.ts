// What a device does, over HTTP: the Drive format from web/src/crypto (the same code the web app runs), chunks sent
// to and fetched from storage through signed URLs. Used by the tests and the 2 GB run.
import { createHash } from 'node:crypto'
import {
  chunkHash, contentKey, decryptChunk, encryptChunk, newKey, openManifest, openMeta, openNodeKey, openRootKey, sealManifest, sealMeta,
  sealNodeKey, sealRootKey, sealThumbnail, signRevision, verifyRevision, CHUNK_SIZE, type Manifest, type Meta,
} from '../../web/src/crypto/vsd.ts'
import { publicKeysOf, random, utf8, type Envelope, type PrivateKeys } from '../../web/src/crypto/vsp.ts'

export { CHUNK_SIZE }
export const blobSize = (plain: number) => plain + 29

export class ApiError extends Error {
  constructor(public status: number, public body: any) { super(`${status} ${JSON.stringify(body).slice(0, 300)}`) }
}

/** The account's address keys, as the Mail app holds them; they sign every version. */
export function addressKeys(): { priv: PrivateKeys; pub: ReturnType<typeof publicKeysOf> } {
  const priv: PrivateKeys = { xwing: random(32), ed25519: random(32), mldsa65: random(32) }
  return { priv, pub: publicKeysOf(priv) }
}

/** Everything needed to carry on an upload after a cut: a device keeps this (the web app in IndexedDB). */
export interface UploadState {
  revisionId: string; fileId: string; fileKey: Uint8Array; size: number; chunkCount: number
  hashes: (string | null)[]; blobSizes: number[]
}

export class DriveClient {
  constructor(public api: string, public token: string, public author: string, public keys: PrivateKeys) {}

  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const r = await fetch(this.api + path, {
      method, headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const out = r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text()
    if (!r.ok) throw new ApiError(r.status, out)
    return out
  }

  /** Sets up Drive: a root folder key sealed with the drive key. */
  async setup(userId: string, driveKey = newKey()) {
    const rootId = crypto.randomUUID(), rootKey = newKey()
    const meta = await sealMeta(rootKey, { v: 1, name: 'My files', kind: 'folder' }, rootId)
    await this.call('PUT', '/v1/drive', { rootId, rootKey: await sealRootKey(driveKey, rootKey, userId), meta })
    return { rootId, rootKey, driveKey }
  }

  async openDrive(userId: string, driveKey: Uint8Array) {
    const { root } = await this.call('GET', '/v1/drive')
    return { rootId: root.id as string, rootKey: await openRootKey(driveKey, root.nodeKey, userId) }
  }

  async folder(parentId: string, parentKey: Uint8Array, name: string, parentEpoch = 0) {
    const id = crypto.randomUUID(), key = newKey()
    await this.call('POST', '/v1/folders', { id, parentId, parentEpoch, nodeKey: await sealNodeKey(parentKey, key, id, parentId), meta: await sealMeta(key, { v: 1, name, kind: 'folder' }, id) })
    return { id, key }
  }

  async list(folderId: string, folderKey: Uint8Array) {
    const { nodes } = await this.call('GET', `/v1/folders/${folderId}/children`)
    return Promise.all(nodes.map(async (n: any) => {
      const key = await openNodeKey(folderKey, n.nodeKey, n.id, folderId)
      return { ...n, key, name: (await openMeta(key, n.meta, n.id)).name }
    }))
  }

  /** Starts an upload of `size` bytes: a new file in a folder, or a new version of a file. */
  async start(size: number, target: { parentId: string; parentKey: Uint8Array; name: string; type?: string; parentEpoch?: number } | { fileId: string; fileKey: Uint8Array; keyEpoch?: number }): Promise<UploadState> {
    const chunkCount = Math.max(1, Math.ceil(size / CHUNK_SIZE))
    const blobSizes = Array.from({ length: chunkCount }, (_, i) => blobSize(Math.min(CHUNK_SIZE, size - i * CHUNK_SIZE)))
    const revisionId = crypto.randomUUID()
    let fileId: string, fileKey: Uint8Array, newFile
    if ('parentId' in target) {
      fileId = crypto.randomUUID(); fileKey = newKey()
      const meta: Meta = { v: 1, name: target.name, kind: 'file', type: target.type ?? 'application/octet-stream', size }
      newFile = { parentId: target.parentId, parentEpoch: target.parentEpoch ?? 0, nodeKey: await sealNodeKey(target.parentKey, fileKey, fileId, target.parentId), meta: await sealMeta(fileKey, meta, fileId) }
    } else {
      fileId = target.fileId; fileKey = target.fileKey
    }
    await this.call('POST', '/v1/uploads', { revisionId, fileId, size: blobSizes.reduce((a, b) => a + b, 0), chunkCount, ...(newFile ? { newFile } : { keyEpoch: 'keyEpoch' in target ? target.keyEpoch ?? 0 : 0 }) })
    return { revisionId, fileId, fileKey, size, chunkCount, hashes: new Array(chunkCount).fill(null), blobSizes }
  }

  /** Encrypts and sends the given chunks, a few at a time. `read(i)` returns chunk i's content. */
  async send(s: UploadState, indices: number[], read: (i: number) => Uint8Array | Promise<Uint8Array>, opts: { parallel?: number; signal?: AbortSignal } = {}) {
    const key = contentKey(s.fileKey, s.fileId, s.revisionId)
    const queue = [...indices]
    const worker = async () => {
      while (queue.length) {
        const index = queue.shift()!
        opts.signal?.throwIfAborted()
        const blob = await encryptChunk(key, await read(index), s.fileId, s.revisionId, index, index === s.chunkCount - 1)
        // Recorded before sending: this is the copy the device will commit, whatever happens to the connection
        s.hashes[index] = chunkHash(blob)
        const { urls: [u] } = await this.call('POST', `/v1/uploads/${s.revisionId}/urls`, { chunks: [{ index, hash: s.hashes[index] }] })
        const r = await fetch(u.url, { method: 'PUT', body: blob as BodyInit, signal: opts.signal })
        if (!r.ok) throw new ApiError(r.status, await r.text())
      }
    }
    await Promise.all(Array.from({ length: opts.parallel ?? 4 }, worker))
  }

  async status(s: UploadState) {
    return this.call('GET', `/v1/uploads/${s.revisionId}`) as Promise<{ received: number; missing: number[]; chunkCount: number; stored: { index: number; hash: string }[] }>
  }

  /** After a cut: the chunks still to send. A chunk is done only if the copy this device recorded is in storage. */
  async toResend(s: UploadState) {
    const { stored } = await this.status(s)
    const have = new Set(stored.map((c) => `${c.index}.${c.hash}`))
    return s.hashes.flatMap((h, i) => (h && have.has(`${i}.${h}`) ? [] : [i]))
  }

  async commit(s: UploadState, thumbnail?: Uint8Array) {
    const manifest: Manifest = { v: 1, size: s.size, chunks: s.hashes.map((hash, i) => ({ size: s.blobSizes[i], hash: hash! })), author: this.author, created: new Date().toISOString() }
    const key = contentKey(s.fileKey, s.fileId, s.revisionId)
    const sealed = await sealManifest(key, manifest, s.fileId, s.revisionId)
    const signature = signRevision(this.keys, s.fileId, s.revisionId, utf8(JSON.stringify(manifest)))
    const thumb = thumbnail ? { thumbnail: await sealThumbnail(s.fileKey, thumbnail, s.fileId, s.revisionId) } : {}
    return this.call('POST', `/v1/uploads/${s.revisionId}/commit`, { manifest: sealed, signature, author: this.author, chunks: s.hashes, ...thumb })
  }

  /** Uploads a whole buffer: start, send everything, commit. */
  async uploadBytes(data: Uint8Array, target: Parameters<DriveClient['start']>[1]) {
    const s = await this.start(data.length, target)
    await this.send(s, [...Array(s.chunkCount).keys()], (i) => data.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE))
    const out = await this.commit(s)
    return { ...s, node: out.node, usage: out.usage }
  }

  /** Downloads and decrypts a version chunk by chunk, checking each chunk's hash and the author's signature. */
  async download(fileId: string, fileKey: Uint8Array, revisionId: string, each: (i: number, plain: Uint8Array) => void | Promise<void>, pub?: ReturnType<typeof publicKeysOf>) {
    const rev = await this.call('GET', `/v1/revisions/${revisionId}`)
    const key = contentKey(fileKey, fileId, revisionId)
    const { manifest, bytes } = await openManifest(key, rev.manifest as Envelope, fileId, revisionId)
    if (pub && !verifyRevision(pub, fileId, revisionId, bytes, rev.signature)) throw new Error('bad signature')
    const n = manifest.chunks.length
    let total = 0
    for (let from = 0; from < n; from += 16) {
      const { urls } = await this.call('POST', `/v1/revisions/${revisionId}/urls`, { indices: [...Array(Math.min(16, n - from)).keys()].map((k) => from + k) })
      const blobs = await Promise.all((urls as { index: number; url: string }[]).map(async (u) => {
        const r = await fetch(u.url)
        if (!r.ok) throw new ApiError(r.status, await r.text())
        return { index: u.index, blob: new Uint8Array(await r.arrayBuffer()) }
      }))
      for (const { index, blob } of blobs) {
        if (chunkHash(blob) !== manifest.chunks[index].hash) throw new Error(`chunk ${index} changed`)
        const plain = await decryptChunk(key, blob, fileId, revisionId, index, index === n - 1)
        total += plain.length
        await each(index, plain)
      }
    }
    if (total !== manifest.size) throw new Error('wrong size')
    return manifest
  }

  async downloadBytes(fileId: string, fileKey: Uint8Array, revisionId: string) {
    const parts: Uint8Array[] = []
    await this.download(fileId, fileKey, revisionId, (i, p) => { parts[i] = p })
    return Buffer.concat(parts)
  }
}

export const sha256hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
