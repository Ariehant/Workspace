/** The server's clip routes (`/api/clip`), and the popup's form values for them. */
import type { Session } from './auth';

export interface DatabaseInfo {
  id: string;
  title: string;
  icon: string | null;
}

export interface PropertyInfo {
  id: string;
  name: string;
  type:
    | 'select'
    | 'status'
    | 'multiSelect'
    | 'date'
    | 'person'
    | 'checkbox'
    | 'text'
    | 'number'
    | 'url';
  options?: { id: string; name: string; color: string }[];
}

export interface DatabaseDetails {
  id: string;
  title: string;
  properties: PropertyInfo[];
  people: { id: string; name: string }[];
  me: string;
}

export class SignedOut extends Error {}

async function call<T>(session: Session, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${session.server}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.status === 401) throw new SignedOut(String(json.message ?? 'Sign in again.'));
  if (!response.ok) throw new Error(String(json.message ?? `The server said ${response.status}.`));
  return json as T;
}

export const listDatabases = (session: Session) =>
  call<{ workspace: { id: string; name: string }; databases: DatabaseInfo[] }>(
    session,
    '/api/clip/databases',
  );

export const databaseDetails = (session: Session, id: string) =>
  call<DatabaseDetails>(session, `/api/clip/databases/${encodeURIComponent(id)}`);

export interface ClipRequest {
  databaseId: string;
  title: string;
  url: string;
  html?: string;
  text?: string;
  values: Record<string, unknown>;
}

export const saveClip = (session: Session, clip: ClipRequest) =>
  call<{ id: string; url: string }>(session, '/api/clip', clip);

/** A form field's value as the server takes it (`undefined`: leave it empty). */
export function valueOf(property: PropertyInfo, raw: string | string[] | boolean): unknown {
  if (Array.isArray(raw)) return raw.length ? raw : undefined;
  if (typeof raw === 'boolean') return raw || undefined;
  if (!raw) return undefined;
  switch (property.type) {
    case 'person':
      return [raw];
    case 'multiSelect':
      return [raw];
    case 'number': {
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    }
    default:
      return raw;
  }
}
