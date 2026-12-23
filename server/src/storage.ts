import { CreateBucketCommand, DeleteObjectsCommand, GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { Config } from './config.ts'

/** Where a revision's chunks live. Ids only: nothing here names a file. */
export const chunkPrefix = (userId: string, fileId: string, revisionId: string) => `u/${userId}/${fileId}/${revisionId}/`
export const filePrefix = (userId: string, fileId: string) => `u/${userId}/${fileId}/`
export const userPrefix = (userId: string) => `u/${userId}/`
/**
 * A chunk is stored under its number and the SHA-256 of its encrypted bytes (base64url). Every attempt at sending a
 * chunk is a different object, so a late copy from a dropped connection can't replace the one the device commits.
 */
const chunkKey = (prefix: string, index: number, hash: string) => `${prefix}${String(index).padStart(6, '0')}.${hash}`
export interface StoredChunk { index: number; hash: string; size: number; key: string }
function parseKey(key: string, size: number): StoredChunk | null {
  const m = /\/(\d{6})\.([A-Za-z0-9_-]{43})$/.exec(key)
  return m ? { index: Number(m[1]), hash: m[2], size, key } : null
}

function client(config: Config, endpoint: string | undefined, signing = false) {
  return new S3Client({
    region: config.S3_REGION,
    // Signed URLs: the SDK would otherwise sign a checksum of an empty body into the URL, and every chunk would fail it.
    // Each chunk's SHA-256 is in the sealed manifest instead, checked by every reader.
    ...(signing ? { requestChecksumCalculation: 'WHEN_REQUIRED' as const } : {}),
    endpoint,
    forcePathStyle: Boolean(endpoint),
    credentials: config.S3_ACCESS_KEY && config.S3_SECRET_KEY
      ? { accessKeyId: config.S3_ACCESS_KEY, secretAccessKey: config.S3_SECRET_KEY }
      : undefined,
  })
}

/** Encrypted file chunks. Devices send and fetch them directly, through short-lived signed URLs. */
export class Storage {
  private s3: S3Client
  private signer: S3Client
  constructor(private config: Config) {
    this.s3 = client(config, config.S3_ENDPOINT)
    this.signer = client(config, config.S3_PUBLIC_ENDPOINT ?? config.S3_ENDPOINT, true)
  }

  private get bucket() { return this.config.S3_BUCKET }

  async ensureBucket() {
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }))
    } catch {
      await this.s3.send(new CreateBucketCommand({ Bucket: this.bucket }))
    }
  }

  async ping() { await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket })) }

  /** A URL that accepts exactly `size` bytes for this chunk, and nothing else. */
  uploadUrl(prefix: string, index: number, hash: string, size: number) {
    return getSignedUrl(this.signer, new PutObjectCommand({ Bucket: this.bucket, Key: chunkKey(prefix, index, hash), ContentLength: size }),
      { expiresIn: this.config.URL_SECONDS, signableHeaders: new Set(['content-length']) })
  }

  downloadUrl(prefix: string, index: number, hash: string) {
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.bucket, Key: chunkKey(prefix, index, hash) }), { expiresIn: this.config.URL_SECONDS })
  }

  /** What's actually stored under a revision's prefix: every copy of every chunk. */
  async list(prefix: string): Promise<StoredChunk[]> {
    const out: StoredChunk[] = []
    let token: string | undefined
    do {
      const page = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }))
      for (const o of page.Contents ?? []) { const c = parseKey(o.Key!, o.Size ?? 0); if (c) out.push(c) }
      token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
    return out
  }

  async deleteKeys(keys: string[]) {
    for (let i = 0; i < keys.length; i += 1000) {
      await this.s3.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true } }))
    }
  }

  /** Total bytes under a prefix (tests compare it with the usage number). */
  async bytes(prefix: string) {
    let total = 0, token: string | undefined
    do {
      const page = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }))
      for (const o of page.Contents ?? []) total += o.Size ?? 0
      token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
    return total
  }

  async deletePrefix(prefix: string) {
    for (;;) {
      const page = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, MaxKeys: 1000 }))
      const keys = (page.Contents ?? []).map((o) => ({ Key: o.Key! }))
      if (!keys.length) return
      await this.s3.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys, Quiet: true } }))
    }
  }

  /** Tests only: write a chunk without a signed URL. */
  async putChunk(prefix: string, index: number, hash: string, body: Uint8Array) {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: chunkKey(prefix, index, hash), Body: body }))
  }
}
