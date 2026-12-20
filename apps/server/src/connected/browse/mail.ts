/**
 * Mail (Gmail, Outlook), level by level: accounts (skipped when there's one) → labels or
 * folders → threads → messages.
 */
import { threadText } from '../text';
import { day, type BrowseAdapter, type BrowseEnv, type BrowseNode } from './types';

const PAGE = 25;

const gmailUrl = (env: BrowseEnv, accountId: string, threadId: string) => {
  const account = env.accounts.find((a) => a.id === accountId);
  return env.plugin.catalogKey === 'gmail' && account
    ? `https://mail.google.com/mail/u/${encodeURIComponent(account.email)}/#all/${encodeURIComponent(threadId)}`
    : null;
};

async function labels(env: BrowseEnv, a: string): Promise<BrowseNode[]> {
  const api = await env.openMail(a);
  return (await api.labels()).map((l) => ({
    n: 'label',
    d: { a, l: l.id },
    title: l.name,
    subtitle: l.kind === 'system' ? 'Folder' : 'Label',
    type: env.plugin.catalogKey === 'gmail' ? 'label' : 'folder',
    url: null,
    drillable: true,
    taggable: true,
  }));
}

export const mail: BrowseAdapter = {
  searches: ['label'],

  async roots(env) {
    if (env.accounts.length === 1) return labels(env, env.accounts[0]!.id);
    return env.accounts.map((account) => ({
      n: 'account',
      d: { a: account.id },
      title: account.email,
      subtitle: 'Account',
      type: 'account',
      url: null,
      drillable: true,
      taggable: false,
    }));
  },

  async children(env, n, q) {
    const a = n.d.a;
    if (!a || !env.accounts.some((x) => x.id === a)) return [];
    if (n.n === 'account') return labels(env, a);
    const api = await env.openMail(a);
    if (n.n === 'label') {
      const page = await api.threads({ label: n.d.l, query: q.trim() || undefined, limit: PAGE });
      return page.threads.map((t) => {
        const from = t.from[0];
        const title = t.subject.trim() || '(no subject)';
        return {
          n: 'thread',
          d: { a, h: t.id },
          title,
          subtitle: ['Email', from && `from ${from.name || from.email}`, day(t.date)]
            .filter(Boolean)
            .join(' · '),
          type: 'email',
          url: gmailUrl(env, a, t.id),
          drillable: t.count > 1,
          taggable: true,
        };
      });
    }
    if (n.n === 'thread' && n.d.h) {
      const thread = await api.thread(n.d.h);
      return thread.messages.map((m) => ({
        n: 'message',
        d: { a, h: thread.id, m: m.id },
        title: `${m.from.name || m.from.email}`,
        subtitle: ['Message', day(m.date), (m.text ?? '').replace(/\s+/g, ' ').slice(0, 80)]
          .filter(Boolean)
          .join(' · '),
        type: 'email',
        url: gmailUrl(env, a, thread.id),
        drillable: false,
        taggable: true,
      }));
    }
    return [];
  },

  async read(env, n, cap) {
    const a = n.d.a;
    if (!a || !env.accounts.some((x) => x.id === a)) return null;
    const api = await env.openMail(a);
    if ((n.n === 'thread' || n.n === 'message') && n.d.h) {
      return threadText(await api.thread(n.d.h), cap, n.n === 'message' ? n.d.m : undefined);
    }
    return null;
  },
};
