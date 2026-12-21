/**
 * The clipper's popup: sign in once, then pick a database, a title and a few properties, and
 * save the selection, the whole article, or just the link. Plain DOM, no framework.
 */
import {
  SignedOut,
  databaseDetails,
  listDatabases,
  saveClip,
  valueOf,
  type DatabaseInfo,
  type PropertyInfo,
} from './api';
import { currentSession, serverOrigin, signIn, signOut, type Session } from './auth';
import { clipPage, type PageClip } from './clip-page';

/** What one clip may send (the server takes no more). */
const MAX_BYTES = 500_000;

const app = document.getElementById('app')!;

type Attrs = Record<string, string | boolean | ((event: Event) => void)>;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: (Node | string | null | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (typeof value === 'boolean') {
      if (value) el.setAttribute(key, '');
    } else el.setAttribute(key, value);
  }
  for (const child of children) if (child) el.append(child);
  return el;
}

const show = (...nodes: Node[]) => app.replaceChildren(...nodes);

async function remembered(key: string): Promise<string> {
  const value = (await chrome.storage.local.get(key))[key];
  return typeof value === 'string' ? value : '';
}

/** The tab to clip: the active one (a test may name one with `?tab=`). */
async function targetTab(): Promise<chrome.tabs.Tab | null> {
  const named = Number(new URLSearchParams(location.search).get('tab'));
  if (named) return chrome.tabs.get(named);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ?? null;
}

async function readPage(tab: chrome.tabs.Tab, mode: 'article' | 'selection') {
  if (tab.id === undefined) return null;
  try {
    const [first] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: clipPage,
      args: [mode, MAX_BYTES],
    });
    return (first?.result as PageClip | undefined) ?? null;
  } catch {
    // Browser pages, the web store, PDFs: they can't be read; the link can still be saved.
    return null;
  }
}

async function signInView(message = '') {
  const server = h('input', {
    id: 'server',
    type: 'text',
    placeholder: 'https://workspace.example.com',
    autocomplete: 'url',
    required: true,
    'aria-label': 'Your Workspace server',
  });
  server.value = await remembered('lastServer');
  const status = h('p', { class: 'status', role: 'status' }, message);
  const button = h('button', { type: 'submit', class: 'primary' }, 'Sign in');
  const form = h(
    'form',
    {
      onsubmit: async (event: Event) => {
        event.preventDefault();
        try {
          const origin = serverOrigin(server.value);
          await chrome.storage.local.set({ lastServer: origin });
          button.disabled = true;
          status.textContent = 'Sign in, and allow the clipper, in the window that opened…';
          const session = await signIn(origin);
          await clipView(session);
        } catch (error) {
          button.disabled = false;
          status.textContent = error instanceof Error ? error.message : String(error);
        }
      },
    },
    h('h1', {}, 'Save to Workspace'),
    h('p', { class: 'hint' }, 'Clip articles and selections into your Workspace databases.'),
    h('label', { for: 'server' }, 'Your Workspace server'),
    server,
    button,
    status,
  );
  show(form);
  server.focus();
}

/** A form control for a property, and how to read its value. */
function field(
  property: PropertyInfo,
  people: { id: string; name: string }[],
  me: string,
): { node: HTMLElement; read: () => string | string[] | boolean } | null {
  const id = `p-${property.id}`;
  const label = h('label', { for: id }, property.name);
  const wrap = (control: HTMLElement) => h('div', { class: 'field' }, label, control);
  switch (property.type) {
    case 'select':
    case 'status': {
      const select = h('select', { id }, h('option', { value: '' }, '—'));
      for (const o of property.options ?? []) select.append(h('option', { value: o.id }, o.name));
      return { node: wrap(select), read: () => select.value };
    }
    case 'multiSelect': {
      const boxes = (property.options ?? []).map((o) => ({
        o,
        input: h('input', { type: 'checkbox', value: o.id, id: `${id}-${o.id}` }),
      }));
      const group = h(
        'div',
        { class: 'chips', id, role: 'group', 'aria-label': property.name },
        ...boxes.map(({ o, input }) =>
          h('label', { class: 'chip', for: `${id}-${o.id}` }, input, o.name),
        ),
      );
      if (boxes.length === 0) return null;
      return {
        node: h('div', { class: 'field' }, h('span', { class: 'label' }, property.name), group),
        read: () => boxes.filter((b) => b.input.checked).map((b) => b.o.id),
      };
    }
    case 'person': {
      const select = h('select', { id }, h('option', { value: '' }, '—'));
      for (const p of people) {
        select.append(h('option', { value: p.id }, p.id === me ? `${p.name} (me)` : p.name));
      }
      return { node: wrap(select), read: () => select.value };
    }
    case 'date': {
      const input = h('input', { id, type: 'date' });
      return { node: wrap(input), read: () => input.value };
    }
    case 'checkbox': {
      const input = h('input', { id, type: 'checkbox' });
      return {
        node: h('div', { class: 'field check' }, input, label),
        read: () => input.checked,
      };
    }
    case 'number': {
      const input = h('input', { id, type: 'number', step: 'any' });
      return { node: wrap(input), read: () => input.value };
    }
    case 'text': {
      const input = h('input', { id, type: 'text' });
      return { node: wrap(input), read: () => input.value };
    }
    default:
      // URL properties: the first one gets the page's address.
      return null;
  }
}

async function clipView(session: Session) {
  show(h('p', { class: 'status' }, 'Loading…'));
  let list: Awaited<ReturnType<typeof listDatabases>>;
  try {
    list = await listDatabases(session);
  } catch (error) {
    if (error instanceof SignedOut) return signInView(error.message);
    show(h('p', { class: 'status' }, error instanceof Error ? error.message : String(error)));
    return;
  }
  const tab = await targetTab();
  const selection = tab ? await readPage(tab, 'selection') : null;

  const header = h(
    'header',
    {},
    h('strong', {}, list.workspace.name),
    h(
      'button',
      {
        type: 'button',
        class: 'link',
        onclick: async () => {
          await signOut();
          await signInView();
        },
      },
      'Sign out',
    ),
  );
  if (list.databases.length === 0) {
    show(
      header,
      h(
        'p',
        { class: 'status' },
        'There’s no database here you can add to. Ask for “Can create pages” on one, or make one.',
      ),
    );
    return;
  }

  const database = h('select', { id: 'database' });
  for (const d of list.databases as DatabaseInfo[]) {
    database.append(h('option', { value: d.id }, `${d.icon ? `${d.icon} ` : ''}${d.title}`));
  }
  const last = await remembered('lastDatabase');
  if (list.databases.some((d) => d.id === last)) database.value = last;

  const title = h('input', { id: 'title', type: 'text' });
  title.value = selection?.title || tab?.title || '';

  const canRead = selection !== null;
  const hasSelection = canRead && !selection.empty;
  const modes = [
    ['selection', 'Selection', hasSelection],
    ['article', 'Article', canRead],
    ['link', 'Link only', true],
  ] as const;
  const initial = hasSelection ? 'selection' : canRead ? 'article' : 'link';
  const radios = modes.map(([value, text, enabled]) => {
    const input = h('input', {
      type: 'radio',
      name: 'mode',
      value,
      id: `mode-${value}`,
      disabled: !enabled,
      checked: value === initial,
    });
    return { value, node: h('label', { class: 'mode', for: `mode-${value}` }, input, text), input };
  });

  const fields = h('div', { class: 'fields' });
  let readers: { property: PropertyInfo; read: () => string | string[] | boolean }[] = [];
  const loadFields = async () => {
    fields.replaceChildren(h('p', { class: 'hint' }, 'Loading properties…'));
    try {
      const details = await databaseDetails(session, database.value);
      readers = [];
      const nodes: HTMLElement[] = [];
      for (const property of details.properties) {
        const made = field(property, details.people, details.me);
        if (!made) continue;
        nodes.push(made.node);
        readers.push({ property, read: made.read });
      }
      fields.replaceChildren(...nodes);
    } catch (error) {
      if (error instanceof SignedOut) return signInView(error.message);
      fields.replaceChildren(
        h('p', { class: 'hint' }, error instanceof Error ? error.message : String(error)),
      );
    }
  };
  database.addEventListener('change', () => {
    void chrome.storage.local.set({ lastDatabase: database.value });
    void loadFields();
  });

  const status = h('p', { class: 'status', role: 'status' });
  const save = h('button', { type: 'submit', class: 'primary' }, 'Save to Workspace');
  const form = h(
    'form',
    {
      onsubmit: async (event: Event) => {
        event.preventDefault();
        save.disabled = true;
        status.textContent = 'Saving…';
        try {
          const mode = radios.find((r) => r.input.checked)?.value ?? 'link';
          const page =
            mode === 'selection'
              ? selection
              : mode === 'article' && tab
                ? await readPage(tab, 'article')
                : null;
          const values: Record<string, unknown> = {};
          for (const { property, read } of readers) {
            const value = valueOf(property, read());
            if (value !== undefined) values[property.id] = value;
          }
          const url = page?.url || tab?.url || '';
          const saved = await saveClip(session, {
            databaseId: database.value,
            title: title.value.trim(),
            url: /^https?:/i.test(url) ? url : '',
            ...(page?.html ? { html: page.html } : page?.text ? { text: page.text } : {}),
            values,
          });
          await chrome.storage.local.set({ lastDatabase: database.value });
          const name = database.selectedOptions[0]?.textContent ?? 'the database';
          status.replaceChildren(
            `Saved to ${name}. `,
            h(
              'a',
              {
                href: saved.url,
                id: 'open-saved',
                onclick: (e: Event) => {
                  e.preventDefault();
                  void chrome.tabs.create({ url: saved.url });
                },
              },
              'Open in Workspace',
            ),
          );
        } catch (error) {
          if (error instanceof SignedOut) return signInView(error.message);
          status.textContent = error instanceof Error ? error.message : String(error);
        } finally {
          save.disabled = false;
        }
      },
    },
    header,
    h('label', { for: 'database' }, 'Database'),
    database,
    h('label', { for: 'title' }, 'Title'),
    title,
    h(
      'div',
      { class: 'modes', role: 'radiogroup', 'aria-label': 'What to save' },
      ...radios.map((r) => r.node),
    ),
    !canRead && h('p', { class: 'hint' }, 'This page can’t be read; its link can be saved.'),
    fields,
    save,
    status,
  );
  show(form);
  await loadFields();
}

void (async () => {
  const session = await currentSession();
  if (session) await clipView(session);
  else await signInView();
})();
