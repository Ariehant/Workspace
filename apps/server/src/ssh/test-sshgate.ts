/**
 * For tests: the sshgate program (native/go/sshgate), so the SSH tests run against the Go
 * gateway as well as the one in this process. SSHGATE_BIN names a built one; otherwise it's
 * built here with Go (null without Go, unless SSHGATE_REQUIRED=1, which CI sets).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../../../native/go/sshgate', import.meta.url));

let built: string | null | undefined;

export function testSshgate(): string | null {
  if (built !== undefined) return built;
  const given = process.env.SSHGATE_BIN;
  if (given) {
    if (!existsSync(given)) throw new Error(`SSHGATE_BIN: no file at ${given}`);
    return (built = given);
  }
  try {
    execFileSync('go', ['version'], { stdio: 'ignore' });
  } catch {
    if (process.env.SSHGATE_REQUIRED === '1') throw new Error('Go is needed (SSHGATE_REQUIRED=1)');
    return (built = null);
  }
  // Its own folder per test process (the files run in parallel); Go's build cache makes
  // each build after the first quick.
  const out = join(mkdtempSync(join(tmpdir(), 'workspace-sshgate-bin-')), 'sshgate');
  execFileSync('go', ['build', '-o', out, './cmd/sshgate'], {
    cwd: source,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, CGO_ENABLED: '0' },
  });
  return (built = out);
}

/** The gateways to test: the one in this process, and sshgate where it can be had. */
export function testGateways(): { name: 'js' | 'go'; bin: string | null }[] {
  const bin = testSshgate();
  return [{ name: 'js', bin: null }, ...(bin ? [{ name: 'go' as const, bin }] : [])];
}
