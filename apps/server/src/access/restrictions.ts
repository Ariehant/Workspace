/**
 * Row and field rules, per workspace, in memory: each ruled database's rules, and for each
 * of its rows the people it's "theirs" for (so row pages can be refused without loading
 * the database). Only ruled databases are tracked; everything else costs nothing.
 *
 * A row this process hasn't looked at yet (just added, by an update not read yet) is
 * *pending*: restricted people may not open its page until the database is read again.
 */
import {
  hasRules,
  hiddenProperties,
  readProperties,
  readRow,
  rowPeople,
  rowsMap,
  type DatabaseRules,
} from '@workspace/database';
import * as Y from 'yjs';

/** A row's people changed (null before: it wasn't known, so anyone may have had it). */
export interface RowChange {
  rowId: string;
  before: readonly string[] | null;
  after: readonly string[];
}

interface RowEntry {
  databaseId: string;
  /** Null: pending (not read yet). */
  people: readonly string[] | null;
  /** The log position its people last changed at (for devices that were away). */
  changedAt: number;
}

export class Restrictions {
  private readonly rules = new Map<string, DatabaseRules>();
  private readonly rows = new Map<string, RowEntry>();
  private readonly rowsOf = new Map<string, Set<string>>();
  /** Database -> its hidden fields with what's computed from them (read with its rows). */
  private readonly hidden = new Map<string, Set<string>>();
  /** Database -> people with a projection of it (stored docs). */
  private readonly projections = new Map<string, Set<string>>();

  /** The rules of a database, if it has any that restrict. */
  rulesOf(databaseId: string): DatabaseRules | undefined {
    return this.rules.get(databaseId);
  }

  isRuled(databaseId: string): boolean {
    return this.rules.has(databaseId);
  }

  ruled(): string[] {
    return [...this.rules.keys()];
  }

  /** Set (or with null, drop) a database's rules. */
  setRules(databaseId: string, rules: DatabaseRules | null): void {
    if (hasRules(rules)) {
      this.rules.set(databaseId, rules);
      this.hidden.delete(databaseId);
      return;
    }
    this.rules.delete(databaseId);
    this.hidden.delete(databaseId);
    for (const id of this.rowsOf.get(databaseId) ?? []) this.rows.delete(id);
    this.rowsOf.delete(databaseId);
  }

  /** The fields hidden from those restricted (formulas and rollups of hidden ones too). */
  hiddenOf(databaseId: string): ReadonlySet<string> {
    return this.hidden.get(databaseId) ?? new Set(this.rules.get(databaseId)?.hidden ?? []);
  }

  row(rowId: string): RowEntry | undefined {
    return this.rows.get(rowId);
  }

  rowIdsOf(databaseId: string): string[] {
    return [...(this.rowsOf.get(databaseId) ?? [])];
  }

  /**
   * Read a ruled database's rows (its doc as it is now, `seq` its log position): each
   * row's people, rows gone forgotten. Returns the rows whose people changed.
   */
  learn(databaseId: string, doc: Y.Doc, seq: number): RowChange[] {
    const rules = this.rules.get(databaseId);
    if (!rules) return [];
    const properties = readProperties(doc);
    this.hidden.set(databaseId, hiddenProperties(properties, rules));
    const changes: RowChange[] = [];
    const seen = new Set<string>();
    for (const [rowId, map] of rowsMap(doc)) {
      if (!(map instanceof Y.Map)) continue;
      seen.add(rowId);
      const people = rowPeople(readRow(map), rules, properties).sort();
      const entry = this.rows.get(rowId);
      if (entry && entry.people && same(entry.people, people)) continue;
      changes.push({ rowId, before: entry?.people ?? null, after: people });
      this.rows.set(rowId, { databaseId, people, changedAt: seq });
    }
    const known = this.rowsOf.get(databaseId) ?? new Set<string>();
    for (const id of known) if (!seen.has(id)) this.rows.delete(id);
    this.rowsOf.set(databaseId, seen);
    return changes;
  }

  /** Rows just added to a ruled database (not read yet): pending. */
  notePending(databaseId: string, rowIds: readonly string[], seq: number): void {
    let set = this.rowsOf.get(databaseId);
    if (!set) this.rowsOf.set(databaseId, (set = new Set()));
    for (const rowId of rowIds) {
      if (this.rows.has(rowId)) continue;
      this.rows.set(rowId, { databaseId, people: null, changedAt: seq });
      set.add(rowId);
    }
  }

  /** Every known row counts as changed at `seq` (after a restart: devices away catch up). */
  touchAll(seq: number): void {
    for (const entry of this.rows.values()) entry.changedAt = seq;
  }

  hasProjection(databaseId: string, userId: string): boolean {
    return this.projections.get(databaseId)?.has(userId) ?? false;
  }

  projectionsOf(databaseId: string): string[] {
    return [...(this.projections.get(databaseId) ?? [])];
  }

  addProjection(databaseId: string, userId: string): void {
    let set = this.projections.get(databaseId);
    if (!set) this.projections.set(databaseId, (set = new Set()));
    set.add(userId);
  }
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The rows a database update adds (keys set on its `rows` map), read from the update alone
 * (no doc): cheap enough to run on every append to a ruled database.
 */
export function rowsAddedBy(update: Uint8Array): string[] {
  try {
    const { structs } = Y.decodeUpdate(update);
    const ids: string[] = [];
    for (const struct of structs) {
      // Decoded without a doc, a top-level type's items name it (as a string).
      if (struct instanceof Y.Item && (struct.parent as unknown) === 'rows' && struct.parentSub) {
        ids.push(struct.parentSub);
      }
    }
    return ids;
  } catch {
    return [];
  }
}
