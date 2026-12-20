/**
 * GitHub, level by level: your repositories → a repository's branches, issues, pull
 * requests, commits and files → a branch's commits and files → folders → a file. Through
 * the GitHub MCP server's read-only tools; a category whose tool the app doesn't list (or
 * that is turned off) isn't shown.
 */
import {
  category,
  day,
  listOf,
  obj,
  str,
  type BrowseAdapter,
  type BrowseEnv,
  type BrowseNode,
  type NodeRef,
} from './types';

const PER_LEVEL = 30;
const GH = 'https://github.com';
const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/');

/** The signed-in login, kept per plugin for a few minutes (one call per drill otherwise). */
const logins = new Map<string, { login: string | null; at: number }>();
async function loginOf(env: BrowseEnv): Promise<string | null> {
  const key = `${env.plugin.id}`;
  const kept = logins.get(key);
  if (kept && Date.now() - kept.at < 5 * 60_000) return kept.login;
  if (!env.has('get_me')) return null;
  const me = await env.call('get_me', {}).catch(() => null);
  const login = str(obj(me?.json).login) ?? str(obj(obj(me?.json).user).login);
  logins.set(key, { login, at: Date.now() });
  return login;
}

const repoNode = (e: Record<string, unknown>): BrowseNode | null => {
  const full =
    str(e.full_name) ??
    (str(obj(e.owner).login) && str(e.name) ? `${str(obj(e.owner).login)}/${str(e.name)}` : null);
  if (!full || !full.includes('/')) return null;
  const [o, r] = full.split('/') as [string, string];
  const branch = str(e.default_branch);
  return {
    n: 'repo',
    d: { o, r, ...(branch && { b: branch }) },
    title: r,
    subtitle: [o, str(e.description)].filter(Boolean).join(' · ').slice(0, 200),
    type: 'repository',
    url: str(e.html_url) ?? `${GH}/${enc(full)}`,
    drillable: true,
    taggable: true,
  };
};

/** The categories under a repository (or, with a branch, under that branch). */
function categories(env: BrowseEnv, o: string, r: string, b?: string): BrowseNode[] {
  const at = { o, r, ...(b && { b }) };
  const base = `${GH}/${enc(o)}/${enc(r)}`;
  const out: BrowseNode[] = [];
  if (!b && env.has('list_branches'))
    out.push(category('Branches', { ...at, c: 'branches' }, `${base}/branches`));
  if (!b && env.has('list_issues'))
    out.push(category('Issues', { ...at, c: 'issues' }, `${base}/issues`));
  if (!b && env.has('list_pull_requests'))
    out.push(category('Pull requests', { ...at, c: 'pulls' }, `${base}/pulls`));
  if (env.has('list_commits'))
    out.push(
      category('Commits', { ...at, c: 'commits' }, `${base}/commits${b ? `/${enc(b)}` : ''}`),
    );
  if (env.has('get_file_contents'))
    out.push(category('Files', { ...at, c: 'files' }, b ? `${base}/tree/${enc(b)}` : base));
  return out;
}

async function commits(env: BrowseEnv, o: string, r: string, b?: string): Promise<BrowseNode[]> {
  const { json } = await env.call('list_commits', {
    owner: o,
    repo: r,
    ...(b && { sha: b }),
    perPage: PER_LEVEL,
  });
  return listOf(json, ['commits', 'items']).flatMap((e): BrowseNode[] => {
    const sha = str(e.sha);
    if (!sha) return [];
    const c = obj(e.commit);
    const message = str(c.message) ?? sha.slice(0, 7);
    const who = str(obj(e.author).login) ?? str(obj(c.author).name);
    const when = day(obj(c.author).date) ?? day(obj(c.committer).date);
    return [
      {
        n: 'commit',
        d: { o, r, s: sha },
        title: message.split('\n')[0]!.slice(0, 200),
        subtitle: ['Commit ' + sha.slice(0, 7), who, when].filter(Boolean).join(' · '),
        type: 'commit',
        url: str(e.html_url) ?? `${GH}/${enc(o)}/${enc(r)}/commit/${sha}`,
        drillable: false,
        taggable: true,
      },
    ];
  });
}

async function contents(env: BrowseEnv, o: string, r: string, path: string, b?: string) {
  const { json } = await env.call('get_file_contents', {
    owner: o,
    repo: r,
    path: path || '/',
    ...(b && { ref: `refs/heads/${b}` }),
  });
  const ref = b ?? 'HEAD';
  return listOf(json, ['entries', 'items', 'contents'])
    .flatMap((e): BrowseNode[] => {
      const name = str(e.name);
      const p = str(e.path) ?? (name ? (path ? `${path}/${name}` : name) : null);
      if (!name || !p) return [];
      const dir = e.type === 'dir';
      return [
        {
          n: dir ? 'dir' : 'file',
          d: { o, r, path: p, ...(b && { b }) },
          title: name,
          subtitle: dir ? 'Folder' : 'File',
          type: dir ? 'folder' : 'file',
          url:
            str(e.html_url) ??
            `${GH}/${enc(o)}/${enc(r)}/${dir ? 'tree' : 'blob'}/${enc(ref)}/${enc(p)}`,
          drillable: dir,
          taggable: true,
        },
      ];
    })
    .sort((a, b2) => Number(b2.drillable) - Number(a.drillable) || a.title.localeCompare(b2.title));
}

export const github: BrowseAdapter = {
  searches: ['root'],

  async roots(env, q) {
    if (!env.has('search_repositories')) return [];
    const login = await loginOf(env);
    const words = q.trim();
    const query = words
      ? `${words} in:name${login ? ` user:${login}` : ''}`
      : login
        ? `user:${login} sort:updated`
        : 'stars:>1 sort:updated';
    let { json } = await env.call('search_repositories', { query, perPage: PER_LEVEL });
    let found = listOf(json, ['items', 'repositories']);
    if (words && login && found.length === 0) {
      // Not one of yours: any repository you can see by that name.
      ({ json } = await env.call('search_repositories', {
        query: `${words} in:name`,
        perPage: PER_LEVEL,
      }));
      found = listOf(json, ['items', 'repositories']);
    }
    return found.map(repoNode).filter((n): n is BrowseNode => n !== null);
  },

  async children(env, node: NodeRef) {
    const { o, r, b } = node.d as { o: string; r: string; b?: string };
    switch (node.n) {
      case 'repo':
        return categories(env, o, r);
      case 'branch':
        return categories(env, o, r, b);
      case 'dir':
        return contents(env, o, r, node.d.path ?? '', b);
      case 'cat':
        break;
      default:
        return [];
    }
    const base = `${GH}/${enc(o)}/${enc(r)}`;
    switch (node.d.c) {
      case 'branches': {
        const { json } = await env.call('list_branches', { owner: o, repo: r, perPage: 100 });
        return listOf(json, ['branches']).flatMap((e): BrowseNode[] => {
          const name = str(e.name);
          if (!name) return [];
          const sha = str(obj(e.commit).sha);
          return [
            {
              n: 'branch',
              d: { o, r, b: name },
              title: name,
              subtitle: ['Branch', sha?.slice(0, 7), e.protected === true ? 'protected' : null]
                .filter(Boolean)
                .join(' · '),
              type: 'branch',
              url: `${base}/tree/${enc(name)}`,
              drillable: true,
              taggable: true,
            },
          ];
        });
      }
      case 'issues': {
        const { json } = await env.call('list_issues', { owner: o, repo: r, perPage: PER_LEVEL });
        return listOf(json, ['issues', 'items']).flatMap((e): BrowseNode[] => {
          const number = str(e.number);
          const title = str(e.title);
          // The REST API lists pull requests as issues too; they have their own category.
          if (!number || !title || e.pull_request) return [];
          return [
            {
              n: 'issue',
              d: { o, r, i: number },
              title,
              subtitle: ['Issue #' + number, str(e.state)?.toLowerCase(), str(obj(e.user).login)]
                .filter(Boolean)
                .join(' · '),
              type: 'issue',
              url: str(e.html_url) ?? `${base}/issues/${number}`,
              drillable: false,
              taggable: true,
            },
          ];
        });
      }
      case 'pulls': {
        const { json } = await env.call('list_pull_requests', {
          owner: o,
          repo: r,
          perPage: PER_LEVEL,
        });
        return listOf(json, ['pullRequests', 'pull_requests', 'items']).flatMap(
          (e): BrowseNode[] => {
            const number = str(e.number);
            const title = str(e.title);
            if (!number || !title) return [];
            return [
              {
                n: 'pr',
                d: { o, r, i: number },
                title,
                subtitle: ['Pull request #' + number, str(obj(e.head).ref), str(obj(e.user).login)]
                  .filter(Boolean)
                  .join(' · '),
                type: 'pull request',
                url: str(e.html_url) ?? `${base}/pull/${number}`,
                drillable: false,
                taggable: true,
              },
            ];
          },
        );
      }
      case 'commits':
        return commits(env, o, r, b);
      case 'files':
        return contents(env, o, r, '', b);
      default:
        return [];
    }
  },

  async read(env, node, cap) {
    const { o, r, b } = node.d as { o: string; r: string; b?: string };
    if (node.n === 'file' && env.has('get_file_contents')) {
      const { text } = await env.call('get_file_contents', {
        owner: o,
        repo: r,
        path: node.d.path,
        ...(b && { ref: `refs/heads/${b}` }),
      });
      const body = text.replace(/^successfully downloaded[^\n]*\n*/i, '');
      return `# ${node.d.path}\n\n${body}`.slice(0, cap);
    }
    if ((node.n === 'repo' || node.n === 'branch') && env.has('list_commits')) {
      const head =
        node.n === 'branch'
          ? `# ${o}/${r} · branch ${b}`
          : `# ${o}/${r}${b ? ` (default branch ${b})` : ''}`;
      const latest = await commits(env, o, r, b);
      const lines = latest
        .slice(0, 15)
        .map((c) => `- ${c.title} — ${c.subtitle}${c.url ? ` (${c.url})` : ''}`);
      return [head, node.url ?? '', '## Latest commits', ...lines].join('\n').slice(0, cap);
    }
    return null;
  },
};
