import { createPage, getPageContent, type DocClient, type PageTree } from '@workspace/core';
import * as Y from 'yjs';
import { keyLabel } from './keys';

type Node = [type: string, text: string, attrs?: Record<string, unknown>];

const WELCOME: Node[] = [
  [
    'paragraph',
    'Welcome! This is your workspace. Everything is stored on this computer and works offline.',
  ],
  ['heading', 'The basics', { level: 2 }],
  ['bullet', 'Create pages with “New page” in the sidebar, or press Ctrl+N.'],
  ['bullet', 'Nest pages by clicking + next to a page in the sidebar.'],
  [
    'bullet',
    'Type / for a menu of blocks, or use shortcuts: # heading, - list, > quote, ``` code.',
  ],
  ['bullet', 'Hover a block and drag ⋮⋮ to move it, or click it for more actions.'],
  ['bullet', 'Select text and press Ctrl+B or Ctrl+I to format it.'],
  ['heading', 'Try next', { level: 2 }],
  ['bullet', 'Press Ctrl+K to find any page, or to jump to one by name.'],
  ['bullet', 'Type /database for a table, board, calendar or timeline of pages.'],
  ['bullet', 'Type @ to link a page or a person, or @remind to set a reminder.'],
  [
    'bullet',
    'Bring your notes in from Notion, Word, Evernote or Markdown with Import in the sidebar.',
  ],
  [
    'bullet',
    'Settings → Sync connects this computer to your own Workspace server: your other devices, the web app and other people.',
  ],
];

function element(
  type: string,
  attrs: Record<string, unknown> = {},
  children: Y.XmlElement[] | string = [],
) {
  const el = new Y.XmlElement(type);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value as string);
  el.insert(0, typeof children === 'string' ? [new Y.XmlText(children)] : children);
  return el;
}

/** Create the "Getting started" page shown on first launch. */
export async function createWelcomePage(client: DocClient, workspace: PageTree): Promise<string> {
  const id = createPage(workspace, { title: 'Getting started', icon: '👋' });
  const handle = client.acquire(id);
  try {
    await handle.ready;
    // The shortcuts as this computer writes them (⌘N on a Mac).
    const blocks = WELCOME.map(([type, raw, attrs]) => ({ type, text: keyLabel(raw), attrs })).map(
      ({ type, text, attrs }) =>
        type === 'bullet'
          ? element('bulletList', {}, [element('listItem', {}, [element('paragraph', {}, text)])])
          : element(type, attrs, text),
    );
    getPageContent(handle.doc).insert(0, blocks);
  } finally {
    handle.release();
  }
  return id;
}
