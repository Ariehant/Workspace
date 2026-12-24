import { describe, expect, it } from 'vitest';
import { compareVersions, pickDevice, pickDeviceType, pickRuntime } from './ios-simulator';

const rt = (version: string, extra: Partial<{ isAvailable: boolean; platform: string }> = {}) => ({
  identifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replace('.', '-')}`,
  version,
  isAvailable: true,
  ...extra,
});

describe('the iOS Simulator for the tests', () => {
  it('compares versions by number', () => {
    expect(compareVersions('18.10', '18.5')).toBeGreaterThan(0);
    expect(compareVersions('18.5', '18.5.0')).toBe(0);
    expect(compareVersions('17.5', '26.0')).toBeLessThan(0);
  });

  it('takes the newest iOS runtime this Xcode can run', () => {
    const runtimes = [
      rt('17.5'),
      rt('18.6'),
      rt('26.1'),
      rt('18.4'),
      rt('18.5', { isAvailable: false }),
      { identifier: 'com.apple.CoreSimulator.SimRuntime.watchOS-11-0', version: '11.0' },
      {
        identifier: 'com.apple.CoreSimulator.SimRuntime.xrOS-2-0',
        version: '2.0',
        platform: 'visionOS',
      },
    ];
    expect(pickRuntime('18.6', runtimes)?.version).toBe('18.6');
    expect(pickRuntime('18.5', runtimes)?.version).toBe('18.4');
    expect(pickRuntime('26.2', runtimes)?.version).toBe('26.1');
    expect(pickRuntime('16.0', runtimes)).toBeUndefined();
  });

  it('prefers a plain iPhone already on the runtime', () => {
    const devices = [
      { udid: 'a', name: 'iPad Air 11-inch (M2)', isAvailable: true },
      { udid: 'b', name: 'iPhone 16 Pro Max', isAvailable: true },
      { udid: 'c', name: 'iPhone 16', isAvailable: false },
      { udid: 'd', name: 'iPhone 16 Pro', isAvailable: true },
    ];
    expect(pickDevice(devices)?.udid).toBe('d');
    expect(pickDevice(devices.slice(0, 2))?.udid).toBe('b');
    expect(pickDevice([devices[0]!])).toBeUndefined();
  });

  it('makes the newest plain iPhone when there is none', () => {
    const types = [
      { identifier: 'x.iPhone-15', name: 'iPhone 15' },
      { identifier: 'x.iPhone-16-Pro-Max', name: 'iPhone 16 Pro Max' },
      { identifier: 'x.iPhone-16', name: 'iPhone 16' },
      { identifier: 'x.iPhone-SE-3rd', name: 'iPhone SE (3rd generation)' },
    ];
    expect(pickDeviceType(types)?.identifier).toBe('x.iPhone-16');
  });
});
