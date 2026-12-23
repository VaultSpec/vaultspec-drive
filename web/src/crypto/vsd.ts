/**
 * VaultSpec Drive format, version 1 (spec/drive.md). Built only from the shared primitives in vsp.ts.
 *
 * Keys form a tree that mirrors the folders:
 *   drive key (the account's "drive" product key)  ─seals→  root folder key
 *   folder key  ─seals→  each child's node key (a folder key or a file key)
 *   node key    ─seals→  that node's metadata (name, type, size, times)
 *   file key    ─derives→  one content key per revision  ─seals→  4 MiB chunks, the manifest and the thumbnail
 * Sharing wraps a node key to someone's address key (X-Wing); a public link seals it with a key made from a secret
 * kept in the link's #fragment, which never reaches the server. The server stores ciphertext, sizes and the tree's shape.
 */
import { argon2id } from '@noble/hashes/argon2.js'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  b64, concat, DecryptionError, fromUtf8, hkdf, open, random, seal, sign, unb64, utf8, verify, VERSION,
  xwingDecapsulate, xwingEncapsulate, type Envelope, type PrivateKeys, type PublicKeys, type Signature,
} from './vsp.ts'

export const CHUNK_SIZE = 4 * 1024 * 1024

export const AAD = {
  rootKey: (userId: string) => `vsd:v1:root-key:${userId}`,
  nodeKey: (nodeId: string, parentId: string) => `vsd:v1:node-key:${nodeId}:${parentId}`,
  meta: (nodeId: string) => `vsd:v1:meta:${nodeId}`,
  content: (fileId: string, revisionId: string) => `vsd:v1:content:${fileId}:${revisionId}`,
  chunk: (fileId: string, revisionId: string, index: number, last: boolean) => `vsd:v1:chunk:${fileId}:${revisionId}:${index}:${last ? 1 : 0}`,
  manifest: (fileId: string, revisionId: string) => `vsd:v1:manifest:${fileId}:${revisionId}`,
  thumbnail: (fileId: string, revisionId: string) => `vsd:v1:thumbnail:${fileId}:${revisionId}`,
  shareKey: (shareId: string, keyId: string) => `vsd:v1:share-key:${shareId}:${keyId}`,
  link: (linkId: string) => `vsd:v1:link:${linkId}`,
  linkNodeKey: (linkId: string, nodeId: string) => `vsd:v1:link-node-key:${linkId}:${nodeId}`,
  priorKey: (nodeId: string, epoch: number) => `vsd:v1:prior-key:${nodeId}:${epoch}`,
  linkOwner: (linkId: string) => `vsd:v1:link-owner:${linkId}`,
}

export const newKey = () => random(32)

// ─── The key tree ────────────────────────────────────────────────────────────

/** The root folder's key, sealed with the account's drive key. */
export const sealRootKey = (driveKey: Uint8Array, rootKey: Uint8Array, userId: string) => seal(driveKey, rootKey, AAD.rootKey(userId))
export const openRootKey = (driveKey: Uint8Array, env: Envelope, userId: string) => open(driveKey, env, AAD.rootKey(userId))

/** A file's or folder's key, sealed with its parent folder's key. Moving re-seals only this. */
export const sealNodeKey = (parentKey: Uint8Array, nodeKey: Uint8Array, nodeId: string, parentId: string) =>
  seal(parentKey, nodeKey, AAD.nodeKey(nodeId, parentId))
export const openNodeKey = (parentKey: Uint8Array, env: Envelope, nodeId: string, parentId: string) =>
  open(parentKey, env, AAD.nodeKey(nodeId, parentId))

export interface Meta {
  v: 1
  name: string
  kind: 'folder' | 'file'
  /** Media type, files only. */
  type?: string
  /** Size before encryption, files only. */
  size?: number
  /** When the file was last changed on the device it came from (ISO 8601). */
  modified?: string
}

export const sealMeta = (nodeKey: Uint8Array, meta: Meta, nodeId: string) => seal(nodeKey, utf8(JSON.stringify(meta)), AAD.meta(nodeId))
export async function openMeta(nodeKey: Uint8Array, env: Envelope, nodeId: string): Promise<Meta> {
  const m = JSON.parse(fromUtf8(await open(nodeKey, env, AAD.meta(nodeId)))) as Meta
  if (m.v !== 1 || (m.kind !== 'file' && m.kind !== 'folder') || typeof m.name !== 'string') throw new DecryptionError('Unsupported metadata')
  return m
}

// ─── File content ────────────────────────────────────────────────────────────

/** Each revision of a file has its own content key, derived from the file key. */
export const contentKey = (fileKey: Uint8Array, fileId: string, revisionId: string) => hkdf(fileKey, AAD.content(fileId, revisionId))

// Chunk blob: 0x01 | 12-byte nonce | AES-256-GCM ciphertext and tag (the layout of Mail bodies and Pass attachments)
const CHUNK_FORMAT = 1

async function gcm(key: Uint8Array, use: 'encrypt' | 'decrypt', nonce: Uint8Array, data: Uint8Array, aad: string) {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, 'AES-GCM', false, [use])
  const params = { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: utf8(aad) as BufferSource }
  return new Uint8Array(use === 'encrypt' ? await crypto.subtle.encrypt(params, k, data as BufferSource) : await crypto.subtle.decrypt(params, k, data as BufferSource))
}

/** One chunk of at most CHUNK_SIZE bytes. Its number and whether it's the last are bound in, so chunks can't be reordered or cut off. */
export async function encryptChunk(key: Uint8Array, data: Uint8Array, fileId: string, revisionId: string, index: number, last: boolean, nonce = random(12)) {
  if (data.length > CHUNK_SIZE) throw new Error('Chunk too big')
  return concat(new Uint8Array([CHUNK_FORMAT]), nonce, await gcm(key, 'encrypt', nonce, data, AAD.chunk(fileId, revisionId, index, last)))
}

export async function decryptChunk(key: Uint8Array, blob: Uint8Array, fileId: string, revisionId: string, index: number, last: boolean) {
  if (blob.length < 29 || blob[0] !== CHUNK_FORMAT) throw new DecryptionError('Unsupported chunk format')
  try { return await gcm(key, 'decrypt', blob.subarray(1, 13), blob.subarray(13), AAD.chunk(fileId, revisionId, index, last)) }
  catch { throw new DecryptionError() }
}

/** What a revision is made of: sealed with its content key and signed by whoever wrote it. */
export interface Manifest {
  v: 1
  /** Size before encryption. */
  size: number
  /** Each encrypted chunk's size and SHA-256 (base64url), in order. */
  chunks: { size: number; hash: string }[]
  /** The address that wrote this revision; its published keys check the signature. */
  author: string
  created: string
}

export const sealManifest = (key: Uint8Array, m: Manifest, fileId: string, revisionId: string) =>
  seal(key, utf8(JSON.stringify(m)), AAD.manifest(fileId, revisionId))

export async function openManifest(key: Uint8Array, env: Envelope, fileId: string, revisionId: string): Promise<{ manifest: Manifest; bytes: Uint8Array }> {
  const bytes = await open(key, env, AAD.manifest(fileId, revisionId))
  const manifest = JSON.parse(fromUtf8(bytes)) as Manifest
  if (manifest.v !== 1) throw new DecryptionError('Unsupported manifest')
  return { manifest, bytes }
}

/** Signed by the author's address keys (Ed25519 and ML-DSA-65): who wrote a revision, even in a shared folder. */
export const revisionMessage = (fileId: string, revisionId: string, manifestBytes: Uint8Array) =>
  concat(utf8(`vsd:v1:revision:${fileId}:${revisionId}:`), sha256(manifestBytes))
export const signRevision = (keys: PrivateKeys, fileId: string, revisionId: string, manifestBytes: Uint8Array) =>
  sign(keys, revisionMessage(fileId, revisionId, manifestBytes))
export const verifyRevision = (pub: PublicKeys, fileId: string, revisionId: string, manifestBytes: Uint8Array, sig: Signature) =>
  verify(pub, revisionMessage(fileId, revisionId, manifestBytes), sig)

export const chunkHash = (blob: Uint8Array) => b64(sha256(blob))

/** Encrypts a whole file in memory (tests and small files; the app streams chunk by chunk with the same steps). */
export async function encryptFile(fileKey: Uint8Array, data: Uint8Array, fileId: string, revisionId: string, author: string, created = new Date().toISOString()) {
  const key = contentKey(fileKey, fileId, revisionId)
  const count = Math.max(1, Math.ceil(data.length / CHUNK_SIZE))
  const blobs: Uint8Array[] = []
  for (let i = 0; i < count; i++) blobs.push(await encryptChunk(key, data.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE), fileId, revisionId, i, i === count - 1))
  const manifest: Manifest = { v: 1, size: data.length, chunks: blobs.map((b) => ({ size: b.length, hash: chunkHash(b) })), author, created }
  return { blobs, manifest, sealedManifest: await sealManifest(key, manifest, fileId, revisionId) }
}

/** Opens a whole file, checking every chunk against the manifest first. */
export async function decryptFile(fileKey: Uint8Array, sealedManifest: Envelope, blobs: Uint8Array[], fileId: string, revisionId: string) {
  const key = contentKey(fileKey, fileId, revisionId)
  const { manifest } = await openManifest(key, sealedManifest, fileId, revisionId)
  if (blobs.length !== manifest.chunks.length) throw new DecryptionError('Missing chunks')
  const parts: Uint8Array[] = []
  for (let i = 0; i < blobs.length; i++) {
    if (chunkHash(blobs[i]) !== manifest.chunks[i].hash) throw new DecryptionError('A chunk was changed')
    parts.push(await decryptChunk(key, blobs[i], fileId, revisionId, i, i === blobs.length - 1))
  }
  const out = concat(...parts)
  if (out.length !== manifest.size) throw new DecryptionError('Wrong size')
  return out
}

export const sealThumbnail = (fileKey: Uint8Array, image: Uint8Array, fileId: string, revisionId: string) =>
  seal(contentKey(fileKey, fileId, revisionId), image, AAD.thumbnail(fileId, revisionId))
export const openThumbnail = (fileKey: Uint8Array, env: Envelope, fileId: string, revisionId: string) =>
  open(contentKey(fileKey, fileId, revisionId), env, AAD.thumbnail(fileId, revisionId))

// ─── Sharing with a VaultSpec address ───────────────────────────────────────

export interface WrappedShareKey { v: number; keyId: string; kem: string; n: string; c: string }

/** Wraps a node key to someone's published address key (checked against its signature first, as Mail does). */
export async function wrapShareKey(xwingPublic: Uint8Array, nodeKey: Uint8Array, shareId: string, keyId: string): Promise<WrappedShareKey> {
  const { ss, ct } = xwingEncapsulate(xwingPublic)
  const aad = AAD.shareKey(shareId, keyId)
  const env = await seal(hkdf(ss, aad), nodeKey, aad)
  return { v: VERSION, keyId, kem: b64(ct), n: env.n, c: env.c }
}

export async function unwrapShareKey(xwingSeed: Uint8Array, w: WrappedShareKey, shareId: string): Promise<Uint8Array> {
  if (w.v !== VERSION) throw new DecryptionError('Unsupported key wrap version')
  const aad = AAD.shareKey(shareId, w.keyId)
  return open(hkdf(xwingDecapsulate(xwingSeed, unb64(w.kem)), aad), { v: VERSION, n: w.n, c: w.c }, aad)
}

// ─── Public links ────────────────────────────────────────────────────────────

/** Argon2id for link passwords: the same cost on every device (64 MiB, 3 passes). */
export const LINK_KDF = { t: 3, m: 65536, p: 1 } as const

export const newLinkSecret = () => random(32)
export const linkPasswordKey = (password: string, salt: Uint8Array, kdf: { t: number; m: number; p: number } = LINK_KDF) =>
  argon2id(utf8(password.normalize('NFKC')), salt, { ...kdf, dkLen: 32 })

/** The key that opens a link: from the secret in its #fragment, plus the password's key when it has one. */
export const linkKey = (secret: Uint8Array, linkId: string, passwordKey?: Uint8Array) =>
  hkdf(passwordKey ? concat(secret, passwordKey) : secret, AAD.link(linkId))

export const sealLinkNodeKey = (key: Uint8Array, nodeKey: Uint8Array, linkId: string, nodeId: string) => seal(key, nodeKey, AAD.linkNodeKey(linkId, nodeId))
export const openLinkNodeKey = (key: Uint8Array, env: Envelope, linkId: string, nodeId: string) => open(key, env, AAD.linkNodeKey(linkId, nodeId))

/** The link people get: the id is for the server, the secret after # stays in the browser. */
export const linkUrl = (origin: string, linkId: string, secret: Uint8Array) => `${origin}/s/${linkId}#${b64(secret)}`
export function parseLinkUrl(url: string): { linkId: string; secret: Uint8Array } {
  const u = new URL(url)
  const m = /^\/s\/([0-9a-f-]{36})$/.exec(u.pathname)
  const secret = unb64(u.hash.slice(1))
  if (!m || secret.length !== 32) throw new Error('Not a VaultSpec Drive link')
  return { linkId: m[1], secret }
}

/** For the owner: the link's secret and key, sealed with the root folder key, so the link can be copied again and re-wrapped. */
export interface LinkOwnerRecord { secret: Uint8Array; key: Uint8Array }
export const sealLinkOwner = (rootKey: Uint8Array, r: LinkOwnerRecord, linkId: string) => seal(rootKey, concat(r.secret, r.key), AAD.linkOwner(linkId))
export async function openLinkOwner(rootKey: Uint8Array, env: Envelope, linkId: string): Promise<LinkOwnerRecord> {
  const b = await open(rootKey, env, AAD.linkOwner(linkId))
  if (b.length !== 64) throw new DecryptionError('Bad link record')
  return { secret: b.slice(0, 32), key: b.slice(32) }
}

// ─── New keys after removing someone ─────────────────────────────────────────

/** When a node gets a new key, the old one (of epoch `epoch`) is sealed with the new one, so older versions still open. */
export const sealPriorKey = (newKey: Uint8Array, oldKey: Uint8Array, nodeId: string, epoch: number) => seal(newKey, oldKey, AAD.priorKey(nodeId, epoch))
export const openPriorKey = (newKey: Uint8Array, env: Envelope, nodeId: string, epoch: number) => open(newKey, env, AAD.priorKey(nodeId, epoch))

/** The file key a version was written with: walk back from the current key through the sealed earlier ones. */
export async function keyForEpoch(current: Uint8Array, currentEpoch: number, want: number, nodeId: string, prior: Map<number, Envelope>) {
  let key = current
  for (let e = currentEpoch - 1; e >= want; e--) {
    const env = prior.get(e)
    if (!env) throw new DecryptionError(`No key for epoch ${e}`)
    key = await openPriorKey(key, env, nodeId, e)
  }
  return key
}
