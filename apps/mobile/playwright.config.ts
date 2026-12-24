import { defineConfig } from '@playwright/test';

/**
 * The Android app on an emulator or a phone (adb), driven through its WebView (`test:android`),
 * and the iOS app on a Simulator, driven by its UI test (`test:ios`).
 */
export default defineConfig({
  testDir: 'e2e',
  timeout: 240_000,
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    trace: 'retain-on-failure',
    launchOptions: process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
  },
});
