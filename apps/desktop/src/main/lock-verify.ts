/**
 * Unlocking with the computer's own sign-in.
 *
 * - Windows: Windows Hello (its PIN, a fingerprint or face), through WinRT's
 *   UserConsentVerifier, from Windows PowerShell.
 * - Linux: the person's own account password, through polkit (`pkcheck`), which shows the
 *   desktop's own password dialog. It needs Workspace's polkit action, which the .deb installs
 *   (auth_self: your password, not an administrator's). The AppImage, Snap and Flatpak can't
 *   install it, so they use Workspace's own PIN.
 * - macOS: Touch ID, through Electron's `systemPreferences.promptTouchID`. A Mac without it (or
 *   with no fingerprint enrolled) uses Workspace's own PIN.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';

export type SystemMethod = 'hello' | 'polkit' | 'touchid';
export type VerifyResult = 'ok' | 'denied' | 'unavailable' | 'error';

export const POLKIT_ACTION = 'io.github.ariehant.workspace.unlock';

export interface SystemVerifier {
  method: SystemMethod;
  /** What Settings calls it: "Windows Hello", "Your Ubuntu password". */
  label: string;
  verify(): Promise<VerifyResult>;
}

interface Run {
  code: number;
  stdout: string;
}

function run(file: string, args: string[], timeoutMs: number): Promise<Run> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      const code =
        error === null
          ? 0
          : typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : -1;
      resolve({ code, stdout: String(stdout) });
    });
  });
}

// --- Windows Hello -------------------------------------------------------------------------

/** A Windows PowerShell script asking UserConsentVerifier; it prints the result's name. */
export function helloScript(mode: 'check' | 'verify'): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    "$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1",
    'function Await($op, [Type]$type) { $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }',
    '$v = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]',
    mode === 'check'
      ? 'Write-Output (Await ($v::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability]))'
      : "Write-Output (Await ($v::RequestVerificationAsync('Unlock Workspace')) ([Windows.Security.Credentials.UI.UserConsentVerificationResult]))",
  ].join('\n');
}

/** PowerShell's -EncodedCommand: the script as base64 UTF-16LE (no quoting to get wrong). */
export const encodeCommand = (script: string) => Buffer.from(script, 'utf16le').toString('base64');

/** UserConsentVerificationResult's name → what it means here. */
export function helloResult(stdout: string): VerifyResult {
  switch (stdout.trim()) {
    case 'Verified':
      return 'ok';
    case 'Canceled':
    case 'RetriesExhausted':
      return 'denied';
    case 'DeviceNotPresent':
    case 'NotConfiguredForUser':
    case 'DisabledByPolicy':
      return 'unavailable';
    default:
      return 'error';
  }
}

function powershell(script: string, timeoutMs: number): Promise<Run> {
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  return run(
    `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(script)],
    timeoutMs,
  );
}

async function helloVerifier(): Promise<SystemVerifier | null> {
  const check = await powershell(helloScript('check'), 15_000);
  if (check.code !== 0 || check.stdout.trim() !== 'Available') return null;
  return {
    method: 'hello',
    label: 'Windows Hello',
    verify: async () => {
      const result = await powershell(helloScript('verify'), 120_000);
      return result.code === 0 ? helloResult(result.stdout) : 'error';
    },
  };
}

// --- polkit ---------------------------------------------------------------------------------

/** `pkcheck`'s exit code → what it means here (see pkcheck(1)). */
export function pkcheckResult(code: number): VerifyResult {
  switch (code) {
    case 0:
      return 'ok';
    case 1: // not authorized
    case 3: // the dialog was dismissed
      return 'denied';
    case 2: // no authentication agent
      return 'unavailable';
    default:
      return 'error';
  }
}

/**
 * This process for pkcheck: `pid,start-time,uid`, so the check can't be pointed at another
 * process that later gets the same pid.
 */
export function processSubject(pid: number, stat: string, uid: number): string {
  // The command name (field 2) can hold spaces and parentheses: count from after its last ")".
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const startTime = fields[19]; // field 22 of /proc/<pid>/stat
  return `${pid},${startTime},${uid}`;
}

/** The distribution's name, for "Your Ubuntu password". */
function distroName(): string | null {
  try {
    const release = readFileSync('/etc/os-release', 'utf8');
    return /^NAME="?([^"\n]+)"?$/m.exec(release)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function polkitVerifier(): Promise<SystemVerifier | null> {
  // Confined: no pkaction or pkcheck inside (an AppImage can use the action a .deb installed).
  if (process.env.SNAP || process.env.FLATPAK_ID) return null;
  const action = await run('pkaction', ['--action-id', POLKIT_ACTION], 5_000);
  if (action.code !== 0 || !action.stdout.includes(POLKIT_ACTION)) return null;
  const distro = distroName();
  return {
    method: 'polkit',
    label: distro ? `Your ${distro} password` : 'Your account password',
    verify: async () => {
      let subject: string;
      try {
        const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8');
        subject = processSubject(process.pid, stat, process.getuid?.() ?? 0);
      } catch {
        return 'error';
      }
      const result = await run(
        'pkcheck',
        ['--action-id', POLKIT_ACTION, '--process', subject, '--allow-user-interaction'],
        120_000,
      );
      return pkcheckResult(result.code);
    },
  };
}

// --- Touch ID -------------------------------------------------------------------------------

/** The part of Electron's `systemPreferences` Touch ID needs (macOS only). */
export interface TouchIdPrefs {
  canPromptTouchID(): boolean;
  promptTouchID(reason: string): Promise<void>;
}

/**
 * Touch ID's error → what it means here. Electron rejects with the LocalAuthentication error's
 * text: the person cancelled or failed, or Touch ID went away (no fingerprints, locked out).
 */
export function touchIdResult(error: unknown): VerifyResult {
  const text = String((error as { message?: unknown })?.message ?? error).toLowerCase();
  if (/cancel|fail|fallback|did not match|mismatch/.test(text)) return 'denied';
  if (/not available|not enrolled|no identities|lockout|locked out|passcode not set/.test(text))
    return 'unavailable';
  return 'error';
}

export function touchIdVerifier(prefs: TouchIdPrefs): SystemVerifier | null {
  if (!prefs.canPromptTouchID()) return null;
  return {
    method: 'touchid',
    label: 'Touch ID',
    verify: async () => {
      // Touch ID may have gone since the app started (a closed lid, fingerprints removed).
      if (!prefs.canPromptTouchID()) return 'unavailable';
      try {
        // macOS shows it as "Workspace is trying to unlock Workspace."
        await prefs.promptTouchID('unlock Workspace');
        return 'ok';
      } catch (error) {
        return touchIdResult(error);
      }
    },
  };
}

/** The computer's sign-in, when this install can use it; null: Workspace's own PIN only. */
export async function findSystemVerifier(
  platform: NodeJS.Platform = process.platform,
): Promise<SystemVerifier | null> {
  // The tests use the PIN: no Windows Hello, polkit agent or Touch ID there.
  if (process.env.WORKSPACE_E2E) return null;
  try {
    if (platform === 'win32') return await helloVerifier();
    if (platform === 'linux') return await polkitVerifier();
    if (platform === 'darwin') {
      const { systemPreferences } = await import('electron');
      return touchIdVerifier(systemPreferences);
    }
  } catch (error) {
    console.error('lock: the computer’s sign-in', error);
  }
  return null;
}
