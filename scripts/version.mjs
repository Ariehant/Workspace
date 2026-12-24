// The apps share one version, which a release sets from its tag (`v1.2.3`).
//
//   node scripts/version.mjs check        the apps' versions agree (part of `pnpm lint`)
//   node scripts/version.mjs set 1.2.3    set it in each app's package.json, and the iOS app's
//                                         Xcode project
//
// The iOS app's version is numbers only: MARKETING_VERSION 1.2.3, and CURRENT_PROJECT_VERSION
// the same build number as the Android app's version code (1.2.3-rc.4 is 1020304, 1.2.3 is
// 1020399, so a release follows its candidates).
import { readFileSync, writeFileSync } from 'node:fs';

const APPS = [
  'apps/calendar',
  'apps/clipper',
  'apps/desktop',
  'apps/mobile',
  'apps/server',
  'apps/web',
];
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const file = (app) => new URL(`../${app}/package.json`, import.meta.url);
const read = (app) => JSON.parse(readFileSync(file(app), 'utf8'));
const XCODE = new URL('../apps/mobile/ios/App/App.xcodeproj/project.pbxproj', import.meta.url);

/** The iOS app's MARKETING_VERSION and CURRENT_PROJECT_VERSION for a version. */
export function iosVersions(version) {
  const [core, pre] = version.split('-', 2);
  const [major, minor, patch] = core.split('.').map(Number);
  const candidate = pre === undefined ? 99 : Number(/\d+$/.exec(pre)?.[0] ?? 0);
  return {
    marketing: core,
    build: String(major * 1000000 + minor * 10000 + patch * 100 + candidate),
  };
}

const xcodeSettings = (text) => ({
  marketing: [...text.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map((m) => m[1]),
  build: [...text.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)].map((m) => m[1]),
});

const [command, value] = process.argv.slice(2);
if (command === 'set') {
  const version = value?.replace(/^v/, '');
  if (!version || !SEMVER.test(version)) {
    console.error(`Not a version: ${value ?? '(none)'} (expected 1.2.3 or v1.2.3-rc.1)`);
    process.exit(1);
  }
  for (const app of APPS) {
    const pkg = read(app);
    pkg.version = version;
    writeFileSync(file(app), `${JSON.stringify(pkg, null, 2)}\n`);
  }
  const ios = iosVersions(version);
  writeFileSync(
    XCODE,
    readFileSync(XCODE, 'utf8')
      .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${ios.marketing};`)
      .replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${ios.build};`),
  );
  console.log(`Version ${version} (iOS ${ios.marketing}, build ${ios.build})`);
} else if (command === 'check' || command === undefined) {
  const versions = APPS.map((app) => [app, read(app).version]);
  const distinct = new Set(versions.map(([, v]) => v));
  if (distinct.size !== 1) {
    console.error('The apps have different versions:');
    for (const [app, v] of versions) console.error(`  ${app}: ${v}`);
    process.exit(1);
  }
  const [version] = distinct;
  const ios = iosVersions(version);
  const xcode = xcodeSettings(readFileSync(XCODE, 'utf8'));
  const wrong = [
    ...xcode.marketing.filter((v) => v !== ios.marketing).map((v) => `MARKETING_VERSION ${v}`),
    ...xcode.build.filter((v) => v !== ios.build).map((v) => `CURRENT_PROJECT_VERSION ${v}`),
  ];
  if (wrong.length > 0 || xcode.marketing.length === 0) {
    console.error(
      `The iOS app's Xcode project isn't at ${version} (MARKETING_VERSION ${ios.marketing}, ` +
        `CURRENT_PROJECT_VERSION ${ios.build}): ${wrong.join(', ') || 'no version'}. ` +
        `Run node scripts/version.mjs set ${version}`,
    );
    process.exit(1);
  }
  console.log(`Version ${version} in every app.`);
} else {
  console.error('Usage: node scripts/version.mjs [check | set <version>]');
  process.exit(1);
}
