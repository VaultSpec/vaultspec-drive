import { buildApp } from './app.ts'
import { HttpCloud } from './cloud.ts'
import { loadConfig } from './config.ts'
import { connect, migrate } from './db.ts'
import { renewals } from './billing.ts'
import { sweep } from './purge.ts'
import { Cashfree } from './cashfree.ts'
import { Storage } from './storage.ts'

const config = loadConfig()
const db = connect(config.DATABASE_URL)
await migrate(db)
const storage = new Storage(config)
await storage.ensureBucket()
const deps = { config, db, storage, cloud: new HttpCloud(config.CLOUD_API_URL), cashfree: new Cashfree(config) }
const app = buildApp(deps)
await app.listen({ host: '0.0.0.0', port: config.PORT })

// Trash past its days, abandoned uploads, S3 deletions and paid periods that ended, every few minutes
let sweeping = false
setInterval(async () => {
  if (sweeping) return
  sweeping = true
  try {
    const done = await sweep(deps)
    const renewed = await renewals(deps, deps.cashfree)
    if (done.purged || done.expiredUploads || done.deleted || renewed) app.log.info({ ...done, renewed }, 'swept')
  } catch (err) {
    app.log.error({ err }, 'sweep failed')
  } finally {
    sweeping = false
  }
}, config.SWEEP_MINUTES * 60_000).unref()
