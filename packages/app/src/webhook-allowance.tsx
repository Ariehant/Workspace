/**
 * Webhook addresses allowed on this device (a desktop whose workspace isn't synced sends
 * them itself). What someone typed here is allowed when they save; one that came with a
 * document (imported, or synced from someone else) is held, and shown as held, until it's
 * allowed here. With a server, the server decides (null).
 */
import { Button } from '@workspace/ui';
import { useEffect, useMemo, useState } from 'react';
import { useApp } from './context';
import type { WebhookAllowResult } from './platform';

export interface WebhookAllowance {
  allow(url: string): Promise<WebhookAllowResult>;
  allowed(urls: string[]): Promise<boolean[]>;
}

export function useWebhookAllowance(): WebhookAllowance | null {
  const { team, platform } = useApp();
  const local = platform.automations;
  return useMemo(
    () => (!team && local ? { allow: local.allowWebhook, allowed: local.webhooksAllowed } : null),
    [team, local],
  );
}

/**
 * Allow the addresses typed in this edit (in `after`, not in `before`): an error to show
 * (say, the person said no to a private address), or null.
 */
export async function allowTyped(
  allowance: WebhookAllowance | null,
  before: readonly string[],
  after: readonly string[],
): Promise<string | null> {
  if (!allowance) return null;
  for (const url of new Set(after)) {
    if (!url.trim() || before.includes(url)) continue;
    const result = await allowance.allow(url);
    if (!result.ok) return `${url}: ${result.error}`;
  }
  return null;
}

/** "Held" for an address that came with the document, with a way to allow it. */
export function HeldWebhook({ url, allowance }: { url: string; allowance: WebhookAllowance }) {
  // Which address the answer is for (a stale one isn't shown).
  const [answer, setAnswer] = useState<{ url: string; allowed: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void allowance.allowed([url]).then(([ok]) => live && setAnswer({ url, allowed: !!ok }));
    return () => {
      live = false;
    };
  }, [allowance, url]);
  if (answer?.url !== url || answer.allowed || !url.trim()) return null;
  return (
    <div
      className="flex flex-col gap-1.5 rounded-md border border-line bg-hover p-2 text-xs"
      data-testid="webhook-held"
    >
      <span>
        Not sent from this device: this address came with the document (imported or synced), it
        wasn’t set up here. Allow it only if you know where it goes.
      </span>
      <span className="flex items-center gap-2">
        <Button
          onClick={() =>
            allowance.allow(url).then((result) => {
              if (result.ok) setAnswer({ url, allowed: true });
              else setError(result.error);
            })
          }
        >
          Allow
        </Button>
        {error && <span className="text-danger">{error}</span>}
      </span>
    </div>
  );
}
