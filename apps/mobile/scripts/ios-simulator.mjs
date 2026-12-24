// The iPhone Simulator for the iOS tests (macOS with Xcode): picks one this Xcode can run, makes
// it if there's none, boots it, and prints its UDID. Node 24 (it imports a TypeScript module).
//
//   node apps/mobile/scripts/ios-simulator.mjs        → the UDID, booted
import { execFileSync } from 'node:child_process';
import { pickDevice, pickDeviceType, pickRuntime } from '../src/ios-simulator.ts';

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const json = (...args) => JSON.parse(run('xcrun', ['simctl', 'list', ...args, '-j']));

const sdk = run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version']);
const runtime = pickRuntime(sdk, json('runtimes').runtimes);
if (!runtime) {
  console.error(`No iOS Simulator runtime for the iOS ${sdk} SDK (Xcode → Settings → Components)`);
  process.exit(1);
}
let device = pickDevice(json('devices').devices[runtime.identifier] ?? []);
if (!device) {
  const type = pickDeviceType(json('devicetypes').devicetypes);
  if (!type) {
    console.error('No iPhone device type in this Xcode');
    process.exit(1);
  }
  const udid = run('xcrun', [
    'simctl',
    'create',
    'Workspace tests',
    type.identifier,
    runtime.identifier,
  ]);
  device = { udid, name: type.name };
}
console.error(`${device.name}, iOS ${runtime.version} (SDK ${sdk}): ${device.udid}`);
try {
  run('xcrun', ['simctl', 'boot', device.udid]);
} catch {
  // Already booted.
}
run('xcrun', ['simctl', 'bootstatus', device.udid, '-b']);
console.log(device.udid);
