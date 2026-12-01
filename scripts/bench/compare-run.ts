/**
 * `gate <rev>` decides whether a watched path changed since <rev>; `<base-dir> [--rounds N]
 * [--accept-slower]` benches the budgeted rows in that tree and in this one, alternating, and
 * fails on a relative slowdown. The logic lives in compare.ts.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadBudgets } from './budgets.ts';
import {
  ROUNDS,
  benchFiles,
  comparedRows,
  markdownSummary,
  noteLines,
  readNotes,
  readReport,
  testNamePattern,
  textTable,
  NO_BASE_REPORT,
  acceptedLines,
  failureLines,
  floorShare,
  touchesWatched,
  verdict,
  watchedPaths,
} from './compare.ts';
import { appendTo, git, readJson, workspaces } from './run-helpers.ts';

const head = process.cwd();

function gate(rev: string): void {
  const { budgets, error } = loadBudgets(join(head, 'docs/plans/roadmap.md'), process.env);
  const changed = git(head, ['diff', '--name-only', '--no-renames', rev, 'HEAD'])
    .split('\n')
    .filter(Boolean);
  // A table that does not parse is itself a reason to run: the comparison reports the error.
  const run =
    error !== '' || touchesWatched(changed, watchedPaths(comparedRows(budgets), workspaces(head)));
  console.log(`run=${String(run)}`);
  appendTo('GITHUB_OUTPUT', `run=${String(run)}\n`);
  if (!run) {
    const note = 'No watched path changed; not benched.';
    console.log(note);
    appendTo('GITHUB_STEP_SUMMARY', `${note}\n`);
  }
}

const notes: Record<'base' | 'head', Map<string, string>> = { base: new Map(), head: new Map() };

function measure(
  side: 'base' | 'head',
  cwd: string,
  files: string[],
  pattern: string,
  output: string,
): Map<string, number> {
  const args = [
    'exec',
    'vitest',
    'bench',
    '--run',
    ...files,
    '-t',
    pattern,
    '--reporter=dot',
    '--reporter=json',
    `--outputFile.json=${output}`,
  ];
  const result = spawnSync('pnpm', args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
  // A ceiling failure exits 1 but still measured; only a run with no measurement is a crash.
  try {
    const report = readJson(output);
    for (const [metric, note] of readNotes(report)) notes[side].set(metric, note);
    return readReport(report);
  } catch {
    console.error(`No report from ${cwd} (exit ${String(result.status)}).`);
    return new Map();
  }
}

function compare(baseDir: string, rounds: number, accepted: boolean): void {
  if (!existsSync(join(baseDir, 'node_modules'))) {
    throw new Error(`${baseDir} has no node_modules; run pnpm install there first.`);
  }
  const { budgets, error } = loadBudgets(join(head, 'docs/plans/roadmap.md'), process.env);
  if (error !== '') throw new Error(error);
  const rows = comparedRows(budgets);
  const files = benchFiles(rows);
  const pattern = testNamePattern(rows.map(({ metric }) => metric));
  const dir = mkdtempSync(join(tmpdir(), 'bench-compare-'));

  const measured: Record<'base' | 'head', Map<string, number>[]> = { base: [], head: [] };
  for (let round = 0; round < rounds; round++) {
    const order = round % 2 === 0 ? (['base', 'head'] as const) : (['head', 'base'] as const);
    for (const side of order) {
      const started = performance.now();
      const result = measure(
        side,
        side === 'base' ? baseDir : head,
        files,
        pattern,
        join(dir, `${side}-${String(round)}.json`),
      );
      measured[side].push(result);
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      console.log(
        `round ${String(round + 1)}/${String(rounds)}, ${side === 'base' ? 'main' : 'PR'}: ${seconds} s`,
      );
    }
  }

  const baseReported = measured.base.some((result) => result.size > 0);
  const verdicts = rows.map((row) =>
    verdict(
      { ...row, floorShare: floorShare(row.metric) },
      measured.base.map((result) => result.get(row.metric)),
      measured.head.map((result) => result.get(row.metric)),
      accepted,
      baseReported,
    ),
  );
  const cpu = cpus();
  const title =
    `Bench against main: ${String(rounds)} rounds, alternating, on ${cpu[0]?.model.trim() ?? 'unknown CPU'} ` +
    `×${String(cpu.length)}, Node ${process.version} (PR ${(process.env['PR_HEAD_SHA'] || git(head, ['rev-parse', 'HEAD'])).slice(0, 7)}, ` +
    `main ${git(baseDir, ['rev-parse', '--short=7', 'HEAD'])})`;
  console.log(`\n${textTable(verdicts, title)}`);
  const context = noteLines(notes.base, notes.head);
  for (const line of context) console.log(line);
  for (const line of failureLines(verdicts)) console.log(line);
  for (const line of acceptedLines(verdicts)) console.log(`::warning::${line}`);
  if (!baseReported) console.log(`::error::${NO_BASE_REPORT}`);
  appendTo(
    'GITHUB_STEP_SUMMARY',
    `${markdownSummary(verdicts, rounds, title)}\n${context.map((line) => `${line}\n`).join('')}${baseReported ? '' : `${NO_BASE_REPORT}\n`}`,
  );
  if (verdicts.some(({ status }) => status === 'slower' || status === 'not measured')) {
    process.exitCode = 1;
  }
}

const [first, ...rest] = process.argv.slice(2);
if (first === 'gate' && rest[0] !== undefined) {
  gate(rest[0]);
} else if (first !== undefined && first !== 'gate') {
  const at = rest.indexOf('--rounds');
  const rounds = at === -1 ? ROUNDS : Number(rest[at + 1]);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error('--rounds takes a positive integer');
  compare(first, rounds, rest.includes('--accept-slower'));
} else {
  console.error('Usage: compare-run.ts gate <rev> | <base-dir> [--rounds N] [--accept-slower]');
  process.exitCode = 2;
}
