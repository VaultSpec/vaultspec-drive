import type { Config } from './config.ts'

const GiB = 1024 ** 3

/** The storage plans, smallest first. Prices aren't here: they're in CASHFREE_PLANS, matching the plans in Cashfree (see billing.ts). */
export const PLAN_IDS = ['free', '500gb', '1tb', '2tb'] as const
export type PlanId = typeof PLAN_IDS[number]

export const PLAN_NAMES: Record<PlanId, string> = { free: 'Free', '500gb': '500 GB', '1tb': '1 TB', '2tb': '2 TB' }

export const isPlan = (p: unknown): p is PlanId => typeof p === 'string' && (PLAN_IDS as readonly string[]).includes(p)
export const rank = (p: PlanId) => PLAN_IDS.indexOf(p)

export function planBytes(config: Config, plan: PlanId): number {
  return { free: config.FREE_BYTES, '500gb': 500 * GiB, '1tb': 1024 * GiB, '2tb': 2048 * GiB }[plan]
}

/** The largest single file: smaller on the free plan; paid plans are limited only by their storage. */
export const maxFileBytes = (config: Config, plan: PlanId) => (plan === 'free' ? config.FREE_MAX_FILE_BYTES : config.MAX_FILE_BYTES)
