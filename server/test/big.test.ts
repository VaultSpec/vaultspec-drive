// D1 acceptance: a 2 GB file goes up in 4 MiB chunks, the connection is cut partway, a new session resumes from what
// storage actually holds, then the file comes back down, decrypts, and matches; the usage number matches storage.
import { createCipheriv, createHash } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { userPrefix } from '../src/storage.ts'
import { addressKeys, blobSize, CHUNK_SIZE, DriveClient } from './client.ts'
import { setup } from './helpers.ts'

const SIZE = 2 * 1024 ** 3
const COUNT = SIZE / CHUNK_SIZE
const CUT_AFTER = 200

// The file's content: an AES-CTR keystream, so 2 GB can be made again chunk by chunk instead of held in memory
const zeros = new Uint8Array(CHUNK_SIZE)
function content(i: number) {
  const iv = Buffer.alloc(16); iv.writeUInt32BE(i, 0)
  return new Uint8Array(createCipheriv('aes-256-ctr', Buffer.alloc(32, 7), iv).update(zeros))
}

let t: Awaited<ReturnType<typeof setup>>
beforeAll(async () => { t = await setup() })
afterAll(async () => { await t?.close() })

const secs = (from: number) => `${((performance.now() - from) / 1000).toFixed(1)} s`

it('uploads 2 GB in chunks, resumes after a cut connection, downloads it intact, and counts it exactly', async () => {
  const token = 'token-big'
  const account = t.cloud.add(token, 'big')
  const keys = addressKeys()
  const device = new DriveClient(t.url, token, account.addresses[0].address, keys.priv)
  const { rootId, rootKey } = await device.setup(account.id)

  const expected = createHash('sha256')
  for (let i = 0; i < COUNT; i++) expected.update(content(i))
  const want = expected.digest('hex')

  // First session: the connection drops after about 200 chunks, in the middle of sending
  let at = performance.now()
  const upload = await device.start(SIZE, { parentId: rootId, parentKey: rootKey, name: 'archive.tar', type: 'application/x-tar' })
  const cut = new AbortController()
  let sent = 0
  const cutOff = device.send(upload, [...Array(COUNT).keys()], (i) => {
    if (++sent > CUT_AFTER) cut.abort(new Error('connection lost'))
    return content(i)
  }, { signal: cut.signal })
  await expect(cutOff).rejects.toThrow()
  // Puts already in flight may land or not; either way storage is the truth
  await new Promise((r) => setTimeout(r, 500))
  const halfway = await device.status(upload)
  console.log(`cut after ${secs(at)}: ${halfway.received} of ${COUNT} chunks stored`)
  expect(halfway.received).toBeGreaterThanOrEqual(CUT_AFTER - 8)
  expect(halfway.received).toBeLessThan(COUNT)
  const { nodes: before } = await device.call('GET', `/v1/folders/${rootId}/children`)
  expect(before).toEqual([])

  // Second session (a new client, as after reopening the app), with the upload state the device kept
  at = performance.now()
  const resumed = new DriveClient(t.url, token, account.addresses[0].address, keys.priv)
  const missing = await resumed.toResend(upload)
  expect(missing.length).toBeGreaterThanOrEqual(COUNT - halfway.received)
  await resumed.send(upload, missing, content)
  const { node, usage } = await resumed.commit(upload)
  console.log(`resumed ${missing.length} chunks and committed in ${secs(at)}`)
  expect(node.revision.chunkCount).toBe(COUNT)

  // Usage matches what's stored
  const stored = await t.storage.bytes(userPrefix(account.id))
  expect(stored).toBe(COUNT * blobSize(CHUNK_SIZE))
  const { rows } = await t.db.query(
    `SELECT (SELECT SUM(octet_length(manifest::text)) FROM revisions WHERE user_id = $1) AS manifests,
            (SELECT SUM(octet_length(meta::text) + octet_length(node_key::text)) FROM nodes WHERE user_id = $1) AS meta`, [account.id])
  expect(usage.drive).toBe(stored + Number(rows[0].manifests) + Number(rows[0].meta))
  expect(usage.reserved).toBe(0)
  console.log(`usage: ${usage.drive} bytes = ${stored} in storage + ${rows[0].manifests} manifest + ${rows[0].meta} metadata`)

  // Download on a third session, chunk by chunk: hash check, signature check, decrypt, compare
  at = performance.now()
  const reader = new DriveClient(t.url, token, account.addresses[0].address, keys.priv)
  const [file] = await reader.list(rootId, rootKey)
  expect(file.name).toBe('archive.tar')
  const got = createHash('sha256')
  const order: number[] = []
  await reader.download(file.id, file.key, file.revision.id, (i, plain) => { order.push(i); got.update(plain) }, keys.pub)
  expect(order).toEqual([...Array(COUNT).keys()])
  expect(got.digest('hex')).toBe(want)
  console.log(`downloaded and checked 2 GB in ${secs(at)}`)
})
