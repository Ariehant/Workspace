/**
 * My tasks: the rows assigned to you (a Person property includes you) in every database,
 * grouped by their first date. Read from the platform's index, so no database is loaded.
 */
import { formatShortDay } from '@workspace/core';
import { TASK_BUCKETS, dateFromString, taskBucket, type TaskBucket } from '@workspace/database';
import { PageIcon } from '@workspace/editor';
import { IconButton } from '@workspace/ui';
import { ArrowLeft, ChevronsRight, ListChecks } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useApp } from './context';
import type { ChromeProps } from './page-view';
import type { MyTask } from './platform';
import { keyLabel } from './keys';

/** Today as `YYYY-MM-DD` in local time. */
export function localDay(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Tasks grouped in the order My tasks shows them, empty groups left out. */
export function groupTasks(
  tasks: readonly MyTask[],
  today: string,
): { bucket: TaskBucket; label: string; tasks: MyTask[] }[] {
  const groups = new Map<TaskBucket, MyTask[]>();
  for (const task of tasks) {
    const bucket = taskBucket(task.due, today);
    const list = groups.get(bucket) ?? [];
    list.push(task);
    groups.set(bucket, list);
  }
  return TASK_BUCKETS.flatMap(({ bucket, label }) => {
    const list = groups.get(bucket);
    return list ? [{ bucket, label, tasks: list }] : [];
  });
}

/** The rows assigned to the signed-in person, refreshed while shown. */
export function useMyTasks(includeDone: boolean): MyTask[] | null {
  const { platform, user } = useApp();
  const [tasks, setTasks] = useState<MyTask[] | null>(null);
  useEffect(() => {
    if (!platform.myTasks) return;
    let live = true;
    const load = () =>
      void platform.myTasks!(user.id, includeDone).then(
        (list) => live && setTasks(list),
        () => live && setTasks([]),
      );
    load();
    // The index follows edits a moment after they're made.
    const timer = setInterval(load, 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [platform, user.id, includeDone]);
  return tasks;
}

export function MyTasksView({
  chrome,
  onOpen,
}: {
  chrome: ChromeProps;
  onOpen(rowId: string): void;
}) {
  const { platform, pages } = useApp();
  const [showDone, setShowDone] = useState(false);
  const tasks = useMyTasks(showDone);
  const today = localDay(new Date());

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-surface" data-testid="my-tasks">
      <header className="flex h-11 shrink-0 items-center gap-1 px-3 text-sm">
        {!chrome.sidebarOpen && (
          <IconButton label={keyLabel('Open sidebar (Ctrl+\\)')} onClick={chrome.onOpenSidebar}>
            <ChevronsRight size={18} />
          </IconButton>
        )}
        <IconButton
          label="Go back (Alt+←)"
          className="disabled:opacity-30"
          disabled={!chrome.canGoBack}
          onClick={() => chrome.onGo(-1)}
        >
          <ArrowLeft size={16} />
        </IconButton>
        <span className="flex items-center gap-1.5 px-1">
          <ListChecks size={14} aria-hidden />
          My tasks
        </span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-6 px-16 pt-10 pb-24 max-md:px-6">
          <div className="flex items-end justify-between gap-4">
            <h1 className="text-3xl font-bold">My tasks</h1>
            <label className="flex items-center gap-2 text-sm text-muted">
              <input
                type="checkbox"
                checked={showDone}
                onChange={(e) => setShowDone(e.target.checked)}
                data-testid="my-tasks-show-done"
              />
              Show done
            </label>
          </div>
          {!platform.myTasks && (
            <p className="text-sm text-faint">My tasks needs the desktop app or a server.</p>
          )}
          {tasks?.length === 0 && (
            <p className="text-sm text-faint" data-testid="my-tasks-empty">
              Nothing assigned to you. Rows show here when a Person property in any database
              includes you.
            </p>
          )}
          {tasks &&
            groupTasks(tasks, today).map((group) => (
              <section key={group.bucket} aria-label={group.label} className="flex flex-col">
                <h2
                  className={
                    group.bucket === 'overdue'
                      ? 'px-2 pb-1 text-xs font-semibold text-red-600 dark:text-red-400'
                      : 'px-2 pb-1 text-xs font-semibold text-muted'
                  }
                  data-testid="my-tasks-group"
                >
                  {group.label} <span className="font-normal">{group.tasks.length}</span>
                </h2>
                <ul className="flex flex-col">
                  {group.tasks.map((task) => (
                    <li key={task.rowId}>
                      <button
                        type="button"
                        onClick={() => onOpen(task.rowId)}
                        data-testid="my-task"
                        className="flex h-9 w-full items-center gap-3 rounded-md px-2 text-left text-sm hover:bg-hover"
                      >
                        <PageIcon icon={task.icon} size={16} fileUrl={platform.fileUrl} />
                        <span
                          className={
                            task.done
                              ? 'min-w-0 flex-1 truncate text-muted line-through'
                              : 'min-w-0 flex-1 truncate'
                          }
                        >
                          {task.title || 'Untitled'}
                        </span>
                        {task.status && (
                          <span className="shrink-0 rounded bg-hover px-1.5 text-xs text-muted">
                            {task.status}
                          </span>
                        )}
                        {task.due && (
                          <span className="w-20 shrink-0 text-right text-xs text-muted tabular-nums">
                            {formatShortDay(dateFromString(task.due))}
                          </span>
                        )}
                        <span className="max-w-[30%] shrink-0 truncate text-xs text-muted">
                          {pages.get(task.databaseId)?.title || task.databaseTitle}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
        </div>
      </div>
    </main>
  );
}
