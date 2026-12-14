import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { AuthorizationCode } from './agents';
import { PgStore } from './store';
import { createTestDatabase } from './testing';

let store: PgStore;
beforeAll(async () => {
  store = new PgStore(await createTestDatabase(inject('pgUrl')));
  await store.migrate();
});
afterAll(() => store.close());

const TTL = { accessMs: 3_600_000, refreshMs: 60 * 86_400_000 };

async function setup() {
  const ada = (await store.accounts.createUser({
    email: `ada${Math.random()}@lab.io`,
    name: 'Ada',
    passwordHash: null,
  }))!;
  const ws = await store.createWorkspace('Lab', ada.id);
  const clientId = await store.agents.registerClient({
    name: 'Claude',
    uri: 'https://claude.ai',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  });
  const code: AuthorizationCode = {
    userId: ada.id,
    workspaceId: ws.id,
    clientId,
    scope: 'write',
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    challenge: 'c'.repeat(43),
    resource: 'https://notes.example.com/mcp',
  };
  return { ada, ws, clientId, code };
}

describe('Agents', () => {
  it('registers clients, and keeps metadata documents as last read', async () => {
    const { clientId } = await setup();
    expect(await store.agents.client(clientId)).toMatchObject({
      kind: 'registered',
      name: 'Claude',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      fetchedAt: null,
    });
    const url = 'https://app.example.com/oauth/client.json';
    await store.agents.putMetadataClient({
      id: url,
      name: 'One',
      uri: null,
      redirectUris: ['https://a'],
    });
    await store.agents.putMetadataClient({
      id: url,
      name: 'Two',
      uri: null,
      redirectUris: ['https://b'],
    });
    expect(await store.agents.client(url)).toMatchObject({
      kind: 'metadata',
      name: 'Two',
      redirectUris: ['https://b'],
      fetchedAt: expect.any(Number),
    });
  });

  it('takes a code once, then hands out tokens that find their connection', async () => {
    const { code, ada, ws } = await setup();
    const value = await store.agents.putCode(code, 60_000);
    expect(await store.agents.takeCode(value)).toEqual(code);
    expect(await store.agents.takeCode(value)).toBeNull();
    // Expired codes are refused.
    const old = await store.agents.putCode(code, -1);
    expect(await store.agents.takeCode(old)).toBeNull();

    const { connectionId, tokens } = await store.agents.connect(code, 'Claude', TTL);
    expect(tokens.expiresIn).toBe(3600);
    const found = await store.agents.byAccessToken(tokens.accessToken);
    expect(found).toMatchObject({
      id: connectionId,
      userId: ada.id,
      workspaceId: ws.id,
      workspaceName: 'Lab',
      scope: 'write',
      clientName: 'Claude',
    });
    expect(found!.lastUsedAt).toEqual(expect.any(Number));
    // A refresh token isn't an access token.
    expect(await store.agents.byAccessToken(tokens.refreshToken)).toBeNull();
    expect((await store.agents.connections(ada.id)).map((c) => c.id)).toEqual([connectionId]);
  });

  it('rotates refresh tokens, and revokes the connection when one is used twice', async () => {
    const { code } = await setup();
    const first = await store.agents.connect(code, 'Claude', TTL);
    const next = await store.agents.refresh(first.tokens.refreshToken, TTL);
    expect(next).not.toBeNull();
    expect(next).not.toBe('reused');
    const { tokens } = next as Exclude<typeof next, 'reused' | null>;
    expect(await store.agents.byAccessToken(tokens.accessToken)).not.toBeNull();
    // The old refresh token again: copied. Everything stops.
    expect(await store.agents.refresh(first.tokens.refreshToken, TTL)).toBe('reused');
    expect(await store.agents.byAccessToken(tokens.accessToken)).toBeNull();
    expect(await store.agents.refresh(tokens.refreshToken, TTL)).toBeNull();
  });

  it('allowing the same app again replaces its connection; people revoke their own', async () => {
    const { code, ada } = await setup();
    const one = await store.agents.connect(code, 'Claude', TTL);
    const two = await store.agents.connect({ ...code, scope: 'read' }, 'Claude', TTL);
    expect(await store.agents.byAccessToken(one.tokens.accessToken)).toBeNull();
    expect((await store.agents.connections(ada.id)).map((c) => [c.id, c.scope])).toEqual([
      [two.connectionId, 'read'],
    ]);
    const other = (await store.accounts.createUser({
      email: `eve${Math.random()}@lab.io`,
      name: 'Eve',
      passwordHash: null,
    }))!;
    expect(await store.agents.revokeConnection(two.connectionId, other.id)).toBe(false);
    expect(await store.agents.revokeConnection(two.connectionId, ada.id)).toBe(true);
    expect(await store.agents.byAccessToken(two.tokens.accessToken)).toBeNull();
    // Revoking a refresh token ends the connection too.
    const three = await store.agents.connect(code, 'Claude', TTL);
    await store.agents.revokeToken(three.tokens.refreshToken);
    expect(await store.agents.connections(ada.id)).toEqual([]);
    await store.agents.revokeToken('nonsense');
  });

  it('keeps a switch per workspace, on by default', async () => {
    const { ws } = await setup();
    expect(await store.agents.allowed(ws.id)).toBe(true);
    await store.agents.setAllowed(ws.id, false);
    expect(await store.agents.allowed(ws.id)).toBe(false);
  });
});
