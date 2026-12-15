/**
 * Phase 8 N9: linked files. A page points at files on the computer instead of holding copies:
 * inside a linked folder ("Projects") by name, or by full path. They open with the default
 * app (a script never: it's shown in its folder), show where they are, an image shows in the
 * page, and a moved file or a folder not linked here says so and how to fix it. A path in a
 * page is not permission: only files picked on this computer, or in a folder linked here (where
 * they really are), are looked at.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { editor, expect, quit, test } from './helpers';

// A 4×3 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAEklEQVR4nGP4z8AARwzEcQwDAH2gC/UmQhvLAAAAAElFTkSuQmCC',
  'base64',
);

let out: string;
test.beforeEach(() => {
  out = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-linked-')));
});
test.afterEach(() => rmSync(out, { recursive: true, force: true }));

/** The next open dialog picks these (and its options are kept as `dialogOptions`). */
async function pick(app: ElectronApplication, paths: string[]) {
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = (async (...args: unknown[]) => {
      (globalThis as unknown as { dialogOptions: unknown }).dialogOptions = args.at(-1);
      return { canceled: false, filePaths };
    }) as never;
  }, paths);
}

/** Opening and showing files is recorded, not done; a confirmation answers `answer`. */
async function record(app: ElectronApplication, answer: number) {
  await app.evaluate(({ dialog, shell }, response) => {
    const seen = globalThis as unknown as { opened: string[]; asked: string[] };
    seen.opened ??= [];
    seen.asked ??= [];
    shell.openPath = (async (path: string) => {
      seen.opened.push(path);
      return '';
    }) as never;
    shell.showItemInFolder = ((path: string) => seen.opened.push(`show:${path}`)) as never;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args.at(-1) as { message: string };
      seen.asked.push(options.message);
      return { response, checkboxChecked: false };
    }) as never;
  }, answer);
}

const seen = (app: ElectronApplication) =>
  app.evaluate(() => {
    const s = globalThis as unknown as { opened?: string[]; asked?: string[] };
    return { opened: s.opened ?? [], asked: s.asked ?? [] };
  });

async function newPage(window: Page, title: string) {
  await window.getByRole('button', { name: 'New page' }).click();
  await window.getByLabel('Page title').fill(title);
  await window.getByLabel('Page title').press('Enter');
  await expect(editor(window)).toBeFocused();
}

async function linkFiles(window: Page) {
  await window.keyboard.type('/linked file');
  await expect(window.getByTestId('slash-menu').getByRole('option').first()).toHaveText(
    /Linked file/,
  );
  await window.keyboard.press('Enter');
}

test('linked files: point at files in a linked folder or by path, open, move, unlink', async ({
  launch,
}) => {
  const work = join(out, 'work');
  mkdirSync(join(work, 'arm'), { recursive: true });
  writeFileSync(join(work, 'arm', 'v3.step'), 'ISO-10303-21;');
  writeFileSync(join(work, 'bench.png'), PNG);
  const script = join(out, 'flash.sh');
  writeFileSync(script, '#!/bin/sh\necho flashed\n');
  chmodSync(script, 0o755);

  const { app, window } = await launch();
  const settingsWindow = window.getByTestId('settings-window');

  // Settings → Linked folders: "Projects" is `work` on this computer.
  await window.keyboard.press('Control+,');
  await settingsWindow.getByRole('tab', { name: 'Linked folders' }).click();
  const panel = window.getByTestId('linked-folders');
  await expect(panel.getByText('No linked folders yet.')).toBeVisible();
  await panel.getByLabel('Folder name').fill('Projects');
  await pick(app, [work]);
  await panel.getByRole('button', { name: 'Add and choose the folder…' }).click();
  await expect(panel.getByTestId('linked-folder')).toHaveCount(1);
  await expect(panel.getByTestId('linked-folder-path')).toHaveText(work);
  // The name is the workspace's: taken now.
  await panel.getByLabel('Folder name').fill('projects');
  await expect(panel.getByRole('alert')).toHaveText('“projects” is already a linked folder');
  await panel.getByLabel('Folder name').fill('');
  await window.keyboard.press('Escape');

  // Where folders are is this computer's, and the page can't change it.
  const steered = await window.evaluate(async () => {
    const api = (
      globalThis as unknown as {
        workspace: {
          settings: { set(key: string, value: unknown): void };
          linkedFiles: { folders(): Promise<unknown> };
        };
      }
    ).workspace;
    try {
      api.settings.set('linkedFolders', { Projects: '/' });
    } catch {
      // Refused either way.
    }
    return api.linkedFiles.folders();
  });
  expect(steered).toEqual({ Projects: work });

  // A page links two files in the folder.
  await newPage(window, 'Arm build');
  await pick(app, [join(work, 'arm', 'v3.step'), join(work, 'bench.png')]);
  await linkFiles(window);
  const cards = window.getByTestId('linked-file');
  await expect(cards).toHaveCount(2);
  await expect(cards.getByTestId('linked-file-name')).toHaveText(['v3.step', 'bench.png']);
  await expect(cards.nth(0).getByTestId('linked-file-location')).toContainText(
    'Projects/arm/v3.step · 13 B',
  );
  await expect(cards.nth(0)).toHaveAttribute('data-state', 'found');
  // The image shows in the page, from where it is.
  const preview = window.locator('img.ws-linked-file-preview');
  await expect(preview).toHaveAttribute('alt', 'bench.png');
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(4);

  // Opening one opens the file itself; "Show in folder" shows it.
  await record(app, 0);
  await cards.nth(0).getByTestId('linked-file-open').click();
  await cards.nth(0).getByRole('button', { name: 'Show in folder' }).click();
  await expect
    .poll(async () => (await seen(app)).opened)
    .toEqual([join(work, 'arm', 'v3.step'), `show:${join(work, 'arm', 'v3.step')}`]);

  // A script outside the folder: linked by its full path, and never run from the page: it can
  // be shown in its folder instead.
  await editor(window).press('Control+End');
  await window.keyboard.press('Enter');
  await pick(app, [script]);
  await linkFiles(window);
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(2).getByTestId('linked-file-location')).toContainText(script);
  await cards.nth(2).getByTestId('linked-file-open').click();
  await expect
    .poll(async () => (await seen(app)).asked)
    .toEqual(['“flash.sh” is a program or script']);
  expect((await seen(app)).opened).toHaveLength(2);
  await record(app, 1);
  await cards.nth(2).getByTestId('linked-file-open').click();
  await expect.poll(async () => (await seen(app)).opened.at(-1)).toBe(`show:${script}`);
  expect((await seen(app)).opened).not.toContain(script);

  // Moved: it says so when the window comes back, and Locate… points it at the new place.
  renameSync(join(work, 'arm', 'v3.step'), join(work, 'arm', 'v4.step'));
  await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  await expect(cards.nth(0)).toHaveAttribute('data-state', 'missing');
  await expect(window.getByTestId('linked-file-problem')).toHaveText('Not found on this computer.');
  await pick(app, [join(work, 'arm', 'v4.step')]);
  await window.getByRole('button', { name: 'Locate…' }).click();
  await expect(cards.nth(0).getByTestId('linked-file-name')).toHaveText('v4.step');
  await expect(cards.nth(0)).toHaveAttribute('data-state', 'found');

  // The folder unlinked here: the files say which folder to link, and Link it… opens Settings.
  await window.keyboard.press('Control+,');
  await settingsWindow.getByRole('tab', { name: 'Linked folders' }).click();
  await panel.getByRole('button', { name: 'Unlink here' }).click();
  await expect(panel.getByTestId('linked-folder-path')).toHaveText('Not linked on this computer');
  await window.keyboard.press('Escape');
  await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  await expect(cards.nth(0)).toHaveAttribute('data-state', 'noFolder');
  await expect(window.getByTestId('linked-file-problem').first()).toHaveText(
    'The “Projects” folder isn’t linked on this computer.',
  );
  await expect(preview).toHaveCount(0);
  // The script by full path still opens.
  await expect(cards.nth(2)).toHaveAttribute('data-state', 'found');
  await window.getByRole('button', { name: 'Link it…' }).first().click();
  await expect(panel).toBeVisible();
  await pick(app, [work]);
  await panel.getByRole('button', { name: 'Choose folder…' }).click();
  await expect(panel.getByTestId('linked-folder-path')).toHaveText(work);
  await window.keyboard.press('Escape');
  await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  await expect(cards.nth(0)).toHaveAttribute('data-state', 'found');
  await quit(app);

  // After a restart: the pointers and this computer's folder are kept.
  const again = await launch();
  await again.window.getByTestId('sidebar-page-title').filter({ hasText: 'Arm build' }).click();
  const after = again.window.getByTestId('linked-file');
  await expect(after.getByTestId('linked-file-name')).toHaveText([
    'v4.step',
    'bench.png',
    'flash.sh',
  ]);
  await expect(after.nth(1)).toHaveAttribute('data-state', 'found');
});

/** Paste linked-file blocks as another person's page would hold them. */
async function pasteLinked(window: Page, refs: { folder?: string; path: string; name: string }[]) {
  const html = refs
    .map(
      (ref) =>
        `<div data-type="linkedFile"${ref.folder ? ` data-folder="${ref.folder}"` : ''} data-path="${ref.path}" data-name="${ref.name}"></div>`,
    )
    .join('');
  await editor(window).evaluate((el, html) => {
    const data = new DataTransfer();
    data.setData('text/plain', '');
    data.setData('text/html', html);
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, html);
}

type Api = {
  linkedFiles: {
    status(ref: unknown): Promise<{ state: string }>;
    open(ref: unknown): Promise<boolean>;
    reveal(ref: unknown): Promise<boolean>;
    previewUrl(ref: unknown): string;
  };
};

test("linked files: a path in a shared page isn't permission to read or open it", async ({
  launch,
}) => {
  const work = join(out, 'work');
  const secret = join(out, 'secret');
  mkdirSync(work, { recursive: true });
  mkdirSync(secret);
  mkdirSync(join(out, 'work-evil'));
  writeFileSync(join(work, 'bench.png'), PNG);
  writeFileSync(join(secret, 'face.png'), PNG);
  writeFileSync(join(out, 'work-evil', 'plan.png'), PNG);
  // A symlink in the linked folder that leads out of it (a synced folder can bring one).
  symlinkSync(join(secret, 'face.png'), join(work, 'escape.png'));

  const { app, window } = await launch();
  await record(app, 0);
  await window.keyboard.press('Control+,');
  await window.getByTestId('settings-window').getByRole('tab', { name: 'Linked folders' }).click();
  const panel = window.getByTestId('linked-folders');
  await panel.getByLabel('Folder name').fill('Projects');
  await pick(app, [work]);
  await panel.getByRole('button', { name: 'Add and choose the folder…' }).click();
  await expect(panel.getByTestId('linked-folder-path')).toHaveText(work);
  await window.keyboard.press('Escape');

  // Someone else's page points at files here: one in the folder, the rest not given here.
  await newPage(window, 'Shared notes');
  const refs = [
    { folder: 'Projects', path: 'bench.png', name: 'bench.png' },
    { path: join(secret, 'face.png'), name: 'face.png' },
    { folder: 'Projects', path: 'escape.png', name: 'escape.png' },
    { path: join(work, '..', 'secret', 'face.png'), name: 'up.png' },
    { path: join(out, 'work-evil', 'plan.png'), name: 'plan.png' },
    { path: `file://${join(secret, 'face.png')}`, name: 'url.png' },
  ];
  await pasteLinked(window, refs);
  const cards = window.getByTestId('linked-file');
  await expect(cards).toHaveCount(refs.length);
  await expect(cards.nth(0)).toHaveAttribute('data-state', 'found');
  for (const n of [1, 2, 3, 4, 5]) {
    await expect(cards.nth(n)).toHaveAttribute('data-state', 'notGranted');
  }
  // Only the file in the folder shows; the others say so and offer to choose the file.
  await expect(window.locator('img.ws-linked-file-preview')).toHaveCount(1);
  await expect(window.locator('img.ws-linked-file-preview')).toHaveAttribute('alt', 'bench.png');
  const problems = window.getByTestId('linked-file-problem');
  await expect(problems).toHaveCount(5);
  await expect(problems.first()).toHaveText('Not linked on this computer.');
  await expect(window.getByRole('button', { name: 'Choose this file…' })).toHaveCount(5);
  await expect(cards.nth(1).getByTestId('linked-file-open')).toBeDisabled();

  // Asked directly, the main process refuses too: not opened, shown, or served.
  const direct = await window.evaluate(async (refs) => {
    const api = (globalThis as unknown as { workspace: Api }).workspace.linkedFiles;
    const result = [];
    for (const ref of refs) {
      const full = { size: null, modifiedAt: null, folder: null, ...ref };
      const served = await fetch(api.previewUrl(full)).then((r) => r.status);
      result.push({
        status: (await api.status(full)).state,
        open: await api.open(full),
        reveal: await api.reveal(full),
        served,
      });
    }
    // Without this run's key (as a website in an embed would ask), not even the granted one.
    const plain = `ws-file://linked/?ref=${encodeURIComponent(JSON.stringify({ ...refs[0], size: null, modifiedAt: null }))}`;
    const keyless = await fetch(plain).then((r) => r.status);
    return { result, keyless };
  }, refs);
  expect(direct.result[0]).toEqual({ status: 'found', open: true, reveal: true, served: 200 });
  for (const r of direct.result.slice(1)) {
    expect(r).toEqual({ status: 'notGranted', open: false, reveal: false, served: 404 });
  }
  expect(direct.keyless).toBe(404);
  expect((await seen(app)).opened).toEqual([
    join(work, 'bench.png'),
    `show:${join(work, 'bench.png')}`,
  ]);

  // Choose this file…: the dialog suggests its name, and once picked here it's found.
  await pick(app, [join(secret, 'face.png')]);
  // (The first one offered is the second card's.)
  await window.getByRole('button', { name: 'Choose this file…' }).first().click();
  await expect(cards.nth(1)).toHaveAttribute('data-state', 'found');
  const options = await app.evaluate(
    () => (globalThis as unknown as { dialogOptions: { defaultPath?: string } }).dialogOptions,
  );
  expect(options.defaultPath).toBe('face.png');
  await expect(window.locator('img.ws-linked-file-preview')).toHaveCount(2);
  // Granted is that file, where it really is: the symlink to it now leads somewhere granted,
  // its folder still isn't.
  await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
  await expect(cards.nth(2)).toHaveAttribute('data-state', 'found');
  await expect(cards.nth(4)).toHaveAttribute('data-state', 'notGranted');
  await quit(app);

  // Kept on this computer after a restart.
  const again = await launch();
  await again.window.getByTestId('sidebar-page-title').filter({ hasText: 'Shared notes' }).click();
  await expect(again.window.getByTestId('linked-file').nth(1)).toHaveAttribute(
    'data-state',
    'found',
  );
});
