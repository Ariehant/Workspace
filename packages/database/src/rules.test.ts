import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  ROW_CREATOR,
  addProperty,
  addRow,
  addView,
  checkRestrictedChange,
  checkRowsOnlyChange,
  hiddenProperties,
  initDatabase,
  parseRules,
  projectSnapshot,
  readDatabase,
  readProperties,
  setCell,
  setMeta,
  setRowTitle,
  translateProjectedChange,
  visibleRowIds,
  writeProjection,
  type DatabaseRules,
} from './index';

const DB = 'db-1';

/** A team's task list: Ada's and Lin's rows, a Salary column and a formula over it. */
function tasks() {
  const doc = new Y.Doc();
  initDatabase(doc, { databaseId: DB });
  const assignee = addProperty(doc, { name: 'Assignee', type: 'person' });
  const salary = addProperty(doc, { name: 'Salary', type: 'number' });
  const bonus = addProperty(doc, {
    name: 'Bonus',
    type: 'formula',
    config: { expression: 'prop("Salary") * 0.1' },
  });
  const note = addProperty(doc, { name: 'Note', type: 'text' });
  const ada = addRow(doc, {
    actor: 'boss',
    title: 'Ada task',
    values: { [assignee]: ['ada'], [salary]: 100, [note]: 'a' },
  });
  const lin = addRow(doc, {
    actor: 'boss',
    title: 'Lin task',
    values: { [assignee]: ['lin'], [salary]: 200, [note]: 'b' },
  });
  const view = addView(doc, {
    viewSet: DB,
    name: 'By pay',
    type: 'table',
    config: {
      sorts: [{ propertyId: salary, direction: 'desc' }],
      filter: {
        type: 'group',
        id: 'g',
        conjunction: 'and',
        filters: [
          { type: 'rule', id: 'r1', propertyId: salary, operator: 'greaterThan', value: 150 },
          { type: 'rule', id: 'r2', propertyId: note, operator: 'isNotEmpty' },
        ],
      },
      groupBy: { propertyId: salary },
    },
  });
  const rules: DatabaseRules = { rows: [assignee], hidden: [salary], exempt: [] };
  return { doc, assignee, salary, bonus, note, ada, lin, view, rules };
}

describe('parseRules', () => {
  it('takes valid rules and refuses the rest', () => {
    expect(
      parseRules({ rows: ['p1', ROW_CREATOR], hidden: ['p2'], exempt: ['user:u1', 'group:g1'] }),
    ).toEqual({ rows: ['p1', ROW_CREATOR], hidden: ['p2'], exempt: ['user:u1', 'group:g1'] });
    expect(parseRules({})).toEqual({ rows: [], hidden: [], exempt: [] });
    expect(parseRules({ hidden: ['title'] })).toMatch(/title/);
    expect(parseRules({ exempt: ['bob'] })).toMatch(/exempt/);
    expect(parseRules({ rows: 'p1' })).toMatch(/rows/);
    expect(parseRules(null)).toMatch(/object/);
  });
});

describe('hiddenProperties', () => {
  it('hides formulas that read a hidden property, and never the title', () => {
    const { doc, salary, bonus } = tasks();
    const props = readProperties(doc);
    expect(hiddenProperties(props, { rows: [], hidden: [salary, 'title'], exempt: [] })).toEqual(
      new Set([salary, bonus]),
    );
  });
});

describe('projectSnapshot', () => {
  it('keeps only their rows, without hidden values or views that would tell', () => {
    const { doc, salary, bonus, note, ada, view, rules } = tasks();
    const seen = projectSnapshot(readDatabase(doc), rules, 'ada');
    expect(seen.rows.map((r) => r.id)).toEqual([ada]);
    expect(seen.rows[0]!.values[salary]).toBeUndefined();
    expect(seen.rows[0]!.values[note]).toBe('a');
    expect(seen.properties.map((p) => p.id)).not.toContain(salary);
    expect(seen.properties.map((p) => p.id)).not.toContain(bonus);
    const v = seen.views.find((x) => x.id === view)!;
    expect(v.sorts).toEqual([]);
    expect(v.groupBy).toBeNull();
    expect(v.filter!.filters.map((f) => f.id)).toEqual(['r2']);
  });

  it('rows by who made them', () => {
    const { doc } = tasks();
    const mine = addRow(doc, { actor: 'ada', title: 'Mine' });
    const seen = projectSnapshot(
      readDatabase(doc),
      { rows: [ROW_CREATOR], hidden: [], exempt: [] },
      'ada',
    );
    expect(seen.rows.map((r) => r.id)).toEqual([mine]);
  });
});

describe('writeProjection', () => {
  it('makes a doc with only what they may see, and writes only changes after', () => {
    const { doc, salary, note, ada, lin, rules } = tasks();
    const projection = new Y.Doc();
    expect(writeProjection(doc, projection, rules, 'ada')).toBe(true);
    const seen = readDatabase(projection);
    expect(seen.rows.map((r) => r.id)).toEqual([ada]);
    expect(seen.rows[0]!.values).toEqual(expect.not.objectContaining({ [salary]: 100 }));
    expect(seen.rows[0]!.title).toBe('Ada task');
    // Nothing of the hidden column or Lin's row is anywhere in the doc's bytes.
    const bytes = new TextDecoder().decode(Y.encodeStateAsUpdate(projection));
    expect(bytes).not.toContain('Lin task');
    expect(bytes).not.toContain('Salary');
    // Unchanged: nothing written.
    expect(writeProjection(doc, projection, rules, 'ada')).toBe(false);
    // A change to Lin's row (unseen) writes nothing; to Ada's, just that.
    setCell(doc, lin, note, 'changed', 'boss');
    expect(writeProjection(doc, projection, rules, 'ada')).toBe(false);
    setRowTitle(doc, ada, 'Ada task!', 'boss');
    expect(writeProjection(doc, projection, rules, 'ada')).toBe(true);
    expect(readDatabase(projection).rows[0]!.title).toBe('Ada task!');
    // Reassigned to Ada: Lin's row appears; settings follow.
    setCell(doc, lin, tasksAssignee(doc), ['ada'], 'boss');
    setMeta(doc, { description: 'Team tasks' });
    writeProjection(doc, projection, rules, 'ada');
    expect(
      readDatabase(projection)
        .rows.map((r) => r.id)
        .sort(),
    ).toEqual([ada, lin].sort());
    expect(readDatabase(projection).meta.description).toBe('Team tasks');
    expect(visibleRowIds(doc, rules, 'lin').size).toBe(0);
  });
});

const tasksAssignee = (doc: Y.Doc) => readProperties(doc).find((p) => p.name === 'Assignee')!.id;

describe('translateProjectedChange', () => {
  function projected() {
    const t = tasks();
    const projection = new Y.Doc();
    writeProjection(t.doc, projection, t.rules, 'ada');
    // The person's device has a copy of the projection.
    const device = new Y.Doc();
    Y.applyUpdate(device, Y.encodeStateAsUpdate(projection));
    return { ...t, projection, device };
  }

  /** The device makes a change; the server checks it and puts it in the database. */
  function push(p: ReturnType<typeof projected>, change: (doc: Y.Doc) => void) {
    const sv = Y.encodeStateVector(p.device);
    change(p.device);
    const update = Y.encodeStateAsUpdate(p.device, sv);
    expect(checkRowsOnlyChange(p.projection, update)).toBeNull();
    const before = new Y.Doc();
    Y.applyUpdate(before, Y.encodeStateAsUpdate(p.projection));
    Y.applyUpdate(p.projection, update);
    const problem = translateProjectedChange(p.doc, before, p.projection);
    // The database's change comes back into the projection as nothing new.
    writeProjection(p.doc, p.projection, p.rules, 'ada');
    return problem;
  }

  it('edits of seen values and titles land in the database; hidden values stay', () => {
    const p = projected();
    expect(
      push(p, (d) => {
        setCell(d, p.ada, p.note, 'edited', 'ada');
        setRowTitle(d, p.ada, 'Ada did it', 'ada');
      }),
    ).toBeNull();
    const row = readDatabase(p.doc).rows.find((r) => r.id === p.ada)!;
    expect(row.values[p.note]).toBe('edited');
    expect(row.values[p.salary]).toBe(100);
    expect(row.title).toBe('Ada did it');
  });

  it('a manager’s edit since is kept when the person changes another cell', () => {
    const p = projected();
    setCell(p.doc, p.ada, p.assignee, ['ada', 'boss'], 'boss');
    push(p, (d) => setCell(d, p.ada, p.note, 'x', 'ada'));
    expect(readDatabase(p.doc).rows.find((r) => r.id === p.ada)!.values[p.assignee]).toEqual([
      'ada',
      'boss',
    ]);
  });

  it('new rows are added, removed rows removed; a hidden row id can’t be taken', () => {
    const p = projected();
    let added = '';
    push(p, (d) => {
      added = addRow(d, { actor: 'ada', title: 'New', values: { [p.assignee]: ['ada'] } });
    });
    expect(readDatabase(p.doc).rows.find((r) => r.id === added)?.title).toBe('New');
    push(p, (d) => d.getMap('rows').delete(p.ada));
    expect(readDatabase(p.doc).rows.find((r) => r.id === p.ada)).toBeUndefined();
    expect(push(p, (d) => addRow(d, { actor: 'ada', id: p.lin, title: 'Mine now' }))).toMatch(
      /already/,
    );
    expect(readDatabase(p.doc).rows.find((r) => r.id === p.lin)!.title).toBe('Lin task');
  });
});

describe('checkRestrictedChange', () => {
  // As a client sends it: what its transaction changed.
  const change = (doc: Y.Doc, edit: (d: Y.Doc) => void) => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    const updates: Uint8Array[] = [];
    copy.on('update', (u: Uint8Array) => updates.push(u));
    edit(copy);
    return Y.mergeUpdates(updates);
  };

  it('allows their rows’ visible values, refuses hidden values and others’ rows', () => {
    const t = tasks();
    const ok = change(t.doc, (d) => setCell(d, t.ada, t.note, 'mine', 'ada'));
    expect(checkRestrictedChange(t.doc, ok, t.rules, 'ada')).toBeNull();
    const pay = change(t.doc, (d) => setCell(d, t.ada, t.salary, 999, 'ada'));
    expect(checkRestrictedChange(t.doc, pay, t.rules, 'ada')).toMatch(/hidden value/);
    const other = change(t.doc, (d) => setRowTitle(d, t.lin, 'hi', 'ada'));
    expect(checkRestrictedChange(t.doc, other, t.rules, 'ada')).toMatch(/don't see/);
    const sneaky = change(t.doc, (d) =>
      addRow(d, { actor: 'ada', title: 'x', values: { [t.salary]: 1, [t.assignee]: ['ada'] } }),
    );
    expect(checkRestrictedChange(t.doc, sneaky, t.rules, 'ada')).toMatch(/hidden value/);
    const fine = change(t.doc, (d) =>
      addRow(d, { actor: 'ada', title: 'x', values: { [t.assignee]: ['ada'] } }),
    );
    expect(checkRestrictedChange(t.doc, fine, t.rules, 'ada')).toBeNull();
  });
});
