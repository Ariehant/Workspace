import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  Menu: { buildFromTemplate: (template: unknown) => template },
  app: { getName: () => 'Workspace' },
}));

const { menuTemplate } = await import('./menu');

const zoom = { reset: vi.fn(), zoomIn: vi.fn(), zoomOut: vi.fn() };
const template = (platform: NodeJS.Platform) =>
  menuTemplate(vi.fn(), zoom as never, false, vi.fn(), vi.fn(), vi.fn(), platform);

type Item = { label?: string; role?: string; accelerator?: string; submenu?: Item[] };
const items = (menu: Item | undefined) => menu?.submenu ?? [];

describe('menuTemplate', () => {
  it('puts About, Settings… and Quit in the app menu on macOS, without access keys', () => {
    const menus = template('darwin') as Item[];
    expect(menus[0]?.label).toBe('Workspace');
    const app = items(menus[0]);
    expect(app.map((item) => item.role ?? item.label)).toEqual(
      expect.arrayContaining(['about', 'Settings…', 'hide', 'quit']),
    );
    expect(app.find((item) => item.label === 'Settings…')?.accelerator).toBe('Cmd+,');
    expect(menus.map((menu) => menu.label ?? menu.role)).toEqual([
      'Workspace',
      'File',
      'Edit',
      'View',
      'Go',
      'windowMenu',
    ]);
    // Quit is in the app menu only; Back is ⌘[.
    expect(items(menus[1]).some((item) => item.role === 'quit')).toBe(false);
    const back = items(menus[4]).find((item) => item.label === 'Back');
    expect(back?.accelerator).toBe('Cmd+[');
  });

  it('keeps Linux and Windows menus as they were', () => {
    for (const platform of ['linux', 'win32'] as const) {
      const menus = template(platform) as Item[];
      expect(menus.map((menu) => menu.label)).toEqual(['&File', '&Edit', '&View', '&Go', '&Help']);
      expect(items(menus[0]).at(-1)?.role).toBe('quit');
      expect(items(menus[3]).find((item) => item.label === 'Back')?.accelerator).toBe('Alt+Left');
    }
  });
});
