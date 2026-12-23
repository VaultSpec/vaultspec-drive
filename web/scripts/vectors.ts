// Writes spec/vsd-vectors.json from the web code, so the Android, iOS and desktop ports can check themselves against it.
// Run from web/: npm run vectors. Values are random each run; commit the output and copy it into each app's spec/ folder.
import { writeFileSync } from 'node:fs'
import * as D from '../src/crypto/vsd.ts'
import { b64, publicKeysOf, random, keysToJSON, xwingPublicKey, type PrivateKeys } from '../src/crypto/vsp.ts'

const out = new URL('../../spec/vsd-vectors.json', import.meta.url)
const ids = {
  user: 'a3c5e7f9-1b2d-4f6a-8c0e-2d4f6a8c0e1b', root: '1f0e2d3c-4b5a-4968-8776-655443322110', folder: '2a1b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  file: '3b2c4d5e-6f70-4b8c-9dae-1f2a3b4c5d6e', revision: '4c3d5e6f-7081-4c9d-aebf-2a3b4c5d6e7f', share: '5d4e6f70-8192-4dae-bfc0-3b4c5d6e7f80',
  key: '6e5f7081-92a3-4ebf-c0d1-4c5d6e7f8091', link: '7f608192-a3b4-4fc0-d1e2-5d6e7f8091a2',
}
const drive = random(32), root = random(32), folder = random(32), file = random(32)
const author: PrivateKeys = { xwing: random(32), ed25519: random(32), mldsa65: random(32) }
const meta: D.Meta = { v: 1, name: 'Résumé – final.pdf', kind: 'file', type: 'application/pdf', size: 0, modified: '2026-12-20T09:30:00.000Z' }
const folderMeta: D.Meta = { v: 1, name: 'Taxes 2026', kind: 'folder' }

// A one-chunk file from a byte pattern anyone can rebuild (i % 251); a separate short chunk marked "not last" covers
// the middle-of-file case without a 4 MiB vector
const data = new Uint8Array(1000).map((_, i) => i % 251)
meta.size = data.length
const enc = await D.encryptFile(file, data, ids.file, ids.revision, 'asha@vaultspecmail.com', '2026-12-23T10:00:00.000Z')
const { bytes: manifestBytes } = await D.openManifest(D.contentKey(file, ids.file, ids.revision), enc.sealedManifest, ids.file, ids.revision)
if ((await D.decryptFile(file, enc.sealedManifest, enc.blobs, ids.file, ids.revision)).length !== data.length) throw new Error('round trip')

const shareSeed = random(32)
const linkSecret = random(32), linkSalt = random(16)
const linkK = D.linkKey(linkSecret, ids.link, D.linkPasswordKey('open sesame', linkSalt))

writeFileSync(out, JSON.stringify({
  about: 'VaultSpec Drive format v1 vectors, made by web/scripts/vectors.ts. Every app must open these and get the plaintext back. Byte strings are base64url.',
  ids,
  aad: {
    rootKey: D.AAD.rootKey(ids.user), nodeKey: D.AAD.nodeKey(ids.folder, ids.root), meta: D.AAD.meta(ids.file),
    content: D.AAD.content(ids.file, ids.revision), chunkOnly: D.AAD.chunk(ids.file, ids.revision, 0, true), chunkMiddle: D.AAD.chunk(ids.file, ids.revision, 0, false),
    manifest: D.AAD.manifest(ids.file, ids.revision), thumbnail: D.AAD.thumbnail(ids.file, ids.revision),
    shareKey: D.AAD.shareKey(ids.share, ids.key), link: D.AAD.link(ids.link), linkNodeKey: D.AAD.linkNodeKey(ids.link, ids.file),
  },
  keys: { drive: b64(drive), root: b64(root), folder: b64(folder), file: b64(file) },
  tree: {
    sealedRootKey: await D.sealRootKey(drive, root, ids.user),
    sealedFolderKey: await D.sealNodeKey(root, folder, ids.folder, ids.root),
    sealedFileKey: await D.sealNodeKey(folder, file, ids.file, ids.folder),
    folderMeta, sealedFolderMeta: await D.sealMeta(folder, folderMeta, ids.folder),
    fileMeta: meta, sealedFileMeta: await D.sealMeta(file, meta, ids.file),
  },
  content: {
    plaintext: 'bytes i % 251 for i in 0..size-1',
    size: data.length,
    contentKey: b64(D.contentKey(file, ids.file, ids.revision)),
    chunks: enc.blobs.map(b64),
    middleChunk: { index: 0, last: false, plaintext: b64(new Uint8Array(100).map((_, i) => i)),
                   blob: b64(await D.encryptChunk(D.contentKey(file, ids.file, ids.revision), new Uint8Array(100).map((_, i) => i), ids.file, ids.revision, 0, false)) },
    sealedManifest: enc.sealedManifest,
    manifest: enc.manifest,
    authorPublicKeys: keysToJSON(publicKeysOf(author)),
    revisionSignature: D.signRevision(author, ids.file, ids.revision, manifestBytes),
    sealedThumbnail: await D.sealThumbnail(file, new Uint8Array([137, 80, 78, 71]), ids.file, ids.revision),
    thumbnailPlaintext: b64(new Uint8Array([137, 80, 78, 71])),
  },
  share: { recipientXwingSeed: b64(shareSeed), wrapped: await D.wrapShareKey(xwingPublicKey(shareSeed), folder, ids.share, ids.key), opensTo: 'keys.folder' },
  link: {
    url: D.linkUrl('https://drive.vaultspec.me', ids.link, linkSecret), password: 'open sesame', salt: b64(linkSalt), kdf: D.LINK_KDF,
    linkKey: b64(linkK), sealedNodeKey: await D.sealLinkNodeKey(linkK, file, ids.link, ids.file), opensTo: 'keys.file',
  },
}, null, 2) + '\n')
console.log('wrote', out.pathname)
