/**
 * A restricted person's copy of a database (row and field rules, see
 * `@workspace/database`'s projection.ts): a doc of its own, kept by the server and shown to
 * that person under the database's id. Nobody else ever reads it.
 */
export const RESTRICTED_PREFIX = 'restricted:';

/** The id of `userId`'s copy of the database `databaseId`. */
export const projectionDocId = (databaseId: string, userId: string): string =>
  `${RESTRICTED_PREFIX}${databaseId}:${userId}`;

export const isProjectionDocId = (docId: string): boolean => docId.startsWith(RESTRICTED_PREFIX);

/** The database and person of a projection's id, or null if it isn't one. */
export function parseProjectionDocId(docId: string): { databaseId: string; userId: string } | null {
  if (!isProjectionDocId(docId)) return null;
  const rest = docId.slice(RESTRICTED_PREFIX.length);
  const at = rest.lastIndexOf(':');
  if (at <= 0 || at === rest.length - 1) return null;
  return { databaseId: rest.slice(0, at), userId: rest.slice(at + 1) };
}
