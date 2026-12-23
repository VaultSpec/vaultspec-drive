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
  /** The largest single file on the free plan */
  FREE_MAX_FILE_BYTES: z.coerce.number().default(2 * GiB),
  /** How long Mail keeps receiving after the pool fills; then new mail is bounced until there's space */
  MAIL_GRACE_DAYS: z.coerce.number().default(14),
  /** Plans can be bought (D4). Off until every product is built; support can still set an account's plan. */
  PLANS_ENABLED: z.stringbool().default(false),
  CASHFREE_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
  CASHFREE_CLIENT_ID: z.string().default(''),
  CASHFREE_CLIENT_SECRET: z.string().default(''),
  /** Signs Cashfree's webhooks; Cashfree uses the client secret unless a separate one is set */
  CASHFREE_WEBHOOK_SECRET: z.string().default(''),
  /** {"500gb": {"month": {"INR": {"id": "<Cashfree plan id>", "amount": 14900}}, ...}}, amounts in paise or cents. Made by scripts/cashfree-plans.ts. */
  CASHFREE_PLANS: z.string().default('{}'),
  /** Where people reach this API (the payment page lives here, never inside the web app) */
  PUBLIC_URL: z.string().default('http://localhost:8098'),
  WEB_APP_URL: z.string().default('http://localhost:5191'),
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
