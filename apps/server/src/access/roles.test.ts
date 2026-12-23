import type { AccessModel, Scope } from '@workspace/storage-remote';
import { describe, expect, it } from 'vitest';
import { atLeast, rolesFor } from './roles';

const scope = (id: string, extra: Partial<Scope> = {}): Scope => ({
  id,
  workspaceId: 'w',
  kind: 'teamspace',
  name: id,
  treeDoc: `tree:${id}`,
  parentId: null,
  inherit: true,
  ownerId: null,
  icon: null,
  description: '',
  visibility: 'open',
  joinRole: 'edit',
  encrypted: false,
  epoch: 1,
  needsRotation: false,
  ...extra,
});

const model: AccessModel = {
  defaultScopeId: 'general',
  scopes: [
    scope('general'),
    scope('eng'),
    scope('ada-private', { kind: 'private', ownerId: 'ada' }),
    scope('spec', { kind: 'shared', parentId: 'eng' }),
    scope('secret', { kind: 'shared', parentId: 'eng', inherit: false }),
    scope('from-private', { kind: 'shared', parentId: 'ada-private' }),
  ],
  entries: [
    { scopeId: 'general', principal: 'workspace', role: 'edit' },
    { scopeId: 'eng', principal: 'group:engineers', role: 'edit' },
    { scopeId: 'eng', principal: 'user:bob', role: 'view' },
    { scopeId: 'ada-private', principal: 'user:ada', role: 'full' },
    { scopeId: 'spec', principal: 'user:gus', role: 'comment' },
    { scopeId: 'secret', principal: 'user:cy', role: 'full' },
    { scopeId: 'from-private', principal: 'user:bob', role: 'view' },
    { scopeId: 'secret', principal: 'user:vi', role: 'full' },
  ],
  members: [
    { userId: 'ada', role: 'owner', access: 'edit' },
    { userId: 'bob', role: 'member', access: 'edit' },
    { userId: 'cy', role: 'member', access: 'edit' },
    { userId: 'gus', role: 'guest', access: 'edit' },
    // A Commenter and a Viewer, in the engineers group too, one with full access to a page.
    { userId: 'cam', role: 'member', access: 'comment' },
    { userId: 'vi', role: 'member', access: 'view' },
  ],
  groups: [
    { userId: 'bob', groupId: 'engineers' },
    { userId: 'cam', groupId: 'engineers' },
    { userId: 'vi', groupId: 'engineers' },
  ],
};

const roles = (userId: string) => Object.fromEntries(rolesFor(model, userId));

describe('rolesFor', () => {
  it('combines own, group, workspace, inherited and manager roles', () => {
    expect(roles('ada')).toEqual({
      general: 'full',
      eng: 'full',
      'ada-private': 'full',
      spec: 'full',
      'from-private': 'full',
    });
    // Bob: edit in eng through his group (higher than his own view), inherited by spec.
    expect(roles('bob')).toEqual({
      general: 'edit',
      eng: 'edit',
      spec: 'edit',
      'from-private': 'view',
    });
    expect(roles('cy')).toEqual({ general: 'edit', secret: 'full' });
  });

  it('guests only get what is shared with them; outsiders nothing', () => {
    expect(roles('gus')).toEqual({ spec: 'comment' });
    expect(roles('stranger')).toEqual({});
  });

  it('commenters and viewers get no more than their workspace role allows, anywhere', () => {
    expect(roles('cam')).toEqual({
      general: 'comment',
      eng: 'comment',
      spec: 'comment',
    });
    // Full access to a page, edit through a group or the workspace: still only view.
    expect(roles('vi')).toEqual({
      general: 'view',
      eng: 'view',
      spec: 'view',
      secret: 'view',
    });
  });

  it('ranks roles', () => {
    expect(atLeast('edit', 'comment')).toBe(true);
    expect(atLeast('comment', 'edit')).toBe(false);
    expect(atLeast(undefined, 'view')).toBe(false);
  });

  // Can't happen (a parent exists before its child), but must not hang.
  it('survives a parent cycle', () => {
    const looped: AccessModel = {
      ...model,
      scopes: [scope('a', { parentId: 'b' }), scope('b', { parentId: 'a' })],
      entries: [{ scopeId: 'a', principal: 'user:bob', role: 'view' }],
    };
    expect(Object.fromEntries(rolesFor(looped, 'bob')).a).toBe('view');
  });
});
