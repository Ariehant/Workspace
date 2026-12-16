/**
 * The restore drill (infra/restore.sh), against a running stack: skipped unless DRILL_URL and
 * DRILL_PHASE are set. `seed` signs up, makes a workspace with a page and an attachment, and
 * writes what it made to DRILL_STATE; after a backup, the volumes wiped and a restore,
 * `verify` signs in again with the same password and finds all of it. The CI `server` job
 * runs it (scripts/restore-drill.sh).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { WORKSPACE_DOC_ID, createPage, getPageContent } from '@workspace/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { TestDevice } from './sync/test-client';

const base = process.env.DRILL_URL?.replace(/\/+$/, '');
const phase = process.env.DRILL_PHASE;
const statePath = process.env.DRILL_STATE ?? 'restore-drill.json';

interface DrillState {
  email: string;
  password: string;
  workspaceId: string;
  pageId: string;
  fileId: string;
}

const headers = { 'content-type': 'application/json', 'x-workspace-client': 'drill' };
const BYTES = Buffer.from('an attachment that must survive a restore');
const TEXT = 'Gripper calibration notes, kept through a restore.';

const until = async (done: () => boolean | Promise<boolean>, what: string, ms = 20_000) => {
  const start = Date.now();
  while (!(await done())) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

const syncUrl = (workspaceId: string) => `${base!.replace(/^http/, 'ws')}/api/sync/${workspaceId}`;

describe.skipIf(!base || !phase)('the restore drill', () => {
  it.runIf(phase === 'seed')(
    'seeds a workspace to back up',
    async () => {
      const email = `drill-${Date.now()}@lab.io`;
      const password = 'drill password';
      const signup = await fetch(`${base}/api/auth/signup`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email, name: 'Drill', password, client: 'desktop' }),
      });
      expect(signup.status).toBe(201);
      const { token } = (await signup.json()) as { token: string };
      const auth = { authorization: `Bearer ${token}` };
      const created = await fetch(`${base}/api/workspaces`, {
        method: 'POST',
        headers: { ...headers, ...auth },
        body: JSON.stringify({ name: 'Drill lab' }),
      });
      const { workspace } = (await created.json()) as { workspace: { id: string } };

      const device = new TestDevice({ url: syncUrl(workspace.id), token, deviceId: 'drill-a' });
      let pageId: string;
      try {
        device.client.start();
        await until(() => device.client.state.state === 'live', 'live');
        pageId = createPage(device.doc(WORKSPACE_DOC_ID), { title: 'Calibration' });
        const paragraph = new Y.XmlElement('paragraph');
        paragraph.insert(0, [new Y.XmlText(TEXT)]);
        getPageContent(device.doc(pageId)).insert(0, [paragraph]);
        // On the server once search finds it.
        await until(async () => {
          const res = await fetch(`${base}/api/workspaces/${workspace.id}/search?q=calibration`, {
            headers: auth,
          });
          const { results } = (await res.json()) as { results: { id: string }[] };
          return results.some((r) => r.id === pageId);
        }, 'the page is on the server');
      } finally {
        device.client.stop();
      }

      const fileId = `${createHash('sha256').update(BYTES).digest('hex')}.txt`;
      const put = await fetch(`${base}/api/workspaces/${workspace.id}/files/${fileId}`, {
        method: 'PUT',
        headers: {
          ...auth,
          'content-type': 'application/octet-stream',
          'x-file-name': 'drill.txt',
          'x-file-mime': 'text/plain',
        },
        body: BYTES,
      });
      expect(put.status).toBe(201);
      const state: DrillState = { email, password, workspaceId: workspace.id, pageId, fileId };
      writeFileSync(statePath, JSON.stringify(state));
    },
    60_000,
  );

  it.runIf(phase === 'wiped')('finds nothing on the wiped server', async () => {
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as DrillState;
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: state.email, password: state.password, client: 'desktop' }),
    });
    expect(login.ok).toBe(false);
  });

  it.runIf(phase === 'verify')(
    'has the account, the page and the attachment back',
    async () => {
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as DrillState;
      const login = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email: state.email, password: state.password, client: 'desktop' }),
      });
      expect(login.status).toBe(200);
      const { token } = (await login.json()) as { token: string };
      const auth = { authorization: `Bearer ${token}` };

      const file = await fetch(
        `${base}/api/workspaces/${state.workspaceId}/files/${state.fileId}`,
        {
          headers: auth,
        },
      );
      expect(file.status).toBe(200);
      expect(Buffer.from(await file.arrayBuffer()).equals(BYTES)).toBe(true);

      const device = new TestDevice({
        url: syncUrl(state.workspaceId),
        token,
        deviceId: 'drill-b',
      });
      try {
        device.client.start();
        await until(
          () => getPageContent(device.doc(state.pageId)).toString().includes('Gripper calibration'),
          'the page synced back',
        );
      } finally {
        device.client.stop();
      }
    },
    60_000,
  );
});
