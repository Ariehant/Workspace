/**
 * Picks the iPhone Simulator the iOS tests run on: the newest installed iOS runtime that this
 * Xcode can run (not newer than its iphonesimulator SDK), and an iPhone on it. Used by
 * `scripts/ios-simulator.ts`, which asks `xcrun simctl` and makes the iPhone if there's none.
 */

export interface Runtime {
  identifier: string;
  version: string;
  isAvailable?: boolean;
  platform?: string;
}

export interface Device {
  udid: string;
  name: string;
  isAvailable?: boolean;
}

export interface DeviceType {
  identifier: string;
  name: string;
}

/** Compares dotted versions (18.5 < 18.10 < 26.0). */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const isIOS = (r: Runtime) =>
  r.platform ? r.platform === 'iOS' : r.identifier.includes('SimRuntime.iOS');

/** The newest available iOS runtime no newer than the SDK. */
export function pickRuntime(sdk: string, runtimes: Runtime[]): Runtime | undefined {
  return runtimes
    .filter((r) => r.isAvailable !== false && isIOS(r) && compareVersions(r.version, sdk) <= 0)
    .sort((a, b) => compareVersions(a.version, b.version))
    .at(-1);
}

const iphone = /^iPhone \d+( Pro)?$/;

/** An available iPhone already on the runtime, plainest model first. */
export function pickDevice(devices: Device[]): Device | undefined {
  const phones = devices.filter((d) => d.isAvailable !== false && d.name.startsWith('iPhone'));
  return phones.find((d) => iphone.test(d.name)) ?? phones[0];
}

/** The device type to make an iPhone with when the runtime has none: the newest plain iPhone. */
export function pickDeviceType(types: DeviceType[]): DeviceType | undefined {
  const phones = types.filter((t) => iphone.test(t.name));
  const number = (t: DeviceType) => Number(/\d+/.exec(t.name)?.[0] ?? 0);
  return phones.sort((a, b) => number(a) - number(b)).at(-1);
}
