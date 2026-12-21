import { getPage } from '@workspace/core';
import { groupIssues, reportMarkdown } from '@workspace/importers/report';
import { Button, Dialog, DialogContent } from '@workspace/ui';
import { Download, ExternalLink, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useApp } from './context';
import type { ImportReport, ImportStatus } from './platform';

/** The setting that keeps the last import's report (reopened from Import). */
export const LAST_REPORT = 'import.lastReport';
/** Most issues kept with it (the report page under the import has them all). */
const KEPT_ISSUES = 1000;

export interface SavedReport {
  report: ImportReport;
  at: number;
}

/** The last import's report, if one was kept (null: none; undefined: still reading). */
export function useLastImportReport(): SavedReport | null | undefined {
  const { platform } = useApp();
  const [saved, setSaved] = useState<SavedReport | null | undefined>(undefined);
  useEffect(() => {
    let active = true;
    void platform.getSetting<SavedReport>(LAST_REPORT).then((r) => active && setSaved(r ?? null));
    return () => {
      active = false;
    };
  }, [platform]);
  return saved;
}

/** How an import is going, then what it brought in (and what it couldn't). */
export function ImportProgress({
  onOpen,
  showLast = false,
  onCloseLast,
}: {
  onOpen(pageId: string): void;
  /** Show the last import's report again (from Import). */
  showLast?: boolean;
  onCloseLast?(): void;
}) {
  const { platform } = useApp();
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [report, setReport] = useState<SavedReport | null>(null);
  useEffect(
    () =>
      platform.onImportStatus((next) => {
        if (next.state === 'done') {
          setStatus(null);
          const saved = { report: next.report, at: Date.now() };
          setReport(saved);
          platform.setSetting(LAST_REPORT, {
            ...saved,
            report: { ...next.report, issues: next.report.issues?.slice(0, KEPT_ISSUES) },
          });
          onOpen(next.report.rootId);
        } else setStatus(next);
      }),
    [platform, onOpen],
  );
  useEffect(() => {
    if (!showLast) return;
    let active = true;
    void platform.getSetting<SavedReport>(LAST_REPORT).then((saved) => {
      if (!active) return;
      if (saved) setReport(saved);
      onCloseLast?.();
    });
    return () => {
      active = false;
    };
  }, [showLast, platform, onCloseLast]);
  useEffect(() => {
    if (status?.state !== 'cancelled') return;
    const timer = setTimeout(() => setStatus(null), 1500);
    return () => clearTimeout(timer);
  }, [status]);

  return (
    <>
      {status && (
        <div
          role="status"
          data-testid="import-status"
          data-state={status.state}
          className="fixed right-4 bottom-4 z-50 flex w-80 flex-col gap-2 rounded-lg bg-menu p-3 text-sm text-fg shadow-menu"
        >
          <div className="flex items-center gap-2">
            {status.state === 'running' && <Loader2 size={14} className="animate-spin" />}
            <span className="flex-1 font-medium">
              {status.state === 'running'
                ? `Importing…${status.total ? ` ${Math.round((status.done / status.total) * 100)}%` : ''}`
                : status.state === 'cancelled'
                  ? 'Import cancelled'
                  : 'Import failed'}
            </span>
            {status.state === 'running' ? (
              <button
                type="button"
                onClick={() => platform.cancelImport()}
                className="rounded px-2 py-0.5 text-xs hover:bg-hover"
              >
                Cancel
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setStatus(null)}
                className="rounded px-2 py-0.5 text-xs hover:bg-hover"
              >
                Dismiss
              </button>
            )}
          </div>
          {status.state === 'failed' && <p className="text-xs text-danger">{status.error}</p>}
        </div>
      )}
      {report && (
        <ImportReportDialog
          saved={report}
          onOpen={(id) => {
            setReport(null);
            onOpen(id);
          }}
          onClose={() => setReport(null)}
        />
      )}
    </>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What an import brought besides pages ("Also 4 views, 1 template and 2 comments."). */
function extras(report: ImportReport): string | null {
  const parts = [
    report.views ? plural(report.views, 'view') : null,
    report.templates ? plural(report.templates, 'template') : null,
    report.comments ? plural(report.comments, 'comment thread') : null,
    report.emoji ? plural(report.emoji, 'custom emoji').replace(/emojis$/, 'emoji') : null,
  ].filter((p): p is string => p !== null);
  if (!parts.length) return null;
  const last = parts.pop()!;
  return `Also ${parts.length ? `${parts.join(', ')} and ${last}` : last}.`;
}

/** What an import brought in, and what it couldn't: by kind, each with its pages. */
function ImportReportDialog({
  saved,
  onOpen,
  onClose,
}: {
  saved: SavedReport;
  onOpen(pageId: string): void;
  onClose(): void;
}) {
  const { workspace } = useApp();
  const { report } = saved;
  const issues = report.issues ?? [];
  const groups = groupIssues(issues);
  const download = () => {
    const source = report.source ?? 'Import';
    // Imports without issues (files) still name what didn't come across exactly.
    const all = issues.length
      ? issues
      : report.warnings.map((message) => ({ kind: 'other' as const, message, count: 1 }));
    const markdown = reportMarkdown({ ...report, source, issues: all, at: saved.at });
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${source.toLowerCase()}-import-report.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const exists = (id: string | undefined) => !!id && !!getPage(workspace, id);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        title="Import finished"
        className="w-[min(560px,calc(100vw-32px))]"
        data-testid="import-report"
      >
        <div className="flex flex-col gap-3 p-4 pt-2 text-sm">
          <p data-testid="import-counts">
            {plural(report.pages, 'page')}, {plural(report.databases, 'database')} with{' '}
            {plural(report.rows, 'row')}, and {plural(report.files, 'file')}.
          </p>
          {extras(report) && <p data-testid="import-extras">{extras(report)}</p>}
          {groups.length > 0 ? (
            <div
              className="flex max-h-80 flex-col gap-2 overflow-y-auto"
              data-testid="import-issues"
            >
              <p className="font-medium">Not imported exactly:</p>
              {groups.map((group) => (
                <section key={group.kind} data-testid="import-issue-group" data-kind={group.kind}>
                  <h3 className="text-xs font-medium text-muted uppercase">{group.label}</h3>
                  <ul className="list-disc pl-5 break-words">
                    {group.items.map((item) => (
                      <li key={item.message}>
                        {item.message}
                        {item.count > 1 && <span className="text-faint"> ×{item.count}</span>}
                        {item.pages.length > 0 && (
                          <span className="flex flex-wrap gap-x-2 text-xs">
                            {item.pages.slice(0, 20).map((page, i) => (
                              <span key={`${page.pageId}-${i}`} className="flex items-center gap-1">
                                {exists(page.pageId) ? (
                                  <button
                                    type="button"
                                    onClick={() => onOpen(page.pageId!)}
                                    className="text-accent hover:underline"
                                  >
                                    {page.title || 'Untitled'}
                                  </button>
                                ) : (
                                  <span className="text-muted">{page.title || 'Untitled'}</span>
                                )}
                                {page.sourceUrl && (
                                  <a
                                    href={page.sourceUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    aria-label={`Open “${page.title || 'Untitled'}” in ${report.source ?? 'the app it came from'}`}
                                    className="text-faint hover:text-fg"
                                  >
                                    <ExternalLink size={11} />
                                  </a>
                                )}
                              </span>
                            ))}
                            {item.pages.length > 20 && (
                              <span className="text-faint">
                                and {item.pages.length - 20} more (see the report page)
                              </span>
                            )}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          ) : report.warnings.length > 0 ? (
            <div>
              <p className="mb-1 font-medium">Not imported exactly:</p>
              <ul
                className="max-h-48 list-disc overflow-y-auto pl-5 break-words text-muted"
                data-testid="import-warnings"
              >
                {report.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-muted">Everything came over.</p>
          )}
          <div className="flex items-center justify-end gap-2">
            {(issues.length > 0 || report.warnings.length > 0) && (
              <Button onClick={download} data-testid="import-report-download">
                <Download size={14} /> Download as Markdown
              </Button>
            )}
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
