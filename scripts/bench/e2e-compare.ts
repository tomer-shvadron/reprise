/**
 * The pure logic of `pnpm e2e:compare`: which budgeted rows the e2e suite measures, how a
 * Playwright JSON report yields them, and the two gates that keep the job cheap. The verdict is
 * compare.ts's, unchanged. Nothing here spawns a process, so Node runs it before `pnpm install`.
 */
import type { ResolvedBudget } from './budgets.ts';
import { median, testNamePattern } from './compare.ts';

/** Seven alternating rounds: a paired median then spreads by about 0.67 of one run's spread. */
export const E2E_ROUNDS = 7;

/** The e2e rows with a number to compare: time in ms and the renderer heap in MB. */
export function comparedE2eRows(budgets: readonly ResolvedBudget[]): ResolvedBudget[] {
  return budgets.filter(
    ({ unit, assertedBy }) => (unit === 'ms' || unit === 'MB') && assertedBy.kind === 'e2e',
  );
}

/**
 * Paths that move the renderer rows without moving `bench-compare`'s: the soundfont pins the heap
 * row loads and the CI setup that fetches it. Kept out of FIXED_WATCHED, which bench-compare uses.
 */
export const E2E_GATE_EXTRA = ['scripts/sounds/', '.github/actions/setup/'];

/** What one side runs; undefined when its table has no compared row, which must not run the whole suite. */
export function sideFilter(
  rows: readonly ResolvedBudget[],
): { files: string[]; pattern: string } | undefined {
  if (rows.length === 0) return undefined;
  return { files: specFiles(rows), pattern: testNamePattern(rows.map(({ metric }) => metric)) };
}

export function specFiles(rows: readonly ResolvedBudget[]): string[] {
  const paths = rows.flatMap(({ assertedBy }) =>
    assertedBy.kind === 'e2e' ? [assertedBy.path] : [],
  );
  return [...new Set(paths)];
}

/** The line `budgets.spec.ts` prints per row: `budget: <metric>: <n> ms|MB (threshold ...`. */
const BUDGET_LINE = /^budget: (.+?): (\d+(?:\.\d+)?) (?:ms|MB) \(/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function textOf(chunk: unknown): string {
  if (!isRecord(chunk)) return '';
  const { text, buffer } = chunk;
  if (typeof text === 'string') return text;
  return typeof buffer === 'string' ? Buffer.from(buffer, 'base64').toString('utf8') : '';
}

function collect(suite: unknown, into: Map<string, number[]>): void {
  if (!isRecord(suite)) return;
  const { specs, suites } = suite;
  for (const spec of Array.isArray(specs) ? specs : []) {
    const tests = isRecord(spec) && Array.isArray(spec['tests']) ? spec['tests'] : [];
    for (const test of tests) {
      const results = isRecord(test) && Array.isArray(test['results']) ? test['results'] : [];
      for (const result of results) {
        const stdout = isRecord(result) && Array.isArray(result['stdout']) ? result['stdout'] : [];
        for (const line of stdout.map(textOf).join('').split('\n')) {
          const match = BUDGET_LINE.exec(line.trim());
          const metric = match?.[1];
          if (metric === undefined) continue;
          into.set(metric, [...(into.get(metric) ?? []), Number(match?.[2])]);
        }
      }
    }
  }
  for (const child of Array.isArray(suites) ? suites : []) collect(child, into);
}

/**
 * Reads the `budget:` lines of a Playwright JSON report (`--reporter=json`). A metric printed
 * more than once (a retry) counts as its median. Never throws: a malformed report is empty. A
 * run that failed its ceiling still counts, the line is printed before the assertion.
 */
export function readPlaywrightBudgets(json: unknown): Map<string, number> {
  const all = new Map<string, number[]>();
  if (isRecord(json)) collect(json, all);
  return new Map([...all].map(([metric, values]) => [metric, median(values)]));
}

/**
 * The paths whose change alters what a run measures even when the built bundle is the same: the
 * spec and its harness, the packages that write the long score at global setup, and the tooling.
 */
export const HARNESS_WATCHED = [
  'apps/web/e2e/player/budgets.spec.ts',
  'apps/web/e2e/player/test/',
  'apps/web/playwright.config.ts',
  // `vite preview` sends this config's headers without changing dist.
  'apps/web/vite.config.ts',
  'packages/model/',
  'packages/formats/',
  'scripts/bench/',
  '.github/workflows/ci.yml',
  'package.json',
  'apps/web/package.json',
  'pnpm-lock.yaml',
  '.nvmrc',
];

/** Path to content hash, for every file of a build. */
export type TreeHashes = ReadonlyMap<string, string>;

export function sameBuild(a: TreeHashes, b: TreeHashes): boolean {
  if (a.size !== b.size) return false;
  return [...a].every(([path, hash]) => b.get(path) === hash);
}

/** Skip only when the bundle is byte-identical and nothing that shapes the measurement moved. */
export function shouldMeasure(buildsMatch: boolean, changed: readonly string[]): boolean {
  if (!buildsMatch) return true;
  return changed.some((path) =>
    HARNESS_WATCHED.some((entry) =>
      entry.endsWith('/') ? path.startsWith(entry) : path === entry,
    ),
  );
}

export const NO_BASE_E2E_REPORT =
  'main produced no budget lines in any round; check the base install and build and that main still has budgets.spec.ts.';
