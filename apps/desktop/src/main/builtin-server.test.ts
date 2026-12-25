import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  builtinSettings,
  databaseConf,
  integrityOf,
  serverEngine,
  serverEnvironment,
} from './builtin-server';
import { POSTGRES_VERSION, postgresBuild } from './postgres-builds';
import { extractTgz, safeTarget } from './tgz';

/** A tar archive of the given entries (ustar; pax records for long names). */
function tar(
  entries: { path: string; type?: '0' | '5' | '2'; data?: string; link?: string; mode?: number }[],
): Buffer {
  const blocks: Buffer[] = [];
  const header = (path: string, type: string, size: number, link = '', mode = 0o644) => {
    const block = Buffer.alloc(512);
    block.write(path.slice(0, 100), 0);
    block.write(mode.toString(8).padStart(7, '0') + '\0', 100);
    block.write('0000000\0', 108);
    block.write('0000000\0', 116);
    block.write(size.toString(8).padStart(11, '0') + '\0', 124);
    block.write('00000000000\0', 136);
    block.write('        ', 148);
    block.write(type, 156);
    block.write(link, 157);
    block.write('ustar\0', 257);
    block.write('00', 263);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return block;
  };
  const body = (data: Buffer) =>
    Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  for (const entry of entries) {
    if (entry.path.length > 100) {
      const record = ` path=${entry.path}\n`;
      let length = record.length + 2;
      if (`${length}${record}`.length !== length) length = `${length}${record}`.length;
      const pax = Buffer.from(`${length}${record}`);
      blocks.push(header('PaxHeader', 'x', pax.length), body(pax));
    }
    const data = Buffer.from(entry.data ?? '');
    blocks.push(header(entry.path, entry.type ?? '0', data.length, entry.link, entry.mode));
    if (data.length) blocks.push(body(data));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'builtin-server-'));
  dirs.push(dir);
  return dir;
};

describe('extractTgz', () => {
  it('unpacks what is under the prefix, keeping execute bits, and nothing outside', async () => {
    const dir = await tempDir();
    const long = `package/native/share/${'x'.repeat(120)}.txt`;
    const file = join(dir, 'a.tgz');
    await writeFile(
      file,
      gzipSync(
        tar([
          { path: 'package/package.json', data: '{}' },
          { path: 'package/native/bin/', type: '5', mode: 0o755 },
          { path: 'package/native/bin/postgres', data: '#!/bin/sh\n', mode: 0o755 },
          { path: 'package/native/lib/libpq.so', data: 'lib' },
          { path: long, data: 'long' },
          { path: 'package/native/../../escape.txt', data: 'no' },
          { path: 'package/native/lib/inside', type: '2', link: 'libpq.so' },
          { path: 'package/native/lib/outside', type: '2', link: '../../../etc/passwd' },
        ]),
      ),
    );
    const out = join(dir, 'out');
    expect(await extractTgz(file, out, 'package/native/')).toBe(3);
    expect(readFileSync(join(out, 'bin', 'postgres'), 'utf8')).toBe('#!/bin/sh\n');
    expect(readFileSync(join(out, long.slice('package/native/'.length)), 'utf8')).toBe('long');
    expect(existsSync(join(out, 'package.json'))).toBe(false);
    expect(existsSync(join(dir, 'escape.txt'))).toBe(false);
    if (process.platform !== 'win32') {
      expect(readFileSync(join(out, 'bin', 'postgres')).length).toBe(10);
      const { statSync } = await import('node:fs');
      expect(statSync(join(out, 'bin', 'postgres')).mode & 0o111).not.toBe(0);
      expect(readlinkSync(join(out, 'lib', 'inside'))).toBe('libpq.so');
      expect(existsSync(join(out, 'lib', 'outside'))).toBe(false);
    }
  });

  it('says so when the archive ends early', async () => {
    const dir = await tempDir();
    const whole = tar([{ path: 'package/native/a', data: 'x'.repeat(2000) }]);
    const file = join(dir, 'cut.tgz');
    await writeFile(file, gzipSync(whole.subarray(0, 1024)));
    await expect(extractTgz(file, join(dir, 'out'), 'package/native/')).rejects.toThrow(
      /ends early/,
    );
  });

  it('keeps paths inside the folder', () => {
    const dest = join(tmpdir(), 'dest');
    expect(safeTarget(dest, 'bin/postgres')).toBe(join(dest, 'bin', 'postgres'));
    expect(safeTarget(dest, '../x')).toBeNull();
    expect(safeTarget(dest, 'a/../../x')).toBeNull();
    expect(safeTarget(dest, '/etc/passwd')).toBeNull();
    expect(safeTarget(dest, 'C:/Windows')).toBeNull();
    expect(safeTarget(dest, '')).toBeNull();
  });
});

describe('the built-in server', () => {
  it('runs in Docker on Linux and where Docker was set up before; built in otherwise', () => {
    expect(serverEngine('linux', '')).toBe('docker');
    expect(serverEngine('win32', '')).toBe('builtin');
    expect(serverEngine('darwin', 'PORT=3000\n')).toBe('builtin');
    expect(serverEngine('win32', 'PORT=3000\nSERVER_IMAGE=ghcr.io/x/y:1\n')).toBe('docker');
    expect(serverEngine('darwin', 'ENGINE=builtin\nSERVER_IMAGE=x\n')).toBe('builtin');
    expect(serverEngine('linux', '', 'builtin')).toBe('builtin');
    expect(serverEngine('win32', '', 'docker')).toBe('docker');
    expect(serverEngine('win32', '', 'nonsense')).toBe('builtin');
  });

  it('makes its settings once and keeps them', () => {
    let n = 0;
    const made = builtinSettings(new Map(), 3001, 54321, () => `secret${++n}`);
    expect(Object.fromEntries(made)).toEqual({
      ENGINE: 'builtin',
      POSTGRES_PASSWORD: 'secret1',
      SECRETS_KEY: 'secret2',
      SIGNUP: 'invite',
      PORT: '3001',
      DB_PORT: '54321',
    });
    const again = builtinSettings(made, 4000, 4001, () => 'other');
    expect(Object.fromEntries(again)).toEqual(Object.fromEntries(made));
  });

  it('gives the server its environment, with SSH only when it is on', () => {
    const env = new Map(
      Object.entries({
        ENGINE: 'builtin',
        PORT: '3001',
        DB_PORT: '54321',
        POSTGRES_PASSWORD: 'p@ss/word',
        SECRETS_KEY: 'k'.repeat(40),
        SIGNUP: 'invite',
        SMTP_URL: 'smtp://mail',
        STOPPED: 'true',
        SSH_LISTEN_PORT: '2300',
        SSH_PUBLIC_HOST: 'home.example.net',
        SSH_RELAY_HOST: 'vps.example.net',
      }),
    );
    const off = serverEnvironment(env, { files: '/data/files', web: '/app/web' });
    expect(off).toMatchObject({
      HOST: '127.0.0.1',
      PORT: '3001',
      PUBLIC_URL: 'http://localhost:3001',
      DATABASE_URL: 'postgres://workspace:p%40ss%2Fword@127.0.0.1:54321/postgres',
      FILES_DRIVER: 'fs',
      FILES_DIR: '/data/files',
      WEB_DIR: '/app/web',
      SECRETS_KEY: 'k'.repeat(40),
      SMTP_URL: 'smtp://mail',
      SSH_GATEWAY: 'js',
    });
    for (const name of [
      'ENGINE',
      'STOPPED',
      'POSTGRES_PASSWORD',
      'SSH_PORT',
      'SSH_PUBLIC_HOST',
      'SSH_RELAY_HOST',
    ]) {
      expect(off).not.toHaveProperty(name);
    }
    env.set('SSH_ON', 'true');
    expect(serverEnvironment(env, { files: '/f', web: null })).toMatchObject({
      SSH_PORT: '2300',
      SSH_HOST: '0.0.0.0',
      SSH_PUBLIC_HOST: 'home.example.net',
      SSH_PUBLIC_PORT: '2300',
      SSH_RELAY_HOST: 'vps.example.net',
    });
    env.set('SSH_BIND', '127.0.0.1');
    expect(serverEnvironment(env, { files: '/f', web: null }).SSH_HOST).toBe('127.0.0.1');
    expect(serverEnvironment(env, { files: '/f', web: null })).not.toHaveProperty('WEB_DIR');
  });

  it('keeps the database to this computer', () => {
    expect(databaseConf(54321)).toContain("listen_addresses = '127.0.0.1'");
    expect(databaseConf(54321)).toContain('port = 54321');
    expect(databaseConf(54321)).toContain("unix_socket_directories = ''");
  });

  it('checks downloads against npm’s integrity form', () => {
    const digest = createHash('sha512').update('abc').digest();
    expect(integrityOf(digest)).toBe(`sha512-${digest.toString('base64')}`);
  });

  it('has a pinned PostgreSQL 17 build for Windows and both kinds of Mac', () => {
    for (const [platform, arch] of [
      ['win32', 'x64'],
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['linux', 'x64'],
    ] as const) {
      const build = postgresBuild(platform, arch);
      expect(build?.url).toMatch(
        new RegExp(
          `^https://registry\\.npmjs\\.org/@embedded-postgres/.+-${POSTGRES_VERSION}\\.tgz$`,
        ),
      );
      expect(build?.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    }
    expect(POSTGRES_VERSION).toMatch(/^17\./);
    expect(postgresBuild('win32', 'ia32')).toBeNull();
  });
});
