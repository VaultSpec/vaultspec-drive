import { z } from 'zod'

const GiB = 1024 ** 3

const env = z.object({
  PORT: z.coerce.number().default(8098),
  LOG_LEVEL: z.enum(['silent', 'error', 'warn', 'info', 'debug']).default('info'),
  DATABASE_URL: z.string(),
  S3_ENDPOINT: z.string().optional(),          // the S3 stand-in locally; unset on AWS (S3 itself)
  /** Where devices reach S3, for signed URLs. Defaults to S3_ENDPOINT (or S3 itself). */
  S3_PUBLIC_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default('ap-south-1'),
  S3_BUCKET: z.string(),
  S3_ACCESS_KEY: z.string().optional(),        // unset on AWS: the server's instance role is used
  S3_SECRET_KEY: z.string().optional(),
  CLOUD_API_URL: z.string(),
  INTERNAL_TOKEN: z.string().min(16),          // Mail → Drive (usage) and account deletion; private network only
  /** The free plan's storage, shared with Mail. Paid plans set a per-account limit (D4). */
  FREE_BYTES: z.coerce.number().default(5 * GiB),
  MAX_FILE_BYTES: z.coerce.number().default(100 * GiB),
  /** Older versions kept per file; the oldest beyond this are deleted when a new one is saved. */
  MAX_REVISIONS: z.coerce.number().int().min(1).default(25),
  TRASH_DAYS: z.coerce.number().default(30),
  /** An upload not committed within this many hours is dropped and its space freed. */
  UPLOAD_HOURS: z.coerce.number().default(24),
  URL_SECONDS: z.coerce.number().int().default(900),
  SWEEP_MINUTES: z.coerce.number().default(15),
})

export type Config = z.infer<typeof env>
export const loadConfig = (source: NodeJS.ProcessEnv = process.env): Config => env.parse(source)
