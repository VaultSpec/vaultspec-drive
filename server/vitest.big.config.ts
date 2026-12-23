import { defineConfig } from 'vitest/config'

// The D1 acceptance run: a 2 GB file, uploaded with a cut connection, resumed, downloaded and checked.
export default defineConfig({ test: { include: ['test/big.test.ts'], testTimeout: 30 * 60_000, hookTimeout: 60_000 } })
