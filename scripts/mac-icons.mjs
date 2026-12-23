#!/usr/bin/env node
/**
 * The macOS icons of the desktop and calendar apps, from their SVGs: run after changing an
 * icon (`node scripts/mac-icons.mjs`) and commit what it writes.
 *
 * - `build/icon.icns`: the app icon, drawn on Apple's grid (the artwork in the middle 824 of
 *   1024 px), so it sits the same size as other apps in the Dock.
 * - `trayTemplate.png` and `trayTemplate@2x.png` (18 and 36 px): the menu bar icon, a template
 *   image (macOS uses only its alpha, and tints it for light and dark menu bars).
 *
 * SVGs are drawn by Playwright's Chromium; the .icns is written here (a header, then one PNG
 * per size).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const APPS = [
  {
    dir: 'apps/desktop',
    icon: 'build/icon.svg',
    // The part of the drawing that is the icon (all of it here).
    viewBox: '0 0 100 100',
    tray: 'build/trayTemplate.svg',
    trayOut: 'build/trayTemplate',
  },
  {
    dir: 'apps/calendar',
    icon: 'build/icon.svg',
    // Its rounded square, without the margin the SVG has round it.
    viewBox: '32 32 448 448',
    tray: 'resources/tray.svg',
    trayOut: 'resources/trayTemplate',
  },
];

/** The .icns entries macOS reads PNG data from, by pixel size. */
const ICNS_TYPES = [
  ['icp4', 16],
  ['icp5', 32],
  ['ic11', 32], // 16 at 2x
  ['ic12', 64], // 32 at 2x
  ['ic07', 128],
  ['ic13', 256], // 128 at 2x
  ['ic08', 256],
  ['ic14', 512], // 256 at 2x
  ['ic09', 512],
  ['ic10', 1024], // 512 at 2x
];

/** The SVG's own markup with a new viewBox and size (its artwork, cropped and scaled). */
function reframe(svg, viewBox, size) {
  // Only the root element's size and viewBox: its shapes keep theirs.
  return svg.replace(/<svg\b[^>]*>/, (tag) =>
    tag
      .replace(/\s(width|height|viewBox)="[^"]*"/g, '')
      .replace('<svg', `<svg width="${size}" height="${size}" viewBox="${viewBox}"`),
  );
}

async function render(page, svgMarkup, size) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<html><body style="margin:0;background:transparent">${svgMarkup}</body></html>`,
  );
  return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}

/** The app icon at `size`, its artwork in the middle 824/1024 (Apple's icon grid). */
function appIcon(svg, viewBox, size) {
  const inner = Math.round((size * 824) / 1024);
  const offset = Math.round((size - inner) / 2);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">` +
    `<g transform="translate(${offset} ${offset})">${reframe(svg, viewBox, inner)}</g></svg>`
  );
}

function icns(pngs) {
  const entries = ICNS_TYPES.map(([type, size]) => {
    const data = pngs.get(size);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(entries);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const app of APPS) {
    const svg = readFileSync(join(root, app.dir, app.icon), 'utf8');
    const pngs = new Map();
    for (const size of new Set(ICNS_TYPES.map(([, s]) => s))) {
      pngs.set(size, await render(page, appIcon(svg, app.viewBox, size), size));
    }
    writeFileSync(join(root, app.dir, 'build/icon.icns'), icns(pngs));

    const tray = readFileSync(join(root, app.dir, app.tray), 'utf8');
    const trayBox = /viewBox="([^"]*)"/.exec(tray)?.[1] ?? '0 0 64 64';
    for (const [suffix, size] of [
      ['', 18],
      ['@2x', 36],
    ]) {
      const png = await render(page, reframe(tray, trayBox, size), size);
      writeFileSync(join(root, app.dir, `${app.trayOut}${suffix}.png`), png);
    }
    console.log(`${app.dir}: build/icon.icns, ${app.trayOut}.png, ${app.trayOut}@2x.png`);
  }
} finally {
  await browser.close();
}
