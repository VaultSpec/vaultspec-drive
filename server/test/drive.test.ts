import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sweep } from '../src/purge.ts'
import { chunkPrefix, userPrefix } from '../src/storage.ts'
import { openThumbnail } from '../../web/src/crypto/vsd.ts'
import { addressKeys, ApiError, CHUNK_SIZE, DriveClient, blobSize } from './client.ts'
import { internalHeaders, setup } from './helpers.ts'

const MB = 1024 * 1024
let t: Awaited<ReturnType<typeof setup>>

beforeAll(async () => { t = await setup({ FREE_BYTES: String(60 * MB), MAX_REVISIONS: '3' }) })
afterAll(async () => { await t?.close() })

/** A new signed-in account with Drive set up. */
async function user(name = `u${Math.random().toString(36).slice(2, 8)}`) {
  const token = `token-${name}`
  const account = t.cloud.add(token, name)
  const keys = addressKeys()
  const c = new DriveClient(t.url, token, account.addresses[0].address, keys.priv)
  const drive = await c.setup(account.id)
  return { c, account, keys, ...drive }
}

const bytes = (n: number, seed = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) % 251; return b }
const fails = async (p: Promise<unknown>) => { try { await p } catch (e) { return e as ApiError } throw new Error('expected a failure') }
const usage = (c: DriveClient) => c.call('GET', '/v1/usage')

describe('setting up', () => {
  it('a drive is set up once, and its root key opens with the drive key', async () => {
    const token = 'token-setup'
    const account = t.cloud.add(token, 'setup')
    const c = new DriveClient(t.url, token, account.addresses[0].address, addressKeys().priv)
    expect((await fails(c.call('GET', '/v1/drive'))).status).toBe(404)
    const made = await c.setup(account.id)
    expect((await fails(c.setup(account.id))).body.error).toBe('drive_exists')
    const opened = await c.openDrive(account.id, made.driveKey)
    expect(opened.rootId).toBe(made.rootId)
    expect(Buffer.from(opened.rootKey).equals(Buffer.from(made.rootKey))).toBe(true)
  })

  it('needs a signed-in version 2 account', async () => {
    const r = await fetch(`${t.url}/v1/drive`)
    expect(r.status).toBe(401)
    t.cloud.add('token-v1', 'old', 1)
    const c = new DriveClient(t.url, 'token-v1', '', addressKeys().priv)
    expect((await fails(c.call('GET', '/v1/drive'))).body.error).toBe('drive_needs_v2')
  })
})

describe('folders', () => {
  it('creates, lists, renames and moves, and refuses a folder inside itself', async () => {
    const u = await user()
    const docs = await u.c.folder(u.rootId, u.rootKey, 'Documents')
    const tax = await u.c.folder(docs.id, docs.key, 'Taxes')
    expect((await u.c.list(u.rootId, u.rootKey)).map((n) => n.name)).toEqual(['Documents'])
    expect((await fails(u.c.call('PATCH', `/v1/nodes/${docs.id}`, { parentId: tax.id, parentEpoch: 0, nodeKey: { v: 1, n: 'A'.repeat(16), c: 'A'.repeat(64) } }))).body.error).toBe('into_itself')

    // Move Taxes up to the root: only its key is re-sealed, under the root's key
    const { sealNodeKey, sealMeta } = await import('../../web/src/crypto/vsd.ts')
    await u.c.call('PATCH', `/v1/nodes/${tax.id}`, { parentId: u.rootId, parentEpoch: 0, nodeKey: await sealNodeKey(u.rootKey, tax.key, tax.id, u.rootId) })
    await u.c.call('PATCH', `/v1/nodes/${tax.id}`, { meta: await sealMeta(tax.key, { v: 1, name: 'Taxes 2026', kind: 'folder' }, tax.id), keyEpoch: 0 })
    expect((await u.c.list(u.rootId, u.rootKey)).map((n) => n.name).sort()).toEqual(['Documents', 'Taxes 2026'])
    expect(await u.c.list(docs.id, docs.key)).toEqual([])
  })

  it("can't see or touch another account's nodes", async () => {
    const a = await user(), b = await user()
    const secret = await a.c.folder(a.rootId, a.rootKey, 'Mine')
    expect((await fails(b.c.call('GET', `/v1/folders/${secret.id}/children`))).status).toBe(404)
    expect((await fails(b.c.call('POST', `/v1/nodes/${secret.id}/trash`))).status).toBe(404)
    expect((await fails(b.c.folder(secret.id, secret.key, 'Sneaky'))).status).toBe(404)
  })
})

describe('files', () => {
  it('uploads in chunks and downloads the same bytes, signed by the author', async () => {
    const u = await user()
    const data = bytes(2 * CHUNK_SIZE + 12345)
    const up = await u.c.uploadBytes(data, { parentId: u.rootId, parentKey: u.rootKey, name: 'report.pdf' })
    expect(up.chunkCount).toBe(3)
    expect(up.node.revision.size).toBe(blobSize(CHUNK_SIZE) * 2 + blobSize(12345))
    const [listed] = await u.c.list(u.rootId, u.rootKey)
    expect(listed.name).toBe('report.pdf')
    const got: Uint8Array[] = []
    await u.c.download(up.fileId, listed.key, listed.revision.id, (i, p) => { got[i] = p }, u.keys.pub)
    expect(Buffer.concat(got).equals(Buffer.from(data))).toBe(true)
  })

  it('keeps a sealed thumbnail with the version and says whether there is one', async () => {
    const u = await user()
    const s = await u.c.start(1000, { parentId: u.rootId, parentKey: u.rootKey, name: 'beach.jpg', type: 'image/jpeg' })
    await u.c.send(s, [0], () => bytes(1000))
    const picture = bytes(2048)
    const { node } = await u.c.commit(s, picture)
    expect(node.revision.thumbnail).toBe(true)
    const { thumbnail } = await u.c.call('GET', `/v1/revisions/${s.revisionId}/thumbnail`)
    expect(Buffer.from(await openThumbnail(s.fileKey, thumbnail, s.fileId, s.revisionId)).equals(Buffer.from(picture))).toBe(true)

    const plain = await u.c.uploadBytes(bytes(10), { parentId: u.rootId, parentKey: u.rootKey, name: 'a.txt' })
    expect(plain.node.revision.thumbnail).toBe(false)
    await expect(u.c.call('GET', `/v1/revisions/${plain.revisionId}/thumbnail`)).rejects.toMatchObject({ status: 404 })
    const other = await user()
    await expect(other.c.call('GET', `/v1/revisions/${s.revisionId}/thumbnail`)).rejects.toMatchObject({ status: 404 })
  })

  it('an empty file is one empty chunk', async () => {
    const u = await user()
    const up = await u.c.uploadBytes(new Uint8Array(0), { parentId: u.rootId, parentKey: u.rootKey, name: 'empty.txt' })
    expect((await u.c.downloadBytes(up.fileId, up.fileKey, up.revisionId)).length).toBe(0)
  })

  it('a signed URL takes only its chunk at its exact size', async () => {
    const u = await user()
    const s = await u.c.start(1000, { parentId: u.rootId, parentKey: u.rootKey, name: 'a.txt' })
    const h = 'A'.repeat(43)
    const { urls } = await u.c.call('POST', `/v1/uploads/${s.revisionId}/urls`, { chunks: [{ index: 0, hash: h }] })
    const wrong = await fetch(urls[0].url, { method: 'PUT', body: new Uint8Array(5000) })
    expect(wrong.ok).toBe(false)
    expect((await u.c.status(s)).missing).toEqual([0])
    expect((await fails(u.c.call('POST', `/v1/uploads/${s.revisionId}/urls`, { chunks: [{ index: 1, hash: h }] }))).body.error).toBe('bad_index')
  })

  it("won't commit until every chunk is there at its size, nor for an address that isn't yours", async () => {
    const u = await user()
    const data = bytes(CHUNK_SIZE + 10)
    const s = await u.c.start(data.length, { parentId: u.rootId, parentKey: u.rootKey, name: 'b.bin' })
    await u.c.send(s, [0], (i) => data.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE))
    s.hashes[1] = 'C'.repeat(43)
    const early = await fails(u.c.commit(s))
    expect(early.body.error).toBe('upload_incomplete')
    expect(early.body.missing).toEqual([1])
    // A chunk of the wrong size (written around the signed URL) counts as missing
    await t.storage.putChunk(chunkPrefix(u.account.id, s.fileId, s.revisionId), 1, 'B'.repeat(43), new Uint8Array(7))
    expect((await u.c.status(s)).missing).toEqual([1])
    await u.c.send(s, [1], (i) => data.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE))
    const other = new DriveClient(t.url, u.c.token, 'someone@vaultspecmail.com', u.keys.priv)
    expect((await fails(other.commit(s))).body.error).toBe('not_your_address')
    await u.c.commit(s)
    expect((await u.c.downloadBytes(s.fileId, s.fileKey, s.revisionId)).equals(Buffer.from(data))).toBe(true)
  })

  it('a late copy of a resent chunk never replaces the one committed', async () => {
    const u = await user()
    const data = bytes(3000)
    const s = await u.c.start(data.length, { parentId: u.rootId, parentKey: u.rootKey, name: 'race.txt' })
    await u.c.send(s, [0], () => data)
    const first = s.hashes[0]!
    // The device resends (its first attempt's fate unknown); then the first attempt's bytes arrive late
    await u.c.send(s, [0], () => data)
    expect(s.hashes[0]).not.toBe(first)
    expect(await u.c.toResend(s)).toEqual([])
    await t.storage.putChunk(chunkPrefix(u.account.id, s.fileId, s.revisionId), 0, first, new Uint8Array(blobSize(3000)))
    await u.c.commit(s)
    expect((await u.c.downloadBytes(s.fileId, s.fileKey, s.revisionId)).equals(Buffer.from(data))).toBe(true)
    // Only the committed copy is kept
    expect(await t.storage.bytes(chunkPrefix(u.account.id, s.fileId, s.revisionId))).toBe(blobSize(3000))
  })

  it('a half-finished upload is not a file, holds its space, and is dropped when it expires', async () => {
    const u = await user()
    const data = bytes(3 * CHUNK_SIZE)
    const s = await u.c.start(data.length, { parentId: u.rootId, parentKey: u.rootKey, name: 'half.bin' })
    await u.c.send(s, [0, 1], (i) => data.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE))
    expect(await u.c.list(u.rootId, u.rootKey)).toEqual([])
    const { nodes } = await u.c.call('GET', '/v1/changes?since=0')
    expect(nodes.map((n: any) => n.id)).not.toContain(s.fileId)
    expect((await usage(u.c)).reserved).toBeGreaterThanOrEqual(3 * blobSize(CHUNK_SIZE))

    await sweep(t.deps, new Date(Date.now() + 25 * 3600_000))
    expect((await usage(u.c)).reserved).toBe(0)
    expect(await t.storage.bytes(userPrefix(u.account.id))).toBe(0)
    expect((await fails(u.c.status(s))).body.error).toBe('no_upload')
  })

  it('a cancelled upload frees its space and its chunks', async () => {
    const u = await user()
    const s = await u.c.start(100, { parentId: u.rootId, parentKey: u.rootKey, name: 'c.txt' })
    await u.c.send(s, [0], () => bytes(100))
    await u.c.call('DELETE', `/v1/uploads/${s.revisionId}`)
    await sweep(t.deps)
    expect((await usage(u.c)).reserved).toBe(0)
    expect(await t.storage.bytes(userPrefix(u.account.id))).toBe(0)
  })
})

describe('versions', () => {
  it('keeps versions, makes an old one current, deletes old ones, and keeps at most the limit', async () => {
    const u = await user()
    const first = await u.c.uploadBytes(bytes(1000, 1), { parentId: u.rootId, parentKey: u.rootKey, name: 'notes.txt' })
    const target = { fileId: first.fileId, fileKey: first.fileKey }
    const second = await u.c.uploadBytes(bytes(1000, 2), target)
    let { revisions } = await u.c.call('GET', `/v1/files/${first.fileId}/revisions`)
    expect(revisions.map((r: any) => [r.id, r.current])).toEqual([[second.revisionId, true], [first.revisionId, false]])

    await u.c.call('PUT', `/v1/files/${first.fileId}/current`, { revisionId: first.revisionId })
    expect((await u.c.downloadBytes(first.fileId, first.fileKey, first.revisionId))[0]).toBe(1)
    expect((await fails(u.c.call('DELETE', `/v1/revisions/${first.revisionId}`))).body.error).toBe('current_version')
    await u.c.call('DELETE', `/v1/revisions/${second.revisionId}`)

    // Limit 3: after three more saves only the newest three are left
    const later = []
    for (let i = 3; i <= 5; i++) later.push((await u.c.uploadBytes(bytes(1000, i), target)).revisionId)
    ;({ revisions } = await u.c.call('GET', `/v1/files/${first.fileId}/revisions`))
    expect(revisions.map((r: any) => r.id)).toEqual(later.reverse())
    await sweep(t.deps)
    expect(await t.storage.bytes(chunkPrefix(u.account.id, first.fileId, first.revisionId))).toBe(0)
  })
})

describe('trash', () => {
  it('trashes folders with what is inside, restores, deletes forever, and empties after 30 days', async () => {
    const u = await user()
    const trip = await u.c.folder(u.rootId, u.rootKey, 'Trip')
    const photo = await u.c.uploadBytes(bytes(5000), { parentId: trip.id, parentKey: trip.key, name: 'beach.jpg' })
    await u.c.call('POST', `/v1/nodes/${trip.id}/trash`)
    expect(await u.c.list(u.rootId, u.rootKey)).toEqual([])
    expect((await u.c.call('GET', `/v1/nodes/${photo.fileId}`)).inTrash).toBe(true)
    expect((await fails(u.c.start(10, { parentId: trip.id, parentKey: trip.key, name: 'x' }))).body.error).toBe('in_trash')
    expect((await fails(u.c.start(10, { fileId: photo.fileId, fileKey: photo.fileKey }))).body.error).toBe('in_trash')

    // Already in Trash with its folder; trashed on its own, it can't come back while its folder is in Trash
    await fails(u.c.call('POST', `/v1/nodes/${photo.fileId}/trash`))
    await u.c.call('POST', `/v1/nodes/${trip.id}/restore`)
    await u.c.call('POST', `/v1/nodes/${photo.fileId}/trash`)
    await u.c.call('POST', `/v1/nodes/${trip.id}/trash`)
    expect((await fails(u.c.call('POST', `/v1/nodes/${photo.fileId}/restore`))).body.error).toBe('parent_in_trash')
    const { nodes: trash } = await u.c.call('GET', '/v1/trash')
    expect(trash.map((n: any) => n.id).sort()).toEqual([trip.id, photo.fileId].sort())

    const other = await u.c.folder(u.rootId, u.rootKey, 'Keep')
    expect((await fails(u.c.call('DELETE', `/v1/nodes/${other.id}`))).body.error).toBe('not_in_trash')

    const before = await usage(u.c)
    expect(before.drive).toBeGreaterThan(5000)
    const { cursor } = await u.c.call('GET', '/v1/changes?since=0')
    await sweep(t.deps, new Date(Date.now() + 31 * 86_400_000))
    const { nodes } = await u.c.call('GET', `/v1/changes?since=${cursor}`)
    expect(nodes.filter((n: any) => n.purged).map((n: any) => n.id).sort()).toEqual([trip.id, photo.fileId].sort())
    expect(nodes.every((n: any) => n.meta === null && n.nodeKey === null)).toBe(true)
    expect(await t.storage.bytes(userPrefix(u.account.id))).toBe(0)
    expect((await usage(u.c)).drive).toBeLessThan(before.drive - 5000)
  })

  it('Empty Trash deletes everything in it at once', async () => {
    const u = await user()
    for (const name of ['a', 'b']) {
      const up = await u.c.uploadBytes(bytes(100), { parentId: u.rootId, parentKey: u.rootKey, name })
      await u.c.call('POST', `/v1/nodes/${up.fileId}/trash`)
    }
    expect((await u.c.call('DELETE', '/v1/trash')).removed).toBe(2)
    expect(await t.storage.bytes(userPrefix(u.account.id))).toBe(0)
  })
})

describe('storage', () => {
  it('refuses an upload that would pass the limit before any bytes move, counting Mail and uploads in progress', async () => {
    const u = await user()
    const big = await fails(u.c.start(70 * MB, { parentId: u.rootId, parentKey: u.rootKey, name: 'big.mov' }))
    expect(big.status).toBe(413)
    expect(big.body.error).toBe('storage_full')
    expect(big.body.available).toBeLessThan(60 * MB)

    // Mail uses 30 MB of the 60
    const r = await fetch(`${t.url}/internal/usage/${u.account.id}/mail`, { method: 'PUT', headers: internalHeaders, body: JSON.stringify({ bytes: 30 * MB }) })
    expect((await r.json()).mail).toBe(30 * MB)
    const held = await u.c.start(20 * MB, { parentId: u.rootId, parentKey: u.rootKey, name: 'one.bin' })
    expect((await fails(u.c.start(20 * MB, { parentId: u.rootId, parentKey: u.rootKey, name: 'two.bin' }))).body.error).toBe('storage_full')
    await u.c.call('DELETE', `/v1/uploads/${held.revisionId}`)
    await u.c.start(20 * MB, { parentId: u.rootId, parentKey: u.rootKey, name: 'two.bin' })
  })

  it('the usage number matches what is stored', async () => {
    const u = await user()
    const docs = await u.c.folder(u.rootId, u.rootKey, 'Docs')
    await u.c.uploadBytes(bytes(CHUNK_SIZE + 1), { parentId: docs.id, parentKey: docs.key, name: 'a' })
    const b = await u.c.uploadBytes(bytes(777), { parentId: u.rootId, parentKey: u.rootKey, name: 'b' })
    await u.c.uploadBytes(bytes(888), { fileId: b.fileId, fileKey: b.fileKey })
    const used = await usage(u.c)
    const s3 = await t.storage.bytes(userPrefix(u.account.id))
    const { rows } = await t.db.query(
      `SELECT (SELECT SUM(octet_length(manifest::text)) FROM revisions WHERE user_id = $1) AS manifests,
              (SELECT SUM(octet_length(meta::text) + octet_length(node_key::text)) FROM nodes WHERE user_id = $1) AS meta`, [u.account.id])
    expect(s3).toBe(blobSize(CHUNK_SIZE) + blobSize(1) + blobSize(777) + blobSize(888))
    expect(used.drive).toBe(s3 + Number(rows[0].manifests) + Number(rows[0].meta))
    expect(used.reserved).toBe(0)
  })
})

describe('changes', () => {
  it('pages through everything since a cursor', async () => {
    const u = await user()
    for (let i = 0; i < 5; i++) await u.c.folder(u.rootId, u.rootKey, `f${i}`)
    const first = await u.c.call('GET', '/v1/changes?since=0&limit=4')
    expect(first.nodes.length).toBe(4)
    expect(first.more).toBe(true)
    const rest = await u.c.call('GET', `/v1/changes?since=${first.cursor}&limit=4`)
    expect(rest.nodes.length).toBe(2)
    expect(rest.more).toBe(false)
  })
})

describe('account deletion', () => {
  it('erases everything, and only with the internal token', async () => {
    const u = await user()
    await u.c.uploadBytes(bytes(3000), { parentId: u.rootId, parentKey: u.rootKey, name: 'x' })
    await u.c.start(100, { parentId: u.rootId, parentKey: u.rootKey, name: 'pending' })
    const denied = await fetch(`${t.url}/internal/accounts/${u.account.id}`, { method: 'DELETE', headers: { authorization: 'Bearer nope' } })
    expect(denied.status).toBe(401)
    const r = await fetch(`${t.url}/internal/accounts/${u.account.id}`, { method: 'DELETE', headers: { authorization: internalHeaders.authorization } })
    expect(r.status).toBe(200)
    const { rows } = await t.db.query(
      'SELECT (SELECT count(*) FROM nodes WHERE user_id = $1) + (SELECT count(*) FROM revisions WHERE user_id = $1) + (SELECT count(*) FROM storage_accounts WHERE user_id = $1) AS n',
      [u.account.id])
    expect(Number(rows[0].n)).toBe(0)
    expect(await t.storage.bytes(userPrefix(u.account.id))).toBe(0)
  })
})
