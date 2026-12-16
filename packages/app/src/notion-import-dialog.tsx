import { Button, Dialog, DialogContent } from '@workspace/ui';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import type { NotionCheck, NotionImportPlatform } from './platform';

const field =
  'h-8 w-full rounded-md border border-line bg-transparent px-2 text-sm text-fg outline-none focus:border-accent';
const INTEGRATIONS_URL = 'https://www.notion.so/profile/integrations';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Import from Notion, connected: make an integration, share pages with it, paste its token,
 * check what it sees, then import. The whole workspace comes across with its databases'
 * properties (formulas, relations, rollups, status groups), not only its text. The token is
 * used for this import only.
 */
export function NotionImportDialog({
  notion,
  tree,
  onClose,
}: {
  notion: NotionImportPlatform;
  tree?: string;
  onClose(): void;
}) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<NotionCheck | null>(null);
  const found = check?.ok ? check : null;

  const run = async () => {
    const value = token.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      if (!found) {
        setCheck(await notion.check(value));
        return;
      }
      if (await notion.start(value, tree)) onClose();
    } catch (error) {
      setCheck({ ok: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title="Import from Notion"
        className="w-[min(520px,calc(100vw-32px))]"
        data-testid="notion-import"
      >
        <form
          className="flex flex-col gap-4 p-4 pt-2 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <p className="text-muted">
            Brings your Notion pages across as they are: databases with their properties, formulas,
            views and templates, rows with their content, files, icons and covers, and comments.
          </p>
          <ol className="flex list-decimal flex-col gap-2 pl-5">
            <li>
              In Notion, open{' '}
              <a
                href={INTEGRATIONS_URL}
                target="_blank"
                rel="noreferrer"
                className="text-accent underline"
              >
                Integrations
              </a>{' '}
              and make a new internal integration. Under Capabilities, give it <b>Read content</b>,{' '}
              <b>Read comments</b> and <b>Read user information</b>.
            </li>
            <li>
              Share your pages with it: on each top page, <b>•••</b> → <b>Connections</b> → your
              integration. Pages under them come too.
            </li>
            <li>
              Copy its <b>Internal integration secret</b> (it starts with <code>ntn_</code>) and
              paste it here.
            </li>
          </ol>
          <input
            aria-label="Notion integration secret"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="ntn_…"
            value={token}
            onChange={(e) => {
              setToken(e.target.value);
              setCheck(null);
            }}
            className={field}
            autoFocus
          />
          {check && !check.ok && (
            <p className="text-xs text-danger" data-testid="notion-import-error">
              {check.error}
            </p>
          )}
          {found && (
            <p data-testid="notion-import-found">
              {found.workspace ? `In “${found.workspace}”: ` : 'Found '}
              {plural(found.pages, 'page')} and {plural(found.databases, 'database')}.
              {found.pages + found.databases === 0 &&
                ' Share pages with the integration in Notion, then check again.'}
            </p>
          )}
          <p className="text-xs text-muted">
            The secret is used for this import only, and isn’t saved. Notion lets an import read
            about three things a second, so a big workspace takes a while.
          </p>
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!token.trim() || busy || (!!found && found.pages + found.databases === 0)}
              data-testid="notion-import-go"
            >
              {busy && <Loader2 size={14} className="animate-spin" />}
              {found ? 'Import' : 'Check'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
