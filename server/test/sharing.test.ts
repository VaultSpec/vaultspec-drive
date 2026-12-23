import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CHUNK_SIZE, contentKey, decryptChunk, keyForEpoch, linkKey, linkPasswordKey, newKey, newLinkSecret, openLinkNodeKey, openLinkOwner,
  openManifest, openMeta, openNodeKey, sealLinkNodeKey, sealLinkOwner, sealMeta, sealNodeKey, sealPriorKey, unwrapShareKey, wrapShareKey,
} from '../../web/src/crypto/vsd.ts'
import { b64, random, unb64, type Envelope } from '../../web/src/crypto/vsp.ts'
import { addressKeys, ApiError, DriveClient } from './client.ts'
import { setup } from './helpers.ts'

const MB = 1024 * 1024
let t: Awaited<ReturnType<typeof setup>>

beforeAll(async () => { t = await setup({ FREE_BYTES: String(60 * MB) }) })
afterAll(async () => { await t?.close() })

async function user(name = `u${Math.random().toString(36).slice(2, 8)}`) {
  const token = `token-${name}`
  const account = t.cloud.add(token, name)
  const keys = addressKeys()
  const address = account.addresses[0].address
  const c = new DriveClient(t.url, token, address, keys.priv)
  const drive = await c.setup(account.id)
  return { c, account, keys, address, keyId: crypto.randomUUID(), ...drive }
}
type User = Awaited<ReturnType<typeof user>>

const bytes = (n: number, seed = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) % 251; return b }
const fails = async (p: Promise<unknown>) => { try { await p } catch (e) { return e as ApiError } throw new Error('expected a failure') }
const anon = (path: string, method = 'GET', body?: unknown) => fetch(t.url + path, {
  method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
}).then(async (r) => ({ status: r.status, body: await r.json() as any }))

/** The owner wraps a node's key to someone's address key (the directory lookup happens in Mail). */
async function share(owner: User, to: User, nodeId: string, key: Uint8Array, role: 'view' | 'edit', keyEpoch = 0) {
  const id = crypto.randomUUID()
  const wrapped = await wrapShareKey(to.keys.pub.xwing, key, id, to.keyId)
  const { share } = await owner.c.call('POST', '/v1/shares', { id, nodeId, keyEpoch, address: to.address, from: owner.address, role, wrapped })
  return share
}
/** What the recipient sees: the shared node, opened with their address key. */
async function shared(u: User) {
  const { shared } = await u.c.call('GET', '/v1/shared')
  return Promise.all(shared.map(async (s: any) => {
    const key = await unwrapShareKey(u.keys.priv.xwing, s.share.wrapped, s.share.id)
    return { ...s, key, name: (await openMeta(key, s.node.meta, s.node.id)).name }
  }))
}

/** A folder with a file in it, owned by `u`. */
async function folderWithFile(u: User, data = bytes(3000)) {
  const folder = await u.c.folder(u.rootId, u.rootKey, 'Trip')
  const up = await u.c.uploadBytes(data, { parentId: folder.id, parentKey: folder.key, name: 'plan.txt' })
  return { folder, file: { id: up.fileId, key: up.fileKey, revisionId: up.revisionId }, data }
}

describe('sharing with people', () => {
  it('someone it is shared with can open and download it, but not change it', async () => {
    const [a, b, c] = [await user(), await user(), await user()]
    const { folder, file, data } = await folderWithFile(a)
    await share(a, b, folder.id, folder.key, 'view')

    const [s] = await shared(b)
    expect(s.name).toBe('Trip')
    expect(s.share.role).toBe('view')
    expect(s.share.from).toBe(a.address)
    const [inside] = await b.c.list(folder.id, s.key)
    expect(inside.name).toBe('plan.txt')
    const got: Uint8Array[] = []
    await b.c.download(inside.id, inside.key, inside.revision.id, (i, p) => { got[i] = p }, a.keys.pub)
    expect(Buffer.concat(got).equals(Buffer.from(data))).toBe(true)

    expect((await fails(b.c.start(10, { parentId: folder.id, parentKey: s.key, name: 'x.txt' }))).body.error).toBe('view_only')
    expect((await fails(b.c.folder(folder.id, s.key, 'mine')))).toMatchObject({ status: 403 })
    expect((await fails(b.c.call('POST', `/v1/nodes/${file.id}/trash`)))).toMatchObject({ status: 404 })
    expect((await fails(b.c.call('POST', `/v1/shares`, { id: crypto.randomUUID(), nodeId: folder.id, keyEpoch: 0, address: c.address, from: b.address, role: 'view', wrapped: s.share.wrapped })))).toMatchObject({ status: 404 })
    // Someone else sees nothing
    expect(await shared(c)).toEqual([])
    expect((await fails(c.c.call('GET', `/v1/folders/${folder.id}/children`)))).toMatchObject({ status: 404 })
    expect((await fails(c.c.call('GET', `/v1/revisions/${file.revisionId}`)))).toMatchObject({ status: 404 })
  })

  it('an editor adds files and folders, signed by them and counted in the owner’s storage', async () => {
    const [a, b] = [await user(), await user()]
    const { folder, file } = await folderWithFile(a)
    await share(a, b, folder.id, folder.key, 'edit')
    const [s] = await shared(b)
    const before = (await a.c.call('GET', '/v1/usage')).drive

    const up = await b.c.uploadBytes(bytes(5000, 7), { parentId: folder.id, parentKey: s.key, name: 'from-b.txt' })
    const sub = await b.c.folder(folder.id, s.key, 'Photos')
    expect((await a.c.call('GET', '/v1/usage')).drive).toBeGreaterThan(before + 5000)
    const names = (await a.c.list(folder.id, folder.key)).map((n) => n.name).sort()
    expect(names).toEqual(['Photos', 'from-b.txt', 'plan.txt'])
    // The owner opens it and sees who wrote it
    const got: Uint8Array[] = []
    const m = await a.c.download(up.fileId, up.fileKey, up.revisionId, (i, p) => { got[i] = p }, b.keys.pub)
    expect(m.author).toBe(b.address)
    // A new version of the owner's file, and renaming inside
    const inside = (await b.c.list(folder.id, s.key)).find((n) => n.name === 'plan.txt')!
    await b.c.uploadBytes(bytes(100, 9), { fileId: file.id, fileKey: inside.key })
    await b.c.call('PATCH', `/v1/nodes/${sub.id}`, { meta: await sealMeta(sub.key, { v: 1, name: 'Pictures', kind: 'folder' }, sub.id), keyEpoch: 0 })
    // Not the shared folder itself, and no moving
    expect((await fails(b.c.call('PATCH', `/v1/nodes/${folder.id}`, { meta: await sealMeta(s.key, { v: 1, name: 'Mine', kind: 'folder' }, folder.id), keyEpoch: 0 }))).body.error).toBe('owner_only')
    expect((await fails(b.c.call('PATCH', `/v1/nodes/${sub.id}`, { parentId: b.rootId, parentEpoch: 0, nodeKey: await sealNodeKey(b.rootKey, sub.key, sub.id, b.rootId) }))).status).toBe(403)
  })

  it('a folder the owner puts in Trash stops being shared, and deleting it removes the share', async () => {
    const [a, b] = [await user(), await user()]
    const { folder } = await folderWithFile(a)
    await share(a, b, folder.id, folder.key, 'view')
    await a.c.call('POST', `/v1/nodes/${folder.id}/trash`)
    expect(await shared(b)).toEqual([])
    expect((await fails(b.c.call('GET', `/v1/folders/${folder.id}/children`)))).toMatchObject({ status: 404 })
    await a.c.call('DELETE', `/v1/nodes/${folder.id}`)
    expect((await a.c.call('GET', '/v1/sharing')).shares).toEqual([])
  })

  it('someone can leave a share; nobody shares with themselves or twice', async () => {
    const [a, b] = [await user(), await user()]
    const { folder } = await folderWithFile(a)
    const s = await share(a, b, folder.id, folder.key, 'view')
    expect((await fails(share(a, b, folder.id, folder.key, 'edit'))).body.error).toBe('already_shared')
    expect((await fails(share(a, a, folder.id, folder.key, 'view'))).body.error).toBe('yourself')
    expect((await fails(share(a, b, a.rootId, a.rootKey, 'view'))).body.error).toBe('root')
    expect((await b.c.call('DELETE', `/v1/shares/${s.id}`)).left).toBe(true)
    expect(await shared(b)).toEqual([])
    expect((await a.c.call('GET', `/v1/nodes/${folder.id}`)).node.rekeyNeeded).toBe(false)
  })
})

describe('removing someone', () => {
  /** The owner's device: new keys for everything under `root`, re-wrapping the shares and links that remain. */
  async function rekey(a: User, root: { id: string; key: Uint8Array }, parent: { id: string; key: Uint8Array }, extra: {
    shares?: { id: string; to: User }[]; links?: { id: string; nodeId: string }[]
  } = {}) {
    const nodes: any[] = []
    const fresh = new Map<string, Uint8Array>()
    const walk = async (id: string, oldKey: Uint8Array, parentId: string, newParentKey: Uint8Array) => {
      const { node } = await a.c.call('GET', `/v1/nodes/${id}`)
      const key = newKey()
      fresh.set(id, key)
      const meta = await openMeta(oldKey, node.meta, id)
      nodes.push({
        id, keyEpoch: node.keyEpoch, nodeKey: await sealNodeKey(newParentKey, key, id, parentId), meta: await sealMeta(key, meta, id),
        ...(node.kind === 'file' ? { priorKey: await sealPriorKey(key, oldKey, id, node.keyEpoch) } : {}),
      })
      if (node.kind === 'folder') {
        for (const child of await a.c.list(id, oldKey)) await walk(child.id, child.key, id, key)
      }
    }
    await walk(root.id, root.key, parent.id, parent.key)
    const shares = await Promise.all((extra.shares ?? []).map(async (s) => ({ id: s.id, wrapped: await wrapShareKey(s.to.keys.pub.xwing, fresh.get(root.id)!, s.id, s.to.keyId) })))
    const sharing = (await a.c.call('GET', '/v1/sharing')).links
    const links = await Promise.all((extra.links ?? []).map(async (l) => {
      const rec = await openLinkOwner(a.rootKey, sharing.find((x: any) => x.id === l.id).ownerRecord, l.id)
      return { id: l.id, nodeKey: await sealLinkNodeKey(rec.key, fresh.get(l.nodeId)!, l.id, l.nodeId) }
    }))
    return { body: { nodes, shares, links }, fresh }
  }

  it('cuts them off at once; new keys open old versions but not with what they kept', async () => {
    const [a, b, c] = [await user(), await user(), await user()]
    const { folder, file, data } = await folderWithFile(a)
    const sb = await share(a, b, folder.id, folder.key, 'view')
    const sc = await share(a, c, folder.id, folder.key, 'view')
    const [kept] = await shared(b)
    const keptFile = (await b.c.list(folder.id, kept.key))[0]

    const removed = await a.c.call('DELETE', `/v1/shares/${sb.id}`)
    expect(removed.rekeyNeeded).toBe(true)
    expect((await a.c.call('GET', `/v1/nodes/${folder.id}`)).node.rekeyNeeded).toBe(true)
    expect(await shared(b)).toEqual([])
    expect((await fails(b.c.call('GET', `/v1/revisions/${file.revisionId}`)))).toMatchObject({ status: 404 })

    // An upload in progress inside is cancelled by the new keys
    const pending = await a.c.start(10, { parentId: folder.id, parentKey: folder.key, name: 'late.txt' })
    const { body, fresh } = await rekey(a, folder, { id: a.rootId, key: a.rootKey }, { shares: [{ id: sc.id, to: c }] })
    // Leaving anything out is refused
    expect((await fails(a.c.call('POST', `/v1/nodes/${folder.id}/rekey`, { ...body, shares: [] }))).body.error).toBe('tree_changed')
    expect((await fails(a.c.call('POST', `/v1/nodes/${folder.id}/rekey`, { ...body, nodes: body.nodes.slice(0, 1) }))).body.error).toBe('tree_changed')
    const done = await a.c.call('POST', `/v1/nodes/${folder.id}/rekey`, body)
    expect(done).toMatchObject({ nodes: 2, cancelledUploads: 1 })
    expect(done.node.rekeyNeeded).toBe(false)
    expect(done.node.keyEpoch).toBe(1)
    expect((await fails(a.c.status(pending)))).toMatchObject({ status: 404 })

    // The old version opens with the new key, through the sealed old key
    const { prior, keyEpoch } = await a.c.call('GET', `/v1/nodes/${file.id}/prior-keys`)
    expect(keyEpoch).toBe(1)
    const oldKey = await keyForEpoch(fresh.get(file.id)!, 1, 0, file.id, new Map(prior.map((p: any) => [p.epoch, p.sealed])))
    expect((await a.c.downloadBytes(file.id, oldKey, file.revisionId)).equals(Buffer.from(data))).toBe(true)

    // A new version: made with the new key, recorded as epoch 1. Stale epochs are refused.
    expect((await fails(a.c.start(10, { fileId: file.id, fileKey: file.key, keyEpoch: 0 }))).body.error).toBe('keys_changed')
    const v2 = await a.c.uploadBytes(bytes(2000, 5), { fileId: file.id, fileKey: fresh.get(file.id)!, keyEpoch: 1 })
    const rev = await a.c.call('GET', `/v1/revisions/${v2.revisionId}`)
    expect(rev.keyEpoch).toBe(1)
    // What B kept can't open it, even if B got hold of the manifest
    await expect(openManifest(contentKey(keptFile.key, file.id, v2.revisionId), rev.manifest, file.id, v2.revisionId)).rejects.toThrow()

    // The one still shared gets the new key and opens the new version
    const [sc2] = await shared(c)
    expect(Buffer.from(sc2.key).equals(Buffer.from(fresh.get(folder.id)!))).toBe(true)
    const cf = (await c.c.list(folder.id, sc2.key))[0]
    expect((await c.c.downloadBytes(file.id, cf.key, v2.revisionId)).equals(Buffer.from(bytes(2000, 5)))).toBe(true)
    // Making the old version current again: it opens through the prior key too
    await a.c.call('PUT', `/v1/files/${file.id}/current`, { revisionId: file.revisionId })
    expect((await c.c.call('GET', `/v1/nodes/${file.id}`)).node.revision.keyEpoch).toBe(0)
  })

  it('things sealed with a key that was just replaced are refused', async () => {
    const a = await user(), b = await user()
    const { folder } = await folderWithFile(a)
    const sb = await share(a, b, folder.id, folder.key, 'view')
    await a.c.call('DELETE', `/v1/shares/${sb.id}`)
    const { body } = await rekey(a, folder, { id: a.rootId, key: a.rootKey })
    await a.c.call('POST', `/v1/nodes/${folder.id}/rekey`, body)
    expect((await fails(a.c.folder(folder.id, folder.key, 'stale', 0))).body.error).toBe('keys_changed')
    expect((await fails(a.c.start(10, { parentId: folder.id, parentKey: folder.key, name: 'stale.txt', parentEpoch: 0 }))).body.error).toBe('keys_changed')
    expect((await fails(share(a, b, folder.id, folder.key, 'view', 0))).body.error).toBe('keys_changed')
  })
})

describe('public links', () => {
  async function makeLink(a: User, node: { id: string; key: Uint8Array }, opts: { password?: string; maxDownloads?: number; expiresAt?: string } = {}) {
    const id = crypto.randomUUID(), secret = newLinkSecret()
    const salt = opts.password ? random(16) : undefined
    const key = linkKey(secret, id, salt ? linkPasswordKey(opts.password!, salt) : undefined)
    const { link } = await a.c.call('POST', '/v1/links', {
      id, nodeId: node.id, keyEpoch: 0, nodeKey: await sealLinkNodeKey(key, node.key, id, node.id),
      ownerRecord: await sealLinkOwner(a.rootKey, { secret, key }, id), ...(salt ? { salt: b64(salt) } : {}),
      ...(opts.maxDownloads ? { maxDownloads: opts.maxDownloads } : {}), ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
    })
    return { link, id, secret }
  }

  /** A visitor with no account: the link id and the secret after #, and the password if there is one. */
  async function visit(id: string, secret: Uint8Array, password?: string) {
    const got = await anon(`/v1/public/links/${id}`)
    if (got.status !== 200) return { status: got.status, error: got.body.error }
    const salt = got.body.link.salt ? unb64(got.body.link.salt) : undefined
    const key = linkKey(secret, id, salt ? linkPasswordKey(password ?? '', salt) : undefined)
    const nodeKey = await openLinkNodeKey(key, got.body.nodeKey, id, got.body.node.id)
    return { status: 200, ...got.body, nodeKey, name: (await openMeta(nodeKey, got.body.node.meta, got.body.node.id)).name }
  }

  async function fetchFile(id: string, fileId: string, fileKey: Uint8Array) {
    const opened = await anon(`/v1/public/links/${id}/files/${fileId}/open`, 'POST', {})
    if (opened.status !== 200) return { status: opened.status, error: opened.body.error }
    const r = opened.body.revision
    const key = contentKey(await keyForEpoch(fileKey, r.keyEpoch, r.keyEpoch, fileId, new Map()), fileId, r.id)
    const { manifest } = await openManifest(key, r.manifest as Envelope, fileId, r.id)
    const urls = await anon(`/v1/public/links/${id}/urls`, 'POST', { grant: opened.body.grant, indices: manifest.chunks.map((_, i) => i) })
    const parts = await Promise.all(urls.body.urls.map(async (u: any) => decryptChunk(key, new Uint8Array(await (await fetch(u.url)).arrayBuffer()), fileId, r.id, u.index, u.index === manifest.chunks.length - 1)))
    return { status: 200, data: Buffer.concat(parts), downloadsLeft: opened.body.downloadsLeft, grant: opened.body.grant }
  }

  it('opens and downloads a file without an account, with a password and a download limit', async () => {
    const a = await user()
    const { folder, file, data } = await folderWithFile(a, bytes(CHUNK_SIZE + 500))
    const { id, secret } = await makeLink(a, { id: file.id, key: file.key }, { password: 'blue ferry 7', maxDownloads: 2 })

    await expect(visit(id, secret, 'wrong')).rejects.toThrow()
    const v = await visit(id, secret, 'blue ferry 7')
    expect(v.name).toBe('plan.txt')
    expect(v.link.downloadsLeft).toBe(2)
    expect(v.node.nodeKey).toBeNull()
    const first = await fetchFile(id, file.id, v.nodeKey)
    expect(first.data!.equals(Buffer.from(data))).toBe(true)
    expect(first.downloadsLeft).toBe(1)
    // Chunk URLs need a grant from a counted download
    expect((await anon(`/v1/public/links/${id}/urls`, 'POST', { grant: b64(random(32)), indices: [0] })).status).toBe(403)
    expect((await fetchFile(id, file.id, v.nodeKey)).status).toBe(200)
    expect(await visit(id, secret, 'blue ferry 7')).toMatchObject({ status: 410, error: 'link_used_up' })
    // Nothing outside the link
    const other = await a.c.uploadBytes(bytes(10), { parentId: folder.id, parentKey: folder.key, name: 'other.txt' })
    await a.c.call('PATCH', `/v1/links/${id}`, { maxDownloads: null })
    expect((await anon(`/v1/public/links/${id}/files/${other.fileId}/open`, 'POST', {})).status).toBe(404)
  })

  it('a folder link lists what is inside; turning it off, expiry and Trash stop it', async () => {
    const a = await user()
    const { folder, file, data } = await folderWithFile(a)
    const { id, secret } = await makeLink(a, folder)
    const v = await visit(id, secret)
    expect(v.name).toBe('Trip')
    const { body } = await anon(`/v1/public/links/${id}/folders/${folder.id}/children`)
    const child = body.nodes[0]
    const childKey = await openNodeKey(v.nodeKey, child.nodeKey, child.id, folder.id)
    expect((await openMeta(childKey, child.meta, child.id)).name).toBe('plan.txt')
    expect((await fetchFile(id, file.id, childKey)).data!.equals(Buffer.from(data))).toBe(true)
    expect((await anon(`/v1/public/links/${id}/folders/${a.rootId}/children`)).status).toBe(404)

    await a.c.call('POST', `/v1/nodes/${folder.id}/trash`)
    expect((await visit(id, secret)).status).toBe(404)
    await a.c.call('POST', `/v1/nodes/${folder.id}/restore`)
    await a.c.call('PATCH', `/v1/links/${id}`, { expiresAt: new Date(Date.now() - 1000).toISOString() })
    expect(await visit(id, secret)).toMatchObject({ status: 410, error: 'link_expired' })
    await a.c.call('DELETE', `/v1/links/${id}`)
    expect((await visit(id, secret)).status).toBe(404)
  })

  it('keeps working after new keys, re-wrapped by the owner', async () => {
    const [a, b] = [await user(), await user()]
    const { folder, file, data } = await folderWithFile(a)
    const { id, secret } = await makeLink(a, { id: file.id, key: file.key })
    const sb = await share(a, b, folder.id, folder.key, 'view')
    await a.c.call('DELETE', `/v1/shares/${sb.id}`)
    // Re-wrap: the owner opens the link record, seals the file's new key with the link key
    const sharing = (await a.c.call('GET', '/v1/sharing')).links
    const rec = await openLinkOwner(a.rootKey, sharing[0].ownerRecord, id)
    expect(Buffer.from(rec.secret).equals(Buffer.from(secret))).toBe(true)
    const fileNew = newKey(), folderNew = newKey()
    const { node: fnode } = await a.c.call('GET', `/v1/nodes/${file.id}`)
    const { node: dnode } = await a.c.call('GET', `/v1/nodes/${folder.id}`)
    await a.c.call('POST', `/v1/nodes/${folder.id}/rekey`, {
      nodes: [
        { id: folder.id, keyEpoch: 0, nodeKey: await sealNodeKey(a.rootKey, folderNew, folder.id, a.rootId), meta: await sealMeta(folderNew, await openMeta(folder.key, dnode.meta, folder.id), folder.id) },
        { id: file.id, keyEpoch: 0, nodeKey: await sealNodeKey(folderNew, fileNew, file.id, folder.id), meta: await sealMeta(fileNew, await openMeta(file.key, fnode.meta, file.id), file.id), priorKey: await sealPriorKey(fileNew, file.key, file.id, 0) },
      ],
      shares: [], links: [{ id, nodeKey: await sealLinkNodeKey(rec.key, fileNew, id, file.id) }],
    })
    const v = await visit(id, secret)
    expect(Buffer.from(v.nodeKey).equals(Buffer.from(fileNew))).toBe(true)
    // The current version is from before the new keys: the visitor walks back with the prior keys
    const opened = await anon(`/v1/public/links/${id}/files/${file.id}/open`, 'POST', {})
    const r = opened.body.revision
    expect(r.keyEpoch).toBe(0)
    const old = await keyForEpoch(v.nodeKey, 1, r.keyEpoch, file.id, new Map(opened.body.priorKeys.map((p: any) => [p.epoch, p.sealed])))
    expect(Buffer.from(old).equals(Buffer.from(file.key))).toBe(true)
    const { manifest } = await openManifest(contentKey(old, file.id, r.id), r.manifest, file.id, r.id)
    expect(manifest.size).toBe(data.length)
  })
})
