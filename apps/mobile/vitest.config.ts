import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Unit tests only (`e2e/` is Playwright's, on an emulator).
  test: { include: ['src/**/*.test.ts'] },
});
