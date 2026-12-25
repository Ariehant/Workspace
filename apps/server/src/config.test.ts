import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config';

describe('config', () => {
  it('has defaults for everything but the database', () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://db/workspace' });
    expect(config).toMatchObject({
      host: '127.0.0.1',
      port: 3000,
      publicUrl: 'http://localhost:3000',
      files: { driver: 'fs', dir: './data/files' },
      signup: 'invite',
      maxFileBytes: 512 * 1024 * 1024,
    });
  });

  it('plugins: public https only by default; a SECRETS_KEY long enough to seal with', () => {
    expect(loadConfig({ DATABASE_URL: 'postgres://db/w' }).plugins).toEqual({
      allowPrivate: false,
      allowHttp: false,
      secretsKey: null,
    });
    const key = 'k'.repeat(44);
    expect(
      loadConfig({
        DATABASE_URL: 'postgres://db/w',
        PLUGIN_ALLOW_PRIVATE: 'true',
        PLUGIN_ALLOW_HTTP: 'true',
        SECRETS_KEY: key,
      }).plugins,
    ).toEqual({ allowPrivate: true, allowHttp: true, secretsKey: key });
    expect(() => loadConfig({ DATABASE_URL: 'postgres://db/w', SECRETS_KEY: 'short' })).toThrow(
      /SECRETS_KEY/,
    );
  });

  it('reads S3 settings', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgres://db/w',
      FILES_DRIVER: 's3',
      S3_ENDPOINT: 'http://minio:9000',
      S3_BUCKET: 'files',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
      PUBLIC_URL: 'https://notes.example.com/',
    });
    expect(config.files).toEqual({
      driver: 's3',
      endpoint: 'http://minio:9000',
      region: 'us-east-1',
      bucket: 'files',
      accessKeyId: 'k',
      secretAccessKey: 's',
      forcePathStyle: true,
    });
    expect(config.publicUrl).toBe('https://notes.example.com');
  });

  it('reports every problem at once', () => {
    expect(() =>
      loadConfig({ PORT: 'eighty', FILES_DRIVER: 's3', SIGNUP: 'maybe', PUBLIC_URL: 'ftp://x' }),
    ).toThrow(ConfigError);
    try {
      loadConfig({ PORT: 'eighty', FILES_DRIVER: 's3', SIGNUP: 'maybe', PUBLIC_URL: 'ftp://x' });
    } catch (error) {
      const message = (error as Error).message;
      for (const name of ['PORT', 'PUBLIC_URL', 'S3_BUCKET', 'SIGNUP', 'DATABASE_URL']) {
        expect(message).toContain(name);
      }
    }
  });

  it('trusts only the reverse proxies it is told about', () => {
    const trust = (TRUST_PROXY?: string) =>
      loadConfig({ DATABASE_URL: 'postgres://db/w', TRUST_PROXY }).trustProxy;
    expect(trust()).toEqual(['loopback']);
    expect(trust('false')).toBe(false);
    expect(trust('none')).toBe(false);
    expect(trust('2')).toBe(2);
    expect(trust('uniquelocal, 203.0.113.7, 2001:db8::/32')).toEqual([
      'uniquelocal',
      '203.0.113.7',
      '2001:db8::/32',
    ]);
    for (const bad of ['true', '*', '0', '11', 'proxy.lab.io', '10.0.0.0/33', '::1/129', '1.2.3']) {
      expect(() => trust(bad), bad).toThrow(/TRUST_PROXY/);
    }
  });

  it('reads OIDC providers', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgres://db/w',
      OIDC_PROVIDERS: 'gitlab, my-idp',
      OIDC_GITLAB_ISSUER: 'https://gitlab.com',
      OIDC_GITLAB_CLIENT_ID: 'id',
      OIDC_GITLAB_CLIENT_SECRET: 'secret',
      OIDC_MY_IDP_ISSUER: 'https://idp.lab.io/realms/lab',
      OIDC_MY_IDP_CLIENT_ID: 'ws',
      OIDC_MY_IDP_CLIENT_SECRET: 's2',
      OIDC_MY_IDP_NAME: 'Lab SSO',
    });
    expect(config.oidc).toEqual([
      {
        id: 'gitlab',
        name: 'Gitlab',
        issuer: 'https://gitlab.com',
        clientId: 'id',
        clientSecret: 'secret',
      },
      {
        id: 'my-idp',
        name: 'Lab SSO',
        issuer: 'https://idp.lab.io/realms/lab',
        clientId: 'ws',
        clientSecret: 's2',
      },
    ]);
    expect(config.oidcAllowInsecure).toBe(false);
    expect(config.smtp).toBeNull();
    expect(() =>
      loadConfig({ DATABASE_URL: 'x', OIDC_PROVIDERS: 'gitlab', OIDC_GITLAB_ISSUER: 'nope' }),
    ).toThrow(/OIDC_GITLAB_ISSUER must be a URL[\s\S]*OIDC_GITLAB_CLIENT_ID is required/);
  });

  it('reads the region for published pages and forms', () => {
    expect(loadConfig({ DATABASE_URL: 'x' }).formatsRegion).toBeNull();
    expect(loadConfig({ DATABASE_URL: 'x', FORMATS_REGION: 'gb' }).formatsRegion).toBe('GB');
    expect(() => loadConfig({ DATABASE_URL: 'x', FORMATS_REGION: 'Britain' })).toThrow(
      /FORMATS_REGION/,
    );
  });

  it('reads the SSH gateway and its VPS relay, all of the relay or none', () => {
    const body = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB'.repeat(4);
    const relay = {
      SSH_RELAY_HOST: 'vps.example.net',
      SSH_RELAY_USER: 'relay',
      SSH_RELAY_FINGERPRINT: `SHA256:${'A'.repeat(42)}Q`,
      SSH_RELAY_REMOTE_PORT: '41234',
      SSH_RELAY_KEY: body,
      SSH_RELAY_JOIN_KEY: body,
    };
    const config = loadConfig({ DATABASE_URL: 'postgres://db/w', SSH_PORT: '2222', ...relay });
    expect(config.ssh).toMatchObject({
      port: 2222,
      publicHost: null,
      relay: {
        host: 'vps.example.net',
        port: 22,
        user: 'relay',
        remotePort: 41234,
        key: expect.stringMatching(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/),
      },
    });
    expect(loadConfig({ DATABASE_URL: 'postgres://db/w' }).ssh).toBeNull();
    const problems = (env: Record<string, string>) => {
      try {
        loadConfig({ DATABASE_URL: 'postgres://db/w', ...env });
        return '';
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(problems(relay)).toContain('SSH_RELAY_HOST needs SSH_PORT');
    expect(problems({ SSH_PORT: '2222', ...relay, SSH_RELAY_USER: '-oX' })).toContain(
      'SSH_RELAY_USER',
    );
    expect(problems({ SSH_PORT: '2222', ...relay, SSH_RELAY_KEY: '' })).toContain('SSH_RELAY_KEY');
    expect(problems({ SSH_PORT: '2222', ...relay, SSH_RELAY_REMOTE_PORT: '' })).toContain(
      'SSH_RELAY_REMOTE_PORT',
    ); // Where it listens: every address, unless told this computer only (the desktop's relay).
    expect(config.ssh?.host).toBe('0.0.0.0');
    expect(
      loadConfig({ DATABASE_URL: 'postgres://db/w', SSH_PORT: '2222', SSH_HOST: '127.0.0.1' }).ssh
        ?.host,
    ).toBe('127.0.0.1');
    expect(problems({ SSH_PORT: '2222', SSH_HOST: '-oX y' })).toContain('SSH_HOST');
  });

  it('reads the mail server for invites', () => {
    expect(
      loadConfig({
        DATABASE_URL: 'x',
        SMTP_URL: 'smtps://u:p@mail.lab.io:465',
        SMTP_FROM: 'Workspace <ws@lab.io>',
      }).smtp,
    ).toEqual({ url: 'smtps://u:p@mail.lab.io:465', from: 'Workspace <ws@lab.io>' });
    expect(() => loadConfig({ DATABASE_URL: 'x', SMTP_URL: 'mail.lab.io' })).toThrow(
      /SMTP_URL must start with smtp:\/\/[\s\S]*SMTP_FROM is required/,
    );
  });
});
