import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Sync now's tests start a real server (and its Postgres).
    testTimeout: 30_000,
    hookTimeout: 180_000,
  },
});
