import { IMPORT_SOURCES, type ImportSource } from '@workspace/importers/sources';
import { Button, Dialog, DialogContent, cn } from '@workspace/ui';
import { ArrowLeft, ChevronRight, FileText, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useLastImportReport } from './import-dialog';
import type { NotionCheck, NotionImportPlatform } from './platform';

const field =
  'h-8 w-full rounded-md border border-line bg-transparent px-2 text-sm text-fg outline-none focus:border-accent';
const INTEGRATIONS_URL = 'https://www.notion.so/profile/integrations';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Import: one place for everything that comes in. Pick where it's from: Notion (connected
 * through its API, or an export), another app's export, or files from anywhere (Markdown,
 * HTML, CSV, text). Each says how to export there, then asks for the files; the importer reads
 * each file by what it is, so the choice only guides people.
 */
export function ImportStartDialog({
  startImport,
  notion,
  tree,
  onClose,
  onLastReport,
}: {
  /** Show the last import's report again (there's a button when one was kept). */
  onLastReport?(): void;
  /** Ask for the files of `source` and import them; false if none were picked. */
  startImport(tree: string | undefined, source: string): Promise<boolean>;
  /** Notion's API (the desktop); without it, Notion is its export only. */
  notion?: NotionImportPlatform;
  tree?: string;
  onClose(): void;
}) {
  const [source, setSource] = useState<ImportSource | null>(null);
  const last = useLastImportReport();

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title={source ? `Import from ${source.name}` : 'Import'}
        className="w-[min(540px,calc(100vw-32px))]"
        data-testid="import-dialog"
      >
        <div className="flex flex-col gap-3 p-4 pt-2 text-sm">
          {source === null ? (
            <>
              <p className="text-muted">
                Bring your work in. It lands under a new page, and a report says what came across.
              </p>
              <ul className="flex flex-col gap-1" aria-label="Where from">
                {IMPORT_SOURCES.map((s) => (
                  <li key={s.key}>
                    <button
                      type="button"
                      onClick={() => setSource(s)}
                      data-testid={`import-source-${s.key}`}
                      className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left hover:bg-hover focus-visible:bg-hover"
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="font-medium text-fg">{s.name}</span>
                        <span className="truncate text-xs text-muted">{s.detail}</span>
                      </span>
                      <ChevronRight size={16} className="shrink-0 text-faint" />
                    </button>
                  </li>
                ))}
              </ul>
              {last && onLastReport && (
                <button
                  type="button"
                  data-testid="import-last-report"
                  onClick={() => {
                    onClose();
                    onLastReport();
                  }}
                  className="flex w-fit items-center gap-1 rounded px-1 text-xs text-muted hover:bg-hover"
                >
                  <FileText size={14} /> Last import’s report ({last.report.source ?? 'files'},{' '}
                  {new Date(last.at).toLocaleDateString()})
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setSource(null)}
                className="flex w-fit items-center gap-1 rounded px-1 text-xs text-muted hover:bg-hover"
              >
                <ArrowLeft size={14} /> All sources
              </button>
              {source.key === 'notion' && notion ? (
                <NotionChoice
                  source={source}
                  notion={notion}
                  tree={tree}
                  startImport={startImport}
                  onClose={onClose}
                />
              ) : (
                <FromFiles
                  source={source}
                  tree={tree}
                  startImport={startImport}
                  onClose={onClose}
                />
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** An export or files: how to make them, then pick them. */
function FromFiles({
  source,
  tree,
  startImport,
  onClose,
}: {
  source: ImportSource;
  tree?: string;
  startImport(tree: string | undefined, source: string): Promise<boolean>;
  onClose(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choose = async () => {
    setBusy(true);
    setError(null);
    try {
      if (await startImport(tree, source.key)) onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-3" data-testid="import-files">
      <p data-testid="import-how-to">{source.howTo}</p>
      {error && <p className="text-xs text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => void choose()}
          data-testid="import-choose"
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          Choose files…
        </Button>
      </div>
    </div>
  );
}

/** Notion: connected (everything, through its API) or its export. */
function NotionChoice({
  source,
  notion,
  tree,
  startImport,
  onClose,
}: {
  source: ImportSource;
  notion: NotionImportPlatform;
  tree?: string;
  startImport(tree: string | undefined, source: string): Promise<boolean>;
  onClose(): void;
}) {
  const [mode, setMode] = useState<'connect' | 'export'>('connect');
  const tab = (value: typeof mode, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={mode === value}
      onClick={() => setMode(value)}
      data-testid={`notion-mode-${value}`}
      className={cn(
        'flex-1 rounded px-2 py-1 text-xs',
        mode === value ? 'bg-active font-medium text-fg' : 'text-muted hover:bg-hover',
      )}
    >
      {label}
    </button>
  );
  return (
    <>
      <div
        role="tablist"
        aria-label="How"
        className="flex gap-1 rounded-md border border-line p-0.5"
      >
        {tab('connect', 'Connect to Notion (recommended)')}
        {tab('export', 'From an export (.zip)')}
      </div>
      {mode === 'connect' ? (
        <NotionConnect notion={notion} tree={tree} onClose={onClose} />
      ) : (
        <FromFiles source={source} tree={tree} startImport={startImport} onClose={onClose} />
      )}
    </>
  );
}

/**
 * Notion, connected: make an integration, share pages with it, paste its token, check what it
 * sees, then import. The whole workspace comes across with its databases' properties
 * (formulas, relations, rollups, status groups), not only its text. The token is used for
 * this import only.
 */
function NotionConnect({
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
    <form
      className="flex flex-col gap-4"
      data-testid="notion-import"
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
          Copy its <b>Internal integration secret</b> (it starts with <code>ntn_</code>) and paste
          it here.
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
        The secret is used for this import only, and isn’t saved. Notion lets an import read about
        three things a second, so a big workspace takes a while.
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
  );
}
