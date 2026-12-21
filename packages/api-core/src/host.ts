/**
 * What the `/v1` API needs from whoever serves it: the Workspace server (Postgres, people,
 * integrations, the search index) or the local hub (this computer's log). The routes and
 * `ApiView` only talk to these.
 */
import type { FileLinks, UploadedFile } from '@workspace/api-model';
import type * as Y from 'yjs';
import type { DatabaseRules } from '@workspace/database';

/** A role in a scope, lowest first (the server's `ScopeRole`). */
export type ApiRole = 'view' | 'comment' | 'create' | 'content' | 'edit' | 'full';

export const RANK: Record<ApiRole, number> = {
  view: 1,
  comment: 2,
  // A database's "can create pages": add rows, edit only one's own.
  create: 3,
  content: 4,
  edit: 5,
  full: 6,
};

export const atLeast = (role: ApiRole | undefined, needed: ApiRole) =>
  role !== undefined && RANK[role] >= RANK[needed];

export interface ApiCapabilities {
  readContent: boolean;
  updateContent: boolean;
  insertContent: boolean;
  readComments: boolean;
  insertComments: boolean;
  /** People: not at all, without their emails, or with them. */
  userInfo: 'none' | 'noEmail' | 'email';
}

/** Who calls: an integration (its bot user), or the apps on this computer. */
export interface ApiClient {
  /** Its bot user's id. */
  id: string;
  workspaceId: string;
  name: string;
  icon: string | null;
  capabilities: ApiCapabilities;
}

/** A part of the workspace with its own page tree (the server's `Scope`). */
export interface ApiScope {
  id: string;
  treeDoc: string;
}

/** Who may read and change what (the server's `WorkspaceAccess`). */
export interface ApiAccess {
  /** Scope id -> role, for the scopes `userId` has a role in. */
  roles(userId: string): ReadonlyMap<string, ApiRole>;
  scope(id: string): ApiScope | undefined;
  /** The scope a doc is in, if known. */
  placementOf(docId: string): string | undefined;
  /** The database a row belongs to, if known. */
  databaseOfRow(rowId: string): string | undefined;
  isMember(userId: string): boolean;
  /**
   * The row and field rules a database's rules restrict `userId` by (null: none, or they
   * may see everything). The API then reads the database as `projectSnapshot` shows it.
   */
  databaseRules?(userId: string, databaseId: string): DatabaseRules | null;
  /** May `userId` read this doc as the rules go? A hidden row's page or comments: no. */
  allowedByRules?(userId: string, docId: string): boolean;
}

export interface ApiPerson {
  id: string;
  name: string;
  avatar: string | null;
  email: string | null;
}

/** The host refused an edit (the client may not change this). */
export class ApiEditRefused extends Error {}

export interface ApiHost {
  docState(workspaceId: string, docId: string): Promise<Uint8Array | null>;
  /**
   * Change a doc as `userId` and store it (and send it to everyone connected). Throws
   * `ApiEditRefused` where `userId` may not. `null`: a trusted edit by the host itself
   * (giving blocks their ids). `scope`: where a new doc goes.
   */
  edit<T>(
    workspaceId: string,
    docId: string,
    userId: string | null,
    change: (doc: Y.Doc) => T,
    scope: string | null,
  ): Promise<T>;
  /** The database a row belongs to, from an index (null: not known). */
  locateRow(workspaceId: string, rowId: string): Promise<string | null>;
  /** Links to files and pages in objects. */
  links(workspaceId: string): Promise<FileLinks>;
  workspaceName(workspaceId: string): Promise<string>;
  /** The workspace's people (not disabled ones) and its bots. */
  people(workspaceId: string): Promise<ApiPerson[]>;
  bots(workspaceId: string): Promise<ApiClient[]>;
  /** Sent file uploads by id (a host without uploads has none). */
  uploads?(
    clientId: string,
    ids: string[],
  ): Promise<{ id: string; workspaceId: string; file: UploadedFile }[]>;
}
