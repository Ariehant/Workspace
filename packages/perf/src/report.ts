/**
 * Compare a run's results with the budgets, and with the base branch; print the table, and add
 * it to the GitHub job summary. Exits with 1 when a metric fails.
 *
 *   node --experimental-strip-types packages/perf/src/report.ts results.json [baseline.json] [here.json]
 *
 * `baseline.json` is the base branch's last run (on whichever runner it had). `here.json`, when
 * there is one, is the base branch's pure-code benchmarks run on this same runner, in turn with
 * this run's: those replace the last run's. A benchmark doesn't run slower by the same factor on
 * every CPU (`pure.database.edit` took twice as long on some runners whose median was 1.3×), so
 * only a comparison on the same machine tells slower code from a different machine.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { judge, report, runnerFactor } from './budgets.ts';

const [resultsFile, baselineFile, hereFile] = process.argv.slice(2);
if (!resultsFile) {
  console.error('Usage: report.ts results.json [baseline.json] [here.json]');
  process.exit(2);
}
const read = (file: string | undefined) =>
  file && existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>)
    : {};

const results = read(resultsFile);
const baseline = { ...read(baselineFile), ...read(hereFile) };
const verdicts = judge(results, baseline);
const table = report(verdicts, runnerFactor(results, baseline));
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Performance budgets\n\n${table}\n`);
}
const failed = verdicts.filter((v) => v.problem);
if (failed.length) {
  console.error(`\n${failed.length} over: ${failed.map((v) => v.metric).join(', ')}`);
  process.exit(1);
}
