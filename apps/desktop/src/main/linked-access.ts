/**
 * Which linked files this computer may touch. A pointer comes from a page, and pages are
 * shared, so a path in one is never permission by itself: a file is used only when it's on
 * this computer's list of grants (files the person picked here, and their linked folders),
 * checked where it really is (symlinks followed) each time it's used.
 *
 * Kept free of Electron so it can be tested on its own (Windows paths included).
 */
import { realpath as fsRealpath } from 'node:fs/promises';
import { posix, win32 } from 'node:path';

export type PathStyle = 'posix' | 'win32';

export const pathStyle = (platform: NodeJS.Platform = process.platform): PathStyle =>
  platform === 'win32' ? 'win32' : 'posix';

const pathsOf = (style: PathStyle) => (style === 'win32' ? win32 : posix);

/** Names Windows gives to devices, in any folder and with any extension. */
const WINDOWS_DEVICE =
  /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\s*\..*|[\s.]*)$/i;

const isNetwork = (path: string) => /^[\\/]{2}/.test(path);

/**
 * Why a path from a page can't be used, checked before anything on disk is touched; null when
 * it can. Refused: relative paths, `file:` URLs, NUL, and on Windows device paths (`\\?\…`,
 * `\\.\…`, `CON`, `NUL`…) and streams (`a.txt:secret`). A network (UNC) path,
 * `\\server\share\…`, is `network`: looking at one makes Windows sign in to that server, so
 * it's only used inside a network folder this computer was given.
 */
export function pathProblem(path: string, style: PathStyle): string | null {
  if (!path || path.length > 4096 || path.includes('\0')) return 'invalid';
  if (/^file:/i.test(path)) return 'url';
  if (style === 'win32') {
    const network = isNetwork(path);
    if (!network && !/^[a-zA-Z]:[\\/]/.test(path)) return 'relative';
    const rest = path.slice(network ? 2 : 3);
    if (/^[?.](?:[\\/]|$)/.test(rest)) return 'device';
    if (rest.includes(':')) return 'stream';
    if (rest.split(/[\\/]+/).some((part) => WINDOWS_DEVICE.test(part))) return 'device';
    return network ? 'network' : null;
  }
  return path.startsWith('/') ? null : 'relative';
}

/** `target` is `root` or inside it (full paths; on Windows, any case and either slash). */
export function isWithin(root: string, target: string, style: PathStyle): boolean {
  const paths = pathsOf(style);
  const fold = (p: string) =>
    style === 'win32' ? paths.resolve(p).toLowerCase() : paths.resolve(p);
  const inside = paths.relative(fold(root), fold(target));
  if (inside === '') return true;
  return inside !== '..' && !inside.startsWith(`..${paths.sep}`) && !paths.isAbsolute(inside);
}

export type Access =
  | { path: string }
  /** Not a file this computer was given (or it leaves the folder it was given through). */
  | { problem: 'notGranted' }
  | { problem: 'missing' };

export interface AccessDeps {
  style: PathStyle;
  realpath?: (path: string) => Promise<string>;
}

/**
 * Where `target` (a path from a page) really is, when it's granted here. `grants` are the
 * files and folders this computer was given, each where it really was when it was given
 * (symlinks followed). The target, or the file a symlink leads to, must be a grant or inside
 * one; a grant that has since become a symlink (a synced folder can bring one) no longer
 * counts. Nothing on disk is looked at unless the path, as written, is inside a grant.
 */
export async function access(
  target: string,
  grants: readonly string[],
  { style, realpath = fsRealpath }: AccessDeps,
): Promise<Access> {
  const problem = pathProblem(target, style);
  const path = pathsOf(style).resolve(target);
  const named = grants.filter((grant) => isWithin(grant, path, style));
  const allowed = problem === null || (problem === 'network' && named.some(isNetwork));
  if (!allowed || named.length === 0) return { problem: 'notGranted' };
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    return { problem: 'missing' };
  }
  for (const grant of grants) {
    let root: string;
    try {
      root = await realpath(grant);
    } catch {
      continue;
    }
    // Still where it was granted (`isWithin` both ways: the same path, any case on Windows).
    if (!isWithin(root, grant, style) || !isWithin(grant, root, style)) continue;
    if (isWithin(root, real, style)) return { path: real };
  }
  return { problem: 'notGranted' };
}
