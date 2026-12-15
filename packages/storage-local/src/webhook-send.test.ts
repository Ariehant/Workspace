import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  WebhookRefused,
  isPrivateAddress,
  needsApproval,
  parseWebhookUrl,
  resolveTarget,
  sendPinned,
  webhookKey,
  type Lookup,
} from './webhook-send';

describe('where a webhook may go', () => {
  it('knows the addresses on this computer and private networks', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254']) {
      expect(isPrivateAddress(a)).toBe(true);
    }
    for (const a of ['::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '100.64.0.1', 'nonsense']) {
      expect(isPrivateAddress(a)).toBe(true);
    }
    for (const a of ['93.184.216.34', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
      expect(isPrivateAddress(a)).toBe(false);
    }
  });

  it('takes http(s) addresses without credentials, kept the same however typed', () => {
    expect(() => parseWebhookUrl('ftp://x.example/')).toThrow(WebhookRefused);
    expect(() => parseWebhookUrl('https://me:pw@x.example/')).toThrow('No credentials');
    expect(() => parseWebhookUrl('not a url')).toThrow('Not a valid address');
    expect(webhookKey('HTTPS://Hooks.Example/in')).toBe('https://hooks.example/in');
    expect(webhookKey('javascript:alert(1)')).toBeNull();
  });

  it('asks for approval for plain http and private hosts, and refuses them unapproved', async () => {
    const lookup: Lookup = async (host) =>
      host === 'rebind.example'
        ? [
            { address: '93.184.216.34', family: 4 },
            { address: '127.0.0.1', family: 4 },
          ]
        : [{ address: '93.184.216.34', family: 4 }];
    expect(await needsApproval(new URL('http://hooks.example/'), lookup)).toBe(true);
    expect(await needsApproval(new URL('https://hooks.example/'), lookup)).toBe(false);
    expect(await needsApproval(new URL('https://rebind.example/'), lookup)).toBe(true);
    expect(await needsApproval(new URL('https://[::1]:8443/'), lookup)).toBe(true);
    // Any private address among a host's addresses is enough to refuse it.
    await expect(resolveTarget(new URL('https://rebind.example/'), false, lookup)).rejects.toThrow(
      WebhookRefused,
    );
    expect(await resolveTarget(new URL('https://rebind.example/'), true, lookup)).toEqual({
      address: '93.184.216.34',
      family: 4,
    });
  });
});

describe('sendPinned', () => {
  const got: { headers: IncomingMessage['headers']; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      got.push({ headers: req.headers, body });
      res.statusCode = req.url === '/moved' ? 302 : 204;
      if (req.url === '/moved') res.setHeader('location', 'http://127.0.0.1:1/elsewhere');
      res.end();
    });
  });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('connects to the address it was given, whatever the name resolves to', async () => {
    const status = await sendPinned({
      // A name that resolves nowhere: only the pinned address is used.
      url: new URL(`http://hooks.invalid:${port}/in`),
      address: { address: '127.0.0.1', family: 4 },
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
      timeoutMs: 5000,
    });
    expect(status).toBe(204);
    expect(got.at(-1)).toMatchObject({
      body: '{"a":1}',
      headers: { host: `hooks.invalid:${port}` },
    });
  });

  it("doesn't follow redirects", async () => {
    const before = got.length;
    const status = await sendPinned({
      url: new URL(`http://127.0.0.1:${port}/moved`),
      address: { address: '127.0.0.1', family: 4 },
      headers: {},
      body: '{}',
      timeoutMs: 5000,
    });
    expect(status).toBe(302);
    expect(got.length).toBe(before + 1);
  });
});
