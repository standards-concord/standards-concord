import { defineConfig } from 'vitest/config';

// Long trials that run in real time (an hour or more), outside the normal suite:
//   cd apps/server && SOAK_MINUTES=60 npx vitest run --config vitest.soak.config.ts
export default defineConfig({
  test: {
    include: ['test/soak/**/*.soak.ts'],
    setupFiles: ['test/setup.ts'],
    globalSetup: ['test/globalSetup.ts'],
    testTimeout: 4 * 3600_000,
    hookTimeout: 120_000,
  },
});
