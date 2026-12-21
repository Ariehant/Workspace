/**
 * The web clipper, end to end: Chromium with the extension loaded, a real server. Ada signs
 * in to the web app, makes a "Reading list" database (with a Source URL and a "To read"
 * checkbox), connects the clipper (its sign-in window, then Allow), and saves a selection and
 * then the whole article of a page into it. The rows have the page's address and its text,
 * without the page's navigation, sidebar or comments.
 *
 * Also the article heuristic on its own, on a few pages.
 *
 * README_SHOTS=<dir> also saves the popup as clipper-popup.png.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { clipPage } from '../../clipper/src/clip-page';
import { startServer, type TestServer } from './server';

const clipperDir = fileURLToPath(new URL('../../clipper', import.meta.url));
const shots = process.env.README_SHOTS ? resolve(process.env.README_SHOTS) : null;

const ARTICLE = `<!doctype html><html><head><title>How gears mesh · Robot Weekly</title>
<meta property="og:title" content="How gears mesh"></head><body>
<header class="masthead"><a href="/">Robot Weekly</a>
  <nav><a href="/news">News</a> <a href="/shop">Shop</a> <a href="/about">About us</a></nav></header>
<div class="layout">
  <aside class="sidebar"><h3>Trending</h3><p>Ten servo tricks you won't believe, number seven is a classic.</p></aside>
  <main><article class="post-content">
    <h1>How gears mesh</h1>
    <p>Two gears mesh at the pitch circle, where their teeth roll against each other without slipping, and the ratio of their teeth sets the speed.</p>
    <p>Spur gears are simple and cheap, but they are loud at speed; helical gears run quieter, because their teeth engage gradually, at the cost of an axial thrust.</p>
    <p>For a robot arm, backlash matters more than noise: <a href="/backlash">read our backlash guide</a>, then measure yours with a dial gauge.</p>
    <figure><img src="/img/gears.png" alt="Two spur gears"><figcaption>Spur gears, meshing.</figcaption></figure>
    <script>window.tracked = true</script>
    <div class="share-buttons"><button>Share</button> Share this on social media, it helps us a lot.</div>
  </article>
  <section class="comments" id="comments"><h2>Comments</h2>
    <p>First! Great article, but have you considered harmonic drives, which have no backlash?</p>
    <p>I disagree with the part about helical gears, they are not always quieter, in my experience.</p>
  </section></main>
</div>
<footer><p>© Robot Weekly. All rights reserved, terms of use, privacy policy, cookie settings.</p></footer>
</body></html>`;

let server: TestServer;
let pages: Server;
let pagesBase: string;
let extensionDir: string;
let buildDir: string;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  server = await startServer();
  buildDir = mkdtempSync(join(tmpdir(), 'workspace-clipper-'));
  const built = spawnSync('node', ['build.mjs'], {
    cwd: clipperDir,
    env: { ...process.env, CLIPPER_TEST: '1', CLIPPER_OUT: buildDir },
    encoding: 'utf8',
  });
  if (built.status !== 0) throw new Error(`Clipper build failed: ${built.stderr}`);
  extensionDir = realpathSync(join(buildDir, 'extension'));
  pages = createServer((request, response) => {
    if (request.url?.startsWith('/img/')) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(ARTICLE);
  });
  await new Promise<void>((done) => pages.listen(0, '127.0.0.1', done));
  pagesBase = `http://127.0.0.1:${(pages.address() as { port: number }).port}`;
});
test.afterAll(async () => {
  await server?.stop();
  await new Promise((done) => pages?.close(done));
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

/** Chromium's id for an unpacked extension: from its folder's path. */
const extensionId = (dir: string) =>
  [...createHash('sha256').update(dir).digest('hex').slice(0, 32)]
    .map((c) => String.fromCharCode('a'.charCodeAt(0) + parseInt(c, 16)))
    .join('');

const clipIn = (page: Page, mode: 'article' | 'selection') =>
  page.evaluate(`(${clipPage.toString()})(${JSON.stringify(mode)}, 500000)`) as Promise<{
    title: string;
    html: string;
    text: string;
    empty: boolean;
  }>;

test('the article heuristic keeps the text, not the page around it', async ({ page }) => {
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: ARTICLE }));
  await page.goto('https://news.example/2026/gears');
  const article = await clipIn(page, 'article');
  expect(article.title).toBe('How gears mesh');
  for (const kept of ['pitch circle', 'helical gears run quieter', 'Spur gears, meshing.']) {
    expect(article.html).toContain(kept);
  }
  // Absolute addresses for links and images.
  expect(article.html).toContain('href="https://news.example/backlash"');
  expect(article.html).toContain('src="https://news.example/img/gears.png"');
  for (const dropped of [
    'Trending',
    'About us',
    'harmonic drives',
    'All rights reserved',
    'tracked',
    'Share this',
  ]) {
    expect(article.html).not.toContain(dropped);
  }

  // A selection: just that, cleaned.
  expect((await clipIn(page, 'selection')).empty).toBe(true);
  await page.evaluate(() => {
    const p = document.querySelectorAll('article p')[1]!;
    getSelection()!.selectAllChildren(p);
  });
  const selection = await clipIn(page, 'selection');
  expect(selection.empty).toBe(false);
  expect(selection.text).toContain('Spur gears are simple');
  expect(selection.html).not.toContain('pitch circle');

  // A page of short blocks and no paragraphs (a list of links): its main part.
  await page.setContent(
    '<nav><a href="/a">Home</a></nav><main><h1>Parts</h1><ul><li><a href="/m">Motor</a></li><li>Gear</li></ul></main>',
  );
  const list = await clipIn(page, 'article');
  expect(list.html).toContain('Motor');
  expect(list.html).not.toContain('Home');

  // Big pages are cut at a block, below the limit.
  const big = Array.from(
    { length: 4000 },
    (_, i) => `<p>Paragraph ${i}, with words, and more words, to count.</p>`,
  );
  await page.setContent(`<article>${big.join('')}</article>`);
  const cut = (await page.evaluate(`(${clipPage.toString()})('article', 50000)`)) as {
    html: string;
  };
  expect(cut.html.length).toBeLessThanOrEqual(50_000);
  expect(cut.html.endsWith('</p>')).toBe(true);
});

test('saves a selection and an article into a database, from the extension', async () => {
  test.setTimeout(180_000);
  const profile = mkdtempSync(join(tmpdir(), 'workspace-clipper-profile-'));
  const context: BrowserContext = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: shots ? 2 : 1,
    ...(process.env.CHROMIUM_PATH && { executablePath: process.env.CHROMIUM_PATH }),
  });
  try {
    const id = extensionId(extensionDir);

    // Ada's workspace, with a Reading list.
    const ada = await context.newPage();
    ada.on('pageerror', (error) => console.error(`[ada] ${error.stack ?? error}`));
    await ada.goto(server.base);
    await ada.getByLabel('Name').fill('Ada');
    await ada.getByLabel('Email').fill('ada@lab.io');
    await ada.getByLabel('Password').fill('correct horse battery');
    await ada.getByRole('button', { name: 'Create account' }).click();
    await ada.getByPlaceholder('New workspace name').fill('Robotics lab');
    await ada.getByRole('button', { name: 'Create' }).click();
    await ada.getByRole('button', { name: 'Add a page to Robotics lab' }).click();
    await ada.getByLabel('Page title').fill('Reading list');
    await ada.getByTestId('get-started').getByRole('button', { name: 'Database' }).click();
    const table = ada.getByTestId('table-view');
    await expect(table).toBeVisible();
    for (const [type, name] of [
      ['URL', 'Source'],
      ['Checkbox', 'To read'],
    ] as const) {
      await table.getByRole('button', { name: 'Add a property' }).click();
      await ada.getByTestId('add-property-menu').getByRole('menuitem', { name: type }).click();
      const field = ada.getByTestId('property-menu').getByLabel('Property name');
      await field.fill(name);
      await field.press('Enter');
      await ada.keyboard.press('Escape');
    }

    // The page to clip, with a sentence selected.
    const article = await context.newPage();
    await article.goto(`${pagesBase}/2026/gears`);
    await article.evaluate(() => {
      getSelection()!.selectAllChildren(document.querySelectorAll('article p')[1]!);
    });

    // The popup (opened here as a page, for the page above).
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    const tabId = await popup.evaluate(async (url) => {
      // The extension page's own API (not typed here).
      type Tabs = { query(q: { url: string }): Promise<{ id?: number }[]> };
      const { tabs } = (globalThis as unknown as { chrome: { tabs: Tabs } }).chrome;
      return (await tabs.query({ url: `${url}/*` }))[0]?.id;
    }, pagesBase);
    expect(tabId).toBeTruthy();
    await popup.setViewportSize({ width: 340, height: 600 });
    await popup.goto(`chrome-extension://${id}/popup.html?tab=${tabId}`);

    // Sign in: the browser's sign-in window, where Ada (signed in already) allows it.
    await popup.getByLabel('Your Workspace server').fill(server.base);
    const signInWindow = context.waitForEvent('page');
    await popup.getByRole('button', { name: 'Sign in' }).click();
    const consent = await signInWindow;
    await expect(consent.getByText('save pages to Workspace')).toBeVisible();
    await consent.getByRole('button', { name: 'Allow' }).click();

    // Selection first (it's there, so it's the choice).
    await expect(popup.locator('header strong')).toHaveText('Robotics lab');
    await expect(popup.getByLabel('Database')).toHaveValue(/.+/);
    await expect(popup.getByLabel('Title')).toHaveValue('How gears mesh');
    await expect(popup.getByLabel('Selection')).toBeChecked();
    await expect(popup.getByLabel('To read')).toBeVisible();
    await popup.getByLabel('Title').fill('Spur vs helical');
    if (shots) await popup.locator('main').screenshot({ path: join(shots, 'clipper-popup.png') });
    await popup.getByRole('button', { name: 'Save to Workspace' }).click();
    await expect(popup.getByRole('status')).toContainText('Saved to Reading list.');

    // Then the whole article, marked to read.
    await popup.getByLabel('Article').check();
    await popup.getByLabel('Title').fill('How gears mesh');
    await popup.getByLabel('To read').check();
    await popup.getByRole('button', { name: 'Save to Workspace' }).click();
    await expect(popup.getByRole('status')).toContainText('Saved to Reading list.');

    // In Ada's database: both rows, with the address; the article's text in its page.
    const titles = table.getByTestId('row-title');
    await expect(titles).toHaveText(['Spur vs helical', 'How gears mesh']);
    await expect(table).toContainText(`${pagesBase}/2026/gears`);
    const row = table.getByTestId('table-row').filter({ hasText: 'How gears mesh' });
    await row.getByTestId('row-title').hover();
    await row.getByRole('button', { name: 'Open', exact: true }).click();
    const peek = ada.getByTestId('row-peek');
    await expect(peek).toContainText('pitch circle');
    await expect(peek).toContainText('helical gears run quieter');
    await expect(peek).not.toContainText('harmonic drives');
    await expect(peek).not.toContainText('Trending');
    await ada.keyboard.press('Escape');

    // Signed out, the popup asks for the server again.
    await popup.reload();
    await popup.getByRole('button', { name: 'Sign out' }).click();
    await expect(popup.getByLabel('Your Workspace server')).toHaveValue(server.base);
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
