import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

export type Db = pg.Pool

export function connect(url: string): Db {
  return new pg.Pool({ connectionString: url, max: 10 })
}

/** Applies migrations/NNN_*.sql in order, once each, inside one transaction per file. */
export async function migrate(db: Db) {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
  const dir = fileURLToPath(new URL('../migrations/', import.meta.url))
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
  for (const name of files) {
    const done = await db.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name])
    if (done.rowCount) continue
    const client = await db.connect()
    try {
      await client.query('BEGIN')
      await client.query(await readFile(dir + name, 'utf8'))
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name])
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }
}
