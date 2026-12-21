/**
 * A restricted person's copy of a database, as a doc of its own (a *projection*): sync
 * gives them this instead of the database doc, so hidden rows and properties never reach
 * their devices. The server keeps it current from the database (`writeProjection`, which
 * writes only what changed) and turns their edits to it into edits of the database
 * (`translateProjectedChange`).
 */
import { PageField, applyTextDiff } from '@workspace/core';
import * as Y from 'yjs';
import { metaMap, readProperties, readRow, rowsMap, schemaMap, viewsMap } from './doc';
import {
  cleanMetaField,
  cleanViewField,
  hiddenProperties,
  rowVisible,
  type DatabaseRules,
} from './rules';
import { RowField } from './schema';

type YMap = Y.Map<unknown>;

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Make `target`'s plain entries those of `entries` (setting only what differs). */
function syncPlain(target: YMap, entries: ReadonlyMap<string, unknown>): void {
  for (const key of [...target.keys()]) if (!entries.has(key)) target.delete(key);
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    if (!target.has(key) || !same(target.get(key), value)) target.set(key, value);
  }
}

/**
 * A row's (or any nested map's) entries copied into `target`, Y types kept as such. `keep`
 * says which entries of a nested map (by its key, then the entry's) are copied.
 */
function syncDeep(
  target: YMap,
  source: YMap,
  keep: (key: string, parent: string | null) => boolean = () => true,
  parent: string | null = null,
): void {
  for (const key of [...target.keys()]) {
    if (!source.has(key) || !keep(key, parent)) target.delete(key);
  }
  for (const [key, value] of source) {
    if (!keep(key, parent)) continue;
    const current = target.get(key);
    if (value instanceof Y.Text) {
      if (current instanceof Y.Text) applyTextDiff(current, value.toString());
      else target.set(key, new Y.Text(value.toString()));
    } else if (value instanceof Y.Map) {
      let map = current;
      if (!(map instanceof Y.Map)) target.set(key, (map = new Y.Map<unknown>()));
      syncDeep(map as YMap, value, keep, key);
    } else if (value instanceof Y.AbstractType) {
      // Not used in database docs: copied as plain data.
      const json: unknown = value.toJSON();
      if (!same(current, json)) target.set(key, json);
    } else if (!target.has(key) || !same(current, value)) {
      target.set(key, value);
    }
  }
}

/** For a row: its values (and their formatting) only for the properties seen. */
const valuesOnly =
  (visible: (propertyId: string) => boolean) => (key: string, parent: string | null) =>
    (parent !== RowField.values && parent !== RowField.rich) || visible(key);

function syncKeyed(
  target: Y.Map<YMap>,
  source: Y.Map<YMap>,
  write: (into: YMap, from: YMap, id: string) => void,
  keep: (from: YMap, id: string) => boolean,
): void {
  for (const id of [...target.keys()]) {
    const from = source.get(id);
    if (!from || !keep(from, id)) target.delete(id);
  }
  for (const [id, from] of source) {
    if (!(from instanceof Y.Map) || !keep(from, id)) continue;
    let into = target.get(id);
    if (!(into instanceof Y.Map)) target.set(id, (into = new Y.Map<unknown>()));
    write(into, from, id);
  }
}

/**
 * Bring `target` (a projection) up to date with `source` (the database) as `userId`,
 * restricted by `rules`, sees it. Writes only the differences, in one transaction. Returns
 * whether anything changed.
 */
export function writeProjection(
  source: Y.Doc,
  target: Y.Doc,
  rules: DatabaseRules,
  userId: string,
): boolean {
  const properties = readProperties(source);
  const hidden = hiddenProperties(properties, rules);
  const visible = (key: string) => !hidden.has(key);
  let changed = false;
  const onUpdate = () => (changed = true);
  target.on('update', onUpdate);
  try {
    target.transact(() => {
      syncKeyed(
        schemaMap(target),
        schemaMap(source),
        (into, from) => syncPlain(into, new Map(from.entries())),
        (_, id) => visible(id),
      );
      syncKeyed(
        viewsMap(target),
        viewsMap(source),
        (into, from) =>
          syncPlain(
            into,
            new Map(Array.from(from.entries(), ([k, v]) => [k, cleanViewField(k, v, hidden)])),
          ),
        () => true,
      );
      syncPlain(
        metaMap(target) as YMap,
        new Map(
          Array.from((metaMap(source) as YMap).entries(), ([k, v]) => [
            k,
            cleanMetaField(k, v, hidden),
          ]),
        ),
      );
      syncKeyed(
        rowsMap(target),
        rowsMap(source),
        (into, from) => syncDeep(into, from, valuesOnly(visible)),
        (from) => rowVisible(readRow(from), rules, properties, userId),
      );
    });
  } finally {
    target.off('update', onUpdate);
  }
  return changed;
}

/**
 * The rows `userId` sees under `rules`, by id (for which row pages they may open).
 */
export function visibleRowIds(source: Y.Doc, rules: DatabaseRules, userId: string): Set<string> {
  const properties = readProperties(source);
  const ids = new Set<string>();
  for (const [id, row] of rowsMap(source)) {
    if (row instanceof Y.Map && rowVisible(readRow(row), rules, properties, userId)) ids.add(id);
  }
  return ids;
}

/**
 * Turn a change to a projection (`before` → `after`, already checked against the person's
 * role) into the same change to the database (`base`): new rows, rows removed, and the
 * fields and visible values that changed. Values of properties the projection doesn't have
 * are left alone. Returns a reason when it can't be done (then nothing is written).
 */
export function translateProjectedChange(base: Y.Doc, before: Y.Doc, after: Y.Doc): string | null {
  const visible = new Set(schemaMap(after).keys());
  const baseRows = rowsMap(base);
  const was = rowsMap(before);
  const now = rowsMap(after);
  // Checked first: nothing is written unless all of it can be.
  for (const [id, row] of now) {
    if (!was.has(id) && baseRows.has(id)) return `a row that’s already there (${id})`;
    const old = was.get(id);
    for (const field of [RowField.values, RowField.rich]) {
      const before = old instanceof Y.Map ? old.get(field) : undefined;
      const after = row instanceof Y.Map ? row.get(field) : undefined;
      const a = before instanceof Y.Map ? (before.toJSON() as Record<string, unknown>) : {};
      const b = after instanceof Y.Map ? (after.toJSON() as Record<string, unknown>) : {};
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (!visible.has(key) && !same(a[key], b[key])) return `a value it doesn’t have (${key})`;
      }
    }
  }
  base.transact(() => {
    for (const [id, row] of now) {
      if (!(row instanceof Y.Map)) continue;
      const old = was.get(id);
      if (!(old instanceof Y.Map)) {
        const created = new Y.Map<unknown>();
        baseRows.set(id, created);
        syncDeep(
          created,
          row,
          valuesOnly((k) => visible.has(k)),
        );
        continue;
      }
      const into = baseRows.get(id);
      if (!(into instanceof Y.Map)) continue; // gone from the database meanwhile
      applyRowChange(into, old, row, visible);
    }
    for (const id of was.keys()) if (!now.has(id) && baseRows.has(id)) baseRows.delete(id);
  });
  return null;
}

/** The fields of one row that changed from `old` to `row`, made to `into`. */
function applyRowChange(into: YMap, old: YMap, row: YMap, visible: Set<string>): void {
  const keys = new Set([...old.keys(), ...row.keys()]);
  for (const key of keys) {
    const a = old.get(key);
    const b = row.get(key);
    if (key === PageField.title) {
      const next = b instanceof Y.Text ? b.toString() : '';
      if ((a instanceof Y.Text ? a.toString() : '') === next) continue;
      const title = into.get(key);
      if (title instanceof Y.Text) applyTextDiff(title, next);
      else into.set(key, new Y.Text(next));
      continue;
    }
    if (key === RowField.values || key === RowField.rich) {
      const before = a instanceof Y.Map ? (a.toJSON() as Record<string, unknown>) : {};
      const after = b instanceof Y.Map ? (b.toJSON() as Record<string, unknown>) : {};
      let map = into.get(key);
      for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (!visible.has(k) || same(before[k], after[k])) continue;
        if (!(map instanceof Y.Map)) into.set(key, (map = new Y.Map<unknown>()));
        if (after[k] === undefined) (map as YMap).delete(k);
        else (map as YMap).set(k, after[k]);
      }
      continue;
    }
    const plainA = a instanceof Y.AbstractType ? a.toJSON() : a;
    const plainB = b instanceof Y.AbstractType ? b.toJSON() : b;
    if (same(plainA, plainB)) continue;
    if (!row.has(key)) into.delete(key);
    else into.set(key, plainB);
  }
}
