import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultHubDir } from './paths';

describe('defaultHubDir', () => {
  const home = '/home/ada';

  it('follows each system’s place for app data', () => {
    expect(defaultHubDir({}, 'linux', home)).toBe(join(home, '.local', 'share', 'workspace-hub'));
    expect(defaultHubDir({ XDG_DATA_HOME: '/data' }, 'linux', home)).toBe(
      join('/data', 'workspace-hub'),
    );
    expect(defaultHubDir({ APPDATA: 'C:\\Users\\ada\\AppData\\Roaming' }, 'win32', home)).toBe(
      join('C:\\Users\\ada\\AppData\\Roaming', 'workspace-hub'),
    );
    expect(defaultHubDir({ XDG_DATA_HOME: '/data' }, 'darwin', home)).toBe(
      join(home, 'Library', 'Application Support', 'workspace-hub'),
    );
  });

  it('lets WORKSPACE_HUB_DIR override it', () => {
    expect(defaultHubDir({ WORKSPACE_HUB_DIR: '/tmp/hub' }, 'darwin', home)).toBe('/tmp/hub');
  });
});
