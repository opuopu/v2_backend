import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup-env.ts', 'tests/setup-leak-guard.ts'],
    // Most files share the dev database; run files one at a time so they never clash or time out.
    // `npm run test:parallel` keeps the fast parallel run for quick local checks.
    fileParallelism: false,
  },
});
