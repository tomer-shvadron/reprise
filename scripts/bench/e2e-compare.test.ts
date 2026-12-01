import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadBudgets } from './budgets.ts';
import {
  FIXED_WATCHED,
  comparedRows,
  floorShare,
  testNamePattern,
  verdict,
  watchedPaths,
} from './compare.ts';
import {
  E2E_ROUNDS,
  HARNESS_WATCHED,
  comparedE2eRows,
  readPlaywrightBudgets,
  sameBuild,
  shouldMeasure,
  specFiles,
  sideFilter,
  E2E_GATE_EXTRA,
} from './e2e-compare.ts';

const ROADMAP = join(import.meta.dirname, '..', '..', 'docs/plans/roadmap.md');
const DROP = 'Time from file drop to first paint';
const HEAP = 'Renderer heap after opening the long score';

const line = (metric: string, value: string, unit: string): string =>
  `budget: ${metric}: ${value} ${unit} (threshold 1700 ${unit}, budget 500 ${unit} ×3.4)\n`;

const spec = (title: string, stdout: unknown[], status = 'passed'): unknown => ({
  title,
  tests: [{ results: [{ status, stdout }] }],
});

const text = (value: string): unknown => ({ text: value });
const base64 = (value: string): unknown => ({ buffer: Buffer.from(value).toString('base64') });

describe('comparedE2eRows', () => {
  const { budgets, error } = loadBudgets(ROADMAP, { CI: '1' });

  it('finds exactly the two renderer rows, in their units and table order', () => {
    expect(error).toBe('');
    const rows = comparedE2eRows(budgets);
    expect(rows.map(({ metric, unit }) => [metric, unit])).toEqual([
      [HEAP, 'MB'],
      [DROP, 'ms'],
    ]);
    expect(specFiles(rows)).toEqual(['apps/web/e2e/player/budgets.spec.ts']);
  });
});

describe('readPlaywrightBudgets', () => {
  it('reads both rows of a report with a text and a base64 stdout entry', () => {
    const report = {
      suites: [
        {
          file: 'player/budgets.spec.ts',
          specs: [
            spec(DROP, [text('some other log\n'), text(line(DROP, '1071.3', 'ms'))]),
            spec(HEAP, [base64(line(HEAP, '87.5', 'MB'))]),
          ],
        },
      ],
    };
    expect(readPlaywrightBudgets(report)).toEqual(
      new Map([
        [DROP, 1071.3],
        [HEAP, 87.5],
      ]),
    );
  });

  it('reads a report trimmed from a real Playwright run, one chunk per console.log', () => {
    const report = {
      suites: [
        {
          title: 'player/budgets.spec.ts',
          file: 'player/budgets.spec.ts',
          specs: [
            {
              title: DROP,
              tests: [
                {
                  results: [
                    {
                      status: 'failed',
                      error: { message: 'Error: runs: 561, 602, 716 ms' },
                      stdout: [
                        {
                          text: 'budget: Time from file drop to first paint: 602.2 ms (threshold 500 ms, budget 500 ms ×1)\n',
                        },
                      ],
                    },
                  ],
                  status: 'unexpected',
                },
              ],
            },
            {
              title: HEAP,
              tests: [
                {
                  results: [
                    {
                      status: 'passed',
                      stdout: [
                        {
                          text: 'budget: Renderer heap after opening the long score: 87.6 MB (threshold 400 MB, budget 400 MB ×1)\n',
                        },
                      ],
                    },
                  ],
                  status: 'expected',
                },
              ],
            },
          ],
        },
      ],
    };
    expect(readPlaywrightBudgets(report)).toEqual(
      new Map([
        [DROP, 602.2],
        [HEAP, 87.6],
      ]),
    );
  });

  it('walks nested describe suites', () => {
    const report = {
      suites: [
        {
          specs: [],
          suites: [{ suites: [{ specs: [spec(HEAP, [text(line(HEAP, '90', 'MB'))])] }] }],
        },
      ],
    };
    expect(readPlaywrightBudgets(report).get(HEAP)).toBe(90);
  });

  it('counts a run that failed its ceiling, since the line is printed first', () => {
    const report = {
      suites: [{ specs: [spec(DROP, [text(line(DROP, '1900', 'ms'))], 'failed')] }],
    };
    expect(readPlaywrightBudgets(report).get(DROP)).toBe(1900);
  });

  it('takes the median of a row printed more than once', () => {
    const stdout = ['1000', '1400', '1100'].map((value) => text(line(DROP, value, 'ms')));
    expect(readPlaywrightBudgets({ suites: [{ specs: [spec(DROP, stdout)] }] }).get(DROP)).toBe(
      1100,
    );
  });

  it('reads several lines in one chunk, which Playwright may emit', () => {
    const chunk = text(line(DROP, '1000', 'ms') + line(HEAP, '88', 'MB'));
    expect(readPlaywrightBudgets({ suites: [{ specs: [spec(DROP, [chunk])] }] }).size).toBe(2);
  });

  it('ignores other lines, and a budget-like line without a number', () => {
    const stdout = [text('budget: nothing\nbudget: X: abc ms (\nlog 1\n')];
    expect(readPlaywrightBudgets({ suites: [{ specs: [spec(DROP, stdout)] }] }).size).toBe(0);
  });

  it('gives an empty map for a malformed or empty report', () => {
    for (const json of [
      undefined,
      null,
      'x',
      3,
      [],
      {},
      { suites: 'x' },
      { suites: [null, { specs: [1] }] },
    ]) {
      expect(readPlaywrightBudgets(json).size).toBe(0);
    }
  });
});

describe('testNamePattern on Playwright titles', () => {
  const pattern = new RegExp(testNamePattern([DROP, HEAP]));

  it('matches the full title form and not a longer name', () => {
    expect(pattern.test(`budgets.spec.ts › ${DROP}`)).toBe(true);
    expect(pattern.test(`budgets.spec.ts › ${HEAP}`)).toBe(true);
    expect(pattern.test(`budgets.spec.ts › ${DROP}, warm`)).toBe(false);
  });
});

describe('sameBuild', () => {
  const a = new Map([
    ['index.html', 'h1'],
    ['assets/app.js', 'h2'],
  ]);

  it('is true only for equal path-to-hash maps', () => {
    expect(sameBuild(a, new Map(a))).toBe(true);
    expect(sameBuild(a, new Map([...a, ['assets/app.js', 'other']]))).toBe(false);
    expect(sameBuild(a, new Map([...a, ['extra.css', 'h3']]))).toBe(false);
    expect(sameBuild(a, new Map([['index.html', 'h1']]))).toBe(false);
    expect(
      sameBuild(
        a,
        new Map([
          ['index.html', 'h1'],
          ['assets/other.js', 'h2'],
        ]),
      ),
    ).toBe(false);
  });
});

describe('shouldMeasure', () => {
  it('skips only on the same bundle with no measuring path changed', () => {
    expect(shouldMeasure(true, ['apps/web/src/x.test.ts', 'docs/a.md'])).toBe(false);
    expect(shouldMeasure(false, ['docs/a.md'])).toBe(true);
    expect(shouldMeasure(true, ['apps/web/e2e/player/budgets.spec.ts'])).toBe(true);
    expect(shouldMeasure(true, ['apps/web/e2e/player/test/scores.ts'])).toBe(true);
    expect(shouldMeasure(true, ['packages/model/src/a.ts'])).toBe(true);
    expect(shouldMeasure(true, ['scripts/bench/e2e-compare.ts'])).toBe(true);
    expect(shouldMeasure(false, [])).toBe(true);
    expect(shouldMeasure(true, [])).toBe(false);
  });

  it('lists only paths that exist in the repository', () => {
    const root = join(import.meta.dirname, '..', '..');
    for (const path of HARNESS_WATCHED) expect(existsSync(join(root, path)), path).toBe(true);
  });
});

describe('verdict with realistic renderer numbers', () => {
  const { budgets } = loadBudgets(ROADMAP, { CI: '1' });
  const rows = comparedE2eRows(budgets);
  const row = (metric: string) => {
    const found = rows.find((candidate) => candidate.metric === metric);
    if (!found) throw new Error(metric);
    return { ...found, floorShare: floorShare(metric) };
  };
  const scatter = [1, 0.96, 1.04, 0.98, 1.05, 0.95, 1.02];
  const around = (value: number, factor = 1): number[] => scatter.map((s) => value * s * factor);

  it('runs seven rounds', () => {
    expect(E2E_ROUNDS).toBe(7);
  });

  it('passes seven A/A rounds near 1000 ms with scatter', () => {
    const result = verdict(row(DROP), around(1000), around(1000).reverse(), false);
    expect(result.status).toBe('pass');
    expect(result.unit).toBe('ms');
  });

  it('fails a 1.25x head, and accepts it with the label', () => {
    expect(verdict(row(DROP), around(1000), around(1000, 1.25), false).status).toBe('slower');
    expect(verdict(row(DROP), around(1000), around(1000, 1.25), true).status).toBe(
      'slower, accepted',
    );
  });

  it('holds the heap to its 20 MB floor', () => {
    const flat = (value: number): number[] => Array.from({ length: 7 }, () => value);
    const heap = verdict(row(HEAP), flat(87.5), flat(105), false);
    expect(heap.status).toBe('pass');
    expect(heap.unit).toBe('MB');
    expect(verdict(row(HEAP), flat(87.5), flat(110), false).status).toBe('slower');
  });

  it('does not measure a row with two paired rounds', () => {
    expect(verdict(row(DROP), [1000, 1000], [1000, 1000], false).status).toBe('not measured');
  });
});

describe('sideFilter', () => {
  const { budgets } = loadBudgets(ROADMAP, { CI: '1' });

  it('is undefined for a side with no compared row, so it never runs the whole suite', () => {
    expect(sideFilter([])).toBeUndefined();
    expect(sideFilter(comparedE2eRows(budgets))?.files).toEqual([
      'apps/web/e2e/player/budgets.spec.ts',
    ]);
  });
});

describe('the e2e gate paths', () => {
  it('add the soundfont pins and the CI setup, which bench-compare does not watch', () => {
    expect(E2E_GATE_EXTRA).toEqual(['scripts/sounds/', '.github/actions/setup/']);
    const { budgets } = loadBudgets(ROADMAP, { CI: '1' });
    const watched = watchedPaths(comparedRows(budgets), new Map());
    for (const path of E2E_GATE_EXTRA) expect(watched).not.toContain(path);
    expect(FIXED_WATCHED).not.toContain('scripts/sounds/');
  });

  it('puts the vite config among the measuring paths', () => {
    expect(shouldMeasure(true, ['apps/web/vite.config.ts'])).toBe(true);
  });
});
