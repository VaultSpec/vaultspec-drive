import { defineConfig } from 'vitest/config'

// Test files share one test database, so they run one after another. The 2 GB run has its own config.
export default defineConfig({ test: { fileParallelism: false, testTimeout: 30_000, hookTimeout: 60_000, exclude: ['**/node_modules/**', 'test/big.test.ts'] } })
