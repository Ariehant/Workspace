/**
 * A stand-in for GitHub's MCP server (the same tools and answer shapes, a few repositories,
 * branches, issues and files), behind a token: enough to drill down into it from the picker.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const TOKEN = 'ghp_standin_token';

const REPOS = [
  {
    full_name: 'ada-lab/AReX-Drone',
    name: 'AReX-Drone',
    description: 'Flight controller and ground station',
    html_url: 'https://github.com/ada-lab/AReX-Drone',
    default_branch: 'main',
  },
  {
    full_name: 'ada-lab/soft-gripper',
    name: 'soft-gripper',
    description: 'Gripper firmware',
    html_url: 'https://github.com/ada-lab/soft-gripper',
    default_branch: 'main',
  },
];

const BRANCHES = [
  { name: 'main', commit: { sha: '3f9a1c2d4e' }, protected: true },
  { name: 'pid-tuning', commit: { sha: '8b7e6d5c4a' } },
  { name: 'gps-failsafe', commit: { sha: '1a2b3c4d5e' } },
];

const FILES: Record<string, { type: 'dir' | 'file'; name: string; path: string }[]> = {
  '': [
    { type: 'dir', name: 'firmware', path: 'firmware' },
    { type: 'dir', name: 'docs', path: 'docs' },
    { type: 'file', name: 'README.md', path: 'README.md' },
  ],
  firmware: [
    { type: 'file', name: 'pid.c', path: 'firmware/pid.c' },
    { type: 'file', name: 'failsafe.c', path: 'firmware/failsafe.c' },
  ],
  docs: [{ type: 'file', name: 'tuning.md', path: 'docs/tuning.md' }],
};

export async function githubStandIn() {
  const http = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const mcp = new McpServer(
      { name: 'github', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    const reads = { readOnlyHint: true };
    const tool = (name: string, description: string) => ({
      name,
      description,
      inputSchema: { type: 'object' as const, properties: {} },
      annotations: reads,
    });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        tool('get_me', 'Who you are'),
        tool('search_repositories', 'Search repositories'),
        tool('search_issues', 'Search issues'),
        tool('list_branches', 'List branches'),
        tool('list_issues', 'List issues'),
        tool('list_pull_requests', 'List pull requests'),
        tool('list_commits', 'List commits'),
        tool('get_file_contents', 'Get file or folder contents'),
        { ...tool('create_branch', 'Create a branch'), annotations: {} },
      ],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const json = (value: unknown) => ({
        content: [{ type: 'text', text: JSON.stringify(value) }],
      });
      switch (request.params.name) {
        case 'get_me':
          return json({ login: 'ada-lab', id: 7 });
        case 'search_repositories': {
          const words = String(args.query ?? '')
            .replace(/\b(in:name|user:\S+|sort:\S+)/g, '')
            .trim()
            .toLowerCase();
          return json({
            total_count: REPOS.length,
            items: REPOS.filter((r) => !words || r.name.toLowerCase().includes(words)),
          });
        }
        case 'search_issues':
          return json({ items: [] });
        case 'list_branches':
          return json(BRANCHES);
        case 'list_issues':
          return json({
            issues: [
              {
                number: 7,
                title: 'Drone drifts in GPS hold',
                state: 'OPEN',
                html_url: 'https://github.com/ada-lab/AReX-Drone/issues/7',
              },
            ],
          });
        case 'list_pull_requests':
          return json([]);
        case 'list_commits':
          return json([
            {
              sha: '3f9a1c2d4e5f',
              html_url: 'https://github.com/ada-lab/AReX-Drone/commit/3f9a1c2d4e5f',
              commit: {
                message: 'Tune the yaw PID',
                author: { name: 'Ada', date: '2026-12-18T10:00:00Z' },
              },
            },
          ]);
        case 'get_file_contents': {
          const path = String(args.path ?? '/').replace(/^\/+/, '');
          const entries = FILES[path];
          if (entries) return json(entries);
          return {
            content: [
              { type: 'text', text: 'successfully downloaded text file' },
              {
                type: 'resource',
                resource: { uri: `repo://${path}`, text: `// ${path}\nfloat kp = 1.2;` },
              },
            ],
          };
        }
        default:
          return { isError: true, content: [{ type: 'text', text: 'Not here' }] };
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', () => done()));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token: TOKEN,
    close: () =>
      new Promise<void>((done) => {
        http.closeAllConnections();
        http.close(() => done());
      }),
  };
}

/**
 * Turn GitHub on in the signed-in person's workspace (named `workspace`), pointed at the
 * stand-in (the directory's GitHub has GitHub's own address, so this is the API's way), and
 * (given `token`) connect it with that token too.
 */
export async function turnOnGitHubStandIn(
  page: Page,
  workspace: string,
  url: string,
  token?: string,
) {
  const problem = await page.evaluate(
    async ({ workspace, url, token }) => {
      const headers = { 'content-type': 'application/json', 'x-workspace-client': 'web' };
      const list = (await (await fetch('/api/workspaces', { headers })).json()) as {
        workspaces: { id: string; name: string }[];
      };
      const id = list.workspaces.find((w) => w.name === workspace)!.id;
      const added = await fetch(`/api/workspaces/${id}/plugins`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ catalogKey: 'github', url }),
      });
      if (added.status !== 201) return `Turning GitHub on answered ${added.status}`;
      if (!token) return null;
      const plugin = ((await added.json()) as { id: string }).id;
      const connected = await fetch(`/api/workspaces/${id}/plugins/${plugin}/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ token }),
      });
      return connected.ok ? null : `Connecting GitHub answered ${connected.status}`;
    },
    { workspace, url, token },
  );
  if (problem) throw new Error(problem);
}
