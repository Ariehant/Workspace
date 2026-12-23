/**
 * Access in memory, per workspace: the access model (scopes, entries, members, groups)
 * and every doc's placement, loaded once and kept current by this process. Sync
 * connections ask it per row, so it answers without touching the database (except to
 * place a new doc).
 *
 * One server process is assumed: another process's changes aren't seen until a reload
 * (Postgres LISTEN/NOTIFY would be the way to run several).
 */
import {
  MEMBERS_DOC_ID,
  checkCommentsChange,
  isCommentsDocId,
  isTreeDocId,
  parseProjectionDocId,
  projectionDocId,
} from '@workspace/core';
import {
  RowField,
  checkOwnRowsChange,
  checkRestrictedChange,
  checkRowsOnlyChange,
  cleanRules,
  isDatabaseDoc,
  readProperties,
  rowPeople,
  readRow,
  rowsMap,
  translateProjectedChange,
  writeProjection,
  type DatabaseRules,
} from '@workspace/database';
import * as Y from 'yjs';
import {
  contributes,
  type AccessModel,
  type PgStore,
  type Scope,
  type ScopeRole,
} from '@workspace/storage-remote';
import { verifySealedUpdate } from '@workspace/native/verify';
import { SCOPE_ENCRYPTED, type AccessScope, type DocPolicy } from '@workspace/sync';
import { Restrictions, rowsAddedBy, type RowChange } from './restrictions';
import { atLeast, rolesFor } from './roles';

export type Roles = ReadonlyMap<string, ScopeRole>;

/** What changed in a workspace's access (for the connections to catch up). */
export type AccessEvent =
  | { kind: 'model'; workspaceId: string }
  | { kind: 'moved'; workspaceId: string; docIds: string[]; from: string; to: string }
  /** A database's row and field rules changed. */
  | { kind: 'rules'; workspaceId: string; databaseId: string }
  /** Rows of a ruled database changed hands (whose they are). */
  | { kind: 'rows'; workspaceId: string; databaseId: string; changes: RowChange[] };

/** How the access layer stores the server's own updates (and sends them to the sockets). */
export type Append = (
  workspaceId: string,
  updates: { docId: string; data: Uint8Array }[],
  userId: string | null,
) => Promise<number[]>;

/** A translated edit of a restricted person, waiting to be stored with their push. */
interface Translation {
  databaseId: string;
  data: Uint8Array;
  /** The people of the rows it adds or changes (known once it's stored). */
  doc: Y.Doc;
}

/**
 * The role needed to write a doc: comments need "comment", everything else "edit". With
 * "content", databases (their rows only, see `checkUpdate`) and their rows' pages too; with
 * "create", databases (rows they make) and the pages of rows they made.
 */
export const roleToWrite = (docId: string): ScopeRole =>
  docId.startsWith('comments:') ? 'comment' : 'edit';

export class WorkspaceAccess {
  private model: AccessModel;
  private readonly roleCache = new Map<string, Map<string, ScopeRole>>();
  /** scope id -> its docs */
  private readonly docsOf = new Map<string, Set<string>>();
  /** Databases, and a row's page -> its database (as seen so far; for "content"). */
  private readonly databases = new Set<string>();
  private readonly rowOf = new Map<string, string>();
  /** Who made each row seen so far (for "create"). */
  private readonly creatorOf = new Map<string, string | null>();
  /** Row and field rules (see restrictions.ts). */
  readonly restrictions = new Restrictions();
  /** Whose each roles object is (rules depend on the person, not only their roles). */
  private readonly userOf = new WeakMap<Roles, string>();
  /** Restricted people's edits, translated for the database, until their push is stored. */
  private readonly translations = new WeakMap<Uint8Array, Translation>();
  /** Work on one projection at a time (making it, bringing it up to date). */
  private readonly projecting = new Map<string, Promise<unknown>>();

  constructor(
    readonly workspaceId: string,
    model: AccessModel,
    /** doc id -> scope id */
    private readonly placements: Map<string, string>,
    private readonly store: PgStore,
    private readonly append: Append,
    private readonly emit: (event: AccessEvent) => void = () => {},
  ) {
    this.model = model;
    for (const [docId, scopeId] of placements) this.docSet(scopeId).add(docId);
  }

  setModel(model: AccessModel) {
    this.model = model;
    this.roleCache.clear();
    // A new scope's tree doc is placed in it (in the database already).
    for (const scope of model.scopes) {
      if (!this.placements.has(scope.treeDoc)) this.setPlacement(scope.treeDoc, scope.id);
    }
  }

  scope(id: string): Scope | undefined {
    return this.model.scopes.find((s) => s.id === id);
  }

  /** Every scope's tree doc. */
  treeDocs(): string[] {
    return this.model.scopes.map((s) => s.treeDoc);
  }

  /** The scope whose page tree is `treeDoc`. */
  scopeOfTree(treeDoc: string): string | undefined {
    return this.model.scopes.find((s) => s.treeDoc === treeDoc)?.id;
  }

  get defaultScopeId(): string | null {
    return this.model.defaultScopeId;
  }

  isMember(userId: string): boolean {
    return this.model.members.some((m) => m.userId === userId);
  }

  /** The database a row belongs to, if known here (rows of databases looked into). */
  databaseOfRow(rowId: string): string | undefined {
    return this.rowOf.get(rowId);
  }

  /** An integration's bot (Phase 6 M5): not a person (no notifications, no private pages). */
  isBot(userId: string): boolean {
    return this.model.members.some((m) => m.userId === userId && m.role === 'bot');
  }

  /** Everyone in the workspace (guests too). */
  memberIds(): string[] {
    return this.model.members.map((m) => m.userId);
  }

  /** The workspace's owners and admins. */
  managerIds(): string[] {
    return this.model.members
      .filter((m) => m.role === 'owner' || m.role === 'admin')
      .map((m) => m.userId);
  }

  /**
   * Who can share what's in a scope: the people with full access to it, else (nobody has)
   * the workspace's owners and admins. Bots aside.
   */
  sharersOf(scopeId: string): string[] {
    const people = this.model.members.filter((m) => m.role !== 'bot').map((m) => m.userId);
    const full = people.filter((id) => atLeast(this.roles(id).get(scopeId), 'full'));
    return full.length ? full : this.managerIds();
  }

  roles(userId: string): Roles {
    let roles = this.roleCache.get(userId);
    if (!roles) {
      this.roleCache.set(userId, (roles = rolesFor(this.model, userId)));
      this.userOf.set(roles, userId);
    }
    return roles;
  }

  /** Whose these roles are (null: not made by `roles`, so nobody's in particular). */
  userOfRoles(roles: Roles): string | null {
    return this.userOf.get(roles) ?? null;
  }

  // --- Row and field rules ------------------------------------------------------------

  /**
   * Do a database's rules restrict the person with `roles`? Not those who may edit the
   * database (Edit or Full access) or the rules exempt; roles of nobody in particular are.
   */
  restrictedIn(roles: Roles, databaseId: string): boolean {
    const rules = this.restrictions.rulesOf(databaseId);
    if (!rules) return false;
    const userId = this.userOf.get(roles);
    if (!userId) return true;
    if (atLeast(roles.get(this.placements.get(databaseId) ?? ''), 'edit')) return false;
    if (rules.exempt.includes(`user:${userId}`)) return false;
    return !this.model.groups.some(
      (g) => g.userId === userId && rules.exempt.includes(`group:${g.groupId}`),
    );
  }

  /** The ruled databases the person with `roles` may open but is restricted in. */
  restrictedDatabases(roles: Roles): Map<string, DatabaseRules> {
    const out = new Map<string, DatabaseRules>();
    for (const id of this.restrictions.ruled()) {
      if (this.canReadPlain(roles, id) && this.restrictedIn(roles, id)) {
        out.set(id, this.restrictions.rulesOf(id)!);
      }
    }
    return out;
  }

  /** May someone restricted in `databaseId` by `rules` see its row `rowId`? */
  rowVisibleTo(userId: string | null, databaseId: string, rowId: string, rules?: DatabaseRules) {
    const r = rules ?? this.restrictions.rulesOf(databaseId);
    if (!r || r.rows.length === 0) return true;
    const people = this.restrictions.row(rowId)?.people;
    return !!userId && !!people && people.includes(userId);
  }

  /**
   * The API's view of the rules (see `ApiAccess`): the rules restricting `userId` in a
   * database, read as its projection.
   */
  databaseRules(userId: string, databaseId: string): DatabaseRules | null {
    const roles = this.roles(userId);
    return this.restrictedIn(roles, databaseId) ? this.restrictions.rulesOf(databaseId)! : null;
  }

  /** May `userId` read this doc as the rules go: not a hidden row's page or comments. */
  allowedByRules(userId: string, docId: string): boolean {
    if (this.restrictions.isRuled(docId)) return true;
    return this.allowedByRulesFor(this.roles(userId), docId);
  }

  /** Do the rules let the person with `roles` at this doc (a ruled database, or a row's page or comments)? */
  private allowedByRulesFor(roles: Roles, docId: string): boolean {
    if (this.restrictions.isRuled(docId)) return !this.restrictedIn(roles, docId);
    const pageId = isCommentsDocId(docId) ? docId.slice('comments:'.length) : docId;
    const row = this.restrictions.row(pageId);
    if (!row || !this.restrictedIn(roles, row.databaseId)) return true;
    return this.rowVisibleTo(this.userOf.get(roles) ?? null, row.databaseId, pageId);
  }

  /**
   * Load the rules of the workspace's databases and read the ruled ones' rows, and note
   * the projections stored (once, when the workspace is loaded).
   */
  async loadRules(): Promise<void> {
    const all = await this.store.databaseRules.all(this.workspaceId);
    const seq = await this.store.latestSeq(this.workspaceId);
    for (const [databaseId, rules] of all) {
      this.restrictions.setRules(databaseId, rules);
      if (!this.restrictions.isRuled(databaseId)) continue;
      const doc = await this.stateOf(databaseId);
      try {
        this.restrictions.learn(databaseId, doc, seq);
      } finally {
        doc.destroy();
      }
    }
    // Devices that were away while this process wasn't running catch up on every row.
    this.restrictions.touchAll(seq);
    for (const id of await this.store.docIdsWithPrefix(this.workspaceId, 'restricted:')) {
      const parsed = parseProjectionDocId(id);
      if (parsed) this.restrictions.addProjection(parsed.databaseId, parsed.userId);
    }
  }

  /** A database's rules changed (stored already): bring everything that depends on them along. */
  async rulesChanged(databaseId: string, rules: DatabaseRules | null): Promise<void> {
    this.restrictions.setRules(databaseId, rules);
    if (this.restrictions.isRuled(databaseId)) await this.refreshDatabase(databaseId);
  }

  /** Updates about to be appended to the log: rows they add to ruled databases are pending. */
  noteAppending(rows: readonly { docId: string; data: Uint8Array }[], seq: number): void {
    for (const row of rows) {
      if (!this.restrictions.isRuled(row.docId)) continue;
      const added = rowsAddedBy(row.data);
      if (added.length) this.restrictions.notePending(row.docId, added, seq);
    }
  }

  /**
   * A ruled database changed: read its rows again (telling the connections whose rows
   * changed hands) and bring every projection of it up to date.
   */
  async refreshDatabase(databaseId: string): Promise<void> {
    const rules = this.restrictions.rulesOf(databaseId);
    if (!rules) return;
    const seq = await this.store.latestSeq(this.workspaceId);
    const base = await this.stateOf(databaseId);
    try {
      const changes = this.restrictions.learn(databaseId, base, seq);
      if (changes.length) {
        this.emit({ kind: 'rows', workspaceId: this.workspaceId, databaseId, changes });
      }
      for (const userId of this.restrictions.projectionsOf(databaseId)) {
        // Someone no longer restricted keeps theirs (devices may still hold it) as it was.
        if (!this.restrictedIn(this.roles(userId), databaseId)) continue;
        await this.project(databaseId, userId, base);
      }
    } finally {
      base.destroy();
    }
  }

  /** Make (or bring up to date) the projections the person with `roles` is to be shown. */
  async prepare(roles: Roles): Promise<void> {
    const userId = this.userOf.get(roles);
    if (!userId) return;
    for (const databaseId of this.restrictedDatabases(roles).keys()) {
      await this.project(databaseId, userId);
    }
  }

  /** Write `userId`'s projection of a database: what changed since, or all of it the first time. */
  private project(databaseId: string, userId: string, base?: Y.Doc): Promise<void> {
    const id = projectionDocId(databaseId, userId);
    const previous = this.projecting.get(id) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        const rules = this.restrictions.rulesOf(databaseId);
        if (!rules) return;
        const source = base ?? (await this.stateOf(databaseId));
        const target = await this.stateOf(id);
        try {
          const updates: Uint8Array[] = [];
          target.on('update', (u: Uint8Array) => updates.push(u));
          writeProjection(source, target, rules, userId);
          if (updates.length)
            await this.append(
              this.workspaceId,
              [{ docId: id, data: Y.mergeUpdates(updates) }],
              null,
            );
          this.restrictions.addProjection(databaseId, userId);
        } finally {
          target.destroy();
          if (!base) source.destroy();
        }
      });
    this.projecting.set(id, next);
    void next.finally(() => {
      if (this.projecting.get(id) === next) this.projecting.delete(id);
    });
    return next;
  }

  /** Rules made valid for a database's properties as they are now. */
  async cleanRulesFor(databaseId: string, rules: DatabaseRules): Promise<DatabaseRules> {
    const doc = await this.stateOf(databaseId);
    try {
      return cleanRules(rules, readProperties(doc));
    } finally {
      doc.destroy();
    }
  }

  /** Every row of a database, by id (read from its stored state). */
  async rowIdsIn(databaseId: string): Promise<string[]> {
    const doc = await this.stateOf(databaseId);
    try {
      return [...rowsMap(doc).keys()];
    } finally {
      doc.destroy();
    }
  }

  /** The people a row of a database is "theirs" for, under its rules (for tests and routes). */
  async peopleOfRow(databaseId: string, rowId: string): Promise<string[]> {
    const rules = this.restrictions.rulesOf(databaseId);
    if (!rules) return [];
    const doc = await this.stateOf(databaseId);
    try {
      const map = rowsMap(doc).get(rowId);
      return map instanceof Y.Map ? rowPeople(readRow(map), rules, readProperties(doc)) : [];
    } finally {
      doc.destroy();
    }
  }

  placementOf(docId: string): string | undefined {
    return this.placements.get(docId);
  }

  docsIn(scopeId: string): string[] {
    return [...(this.docsOf.get(scopeId) ?? [])];
  }

  /**
   * May someone with `roles` read this doc? Row and field rules included: a restricted
   * person reads their projection of a ruled database (never the database itself), and
   * only the pages and comments of the rows they see.
   */
  canRead(roles: Roles, docId: string): boolean {
    if (docId === MEMBERS_DOC_ID) return true;
    const projection = parseProjectionDocId(docId);
    if (projection) {
      return (
        this.userOf.get(roles) === projection.userId &&
        this.restrictedIn(roles, projection.databaseId) &&
        this.canReadPlain(roles, projection.databaseId)
      );
    }
    return this.canReadPlain(roles, docId) && this.allowedByRulesFor(roles, docId);
  }

  /** `canRead` by scopes and roles alone. */
  /**
   * May `userId` be told about something in this doc (a notification, a digest line)?
   * What they can read; in a database whose rules restrict them, only about rows they see
   * and fields not hidden (`pageId` the row, `blockId` "prop:<property>").
   */
  mayKnow(
    userId: string,
    docId: string | null,
    pageId: string | null = null,
    blockId: string | null = null,
  ): boolean {
    if (!docId) return true;
    const roles = this.roles(userId);
    if (this.canRead(roles, docId)) return true;
    const rules = this.databaseRules(userId, docId);
    if (!rules || !this.canReadPlain(roles, docId)) return false;
    if (pageId && pageId !== docId && !this.rowVisibleTo(userId, docId, pageId, rules)) {
      return false;
    }
    return !(blockId?.startsWith('prop:') && this.hiddenFields(docId).has(blockId.slice(5)));
  }

  /** A ruled database's fields hidden from those restricted (with what's computed from them). */
  hiddenFields(databaseId: string): ReadonlySet<string> {
    return this.restrictions.hiddenOf(databaseId);
  }

  /** May they open this database at all, rules aside (restricted: as their projection)? */
  canReadDatabase(roles: Roles, databaseId: string): boolean {
    return this.canReadPlain(roles, databaseId);
  }

  /**
   * Is this doc in an end-to-end encrypted scope (its updates sealed: the server can't read
   * them)? One not placed yet would go to `hint`, else the default scope.
   */
  isSealed(docId: string, hint: string | null = null): boolean {
    let scopeId = this.placements.get(docId);
    if (scopeId === undefined) {
      scopeId = hint && this.scope(hint) ? hint : (this.model.defaultScopeId ?? undefined);
    }
    return scopeId !== undefined && (this.scope(scopeId)?.encrypted ?? false);
  }

  /**
   * The epoch a sealed push is sealed under, if it may be stored: signed for this
   * workspace and doc, by a live device of `userId`, under the doc's scope's current key.
   * (The store checks the epoch again, atomically with rotation.)
   */
  async checkSealed(
    userId: string,
    docId: string,
    update: Uint8Array,
    authors: Map<string, boolean>,
  ): Promise<number | null> {
    const scope = this.scope(this.placements.get(docId) ?? '');
    if (!scope?.encrypted) return null;
    const header = verifySealedUpdate(this.workspaceId, docId, update);
    if (!header || header.scope !== scope.id || header.epoch !== scope.epoch) return null;
    const key = Buffer.from(header.author).toString('hex');
    let ok = authors.get(key);
    if (ok === undefined) {
      const device = await this.store.e2e.deviceBySignKey(header.author);
      ok = !!device && device.userId === userId && device.revokedAt === null;
      authors.set(key, ok);
    }
    return ok ? header.epoch : null;
  }

  private canReadPlain(roles: Roles, docId: string): boolean {
    const scope = this.placements.get(docId);
    // Not placed yet: nothing is stored (a doc is placed by its first accepted write), so
    // opening it shows nothing; a new page's doc is opened before anyone writes to it.
    if (scope === undefined) return true;
    return atLeast(roles.get(scope), 'view');
  }

  /**
   * May someone with `roles` write this doc? A doc not placed yet goes to `hint` (a
   * scope of this workspace), else the workspace's default scope, if they may write there.
   */
  async canWrite(
    roles: Roles,
    docId: string,
    hint: string | null,
    userId: string | null = null,
  ): Promise<boolean> {
    if (docId === MEMBERS_DOC_ID) return false;
    const projection = parseProjectionDocId(docId);
    if (projection) {
      // Their own projection, as long as it's theirs to be shown; what they may change in
      // it is their role's (see `checkUpdate`).
      if (projection.userId !== userId || this.userOf.get(roles) !== userId) return false;
      if (!this.restrictedIn(roles, projection.databaseId)) return false;
      return this.canWritePlain(roles, projection.databaseId, null, userId);
    }
    // The database itself is written directly only by the server for them (the API),
    // checked row by row in `checkUpdate`; hidden rows' pages and comments not at all.
    if (!this.restrictions.isRuled(docId) && !this.allowedByRulesFor(roles, docId)) return false;
    return this.canWritePlain(roles, docId, hint, userId);
  }

  private async canWritePlain(
    roles: Roles,
    docId: string,
    hint: string | null,
    userId: string | null,
  ): Promise<boolean> {
    const needed = roleToWrite(docId);
    let scope = this.placements.get(docId);
    if (scope === undefined) {
      const target = hint && this.scope(hint) ? hint : this.model.defaultScopeId;
      if (!target) return false;
      const role = roles.get(target);
      // A new row's page, in a database they may add rows to (with "create", their row).
      const allowed =
        atLeast(role, needed) ||
        (role === 'content' && (await this.isRowIn(target, docId))) ||
        (role === 'create' && (await this.isOwnRowIn(target, docId, userId)));
      if (!allowed) return false;
      scope = await this.store.scopes.place(this.workspaceId, docId, target);
      this.setPlacement(docId, scope);
      return true;
    }
    const role = roles.get(scope);
    if (atLeast(role, needed)) return true;
    if (role === 'create') {
      return (await this.isDatabase(docId)) || (await this.isOwnRowIn(scope, docId, userId));
    }
    if (role !== 'content') return false;
    return (await this.isDatabase(docId)) || (await this.isRowIn(scope, docId));
  }

  /**
   * The scopes `userId` has a role in, as sync tells the client. Someone else's private
   * pages, opened to them, are pages shared with them.
   */
  accessScopes(roles: Roles, userId: string): AccessScope[] {
    return this.model.scopes
      .filter((s) => roles.has(s.id))
      .map((s) => ({
        id: s.id,
        kind: s.kind === 'private' && s.ownerId !== userId ? 'shared' : s.kind,
        name: s.name,
        treeDoc: s.treeDoc,
        parent: s.parentId ?? '',
        role: roles.get(s.id)!,
        ...(s.encrypted ? { flags: SCOPE_ENCRYPTED } : {}),
      }));
  }

  /** A connection's policy for `roles` (placements stay live: new docs are seen). */
  policy(roles: Roles, userId: string): DocPolicy {
    // Devices this connection's sealed pushes were signed by (a revoked one is a new policy).
    const authors = new Map<string, boolean>();
    return {
      sealed: (docId, hint) => this.isSealed(docId, hint),
      checkSealed: (docId, update) => this.checkSealed(userId, docId, update, authors),
      canRead: (docId) => this.canRead(roles, docId),
      canWrite: (docId, hint) => this.canWrite(roles, docId, hint, userId),
      checkUpdate: (docId, update, earlier) =>
        this.checkUpdate(roles, userId, docId, update, earlier),
      // A restricted person's copy of a ruled database is their projection.
      storedAs: (docId) =>
        this.restrictions.isRuled(docId) && this.restrictedIn(roles, docId)
          ? projectionDocId(docId, userId)
          : docId,
      shownAs: (storedId) => {
        const projection = parseProjectionDocId(storedId);
        return projection && projection.userId === userId ? projection.databaseId : null;
      },
      accepted: (items) => this.storeTranslations(items, userId),
    };
  }

  /** Store the database edits that a restricted person's stored pushes translate to. */
  private async storeTranslations(
    items: { docId: string; update: Uint8Array }[],
    userId: string,
  ): Promise<void> {
    for (const item of items) {
      const t = this.translations.get(item.update);
      if (!t) continue;
      this.translations.delete(item.update);
      try {
        const [seq] = await this.append(
          this.workspaceId,
          [{ docId: t.databaseId, data: t.data }],
          userId,
        );
        // Their new rows' pages may be written right away; rows they gave away go.
        const changes = this.restrictions.learn(t.databaseId, t.doc, seq ?? 0);
        this.learnRows(t.databaseId, t.doc);
        if (changes.length) {
          this.emit({
            kind: 'rows',
            workspaceId: this.workspaceId,
            databaseId: t.databaseId,
            changes,
          });
        }
      } finally {
        t.doc.destroy();
      }
    }
  }

  /**
   * What an update contains, where the role allows only some changes: a comments doc
   * takes the sender's own threads, comments, reactions and decisions (see
   * `checkCommentsChange`); a database written with "content" takes changes to its rows
   * only (see `checkRowsOnlyChange`), and with "create" to the sender's own rows (see
   * `checkOwnRowsChange`). Other docs aren't looked into.
   */
  async checkUpdate(
    roles: Roles,
    userId: string,
    docId: string,
    update: Uint8Array,
    earlier: Uint8Array[],
  ): Promise<boolean> {
    const projection = parseProjectionDocId(docId);
    if (projection) {
      return this.checkProjected(roles, userId, projection.databaseId, docId, update, earlier);
    }
    const scope = this.placements.get(docId) ?? '';
    const role = roles.get(scope);
    // The server writing a ruled database for someone it restricts (the API): only what
    // their role allows, and only their rows' visible values.
    const rules = this.restrictedIn(roles, docId) ? this.restrictions.rulesOf(docId) : undefined;
    if (rules) {
      if (role !== 'content' && role !== 'create') return false;
      const before = await this.stateOf(docId, earlier);
      try {
        const problem =
          (role === 'create'
            ? checkOwnRowsChange(before, update, userId)
            : checkRowsOnlyChange(before, update)) ??
          checkRestrictedChange(before, update, rules, userId);
        if (problem !== null) return false;
        Y.applyUpdate(before, update);
        this.learnRows(docId, before);
        return true;
      } finally {
        before.destroy();
      }
    }
    const comments = isCommentsDocId(docId);
    const rowsRole = role === 'content' || role === 'create';
    if (!comments && (!rowsRole || (await this.isRowIn(scope, docId)))) return true;
    const before = await this.stateOf(docId, earlier);
    try {
      if (comments) {
        const problem = checkCommentsChange(before, update, {
          userId,
          canEdit: atLeast(role, 'edit'),
          canManage: atLeast(role, 'full'),
        });
        return problem === null;
      }
      if (!isDatabaseDoc(before)) return false;
      const problem =
        role === 'create'
          ? checkOwnRowsChange(before, update, userId)
          : checkRowsOnlyChange(before, update);
      if (problem !== null) return false;
      // Its new rows' pages may be written next (in this push, before it's stored).
      Y.applyUpdate(before, update);
      this.learnRows(docId, before);
      return true;
    } finally {
      before.destroy();
    }
  }

  /**
   * A restricted person's change to their projection: what their role allows there (as
   * for the database), then translated to the database's own change, which is stored
   * along with the push (see `storeTranslations`).
   */
  private async checkProjected(
    roles: Roles,
    userId: string,
    databaseId: string,
    docId: string,
    update: Uint8Array,
    earlier: Uint8Array[],
  ): Promise<boolean> {
    const rules = this.restrictions.rulesOf(databaseId);
    const role = roles.get(this.placements.get(databaseId) ?? '');
    if (!rules || (role !== 'content' && role !== 'create')) return false;
    const before = await this.stateOf(docId, earlier);
    const after = new Y.Doc();
    const base = await this.stateOf(databaseId);
    let kept = false;
    try {
      const problem =
        role === 'create'
          ? checkOwnRowsChange(before, update, userId)
          : checkRowsOnlyChange(before, update);
      if (problem !== null) return false;
      Y.applyUpdate(after, Y.encodeStateAsUpdate(before));
      Y.applyUpdate(after, update);
      // Earlier changes of the same push aren't in the database yet: as if they were.
      for (const u of earlier) {
        const t = this.translations.get(u);
        if (t) Y.applyUpdate(base, t.data);
      }
      const baseBefore = Y.encodeStateAsUpdate(base);
      const changes: Uint8Array[] = [];
      base.on('update', (u: Uint8Array) => changes.push(u));
      if (translateProjectedChange(base, before, after) !== null) return false;
      if (changes.length === 0) return true;
      const data = Y.mergeUpdates(changes);
      // The same checks as their own edit of the database would get.
      const check = new Y.Doc();
      try {
        Y.applyUpdate(check, baseBefore);
        if (checkRestrictedChange(check, data, rules, userId) !== null) return false;
      } finally {
        check.destroy();
      }
      this.translations.set(update, { databaseId, data, doc: base });
      kept = true;
      return true;
    } finally {
      before.destroy();
      after.destroy();
      if (!kept) base.destroy();
    }
  }

  /** A doc's stored state, with `earlier` updates (of the same push) on top. */
  private async stateOf(docId: string, earlier: Uint8Array[] = []): Promise<Y.Doc> {
    const doc = new Y.Doc();
    const state = await this.store.docState(this.workspaceId, docId);
    if (state) Y.applyUpdate(doc, state);
    for (const u of earlier) Y.applyUpdate(doc, u);
    return doc;
  }

  /** Is this doc a database (from its stored state)? */
  isDatabaseDoc(docId: string): Promise<boolean> {
    return this.isDatabase(docId);
  }

  private async isDatabase(docId: string): Promise<boolean> {
    if (this.databases.has(docId)) return true;
    const doc = await this.stateOf(docId);
    try {
      if (!isDatabaseDoc(doc)) return false;
      this.databases.add(docId);
      this.learnRows(docId, doc);
      return true;
    } finally {
      doc.destroy();
    }
  }

  /** Note a database's rows: which database each is in, and who made it. */
  private learnRows(databaseId: string, doc: Y.Doc): void {
    for (const [rowId, row] of rowsMap(doc)) {
      this.rowOf.set(rowId, databaseId);
      const by = row.get(RowField.createdBy);
      this.creatorOf.set(rowId, typeof by === 'string' ? by : null);
    }
  }

  /** Is `docId` the page of a row `userId` made, in a database in `scopeId`? */
  private async isOwnRowIn(
    scopeId: string,
    docId: string,
    userId: string | null,
  ): Promise<boolean> {
    if (!userId || !(await this.isRowIn(scopeId, docId))) return false;
    return this.creatorOf.get(docId) === userId;
  }

  /**
   * Is `docId` the page of a row of a database in `scopeId`? Rows not seen yet are looked
   * for in the scope's databases (only for someone with "content", on a miss).
   */
  private async isRowIn(scopeId: string, docId: string): Promise<boolean> {
    const known = this.rowOf.get(docId);
    if (known !== undefined) return this.placements.get(known) === scopeId;
    for (const id of this.docsIn(scopeId)) {
      if (id === docId || isCommentsDocId(id) || isTreeDocId(id)) continue;
      await this.isDatabase(id);
      if (this.rowOf.has(docId)) break;
    }
    const database = this.rowOf.get(docId);
    return database !== undefined && this.placements.get(database) === scopeId;
  }

  /**
   * A replica connecting: it holds the docs of the scopes it `known`s, as of log
   * position `cursor`. What should it lose, and get whole?
   */
  async reconcile(
    roles: Roles,
    known: readonly string[],
    cursor: number,
    deviceId: string | null = null,
  ): Promise<{ gained: string[]; lost: string[]; lostScopes: string[] }> {
    const readable = (scopeId: string | null | undefined) =>
      !!scopeId && atLeast(roles.get(scopeId), 'view');
    const had = new Set(known);
    const now = new Set([...roles.keys()].filter((id) => readable(id)));
    const gained = new Set<string>();
    const lost = new Set<string>();
    for (const id of now) if (!had.has(id)) for (const doc of this.docsIn(id)) gained.add(doc);
    const lostScopes = [...had].filter((id) => !now.has(id));
    for (const id of lostScopes) for (const doc of this.docsIn(id)) lost.add(doc);
    // Docs moved between scopes while it was away.
    for (const move of await this.store.scopes.movesSince(this.workspaceId, cursor)) {
      const current = this.placements.get(move.docId);
      if (readable(current)) {
        if (!had.has(move.fromScope ?? '') || !readable(move.fromScope)) gained.add(move.docId);
      } else if (had.has(move.fromScope ?? '')) {
        lost.add(move.docId);
      }
    }
    for (const doc of gained) lost.delete(doc);
    await this.reconcileRules(roles, cursor, deviceId, gained, lost);
    return { gained: [...gained], lost: [...lost], lostScopes };
  }

  /**
   * Row and field rules for a replica connecting: a ruled database it holds in the wrong
   * form (the whole database for someone restricted, or a projection for someone who no
   * longer is) is taken away and sent again; restricted, it loses the pages of rows it
   * no longer sees and gets those of rows it now does (changed while it was away).
   */
  private async reconcileRules(
    roles: Roles,
    cursor: number,
    deviceId: string | null,
    gained: Set<string>,
    lost: Set<string>,
  ): Promise<void> {
    const ruled = this.restrictions.ruled().filter((id) => this.canReadPlain(roles, id));
    if (ruled.length === 0) return;
    const userId = this.userOf.get(roles) ?? null;
    const held = deviceId
      ? await this.store.databaseRules.deviceForms(this.workspaceId, deviceId)
      : new Map<string, boolean>();
    for (const databaseId of ruled) {
      const restricted = this.restrictedIn(roles, databaseId);
      // Never noted: it has the whole database, if anything.
      const swapped = (held.get(databaseId) ?? false) !== restricted;
      if (swapped) {
        lost.add(databaseId);
        gained.add(databaseId);
        if (deviceId) {
          await this.store.databaseRules.setDeviceForm(
            this.workspaceId,
            deviceId,
            databaseId,
            restricted,
          );
        }
      }
      if (!restricted) continue;
      for (const rowId of this.restrictions.rowIdsOf(databaseId)) {
        const visible = this.rowVisibleTo(userId, databaseId, rowId);
        const changed = (this.restrictions.row(rowId)?.changedAt ?? 0) > cursor;
        const docs = [rowId, `comments:${rowId}`];
        // A hidden row's page goes if it may be there: its people changed while the device
        // was away, or the device had the whole database (and so maybe every page).
        for (const d of docs) {
          if (!visible) {
            if (!changed && !swapped) continue;
            lost.add(d);
            gained.delete(d);
          } else if (changed) gained.add(d);
        }
      }
    }
  }

  /**
   * Row and field rules for a partial client (the web app) connecting: what its offline
   * copies must lose (a ruled database kept in the wrong form, pages of rows it doesn't
   * see). Its device is noted like a replica's.
   */
  async reconcilePartial(roles: Roles, deviceId: string | null): Promise<string[]> {
    const gained = new Set<string>();
    const lost = new Set<string>();
    await this.reconcileRules(roles, Number.MAX_SAFE_INTEGER, deviceId, gained, lost);
    return [...lost];
  }

  /** Note the form a device was just sent a ruled database in (see `reconcileRules`). */
  async noteDeviceForm(deviceId: string, databaseId: string, projected: boolean): Promise<void> {
    await this.store.databaseRules.setDeviceForm(this.workspaceId, deviceId, databaseId, projected);
  }

  /** Docs moved between scopes (placements changed in the database already). */
  moved(docIds: readonly string[], to: string) {
    for (const docId of docIds) this.setPlacement(docId, to);
  }

  private setPlacement(docId: string, scopeId: string) {
    const previous = this.placements.get(docId);
    if (previous) this.docsOf.get(previous)?.delete(docId);
    this.placements.set(docId, scopeId);
    this.docSet(scopeId).add(docId);
  }

  private docSet(scopeId: string): Set<string> {
    let set = this.docsOf.get(scopeId);
    if (!set) this.docsOf.set(scopeId, (set = new Set()));
    return set;
  }
}

export interface AccessServiceOptions {
  /**
   * Store the server's own updates (projections, restricted people's translated edits)
   * and send them to the sockets. Default: straight to the log (nobody is told).
   */
  append?: Append;
  /** Wait this long after a ruled database changes before updating its projections. */
  projectDelayMs?: number;
  onError?: (error: unknown, workspaceId: string) => void;
}

export class AccessService {
  private readonly workspaces = new Map<string, Promise<WorkspaceAccess>>();
  /** The same, once loaded (for what must be answered without waiting). */
  private readonly loaded = new Map<string, WorkspaceAccess>();
  private readonly listeners = new Set<(event: AccessEvent) => void>();
  private append: Append;
  /** Projections to update: workspace -> how far its log was looked at, and a timer. */
  private readonly following = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();

  constructor(
    private readonly store: PgStore,
    private readonly options: AccessServiceOptions = {},
  ) {
    this.append =
      options.append ??
      ((workspaceId, updates, userId) =>
        store.appendUpdates(
          workspaceId,
          updates.map((u) => ({ ...u, deviceId: 'server', userId })),
        ));
  }

  /** Where the server's own updates go (set once the sync endpoint runs). */
  setAppend(append: Append): void {
    this.append = append;
  }

  private afterChange: ((workspaceId: string) => Promise<void>) | null = null;

  /** Called after every access change (loaded workspace or not): encrypted scopes' keys. */
  setAfterChange(afterChange: (workspaceId: string) => Promise<void>): void {
    this.afterChange = afterChange;
  }

  workspace(workspaceId: string): Promise<WorkspaceAccess> {
    let loading = this.workspaces.get(workspaceId);
    if (!loading) {
      loading = (async () => {
        const [model, placements, seq] = await Promise.all([
          this.loadModel(workspaceId),
          this.store.scopes.placements(workspaceId),
          this.store.latestSeq(workspaceId),
        ]);
        const access = new WorkspaceAccess(
          workspaceId,
          model,
          placements,
          this.store,
          (w, updates, userId) => this.append(w, updates, userId),
          (event) => this.emit(event),
        );
        await access.loadRules();
        // Changes from here on bring projections along (see `schedule`).
        if (!this.following.has(workspaceId)) this.following.set(workspaceId, seq);
        this.loaded.set(workspaceId, access);
        return access;
      })();
      loading.catch(() => this.workspaces.delete(workspaceId));
      this.workspaces.set(workspaceId, loading);
    }
    return loading;
  }

  /**
   * Updates about to be appended to a workspace's log (called by the sync hub before they
   * reach anyone): rows they add to ruled databases are pending until read.
   */
  appending(
    workspaceId: string,
    rows: readonly { docId: string; data: Uint8Array; sealedEpoch?: number }[],
  ): void {
    const plain = rows.filter((r) => r.sealedEpoch === undefined);
    this.loaded.get(workspaceId)?.noteAppending(plain, Number.MAX_SAFE_INTEGER);
  }

  /** A workspace's log grew: soon, bring the projections of the ruled databases that changed along. */
  schedule(workspaceId: string): void {
    const access = this.loaded.get(workspaceId);
    if (!access || access.restrictions.ruled().length === 0) return;
    if (this.timers.has(workspaceId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(workspaceId);
      void this.follow(workspaceId);
    }, this.options.projectDelayMs ?? 300);
    timer.unref?.();
    this.timers.set(workspaceId, timer);
  }

  /** Bring a workspace's projections up to date now (one run at a time). */
  follow(workspaceId: string): Promise<void> {
    const current = this.running.get(workspaceId);
    if (current) {
      this.again.add(workspaceId);
      return current;
    }
    const job = (async () => {
      try {
        do {
          this.again.delete(workspaceId);
          await this.followOnce(workspaceId);
        } while (this.again.has(workspaceId));
      } catch (error) {
        this.options.onError?.(error, workspaceId);
      } finally {
        this.running.delete(workspaceId);
      }
    })();
    this.running.set(workspaceId, job);
    return job;
  }

  private async followOnce(workspaceId: string): Promise<void> {
    const access = await this.workspace(workspaceId);
    for (;;) {
      const from = this.following.get(workspaceId) ?? 0;
      const { docIds, lastSeq } = await this.store.search.changedSince(workspaceId, from, 5000);
      if (docIds.length === 0) return;
      for (const id of docIds) {
        if (access.restrictions.isRuled(id)) await access.refreshDatabase(id);
      }
      this.following.set(workspaceId, lastSeq);
    }
  }

  /** Set (or with null, remove) a database's row and field rules, and apply them everywhere. */
  async setRules(
    workspaceId: string,
    databaseId: string,
    rules: DatabaseRules | null,
    by: string | null,
  ): Promise<DatabaseRules | null> {
    const access = await this.workspace(workspaceId);
    const clean = rules ? await access.cleanRulesFor(databaseId, rules) : null;
    if (clean && (clean.rows.length > 0 || clean.hidden.length > 0)) {
      await this.store.databaseRules.set(workspaceId, databaseId, clean, by);
    } else {
      await this.store.databaseRules.remove(workspaceId, databaseId);
    }
    await access.rulesChanged(databaseId, clean);
    this.emit({ kind: 'rules', workspaceId, databaseId });
    return access.restrictions.rulesOf(databaseId) ?? null;
  }

  /** The scopes someone may read (for filtering search and other REST results). */
  async readableScopes(workspaceId: string, userId: string): Promise<string[]> {
    const access = await this.workspace(workspaceId);
    return [...access.roles(userId)].filter(([, r]) => atLeast(r, 'view')).map(([id]) => id);
  }

  onChange(listener: (event: AccessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Scopes, entries, members or groups changed: reload, and tell the connections. */
  async changed(workspaceId: string): Promise<void> {
    if (this.workspaces.has(workspaceId)) {
      const access = await this.workspace(workspaceId);
      access.setModel(await this.loadModel(workspaceId));
      this.emit({ kind: 'model', workspaceId });
    }
    if (this.afterChange) {
      void this.afterChange(workspaceId).catch((error: unknown) =>
        this.options.onError?.(error, workspaceId),
      );
    }
  }

  /**
   * The access model, after giving everyone who may add pages their private pages (someone
   * who just joined, or became an Editor). Guests, commenters and viewers have none.
   */
  private async loadModel(workspaceId: string): Promise<AccessModel> {
    const model = await this.store.scopes.model(workspaceId);
    const missing = model.members.filter(
      (m) =>
        contributes(m) && !model.scopes.some((s) => s.kind === 'private' && s.ownerId === m.userId),
    );
    if (missing.length === 0) return model;
    for (const m of missing) await this.store.scopes.privateScope(workspaceId, m.userId);
    return this.store.scopes.model(workspaceId);
  }

  /** Docs moved to another scope (already recorded in the database). */
  async moved(workspaceId: string, docIds: string[], from: string, to: string): Promise<void> {
    if (!this.workspaces.has(workspaceId)) return;
    const access = await this.workspace(workspaceId);
    // A move can come with a new scope (sharing a page): the model first.
    access.setModel(await this.loadModel(workspaceId));
    access.moved(docIds, to);
    this.emit({ kind: 'moved', workspaceId, docIds, from, to });
  }

  private emit(event: AccessEvent) {
    for (const listener of this.listeners) listener(event);
  }
}
