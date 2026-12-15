import { describe, expect, it } from 'vitest';
import {
  fetchMetadataDocument,
  isMetadataClientId,
  isPublicAddress,
  redirectAllowed,
  validRedirectUri,
} from './clients';

describe('OAuth clients', () => {
  it('fetch metadata only from public addresses', async () => {
    for (const a of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:8.8.8.8',
      '0.0.0.0',
      '100.64.0.1',
    ]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
    for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
      expect(isPublicAddress(a), a).toBe(true);
    }
    expect(isPublicAddress('not an address')).toBe(false);
    // Never by address, never over http.
    await expect(fetchMetadataDocument('https://127.0.0.1/client.json')).rejects.toThrow(
      /names a host/,
    );
    await expect(fetchMetadataDocument('http://example.com/client.json')).rejects.toThrow(/https/);
    await expect(fetchMetadataDocument('https://localhost/client.json')).rejects.toThrow(
      /public address/,
    );
  });

  it('know a metadata client id when they see one', () => {
    expect(isMetadataClientId('https://app.example/oauth/client.json')).toBe(true);
    expect(isMetadataClientId('https://app.example/')).toBe(false);
    expect(isMetadataClientId('http://app.example/client.json')).toBe(false);
    expect(isMetadataClientId('wsc_abc')).toBe(false);
  });

  it('take https redirects, and http only to this computer, on any port', () => {
    expect(validRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect')).toBe(true);
    expect(validRedirectUri('http://127.0.0.1:33418/oauth/callback')).toBe(true);
    expect(validRedirectUri('http://localhost/cb')).toBe(true);
    expect(validRedirectUri('http://example.com/cb')).toBe(false);
    expect(validRedirectUri('https://a.example/cb#frag')).toBe(false);
    expect(validRedirectUri('javascript:alert(1)')).toBe(false);
    const registered = ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1/callback'];
    expect(redirectAllowed('https://claude.ai/api/mcp/auth_callback', registered)).toBe(true);
    expect(redirectAllowed('https://claude.ai/api/mcp/other', registered)).toBe(false);
    expect(redirectAllowed('http://127.0.0.1:51234/callback', registered)).toBe(true);
    expect(redirectAllowed('http://127.0.0.1:51234/elsewhere', registered)).toBe(false);
    expect(redirectAllowed('http://localhost:51234/callback', registered)).toBe(false);
  });
});
