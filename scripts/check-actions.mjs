// The workflows run third-party actions pinned to a commit (a tag can be moved to other code):
// every `uses:` names a full commit SHA, with the tag it stands for in a comment. Part of
// `pnpm lint`.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = '.github/workflows';
const problems = [];
for (const name of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
  readFileSync(join(dir, name), 'utf8')
    .split('\n')
    .forEach((line, i) => {
      const match = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(line);
      if (!match) return;
      const [, action, rest] = match;
      // Actions in this repository (./...) and container images are not fetched by tag.
      if (action.startsWith('./') || action.startsWith('docker://')) return;
      if (!/@[0-9a-f]{40}$/.test(action) || !/#\s*v\d/.test(rest)) {
        problems.push(
          `${dir}/${name}:${i + 1}: pin ${action} to a commit, with its tag in a comment`,
        );
      }
    });
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('Workflow actions are pinned to commits.');
