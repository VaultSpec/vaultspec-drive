import { describe, expect, it } from 'vitest'
import * as D from './vsd.ts'
import { publicKeysOf, random, uuid, xwingPublicKey, type PrivateKeys } from './vsp.ts'

/** Test data larger than getRandomValues allows in one call. */
const bytes = (n: number) => { const b = new Uint8Array(n); for (let i = 0; i < n; i += 65536) b.set(random(Math.min(65536, n - i)), i); return b }
const keys = (): PrivateKeys => ({ xwing: random(32), ed25519: random(32), mldsa65: random(32) })

describe('the key tree', () => {
  it('opens root, folder and file keys, and metadata', async () => {
    const drive = D.newKey(), root = D.newKey(), folder = D.newKey(), file = D.newKey()
    const [user, rootId, folderId, fileId] = [uuid(), uuid(), uuid(), uuid()]
    expect(await D.openRootKey(drive, await D.sealRootKey(drive, root, user), user)).toEqual(root)
    const fk = await D.sealNodeKey(root, folder, folderId, rootId)
    expect(await D.openNodeKey(root, fk, folderId, rootId)).toEqual(folder)
    const meta: D.Meta = { v: 1, name: 'Tax 2026.pdf', kind: 'file', type: 'application/pdf', size: 123, modified: '2026-12-01T10:00:00Z' }
    expect(await D.openMeta(file, await D.sealMeta(file, meta, fileId), fileId)).toEqual(meta)
  })

  it('refuses a node key moved under another parent without re-sealing', async () => {
    const root = D.newKey(), node = D.newKey()
    const env = await D.sealNodeKey(root, node, 'n', 'p1')
    await expect(D.openNodeKey(root, env, 'n', 'p2')).rejects.toThrow()
  })
})

describe('file content', () => {
  it('round-trips a file over several chunks and checks every chunk', async () => {
    const fileKey = D.newKey(), fileId = uuid(), rev = uuid()
    const data = bytes(D.CHUNK_SIZE * 2 + 1000)
    const { blobs, sealedManifest, manifest } = await D.encryptFile(fileKey, data, fileId, rev, 'asha@vaultspecmail.com')
    expect(blobs.length).toBe(3)
    expect(manifest.size).toBe(data.length)
    expect(await D.decryptFile(fileKey, sealedManifest, blobs, fileId, rev)).toEqual(data)
    // Dropping the last chunk, reordering or editing one is caught
    await expect(D.decryptFile(fileKey, sealedManifest, blobs.slice(0, 2), fileId, rev)).rejects.toThrow()
    await expect(D.decryptFile(fileKey, sealedManifest, [blobs[1], blobs[0], blobs[2]], fileId, rev)).rejects.toThrow()
    const bad = blobs.map((b) => b.slice()); bad[1][40] ^= 1
    await expect(D.decryptFile(fileKey, sealedManifest, bad, fileId, rev)).rejects.toThrow()
  })

  it('binds the last flag, so a cut-off file does not open even chunk by chunk', async () => {
    const key = D.newKey()
    const blob = await D.encryptChunk(key, random(10), 'f', 'r', 0, false)
    await expect(D.decryptChunk(key, blob, 'f', 'r', 0, true)).rejects.toThrow()
  })

  it('opens an empty file', async () => {
    const k = D.newKey()
    const { blobs, sealedManifest } = await D.encryptFile(k, new Uint8Array(0), 'f', 'r', 'a@vaultspec.me')
    expect(blobs.length).toBe(1)
    expect((await D.decryptFile(k, sealedManifest, blobs, 'f', 'r')).length).toBe(0)
  })

  it('signs revisions with the author address keys', async () => {
    const author = keys(), fileKey = D.newKey()
    const { sealedManifest } = await D.encryptFile(fileKey, random(100), 'f', 'r', 'asha@vaultspecmail.com')
    const { bytes } = await D.openManifest(D.contentKey(fileKey, 'f', 'r'), sealedManifest, 'f', 'r')
    const sig = D.signRevision(author, 'f', 'r', bytes)
    expect(D.verifyRevision(publicKeysOf(author), 'f', 'r', bytes, sig)).toBe(true)
    expect(D.verifyRevision(publicKeysOf(keys()), 'f', 'r', bytes, sig)).toBe(false)
  })
})

describe('sharing', () => {
  it('wraps a node key to an address key', async () => {
    const seed = random(32), node = D.newKey()
    const w = await D.wrapShareKey(xwingPublicKey(seed), node, 's1', 'k1')
    expect(await D.unwrapShareKey(seed, w, 's1')).toEqual(node)
    await expect(D.unwrapShareKey(seed, w, 's2')).rejects.toThrow()
  })

  it('opens a link only with its secret and password', async () => {
    const secret = D.newLinkSecret(), salt = random(16), node = D.newKey(), linkId = uuid()
    const fast = { t: 1, m: 256, p: 1 }
    const key = D.linkKey(secret, linkId, D.linkPasswordKey('correct horse', salt, fast))
    const env = await D.sealLinkNodeKey(key, node, linkId, 'n')
    expect(await D.openLinkNodeKey(key, env, linkId, 'n')).toEqual(node)
    await expect(D.openLinkNodeKey(D.linkKey(secret, linkId, D.linkPasswordKey('wrong', salt, fast)), env, linkId, 'n')).rejects.toThrow()
    await expect(D.openLinkNodeKey(D.linkKey(secret, linkId), env, linkId, 'n')).rejects.toThrow()
    const url = D.linkUrl('https://drive.vaultspec.me', linkId, secret)
    expect(D.parseLinkUrl(url)).toEqual({ linkId, secret })
  })
})
