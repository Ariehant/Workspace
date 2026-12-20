/**
 * Settings → Integrations → Activity: what happened with one's connected apps (connected,
 * disconnected and revoked, refused sign-ins, and when their data was read: searches,
 * previews, content for AI apps). Owners and admins can see everyone's.
 */
import { formatDateTime } from '@workspace/core';
import { Button } from '@workspace/ui';
import { Loader2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { ConnectedEventInfo, TeamApi } from './team';

const WORDS: Record<ConnectedEventInfo['action'], string> = {
  connected: 'Connected',
  disconnected: 'Disconnected',
  revoked: 'Disconnected and revoked access',
  refused: 'Sign-in refused',
  needs_auth: 'Needs a new sign-in',
  search: 'Searched',
  browse: 'Browsed',
  preview: 'Read a preview',
  context: 'Read for AI',
};

export function ActivityPanel({ team }: { team: TeamApi }) {
  const [events, setEvents] = useState<ConnectedEventInfo[] | null>(null);
  const [everyone, setEveryone] = useState(false);
  const [canSeeEveryone, setCanSeeEveryone] = useState(false);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    (before?: number) =>
      team.connectedActivity({ everyone, before }).then(
        (r) => {
          setCanSeeEveryone(r.canSeeEveryone);
          setEvents((old) => (before && old ? [...old, ...r.events] : r.events));
          setMore(r.events.length >= 100);
          setError(null);
        },
        (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
      ),
    [team, everyone],
  );
  useEffect(() => void load(), [load]);

  return (
    <div className="flex flex-col gap-2 p-4" data-testid="integrations-activity">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted">
          What your connected apps were used for: sign-ins, and each time their data was read.
        </p>
        {canSeeEveryone && (
          <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted">
            <input
              type="checkbox"
              checked={everyone}
              onChange={(e) => setEveryone(e.target.checked)}
            />
            Everyone’s
          </label>
        )}
      </div>
      {events === null && !error && <Loader2 size={16} className="animate-spin text-muted" />}
      {events?.length === 0 && <p className="text-sm text-faint">Nothing yet.</p>}
      {events && events.length > 0 && (
        <ul className="flex flex-col divide-y divide-line rounded-md border border-line">
          {events.map((e) => (
            <li
              key={e.id}
              className="flex flex-col px-3 py-1.5 text-sm"
              data-testid="activity-event"
            >
              <div className="flex items-baseline gap-2">
                <span className="font-medium">{e.app}</span>
                <span>
                  {WORDS[e.action]}
                  {e.count > 1 && ` ×${e.count}`}
                </span>
                <span className="ml-auto shrink-0 text-xs text-faint">{formatDateTime(e.at)}</span>
              </div>
              {(e.user || e.account || e.detail) && (
                <div className="truncate text-xs text-muted">
                  {[e.user, e.account, e.detail].filter(Boolean).join(' · ')}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {more && events && (
        <Button className="self-start" onClick={() => void load(events.at(-1)?.at)}>
          Older
        </Button>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
