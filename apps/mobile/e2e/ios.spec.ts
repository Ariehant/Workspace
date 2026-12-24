/**
 * The iOS app on a Simulator (macOS with Xcode), against a test server on this Mac, which the
 * Simulator reaches at 127.0.0.1. The app is driven by its UI test (ios/App/AppUITests: connect,
 * sign up, write a page, still signed in after a restart, shares open the "Add to" sheet); this
 * checks the share extension is in the app, starts the server for the test, then checks from a
 * browser that the pages reached the server.
 *
 * Run: build for testing and boot a Simulator (docs/mobile.md), then
 *   IOS_SIMULATOR=<udid> pnpm --filter @workspace/mobile test:ios
 */
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startTestServer } from '@workspace/server/testing';
import { chromium, expect, test } from '@playwright/test';

const SIMULATOR = process.env.IOS_SIMULATOR;
const PROJECT = fileURLToPath(new URL('../ios/App/App.xcodeproj', import.meta.url));
// Where `xcodebuild build-for-testing` put the build, and where the test's results go.
const DERIVED_DATA =
  process.env.IOS_DERIVED_DATA ?? fileURLToPath(new URL('../ios/DerivedData', import.meta.url));
const RESULTS = process.env.IOS_RESULT_BUNDLE;
const WEB_DIR = fileURLToPath(new URL('../../web/dist', import.meta.url));

/** Runs a command with its output in the test's, and fails if it does. */
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} ${args[0]} exited with ${code}`)),
    );
  });
}

test('the iOS app: connect, sign up, write, restart, share', async () => {
  test.setTimeout(900_000);
  if (process.env.CI && process.platform === 'darwin' && !SIMULATOR) {
    throw new Error('IOS_SIMULATOR is not set');
  }
  test.skip(process.platform !== 'darwin' || !SIMULATOR, 'Needs macOS, Xcode and IOS_SIMULATOR');

  // Share → Workspace: the share extension is built into the app.
  const extension = `${DERIVED_DATA}/Build/Products/Debug-iphonesimulator/App.app/PlugIns/ShareExtension.appex`;
  const point = execFileSync(
    'plutil',
    ['-extract', 'NSExtension.NSExtensionPointIdentifier', 'raw', `${extension}/Info.plist`],
    { encoding: 'utf8' },
  ).trim();
  expect(point).toBe('com.apple.share-services');

  const server = await startTestServer({ WEB_DIR });
  try {
    // The UI test reads the address as WORKSPACE_SERVER (TEST_RUNNER_ passes it through).
    await run(
      'xcodebuild',
      [
        'test-without-building',
        '-project',
        PROJECT,
        '-scheme',
        'App',
        '-destination',
        `id=${SIMULATOR}`,
        '-derivedDataPath',
        DERIVED_DATA,
        ...(RESULTS ? ['-resultBundlePath', RESULTS] : []),
      ],
      { ...process.env, TEST_RUNNER_WORKSPACE_SERVER: server.base },
    );

    // The same person, in a browser on the server's own page.
    const browser = await chromium.launch();
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await desktop.goto(server.base);
    await desktop.getByLabel('Email').fill('ada@lab.io');
    await desktop.getByLabel('Password').fill('correct horse battery');
    await desktop.getByRole('button', { name: 'Sign in' }).click();
    await desktop.getByRole('button', { name: /Robotics lab/ }).click();
    const titles = desktop.getByTestId('sidebar-page-title');
    for (const shared of ['Servo tuning guide', 'Gripper torque']) {
      await expect(titles.filter({ hasText: shared })).toHaveCount(1, { timeout: 30_000 });
    }
    await desktop.getByTestId('sidebar-row').filter({ hasText: 'From the phone' }).click();
    await expect(desktop.getByText('Torque limits checked.')).toBeVisible({ timeout: 30_000 });
    await browser.close();
  } finally {
    await server.stop();
  }
});
