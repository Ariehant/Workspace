/** Server settings, read from the environment (see infra/.env.example). */
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { keyFromBody, type BuiltinProvider } from '@workspace/core';
import { MAIL_PROVIDERS, type MailEndpoints, type MailProviderId } from '@workspace/mail';

/** The project's own source code. */
export const UPSTREAM_SOURCE = 'https://github.com/ariehant/workspace';

export interface Config {
  host: string;
  port: number;
  /** The address people reach the server at (for links and OIDC redirects). */
  publicUrl: string;
  databaseUrl: string;
  files:
    | { driver: 'fs'; dir: string }
    | {
        driver: 's3';
        endpoint: string | null;
        region: string;
        bucket: string;
        accessKeyId: string;
        secretAccessKey: string;
        forcePathStyle: boolean;
      };
  /** Largest attachment accepted, in bytes. */
  maxFileBytes: number;
  /** Who can create an account: anyone, people with an invite, or nobody (admin only). */
  signup: 'open' | 'invite' | 'disabled';
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  /** Built web app to serve at `/` (when present). */
  webDir: string | null;
  /** Single sign-on providers (OpenID Connect), shown as "Continue with …". */
  oidc: OidcProvider[];
  /** Allow OIDC providers over plain http (local testing only). */
  oidcAllowInsecure: boolean;
  /** Where invite emails go out; without it, whoever invites copies the link. */
  smtp: { url: string; from: string } | null;
  /**
   * Webhooks (automations, later integrations): by default only to public https
   * addresses. A self-hosted server may allow its own network, and http (development).
   */
  webhooks: { allowPrivate: boolean; allowHttp: boolean };
  /**
   * Plugins (other apps' MCP servers a workspace calls): the same network rules as webhooks,
   * by default public https addresses only. `secretsKey` seals their credentials at rest
   * (AES-256-GCM); without it they're kept as given, as webhook secrets are.
   */
  plugins: { allowPrivate: boolean; allowHttp: boolean; secretsKey: string | null };
  /**
   * Where Gmail and Outlook sign in and serve mail (the Inbox's mail accounts). The vendors'
   * addresses; tests point them at a fake (`MAIL_GOOGLE_AUTH_URL`, `MAIL_GOOGLE_TOKEN_URL`,
   * `MAIL_GMAIL_API_URL`, `MAIL_MICROSOFT_AUTH_URL`, `MAIL_MICROSOFT_TOKEN_URL`,
   * `MAIL_GRAPH_API_URL`).
   */
  mail: Record<MailProviderId, MailEndpoints>;
  /**
   * Built-in sign-in for apps (no client ID for anyone to paste): the maintainers' installed-app
   * clients for Google, Microsoft and GitHub (`BUILTIN_OAUTH_<PROVIDER>_CLIENT_ID` and
   * `_SECRET`; the release image has them built in; `BUILTIN_OAUTH=off` turns them off), and
   * where those providers sign in (tests point them at a fake).
   */
  builtinOauth: {
    clients: Partial<Record<BuiltinProvider, { clientId: string; clientSecret: string | null }>>;
    endpoints: {
      google: { authorize: string; token: string; revoke: string };
      microsoft: { authorize: string; token: string; api: string };
      github: { authorize: string; token: string; api: string };
    };
  };
  /**
   * The region whose formats published pages and forms use for dates and numbers (people
   * see their own in the apps), e.g. `GB`; null for the United States.
   */
  formatsRegion: string | null;
  /**
   * Unsplash's API for the cover gallery: an access key (null: no Unsplash tab) and its
   * address (tests point it elsewhere).
   */
  unsplash: { accessKey: string; apiUrl: string } | null;
  /**
   * Where this server's source code is (the AGPL asks a modified server to offer its source
   * to the people using it); the apps link to it from About.
   */
  sourceUrl: string;
  /**
   * Which reverse proxies may say who the client is (`X-Forwarded-For`, `-Proto`, `-Host`):
   * addresses, CIDR ranges or the names `loopback`, `linklocal` and `uniquelocal`; a number
   * of hops; or false for none. Anyone else's forwarded headers are ignored, so they can't
   * pose as another address to get round per-address rate limits.
   */
  trustProxy: false | number | string[];
  /**
   * The SSH gateway (null: off, the default): teammates reach this server through it from
   * anywhere, with their own key or, once, an invite. It only forwards to this server.
   * `port` is where it listens; `publicHost` and `publicPort` are what teammates connect to
   * (a router's port forward, say), put in invite codes; `hostKeyFile` keeps its host key.
   * `relay`: a VPS of the owner's that teammates reach instead (behind carrier-grade NAT, say):
   * the gateway keeps an SSH connection to it with a reverse forward on its loopback.
   */
  ssh: {
    port: number;
    /** Where it listens (SSH_HOST; every address by default). */
    host: string;
    hostKeyFile: string;
    publicHost: string | null;
    publicPort: number;
    relay: RelayConfig | null;
    /**
     * Which gateway runs (SSH_GATEWAY): `go`, the sshgate program (SSHGATE_BIN, in the Docker
     * image), or `js`, the one in this process (ssh2), kept for one release. Go when sshgate
     * is there, unless told otherwise.
     */
    gateway: 'go' | 'js';
    sshgateBin: string;
  } | null;
  /**
   * End-to-end encrypted teamspaces (E2E_TEAMSPACES=on): new teamspaces may be made
   * encrypted, so this server keeps only sealed bytes for them. Off by default for now.
   * Teamspaces made encrypted stay so (and keep working) if it's turned off again.
   */
  e2eTeamspaces: boolean;
}

/** Where the Docker image puts sshgate. */
export const DEFAULT_SSHGATE_BIN = '/usr/local/bin/sshgate';

/** The VPS relay (SSH_RELAY_*). Keys are OpenSSH private keys. */
export interface RelayConfig {
  host: string;
  port: number;
  user: string;
  /** The VPS's host key (`SHA256:…`), checked on every connection. */
  fingerprint: string;
  /** The port on the VPS's loopback that leads here (its `permitlisten`). */
  remotePort: number;
  /** The gateway's key there: it may only listen on `127.0.0.1:remotePort`. */
  key: string;
  /** The teammates' key there (in invite codes): it may only open `127.0.0.1:remotePort`. */
  joinKey: string;
}

export interface OidcProvider {
  /** Used in URLs: `/api/auth/oidc/<id>/callback` is the redirect URI to register. */
  id: string;
  name: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
}

export class ConfigError extends Error {}

/** The release build's own clients (build.mjs, from the release's secrets); empty otherwise. */
declare const __BUILTIN_OAUTH__:
  Partial<Record<BuiltinProvider, { clientId: string; clientSecret: string | null }>> | undefined;

function readBuiltinClients(env: NodeJS.ProcessEnv): Config['builtinOauth']['clients'] {
  if (env.BUILTIN_OAUTH?.trim().toLowerCase() === 'off') return {};
  const baked = typeof __BUILTIN_OAUTH__ === 'object' && __BUILTIN_OAUTH__ ? __BUILTIN_OAUTH__ : {};
  const clients: Config['builtinOauth']['clients'] = {};
  for (const provider of ['google', 'microsoft', 'github'] as const) {
    const upper = provider.toUpperCase();
    const id = env[`BUILTIN_OAUTH_${upper}_CLIENT_ID`]?.trim();
    const secret = env[`BUILTIN_OAUTH_${upper}_CLIENT_SECRET`]?.trim();
    if (id) clients[provider] = { clientId: id, clientSecret: secret || null };
    else if (baked[provider]?.clientId) clients[provider] = baked[provider];
  }
  return clients;
}

const PROXY_NAMES = ['loopback', 'linklocal', 'uniquelocal'];

/** `TRUST_PROXY`: a problem, or the setting. */
function parseTrustProxy(raw: string | undefined): string | Config['trustProxy'] {
  const value = raw?.trim().toLowerCase() || 'loopback';
  if (value === 'false' || value === 'none') return false;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    return hops >= 1 && hops <= 10 ? hops : 'TRUST_PROXY: a number of hops is from 1 to 10';
  }
  if (value === 'true' || value === '*') {
    return 'TRUST_PROXY: name the proxies (addresses or ranges), not every address';
  }
  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of entries) {
    if (PROXY_NAMES.includes(entry)) continue;
    const [address, prefix, extra] = entry.split('/');
    const family = isIP(address ?? '');
    const bits = family === 6 ? 128 : 32;
    const prefixOk = prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= bits);
    if (!family || !prefixOk || extra !== undefined) {
      return `TRUST_PROXY: "${entry}" is not an address, a range or one of ${PROXY_NAMES.join(', ')}`;
    }
  }
  return entries;
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

/** Read and check the configuration; every problem is reported at once. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const get = (name: string, fallback?: string): string => {
    const value = env[name]?.trim() || fallback;
    if (value === undefined) {
      problems.push(`${name} is required`);
      return '';
    }
    return value;
  };
  const oneOf = <T extends string>(name: string, values: readonly T[], fallback: T): T => {
    const value = (env[name]?.trim() || fallback) as T;
    if (!values.includes(value)) problems.push(`${name} must be one of: ${values.join(', ')}`);
    return value;
  };
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    const value = raw ? Number(raw) : fallback;
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max}`);
    }
    return value;
  };

  const port = int('PORT', 3000, 1, 65535);
  const publicUrl = get('PUBLIC_URL', `http://localhost:${port}`).replace(/\/+$/, '');
  try {
    const url = new URL(publicUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
  } catch {
    problems.push('PUBLIC_URL must be an http(s) URL');
  }
  const driver = oneOf('FILES_DRIVER', ['fs', 's3'] as const, 'fs');
  const files: Config['files'] =
    driver === 's3'
      ? {
          driver,
          endpoint: env.S3_ENDPOINT?.trim() || null,
          region: get('S3_REGION', 'us-east-1'),
          bucket: get('S3_BUCKET'),
          accessKeyId: get('S3_ACCESS_KEY_ID'),
          secretAccessKey: get('S3_SECRET_ACCESS_KEY'),
          forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? 'true') !== 'false',
        }
      : { driver, dir: get('FILES_DIR', './data/files') };
  const oidc: OidcProvider[] = [];
  for (const id of (env.OIDC_PROVIDERS ?? '').split(',').map((p) => p.trim().toLowerCase())) {
    if (!id) continue;
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) {
      problems.push(`OIDC_PROVIDERS: "${id}" must be letters, digits and dashes`);
      continue;
    }
    const prefix = `OIDC_${id.toUpperCase().replaceAll('-', '_')}_`;
    const issuer = get(`${prefix}ISSUER`);
    try {
      if (issuer) new URL(issuer);
    } catch {
      problems.push(`${prefix}ISSUER must be a URL`);
    }
    oidc.push({
      id,
      name: env[`${prefix}NAME`]?.trim() || id.charAt(0).toUpperCase() + id.slice(1),
      issuer,
      clientId: get(`${prefix}CLIENT_ID`),
      clientSecret: get(`${prefix}CLIENT_SECRET`),
    });
  }
  const smtpUrl = env.SMTP_URL?.trim() || null;
  if (smtpUrl && !/^smtps?:\/\//.test(smtpUrl)) {
    problems.push('SMTP_URL must start with smtp:// or smtps://');
  }
  const formatsRegion = env.FORMATS_REGION?.trim().toUpperCase() || null;
  if (formatsRegion && !/^[A-Z]{2}$/.test(formatsRegion)) {
    problems.push('FORMATS_REGION must be a two-letter region code, like GB or IN');
  }
  const unsplashKey = env.UNSPLASH_ACCESS_KEY?.trim() || null;
  const unsplashUrl = (env.UNSPLASH_API_URL?.trim() || 'https://api.unsplash.com').replace(
    /\/+$/,
    '',
  );
  if (!/^https?:\/\//.test(unsplashUrl)) problems.push('UNSPLASH_API_URL must be an http(s) URL');
  const sourceUrl = env.SOURCE_URL?.trim() || UPSTREAM_SOURCE;
  if (!/^https?:\/\//.test(sourceUrl)) problems.push('SOURCE_URL must be an http(s) URL');
  const trustProxy = parseTrustProxy(env.TRUST_PROXY);
  if (typeof trustProxy === 'string') problems.push(trustProxy);
  const secretsKey = env.SECRETS_KEY?.trim() || null;
  if (secretsKey && secretsKey.length < 32) {
    problems.push('SECRETS_KEY must be at least 32 characters (try: openssl rand -base64 32)');
  }
  const sshPort = env.SSH_PORT?.trim() ? int('SSH_PORT', 0, 1, 65535) : null;
  const sshKeyFile =
    env.SSH_HOST_KEY_FILE?.trim() ||
    (files.driver === 'fs' ? join(files.dir, '.ssh-host-key') : null);
  if (sshPort && !sshKeyFile) problems.push('SSH_HOST_KEY_FILE is required with S3 and SSH_PORT');
  const sshHost = env.SSH_HOST?.trim() || '0.0.0.0';
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(sshHost)) problems.push('SSH_HOST must be an IP address');
  const sshPublicHost = env.SSH_PUBLIC_HOST?.trim() || null;
  if (sshPublicHost && !/^[A-Za-z0-9.:[\]-]+$/.test(sshPublicHost)) {
    problems.push('SSH_PUBLIC_HOST must be a host name or IP address');
  }
  const sshPublicPort = env.SSH_PUBLIC_PORT?.trim()
    ? int('SSH_PUBLIC_PORT', 0, 1, 65535)
    : (sshPort ?? 0);
  const relay = readRelay(env, problems, sshPort !== null);
  const sshgateBin = env.SSHGATE_BIN?.trim() || DEFAULT_SSHGATE_BIN;
  const sshGatewayEnv = env.SSH_GATEWAY?.trim() || '';
  if (sshGatewayEnv && sshGatewayEnv !== 'go' && sshGatewayEnv !== 'js') {
    problems.push('SSH_GATEWAY must be go or js');
  }
  const sshGateway: 'go' | 'js' =
    sshGatewayEnv === 'js' || sshGatewayEnv === 'go'
      ? sshGatewayEnv
      : existsSync(sshgateBin)
        ? 'go'
        : 'js';
  if (sshPort && sshGatewayEnv === 'go' && !existsSync(sshgateBin)) {
    problems.push(`SSH_GATEWAY=go needs sshgate at ${sshgateBin} (SSHGATE_BIN)`);
  }
  const smtpFrom = env.SMTP_FROM?.trim() || null;
  if (smtpUrl && !smtpFrom) problems.push('SMTP_FROM is required with SMTP_URL');
  const config: Config = {
    // This computer only, unless told otherwise (the Docker image listens on every address
    // inside its container; the compose files decide what reaches it).
    host: get('HOST', '127.0.0.1'),
    port,
    publicUrl,
    databaseUrl: get('DATABASE_URL'),
    files,
    maxFileBytes: int('MAX_FILE_MB', 512, 1, 10_240) * 1024 * 1024,
    signup: oneOf('SIGNUP', ['open', 'invite', 'disabled'] as const, 'invite'),
    logLevel: oneOf('LOG_LEVEL', LOG_LEVELS, 'info'),
    webDir: env.WEB_DIR?.trim() || null,
    oidc,
    oidcAllowInsecure: env.OIDC_ALLOW_INSECURE === 'true',
    smtp: smtpUrl && smtpFrom ? { url: smtpUrl, from: smtpFrom } : null,
    formatsRegion,
    unsplash: unsplashKey ? { accessKey: unsplashKey, apiUrl: unsplashUrl } : null,
    sourceUrl,
    trustProxy: typeof trustProxy === 'string' ? false : trustProxy,
    ssh:
      sshPort && sshKeyFile
        ? {
            port: sshPort,
            host: sshHost,
            hostKeyFile: sshKeyFile,
            publicHost: sshPublicHost,
            publicPort: sshPublicPort,
            relay,
            gateway: sshGateway,
            sshgateBin,
          }
        : null,
    e2eTeamspaces: readE2eFlag(env.E2E_TEAMSPACES, problems),
    webhooks: {
      allowPrivate: env.WEBHOOK_ALLOW_PRIVATE === 'true',
      allowHttp: env.WEBHOOK_ALLOW_HTTP === 'true',
    },
    plugins: {
      allowPrivate: env.PLUGIN_ALLOW_PRIVATE === 'true',
      allowHttp: env.PLUGIN_ALLOW_HTTP === 'true',
      secretsKey,
    },
    builtinOauth: {
      clients: readBuiltinClients(env),
      endpoints: {
        google: {
          authorize: env.MAIL_GOOGLE_AUTH_URL?.trim() || MAIL_PROVIDERS.gmail.endpoints.authorize,
          token: env.MAIL_GOOGLE_TOKEN_URL?.trim() || MAIL_PROVIDERS.gmail.endpoints.token,
          revoke: env.OAUTH_GOOGLE_REVOKE_URL?.trim() || 'https://oauth2.googleapis.com/revoke',
        },
        microsoft: {
          authorize:
            env.MAIL_MICROSOFT_AUTH_URL?.trim() || MAIL_PROVIDERS.outlook.endpoints.authorize,
          token: env.MAIL_MICROSOFT_TOKEN_URL?.trim() || MAIL_PROVIDERS.outlook.endpoints.token,
          api: env.MAIL_GRAPH_API_URL?.trim() || MAIL_PROVIDERS.outlook.endpoints.api,
        },
        github: {
          authorize:
            env.OAUTH_GITHUB_AUTH_URL?.trim() || 'https://github.com/login/oauth/authorize',
          token:
            env.OAUTH_GITHUB_TOKEN_URL?.trim() || 'https://github.com/login/oauth/access_token',
          api: (env.OAUTH_GITHUB_API_URL?.trim() || 'https://api.github.com').replace(/\/+$/, ''),
        },
      },
    },
    mail: {
      gmail: {
        authorize: env.MAIL_GOOGLE_AUTH_URL?.trim() || MAIL_PROVIDERS.gmail.endpoints.authorize,
        token: env.MAIL_GOOGLE_TOKEN_URL?.trim() || MAIL_PROVIDERS.gmail.endpoints.token,
        api: env.MAIL_GMAIL_API_URL?.trim() || MAIL_PROVIDERS.gmail.endpoints.api,
      },
      outlook: {
        authorize:
          env.MAIL_MICROSOFT_AUTH_URL?.trim() || MAIL_PROVIDERS.outlook.endpoints.authorize,
        token: env.MAIL_MICROSOFT_TOKEN_URL?.trim() || MAIL_PROVIDERS.outlook.endpoints.token,
        api: env.MAIL_GRAPH_API_URL?.trim() || MAIL_PROVIDERS.outlook.endpoints.api,
      },
    },
  };
  if (problems.length) throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  return config;
}

function readE2eFlag(value: string | undefined, problems: string[]): boolean {
  const v = value?.trim().toLowerCase();
  if (!v || v === 'off' || v === 'false' || v === '0') return false;
  if (v === 'on' || v === 'true' || v === '1') return true;
  problems.push('E2E_TEAMSPACES must be on or off');
  return false;
}

/** SSH_RELAY_*: all of them, or none (and only with SSH_PORT). */
function readRelay(
  env: NodeJS.ProcessEnv,
  problems: string[],
  gateway: boolean,
): RelayConfig | null {
  const host = env.SSH_RELAY_HOST?.trim();
  if (!host) return null;
  if (!gateway) problems.push('SSH_RELAY_HOST needs SSH_PORT (the gateway)');
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(host) || host.startsWith('-')) {
    problems.push('SSH_RELAY_HOST must be a host name or IP address');
  }
  const port = Number(env.SSH_RELAY_PORT?.trim() || 22);
  const remotePort = Number(env.SSH_RELAY_REMOTE_PORT?.trim());
  for (const [name, value] of [
    ['SSH_RELAY_PORT', port],
    ['SSH_RELAY_REMOTE_PORT', remotePort],
  ] as const) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      problems.push(`${name} must be a port number`);
    }
  }
  const user = env.SSH_RELAY_USER?.trim() ?? '';
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(user)) {
    problems.push('SSH_RELAY_USER must be a user name');
  }
  const fingerprint = env.SSH_RELAY_FINGERPRINT?.trim() ?? '';
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) {
    problems.push('SSH_RELAY_FINGERPRINT must be the VPS host key’s SHA256:… fingerprint');
  }
  const body = (name: string) => {
    const value = env[name]?.replace(/\s+/g, '') ?? '';
    if (!/^[A-Za-z0-9+/]{40,}={0,2}$/.test(value)) {
      problems.push(`${name} must be an OpenSSH private key's base64 body`);
      return '';
    }
    return keyFromBody(value);
  };
  const key = body('SSH_RELAY_KEY');
  const joinKey = body('SSH_RELAY_JOIN_KEY');
  return { host, port, user, fingerprint, remotePort, key, joinKey };
}
