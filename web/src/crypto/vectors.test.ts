// The committed vectors still open with this code (other apps check the same file).
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import * as D from './vsd.ts'
import { keysFromJSON, unb64 } from './vsp.ts'

const v = JSON.parse(readFileSync(new URL('../../../spec/vsd-vectors.json', import.meta.url), 'utf8'))
const k = (s: string) => unb64(s)

describe('spec/vsd-vectors.json', () => {
  it('opens the tree, the file, the share and the link', async () => {
    const { ids } = v
    expect(await D.openRootKey(k(v.keys.drive), v.tree.sealedRootKey, ids.user)).toEqual(k(v.keys.root))
    expect(await D.openNodeKey(k(v.keys.root), v.tree.sealedFolderKey, ids.folder, ids.root)).toEqual(k(v.keys.folder))
    expect(await D.openNodeKey(k(v.keys.folder), v.tree.sealedFileKey, ids.file, ids.folder)).toEqual(k(v.keys.file))
    expect(await D.openMeta(k(v.keys.file), v.tree.sealedFileMeta, ids.file)).toEqual(v.tree.fileMeta)
    expect(await D.openMeta(k(v.keys.folder), v.tree.sealedFolderMeta, ids.folder)).toEqual(v.tree.folderMeta)
    const data = await D.decryptFile(k(v.keys.file), v.content.sealedManifest, v.content.chunks.map(k), ids.file, ids.revision)
    expect(data).toEqual(new Uint8Array(v.content.size).map((_, i) => i % 251))
    const mid = v.content.middleChunk
    expect(await D.decryptChunk(k(v.content.contentKey), k(mid.blob), ids.file, ids.revision, 0, false)).toEqual(k(mid.plaintext))
    const { bytes } = await D.openManifest(k(v.content.contentKey), v.content.sealedManifest, ids.file, ids.revision)
    const pub = keysFromJSON(v.content.authorPublicKeys)
    expect(D.verifyRevision(pub, ids.file, ids.revision, bytes, v.content.revisionSignature)).toBe(true)
    expect(await D.openThumbnail(k(v.keys.file), v.content.sealedThumbnail, ids.file, ids.revision)).toEqual(k(v.content.thumbnailPlaintext))
    expect(await D.unwrapShareKey(k(v.share.recipientXwingSeed), v.share.wrapped, ids.share)).toEqual(k(v.keys.folder))
    const { linkId, secret } = D.parseLinkUrl(v.link.url)
    const lk = D.linkKey(secret, linkId, D.linkPasswordKey(v.link.password, k(v.link.salt), v.link.kdf))
    expect(lk).toEqual(k(v.link.linkKey))
    expect(await D.openLinkNodeKey(lk, v.link.sealedNodeKey, linkId, ids.file)).toEqual(k(v.keys.file))
  }, 30000)
})
