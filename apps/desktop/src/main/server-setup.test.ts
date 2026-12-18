import { describe, expect, it } from 'vitest';
import {
  IMAGE_REPO,
  dockerState,
  formatEnv,
  UNHEALTHY_AFTER_MS,
  imageCandidates,
  parseEnv,
  parsePs,
  restartPolicy,
  secret,
  serverState,
  settingsFor,
  stepOf,
} from './server-setup';

describe('the server on this computer', () => {
  it('reads and writes .env, the last value winning', () => {
    const env = parseEnv('# a comment\nA=1\n\nB=two words\nA=3\r\nnot a line\n');
    expect([...env]).toEqual([
      ['A', '3'],
      ['B', 'two words'],
    ]);
    expect(formatEnv(env)).toBe('A=3\nB=two words\n');
  });

  it('makes the secrets once and keeps what is there', () => {
    let n = 0;
    const made = settingsFor(new Map(), 3001, `${IMAGE_REPO}:main`, () => `secret-${++n}`);
    expect(Object.fromEntries(made)).toEqual({
      POSTGRES_PASSWORD: 'secret-1',
      SECRETS_KEY: 'secret-2',
      SIGNUP: 'invite',
      PORT: '3001',
      SERVER_IMAGE: `${IMAGE_REPO}:main`,
    });
    const again = settingsFor(made, 3005, `${IMAGE_REPO}:latest`, () => 'other');
    expect(again).toEqual(made);
    // A setting the person added stays.
    expect(settingsFor(new Map([['SMTP_URL', 'smtp://x']]), 3000, 'i').get('SMTP_URL')).toBe(
      'smtp://x',
    );
  });

  it('makes long random secrets', () => {
    const a = secret();
    expect(a).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(secret()).not.toBe(a);
  });

  it('tries the image used before, this version, the newest release, then main', () => {
    expect(imageCandidates('1.2.0')).toEqual([
      `${IMAGE_REPO}:1.2.0`,
      `${IMAGE_REPO}:latest`,
      `${IMAGE_REPO}:main`,
    ]);
    expect(imageCandidates('1.0.0-rc.1', `${IMAGE_REPO}:main`)).toEqual([
      `${IMAGE_REPO}:main`,
      `${IMAGE_REPO}:1.0.0-rc.1`,
      `${IMAGE_REPO}:latest`,
    ]);
    expect(imageCandidates('dev')).toEqual([`${IMAGE_REPO}:latest`, `${IMAGE_REPO}:main`]);
  });

  it('tells why Docker can’t be used', () => {
    expect(dockerState('', true)).toBe('missing');
    expect(
      dockerState(
        'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock',
        false,
      ),
    ).toBe('no-access');
    expect(
      dockerState('Cannot connect to the Docker daemon at unix:///var/run/docker.sock.', false),
    ).toBe('not-running');
    expect(dockerState('error during connect: open //./pipe/dockerDesktopLinuxEngine', false)).toBe(
      'not-running',
    );
  });

  it('follows install.sh’s steps', () => {
    expect(stepOf('==> Installing Docker')).toBe('docker');
    expect(stepOf('==> Starting Docker')).toBe('docker');
    expect(stepOf('==> Downloading the server')).toBe('download');
    expect(stepOf('==> Starting the server')).toBe('start');
    expect(stepOf('==> Waiting for the server')).toBe('ready');
    expect(stepOf('Pulling fs layer')).toBeNull();
  });

  it('reads `docker compose ps` in both of its JSON shapes', () => {
    const lines =
      '{"Service":"postgres","State":"running","Name":"workspace-local-postgres-1"}\n' +
      '{"Service":"server","State":"exited","Name":"workspace-local-server-1"}\n';
    expect(Object.fromEntries(parsePs(lines))).toEqual({ postgres: 'running', server: 'exited' });
    const array = '[{"Service":"server","State":"running"},{"Service":7}]';
    expect(Object.fromEntries(parsePs(array))).toEqual({ server: 'running' });
    expect(parsePs('').size).toBe(0);
    expect(parsePs('no such project').size).toBe(0);
  });

  it('tells running, starting, unhealthy and stopped apart', () => {
    const now = 1_000_000_000;
    expect(serverState(true, undefined, null, now)).toBe('running');
    expect(serverState(false, 'running', now - 10_000, now)).toBe('starting');
    expect(serverState(false, 'restarting', now - UNHEALTHY_AFTER_MS, now)).toBe('unhealthy');
    expect(serverState(false, 'exited', now - UNHEALTHY_AFTER_MS, now)).toBe('stopped');
    expect(serverState(false, undefined, null, now)).toBe('stopped');
  });

  it('starts with the computer unless asked not to', () => {
    expect(restartPolicy(true)).toBe('unless-stopped');
    expect(restartPolicy(false)).toBe('no');
  });
});
