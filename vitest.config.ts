import { defineConfig } from 'vitest/config';

// The files of e2e/ are Playwright's.
// The time limit is for a test that hangs: no test fails because the machine is busy.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], testTimeout: 120_000, hookTimeout: 120_000 } });
