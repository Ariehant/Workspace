import type { MailPage, MailThreadSummary } from './types';

/** A thread in the unified view: which account it came from travels with it. */
export interface AccountThread extends MailThreadSummary {
  account: string;
}

/**
 * The unified inbox: each account's page, newest first across them all. `next` holds each
 * account's own cursor (null once that account has no more).
 */
export function mergeThreads(pages: { account: string; page: MailPage }[]): {
  threads: AccountThread[];
  next: Record<string, string | null>;
} {
  const threads = pages
    .flatMap(({ account, page }) => page.threads.map((t) => ({ ...t, account })))
    .sort((a, b) => b.date.localeCompare(a.date));
  return {
    threads,
    next: Object.fromEntries(pages.map(({ account, page }) => [account, page.next])),
  };
}
