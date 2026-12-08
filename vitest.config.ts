import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only run TypeScript sources; compiled copies in dist/ are CommonJS and cannot load Vitest.
    include: ['src/**/*.test.ts'],
  },
});
