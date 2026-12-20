import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: true },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle() {}, on() {} },
}));
const { isTeamRequest } = await import('./ipc');

const A = '0e1f2a3b-0000-4000-8000-0000000000b1';
const ok = (method: string, path: string, body?: unknown) => isTeamRequest({ method, path, body });

describe('team routes: mail', () => {
  it('lets the renderer read and answer its own mail', () => {
    expect(ok('GET', 'mail/accounts')).toBe(true);
    expect(ok('DELETE', `mail/accounts/${A}`)).toBe(true);
    expect(ok('GET', 'mail/threads?account=all')).toBe(true);
    expect(ok('GET', `mail/threads?account=${A}&q=budget`)).toBe(true);
    // Outlook's next link as a cursor, and its long conversation ids.
    const next = encodeURIComponent(
      `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=50&${'x'.repeat(400)}`,
    );
    expect(ok('GET', `mail/threads?account=${A}&cursor=${next}`)).toBe(true);
    const conversation = encodeURIComponent(`AAQkAGI2${'A'.repeat(140)}+/=`);
    expect(ok('GET', `mail/accounts/${A}/threads/${conversation}`)).toBe(true);
    for (const action of ['reply', 'archive', 'read']) {
      expect(ok('POST', `mail/accounts/${A}/threads/18c2f/${action}`, {})).toBe(true);
    }
    expect(ok('POST', `mail/accounts/${A}/send`, { to: 'a@b.co', subject: '', text: 'hi' })).toBe(
      true,
    );
  });

  it('refuses anything else', () => {
    expect(ok('POST', 'mail/accounts')).toBe(false);
    expect(ok('GET', 'mail/threads?account=../../admin')).toBe(false);
    expect(ok('GET', `mail/accounts/${A}/threads/a/../../x`)).toBe(false);
    expect(ok('DELETE', `mail/accounts/${A}/threads/18c2f`)).toBe(false);
    expect(ok('GET', `members/${'x'.repeat(9000)}`)).toBe(false);
  });
});
