/**
 * A database's row and field rules (server workspaces only): who sees which rows, which
 * fields are hidden, who always sees everything. The server keeps and enforces them; the
 * people they restrict never get hidden rows or fields on their devices.
 */
import {
  NO_RULES,
  ROW_CREATOR,
  TITLE_PROPERTY_ID,
  hasRules,
  type DatabaseRules,
  type Property,
} from '@workspace/database';
import { Button, Dialog, DialogContent } from '@workspace/ui';
import { EyeOff } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { GroupInfo, TeamApi } from '../team';
import { useDisplayContext } from './hooks';

export interface RulesState {
  /** The rules (for those who manage them; null otherwise or when there are none). */
  rules: DatabaseRules | null;
  /** The rules restrict the signed-in person here. */
  restricted: boolean;
  canManage: boolean;
}

/** A database's rules as the server tells this person; null while loading or offline. */
export function useDatabaseRules(team: TeamApi | null, databaseId: string) {
  const [state, setState] = useState<RulesState | null>(null);
  const load = useCallback(() => {
    if (!team) return;
    team.databaseRules(databaseId).then(setState, () => setState(null));
  }, [team, databaseId]);
  useEffect(load, [load]);
  return { state, reload: load };
}

/** "Rows by Assignee · 2 fields hidden": what the rules do, in a few words. */
export function rulesSummary(rules: DatabaseRules, properties: readonly Property[]): string {
  const name = (id: string) =>
    id === ROW_CREATOR ? 'Created by' : (properties.find((p) => p.id === id)?.name ?? 'a property');
  const parts: string[] = [];
  if (rules.rows.length) parts.push(`Rows by ${rules.rows.map(name).join(', ')}`);
  if (rules.hidden.length) {
    parts.push(`${rules.hidden.length} field${rules.hidden.length === 1 ? '' : 's'} hidden`);
  }
  return parts.join(' · ');
}

export function PermissionsDialog({
  databaseId,
  properties,
  team,
  onClose,
  onSaved,
}: {
  databaseId: string;
  properties: readonly Property[];
  team: TeamApi;
  onClose(): void;
  onSaved(): void;
}) {
  const ctx = useDisplayContext();
  const [rules, setRules] = useState<DatabaseRules | null>(null);
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    team.databaseRules(databaseId).then(
      (r) => setRules(r.rules ?? NO_RULES),
      (e: Error) => setError(e.message),
    );
    // Only managers of the workspace may list groups; without them, people only.
    team.groups().then(
      (r) => setGroups(r.groups),
      () => setGroups([]),
    );
  }, [team, databaseId]);

  const people = (ctx.people ?? [...ctx.users.keys()]).filter((id) => ctx.users.has(id));
  const personProperties = properties.filter((p) => p.type === 'person');
  const fields = properties.filter((p) => p.id !== TITLE_PROPERTY_ID);
  const toggle = (key: keyof DatabaseRules, value: string, on: boolean) =>
    setRules((r) => {
      const base = r ?? NO_RULES;
      const list = base[key].filter((v) => v !== value);
      return { ...base, [key]: on ? [...list, value] : list };
    });

  const save = async () => {
    if (!rules) return;
    setSaving(true);
    setError(null);
    try {
      await team.setDatabaseRules(databaseId, rules);
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const check = (key: keyof DatabaseRules, value: string, label: string, testId?: string) => (
    <label key={value} className="flex items-center gap-2 py-0.5">
      <input
        type="checkbox"
        checked={rules?.[key].includes(value) ?? false}
        onChange={(e) => toggle(key, value, e.target.checked)}
        data-testid={testId}
      />
      <span className="truncate">{label}</span>
    </label>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title="Permissions"
        className="w-[min(520px,calc(100vw-32px))]"
        data-testid="permissions-dialog"
      >
        <div className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto p-4 pt-2 text-sm">
          <p className="text-muted">
            People with edit access to this database always see everything. Everyone else (guests,
            “can edit content”, integrations and AI apps) sees only what you allow here. The server
            enforces it: hidden rows and fields never reach their devices.
          </p>
          {!rules && !error && <p className="text-faint">Loading…</p>}
          {rules && (
            <>
              <section>
                <h3 className="mb-1 font-medium">Rows</h3>
                <p className="mb-1 text-muted">
                  Others see only the rows where one of these includes them (none: every row).
                </p>
                {personProperties.map((p) => check('rows', p.id, p.name, `rows-${p.name}`))}
                {check('rows', ROW_CREATOR, 'Created by', 'rows-created-by')}
              </section>
              <section>
                <h3 className="mb-1 flex items-center gap-1 font-medium">
                  <EyeOff size={14} /> Hidden from others
                </h3>
                <p className="mb-1 text-muted">
                  Formulas and rollups that use a hidden field are hidden too.
                </p>
                {fields.map((p) => check('hidden', p.id, p.name, `hidden-${p.name}`))}
              </section>
              {(people.length > 0 || groups.length > 0) && (
                <section>
                  <h3 className="mb-1 font-medium">Always see everything</h3>
                  <div className="max-h-40 overflow-y-auto">
                    {groups.map((g) => check('exempt', `group:${g.id}`, `${g.name} (group)`))}
                    {people.map((id) =>
                      check('exempt', `user:${id}`, ctx.users.get(id) ?? 'Someone'),
                    )}
                  </div>
                </section>
              )}
            </>
          )}
          {error && (
            <p className="text-danger" role="alert">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!rules || saving}
              onClick={save}
              data-testid="permissions-save"
            >
              {rules && !hasRules(rules) ? 'Save (no rules)' : 'Save'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
