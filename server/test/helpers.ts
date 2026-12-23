import pg from 'pg'
import { buildApp } from '../src/app.ts'
import type { CloudAccount, CloudAccounts } from '../src/cloud.ts'
import { loadConfig, type Config } from '../src/config.ts'
import { connect, migrate } from '../src/db.ts'
import { HttpError } from '../src/errors.ts'
import { Cashfree } from '../src/cashfree.ts'
import { Storage } from '../src/storage.ts'

// The local stack (make up): its Postgres on 5435 and S3 stand-in on 8334. Tests use their own database and bucket.
const ADMIN_URL = 'postgres://drive:drive-local@127.0.0.1:5435/drive'
const TEST_DB = 'drive_test'

export const testConfig = (over: Record<string, string> = {}): Config => loadConfig({
  DATABASE_URL: `postgres://drive:drive-local@127.0.0.1:5435/${TEST_DB}`,
  S3_ENDPOINT: 'http://127.0.0.1:8334', S3_REGION: 'us-east-1', S3_BUCKET: 'vaultspec-drive-test',
  S3_ACCESS_KEY: 'drive', S3_SECRET_KEY: 'drive-local-s3',
  CLOUD_API_URL: 'http://cloud.invalid', LOG_LEVEL: 'silent', INTERNAL_TOKEN: 'test-internal-token-123',
  ...over,
})

/** A stand-in for Cloud: tokens map to accounts. */
export class FakeCloud implements CloudAccounts {
  accounts = new Map<string, CloudAccount>()
  async account(token: string) {
    const a = this.accounts.get(token)
    if (!a) throw new HttpError(401, 'unauthorized', 'Sign in again.')
    return a
  }
  add(token: string, username: string, version = 2): CloudAccount {
    const account: CloudAccount = {
      id: crypto.randomUUID(), version, username: version >= 2 ? username : null,
      addresses: version >= 2 ? [{ id: crypto.randomUUID(), address: `${username}@vaultspecmail.com`, active: true, main: true }] : [],
    }
    this.accounts.set(token, account)
    return account
  }
}

/** A fresh database and bucket, and the API listening on a real port (devices talk HTTP to it and to S3). */
export async function setup(over: Record<string, string> = {}, fetcher?: typeof fetch) {
  const config = testConfig(over)
  const admin = new pg.Client({ connectionString: ADMIN_URL })
  await admin.connect()
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)
  await admin.query(`CREATE DATABASE ${TEST_DB}`)
  await admin.end()
  const db = connect(config.DATABASE_URL)
  await migrate(db)
  const storage = new Storage(config)
  await storage.ensureBucket()
  await storage.deletePrefix('u/')
  const cloud = new FakeCloud()
  const deps = { config, db, storage, cloud, cashfree: new Cashfree(config, fetcher) }
  const app = buildApp(deps)
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  return { app, url, deps, db, storage, cloud, config, close: async () => { await app.close(); await db.end() } }
}

export const internalHeaders = { authorization: 'Bearer test-internal-token-123', 'content-type': 'application/json' }
