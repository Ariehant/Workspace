import { PAGE_CONTENT_FIELD } from '@workspace/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { appendContent } from '../content';
import type { PageRef } from '../services';
import {
  appChip,
  dateCandidates,
  mentionItemLabel,
  mentionItems,
  mentionItemsWithApps,
} from './mention';

const now = new Date(2026, 9, 1, 10); // Thu 1 Oct 2026
const page = (id: string, title: string, inTrash = false): PageRef => ({
  id,
  title,
  icon: null,
  inTrash,
});
const services = {
  listPages: () => [
    page('a', 'Gear ratios'),
    page('b', 'Drivetrain'),
    page('c', 'Gearbox (old)', true),
  ],
};
const labels = (q: string) => mentionItems(q, services, now).map((i) => mentionItemLabel(i, now));

describe('mention suggestions', () => {
  it('offers today, a reminder and recent pages for a bare "@"', () => {
    expect(labels('')).toEqual(['Today', 'Remind me tomorrow', 'Gear ratios', 'Drivetrain']);
  });

  it('matches pages by title, skipping trashed ones', () => {
    expect(labels('gear')).toEqual(['Gear ratios']);
  });

  it('offers members by any word of their name, before pages', () => {
    const withPeople = {
      ...services,
      people: {
        list: () => [
          { id: 'u1', name: 'Ada Lovelace', avatar: null },
          { id: 'u2', name: 'Gerty Cori', avatar: null },
        ],
        get: () => null,
        subscribe: () => () => {},
      },
    };
    const items = (q: string) =>
      mentionItems(q, withPeople, now).map((i) => [i.kind, mentionItemLabel(i, now)]);
    expect(items('love')).toEqual([['person', 'Ada Lovelace']]);
    expect(items('g')).toEqual([
      ['person', 'Gerty Cori'],
      ['page', 'Gear ratios'],
    ]);
    expect(items('').filter(([kind]) => kind === 'person')).toHaveLength(2);
  });

  it('parses dates, including half-typed "in N …"', () => {
    expect(labels('tomorrow')).toEqual(['Tomorrow']);
    expect(dateCandidates('in', now)).toHaveLength(2);
    expect(dateCandidates('in 2 w', now).map((d) => d.getDate())).toEqual([15]);
    expect(labels('in 3 d')).toEqual(['Sunday']);
  });

  it('turns "remind …" into reminders', () => {
    expect(labels('remind')).toEqual(['Remind me today', 'Remind me tomorrow']);
    expect(labels('remind me fri')).toEqual(['Remind me tomorrow']);
    expect(labels('remind next mon')).toEqual(['Remind me on Monday']);
    expect(labels('remind xyz')).toEqual([]);
  });
});

describe('things from your apps under @', () => {
  const item = {
    id: 'opaque-1',
    pluginId: 'p1',
    app: 'GitHub',
    catalogKey: 'github',
    type: 'issue',
    title: 'Gripper slips',
    subtitle: 'Issue #12 · lab/arm · open',
    url: 'https://github.com/lab/arm/issues/12',
  };
  const withApps = (search: () => Promise<unknown>) =>
    ({
      ...services,
      integrations: { apps: () => [], search, preview: async () => null },
    }) as unknown as Parameters<typeof mentionItemsWithApps>[1];

  it('adds what the apps find after people, pages and dates, once 2 characters are typed', async () => {
    let asked = 0;
    const s = withApps(async () => {
      asked++;
      return {
        groups: [{ pluginId: 'p1', app: 'GitHub', catalogKey: 'github', items: [item] }],
        failed: [],
      };
    });
    expect((await mentionItemsWithApps('g', s, now)).some((i) => i.kind === 'app')).toBe(false);
    const found = await mentionItemsWithApps('gripper', s, now);
    expect(found.at(-1)).toEqual({ kind: 'app', item });
    expect(mentionItemLabel(found.at(-1)!, now)).toBe('Gripper slips');
    // The same query again: answered from what was found.
    await mentionItemsWithApps('gripper', s, now);
    expect(asked).toBe(1);
  });

  it('leaves the apps out when they fail', async () => {
    const s = withApps(async () => {
      throw new Error('offline');
    });
    const found = await mentionItemsWithApps('gear box', s, now);
    expect(found.every((i) => i.kind !== 'app')).toBe(true);
  });

  it('makes a chip with only what the app said it is', () => {
    expect(appChip(item)).toEqual({
      type: 'mention',
      attrs: {
        kind: 'app',
        url: item.url,
        title: 'Gripper slips',
        app: 'GitHub',
        catalogKey: 'github',
        itemType: 'issue',
        itemId: 'opaque-1',
        subtitle: 'Issue #12 · lab/arm · open',
        path: null,
        parent: null,
      },
    });
  });

  const branch = {
    ...item,
    id: 'opaque-branch',
    type: 'branch',
    title: 'main',
    subtitle: 'Branch · aaaaaaa',
    url: 'https://github.com/lab/arm/tree/main',
    path: ['GitHub', 'arm', 'Branches', 'main'],
    parent: 'arm',
    drillable: true,
    taggable: true,
  };

  it('a drilled-to chip keeps where it is, and it stays in the page', () => {
    const chip = appChip(branch);
    expect(chip.attrs).toMatchObject({
      title: 'main',
      path: 'GitHub › arm › Branches › main',
      parent: 'arm',
    });
    const doc = new Y.Doc();
    appendContent(doc, [{ type: 'paragraph', content: [chip] }]);
    const kept = new Y.Doc();
    Y.applyUpdate(kept, Y.encodeStateAsUpdate(doc));
    const xml = kept.getXmlFragment(PAGE_CONTENT_FIELD).toString();
    expect(xml).toContain('path="GitHub › arm › Branches › main"');
    expect(xml).toContain('parent="arm"');
  });

  it('offers to browse a connected app by its name (`@git` → GitHub ›), where apps can be browsed', async () => {
    const github = {
      key: 'github',
      label: 'GitHub',
      catalogKey: 'github',
      filter: { app: 'github' },
    };
    const drive = {
      key: 'google-drive',
      label: 'Google Drive',
      catalogKey: 'google-drive',
      filter: { app: 'google-drive' },
    };
    const base = {
      ...services,
      integrations: {
        apps: () => [github, drive],
        search: async () => ({ groups: [], failed: [] }),
        preview: async () => null,
      },
    };
    const browsable = {
      ...base,
      integrations: { ...base.integrations, browse: async () => ({ groups: [], failed: [] }) },
    } as unknown as Parameters<typeof mentionItemsWithApps>[1];
    const found = await mentionItemsWithApps('git', browsable, now);
    expect(found.filter((i) => i.kind === 'browse')).toEqual([{ kind: 'browse', filter: github }]);
    expect(mentionItemLabel({ kind: 'browse', filter: github }, now)).toBe('GitHub');
    // No browsing (an older server): no such entries.
    const older = base as unknown as Parameters<typeof mentionItemsWithApps>[1];
    expect((await mentionItemsWithApps('git', older, now)).some((i) => i.kind === 'browse')).toBe(
      false,
    );
  });
});
