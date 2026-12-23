// Encryption and decryption of file chunks, off the page's main thread. A chunk is read from the File here, so the
// page never holds more than the chunks in flight.
import { contentKey, decryptChunk, encryptChunk, CHUNK_SIZE } from '../crypto/vsd'
import { b64 } from '../crypto/vsp'

export type Job =
  | { op: 'encrypt'; id: number; file: Blob; fileKey: Uint8Array; fileId: string; revisionId: string; index: number; last: boolean }
  | { op: 'decrypt'; id: number; blob: ArrayBuffer; hash: string; fileKey: Uint8Array; fileId: string; revisionId: string; index: number; last: boolean }

export type Done =
  | { id: number; ok: true; blob?: ArrayBuffer; hash?: string; plain?: ArrayBuffer }
  | { id: number; ok: false; error: string }

const hashOf = async (b: Uint8Array) => b64(new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource)))

self.onmessage = async (e: MessageEvent<Job>) => {
  const job = e.data
  try {
    const key = contentKey(job.fileKey, job.fileId, job.revisionId)
    if (job.op === 'encrypt') {
      const data = new Uint8Array(await job.file.slice(job.index * CHUNK_SIZE, (job.index + 1) * CHUNK_SIZE).arrayBuffer())
      const blob = await encryptChunk(key, data, job.fileId, job.revisionId, job.index, job.last)
      const out: Done = { id: job.id, ok: true, blob: blob.buffer as ArrayBuffer, hash: await hashOf(blob) }
      ;(self as unknown as Worker).postMessage(out, [out.blob!])
    } else {
      const blob = new Uint8Array(job.blob)
      // Checked against the signed manifest before anything is decrypted
      if (await hashOf(blob) !== job.hash) throw new Error('A part of this file was changed on the server.')
      const plain = await decryptChunk(key, blob, job.fileId, job.revisionId, job.index, job.last)
      const out: Done = { id: job.id, ok: true, plain: plain.buffer as ArrayBuffer }
      ;(self as unknown as Worker).postMessage(out, [out.plain!])
    }
  } catch (err) {
    ;(self as unknown as Worker).postMessage({ id: job.id, ok: false, error: (err as Error).message || 'Decryption failed' } satisfies Done)
  }
}
