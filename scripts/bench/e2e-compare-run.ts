/**
 * `gate <rev>` decides whether a path the renderer rows depend on changed since <rev>;
 * `<base-dir> [--rounds N] [--accept-slower]` runs the budgets spec in that tree's build and in
 * this one, alternating, and fails on a relative slowdown. Both trees need `pnpm install`,
 * `pnpm build` and the GM soundfont. The logic lives in compare.ts and e2e-compare.ts.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { loadBudgets } from './budgets.ts';
import {
  acceptedLines,
  failureLines,
  floorShare,
  markdownSummary,
  textTable,
  touchesWatched,
  verdict,
  watchedPaths,
} from './compare.ts';
import {
  E2E_GATE_EXTRA,
  E2E_ROUNDS,
  NO_BASE_E2E_REPORT,
  comparedE2eRows,
  readPlaywrightBudgets,
  sameBuild,
  shouldMeasure,
  sideFilter,
  type TreeHashes,
} from './e2e-compare.ts';
import { appendTo, git, readJson, runInGroup, workspaces } from './run-helpers.ts';

const head = process.cwd();
const DIST = 'apps/web/dist';
const ROUND_TIMEOUT_MS = 180_000;
const FIRST_PORT = 4400;

function gate(rev: string): void {
  const { budgets, error } = loadBudgets(join(head, 'docs/plans/roadmap.md'), process.env);
  const changed = git(head, ['diff', '--name-only', '--no-renames', rev, 'HEAD'])
    .split('\n')
    .filter(Boolean);
  // A table that does not parse is itself a reason to run: the comparison reports the error.
  const run =
    error !== '' ||
    touchesWatched(changed, [
      ...watchedPaths(comparedE2eRows(budgets), workspaces(head)),
      ...E2E_GATE_EXTRA,
    ]);
  console.log(`run=${String(run)}`);
  appendTo('GITHUB_OUTPUT', `run=${String(run)}\n`);
  if (!run) {
    const note = 'No watched path changed; renderer rows not measured.';
    console.log(note);
    appendTo('GITHUB_STEP_SUMMARY', `${note}\n`);
  }
}

function hashTree(root: string): TreeHashes {
  const hashes = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        hashes.set(
          relative(root, path),
          createHash('sha256').update(readFileSync(path)).digest('hex'),
        );
      }
    }
  };
  walk(root);
  return hashes;
}

async function measure(
  cwd: string,
  filter: { files: string[]; pattern: string } | undefined,
  output: string,
  port: number,
): Promise<Map<string, number>> {
  // A side with no compared row has nothing to run; an empty filter would run the whole suite.
  if (filter === undefined) return new Map();
  const { files, pattern } = filter;
  // A crashed round must not be fed the previous report.
  rmSync(output, { force: true });
  const args = [
    'exec',
    'playwright',
    'test',
    '--config',
    'apps/web/playwright.config.ts',
    ...files,
    '--grep',
    pattern,
    '--reporter=json',
  ];
  const result = await runInGroup(
    'pnpm',
    args,
    {
      cwd,
      stdio: 'ignore',
      env: {
        ...process.env,
        E2E_PREBUILT: '1',
        E2E_PORT: String(port),
        PLAYWRIGHT_JSON_OUTPUT_NAME: output,
        // The spec writes its own summary rows; here the job writes one table.
        GITHUB_STEP_SUMMARY: '',
      },
    },
    ROUND_TIMEOUT_MS,
  );
  // Orphans are killed, but a hung round says the runner is unfit to measure on: fail, don't drop it.
  if (result.timedOut) {
    throw new Error(`A round in ${cwd} timed out after ${String(ROUND_TIMEOUT_MS / 1000)} s.`);
  }
  // A ceiling failure exits 1 but still measured; only a run with no report is a crash.
  try {
    return readPlaywrightBudgets(readJson(output));
  } catch {
    console.error(`No report from ${cwd} (exit ${String(result.status)}).`);
    return new Map();
  }
}

function skip(note: string): void {
  console.log(note);
  appendTo('GITHUB_STEP_SUMMARY', `${note}\n`);
}

async function compare(baseDir: string, rounds: number, accepted: boolean): Promise<void> {
  for (const tree of [baseDir, head]) {
    if (!existsSync(join(tree, 'node_modules')) || !existsSync(join(tree, DIST))) {
      throw new Error(
        `${tree} has no node_modules or ${DIST}; run pnpm install and pnpm build there first.`,
      );
    }
  }
  const headBudgets = loadBudgets(join(head, 'docs/plans/roadmap.md'), process.env);
  if (headBudgets.error !== '') throw new Error(headBudgets.error);
  // Each side greps its own table, so a renamed row reads `new` instead of breaking main's run.
  const baseBudgets = loadBudgets(join(baseDir, 'docs/plans/roadmap.md'), process.env);
  const rows = comparedE2eRows(headBudgets.budgets);
  const baseRows = comparedE2eRows(baseBudgets.budgets);
  const baseSha = git(baseDir, ['rev-parse', 'HEAD']);
  const changed = git(head, ['diff', '--name-only', '--no-renames', baseSha, 'HEAD'])
    .split('\n')
    .filter(Boolean);
  const identical = sameBuild(hashTree(join(head, DIST)), hashTree(join(baseDir, DIST)));
  console.log(`Same bundle as main: ${String(identical)}.`);
  if (!shouldMeasure(identical, changed)) {
    skip(
      'The bundle is byte-identical to main and no measuring path changed; renderer rows not measured.',
    );
    return;
  }

  const sides = {
    base: { dir: baseDir, filter: sideFilter(baseRows) },
    head: { dir: head, filter: sideFilter(rows) },
  };
  const out = mkdtempSync(join(tmpdir(), 'e2e-compare-'));
  // Absolute, since each side runs with its own tree as cwd.
  const reports = resolve(process.env['E2E_COMPARE_REPORTS'] || out);
  mkdirSync(reports, { recursive: true });
  const measured: Record<'base' | 'head', Map<string, number>[]> = { base: [], head: [] };
  // The first run of a job reads a cold disk and CPU, always main's under a fixed order: one
  // discarded run of each side first, so neither side's round 1 carries it.
  for (const side of ['base', 'head'] as const) {
    const { dir, filter } = sides[side];
    await measure(dir, filter, join(reports, `warmup-${side}.json`), FIRST_PORT + 100);
    console.log(`warm-up, ${side === 'base' ? 'main' : 'PR'}: discarded`);
  }
  for (let round = 0; round < rounds; round++) {
    const order = round % 2 === 0 ? (['base', 'head'] as const) : (['head', 'base'] as const);
    for (const side of order) {
      const started = performance.now();
      const { dir, filter } = sides[side];
      const file = join(reports, `${side}-${String(round)}.json`);
      const port = FIRST_PORT + round * 2 + (side === 'base' ? 0 : 1);
      const result = await measure(dir, filter, file, port);
      measured[side].push(result);
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const values = [...result].map(([, value]) => value.toFixed(1)).join(', ');
      console.log(
        `round ${String(round + 1)}/${String(rounds)}, ${side === 'base' ? 'main' : 'PR'}: ${seconds} s (${values})`,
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
    `Renderer rows against main: ${String(rounds)} rounds, alternating, on ${cpu[0]?.model.trim() ?? 'unknown CPU'} ` +
    `×${String(cpu.length)}, Node ${process.version} (PR ${(process.env['PR_HEAD_SHA'] || git(head, ['rev-parse', 'HEAD'])).slice(0, 7)}, ` +
    `main ${baseSha.slice(0, 7)})`;
  console.log(`\n${textTable(verdicts, title)}`);
  for (const line of failureLines(verdicts)) console.log(line);
  for (const line of acceptedLines(verdicts)) console.log(`::warning::${line}`);
  if (!baseReported) console.log(`::error::${NO_BASE_E2E_REPORT}`);
  appendTo(
    'GITHUB_STEP_SUMMARY',
    `${markdownSummary(verdicts, rounds, title)}\n${baseReported ? '' : `${NO_BASE_E2E_REPORT}\n`}`,
  );
  if (
    !baseReported ||
    verdicts.some(({ status }) => status === 'slower' || status === 'not measured')
  ) {
    process.exitCode = 1;
  }
}

const [first, ...rest] = process.argv.slice(2);
if (first === 'gate' && rest[0] !== undefined) {
  gate(rest[0]);
} else if (first !== undefined && first !== 'gate') {
  const at = rest.indexOf('--rounds');
  const rounds = at === -1 ? E2E_ROUNDS : Number(rest[at + 1]);
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error('--rounds takes a positive integer');
  await compare(resolve(first), rounds, rest.includes('--accept-slower'));
} else {
  console.error('Usage: e2e-compare-run.ts gate <rev> | <base-dir> [--rounds N] [--accept-slower]');
  process.exitCode = 2;
}
