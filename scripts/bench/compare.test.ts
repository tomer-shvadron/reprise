import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CI_FACTOR, loadBudgets, type ResolvedBudget } from './budgets.ts';
import {
  MIN_DELTA_SHARE,
  MIN_PAIRED_ROUNDS,
  ROUNDS,
  floorShare,
  FLOOR_SHARES,
  noteLines,
  readNotes,
  acceptedLines,
  failureLines,
  TOLERANCE,
  comparedRows,
  markdownSummary,
  median,
  readReport,
  testNamePattern,
  textTable,
  touchesWatched,
  verdict,
  WATCH_OVERRIDES,
  watchedPaths,
  type Verdict,
} from './compare.ts';

const ROADMAP = join(import.meta.dirname, '..', '..', 'docs/plans/roadmap.md');

const COLD = { metric: 'Full layout, cold', threshold: 850 };
const RELAYOUT = { metric: 'Re-layout', threshold: 54.4 };
const five = (value: number | undefined): (number | undefined)[] =>
  Array.from({ length: 5 }, () => value);

describe('testNamePattern', () => {
  const pattern = new RegExp(testNamePattern(['Full layout, cold', 'Odd (name.+)']));

  it('matches the metric and a describe-prefixed form, not a longer name', () => {
    expect(pattern.test('Full layout, cold')).toBe(true);
    expect(pattern.test('Some suite Full layout, cold')).toBe(true);
    expect(pattern.test('Full layout, cold, tab notation')).toBe(false);
  });

  it('escapes regex characters', () => {
    expect(pattern.test('Odd (name.+)')).toBe(true);
    expect(pattern.test('Odd (nameX+)')).toBe(false);
  });
});

describe('readReport', () => {
  const entry = (status: string, meta: unknown): unknown => ({ status, meta });

  it('reads passed and failed tests with a budget and ignores the rest', () => {
    const report = {
      testResults: [
        {
          assertionResults: [
            entry('passed', { budget: { metric: 'A', measured: 12.5, enforced: true } }),
            entry('failed', { budget: { metric: 'B', measured: 900, enforced: true } }),
            entry('skipped', {}),
          ],
        },
      ],
    };
    expect([...readReport(report)]).toEqual([
      ['A', 12.5],
      ['B', 900],
    ]);
  });

  it('gives an empty map for a malformed report', () => {
    expect(readReport(null).size).toBe(0);
    expect(readReport({}).size).toBe(0);
    expect(readReport({ testResults: [null, { assertionResults: 3 }] }).size).toBe(0);
  });
});

describe('median', () => {
  it('takes the middle, or the mean of the middle two', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('verdict', () => {
  it('passes identical values', () => {
    expect(verdict(COLD, five(200), five(200), false).status).toBe('pass');
  });

  it('fails a 2x slowdown in every round', () => {
    const v = verdict(COLD, five(200), five(400), false);
    expect([v.status, v.ratio, v.delta]).toEqual(['slower', 2, 200]);
  });

  it('passes a 1.3x ratio whose delta is under the minimum', () => {
    expect(verdict(RELAYOUT, five(4), five(5.2), false).status).toBe('pass');
  });

  it('passes a delta over the minimum at ratio 1.1', () => {
    expect(verdict(COLD, five(500), five(550), false).status).toBe('pass');
  });

  it('reports 0.7x as faster', () => {
    expect(verdict(COLD, five(200), five(140), false).status).toBe('faster');
  });

  it('turns slower into accepted with the label', () => {
    expect(verdict(COLD, five(200), five(400), true).status).toBe('slower, accepted');
  });

  it('reports a row base never measured as new', () => {
    expect(verdict(COLD, five(undefined), five(200), false).status).toBe('new');
  });

  it('fails a row head measured in fewer than 3 rounds', () => {
    const head = [200, undefined, 200, undefined, undefined];
    expect(verdict(COLD, five(200), head, false).status).toBe('not measured');
  });

  it('ignores a single outlier round', () => {
    const head = [600, 200, 200, 200, 200];
    expect(verdict(COLD, five(200), head, false).status).toBe('pass');
  });
});

describe('verdict boundaries', () => {
  it('passes exactly the tolerance and fails just over it', () => {
    expect(verdict(COLD, five(400), five(480), false).status).toBe('pass');
    expect(verdict(COLD, five(400), five(484), false).status).toBe('slower');
  });

  it('passes a delta exactly at the floor and fails just over it', () => {
    const floor = COLD.threshold * MIN_DELTA_SHARE;
    expect(verdict(COLD, five(100), five(100 + floor), false).status).toBe('pass');
    expect(verdict(COLD, five(100), five(100 + floor + 1), false).status).toBe('slower');
  });

  it('reports exactly 1/tolerance as pass and just under it as faster', () => {
    expect(verdict(COLD, five(240), five(200), false).status).toBe('pass');
    expect(verdict(COLD, five(240), five(199), false).status).toBe('faster');
  });

  it('measures with exactly the minimum paired rounds and not with one fewer', () => {
    const rounds = (paired: number): (number | undefined)[] =>
      Array.from({ length: 5 }, (_, index) => (index < paired ? 400 : undefined));
    expect(verdict(COLD, five(200), rounds(MIN_PAIRED_ROUNDS), false).status).toBe('slower');
    expect(verdict(COLD, five(200), rounds(MIN_PAIRED_ROUNDS - 1), false).status).toBe(
      'not measured',
    );
  });

  it('pairs only the rounds where base measured too', () => {
    expect(verdict(COLD, [undefined, undefined, 200, 200, 200], five(400), false).status).toBe(
      'slower',
    );
  });

  it('keeps not measured when the label is on', () => {
    expect(verdict(COLD, five(200), five(undefined), true).status).toBe('not measured');
  });

  it('fails every row when base reported nothing, instead of calling them new', () => {
    expect(verdict(COLD, five(undefined), five(900), false, false).status).toBe('not measured');
  });
});

describe('per-row floors', () => {
  it('defaults to the shared share and takes an override', () => {
    expect(floorShare('Anything')).toBe(MIN_DELTA_SHARE);
    expect(floorShare('Re-layout', { 'Re-layout': 0.5 })).toBe(0.5);
  });

  it('lets a row floor decide the verdict', () => {
    const tight = { ...RELAYOUT, floorShare: 0.01 };
    const loose = { ...RELAYOUT, floorShare: 0.5 };
    expect(verdict(tight, five(10), five(13), false).status).toBe('slower');
    expect(verdict(loose, five(10), five(13), false).status).toBe('pass');
    expect(verdict(tight, five(10), five(13), false).minDelta).toBeCloseTo(0.544);
  });
});

describe('the per-row floors', () => {
  const ciMs = (metric: string, budget: number): number => floorShare(metric) * budget * CI_FACTOR;

  it('pins the tightened rows at the floor they had and raises three after false failures', () => {
    expect(Object.keys(FLOOR_SHARES)).toHaveLength(7);
    expect(ciMs('Re-layout after a rhythm edit, continuous', 7)).toBeCloseTo(0.5);
    expect(ciMs('Re-layout after a segment-break-moving edit, continuous', 8)).toBeCloseTo(2.7);
    expect(ciMs('Song insights note table, long score, cold', 9)).toBeCloseTo(2.7);
    expect(floorShare('Renderer heap after opening the long score') * 200).toBeCloseTo(20);
    expect(ciMs('Rhythm key over a two-bar range (apply + re-layout), continuous', 12)).toBeCloseTo(
      4.5,
    );
    expect(ciMs('Note entry keystroke (apply + re-layout), continuous', 8)).toBeCloseTo(3.0);
    expect(ciMs('Hit test, 1 000 points, long score', 20)).toBeCloseTo(4.5);
  });

  it('leaves every other row on the share', () => {
    expect(floorShare('Re-layout after a single-note edit')).toBe(MIN_DELTA_SHARE);
    expect(floorShare('Full layout, cold')).toBe(MIN_DELTA_SHARE);
    expect(floorShare('Song insights analysis, long score')).toBe(MIN_DELTA_SHARE);
  });

  it('names rows that exist in the roadmap table', () => {
    const { budgets } = loadBudgets(ROADMAP, {});
    for (const metric of Object.keys(FLOOR_SHARES)) {
      expect(
        budgets.some((budget) => budget.metric === metric),
        `FLOOR_SHARES names "${metric}", which is not a roadmap budget row`,
      ).toBe(true);
    }
  });

  it('assumes the budgets the roadmap table now holds', () => {
    const { budgets } = loadBudgets(ROADMAP, {});
    const value = (metric: string) => budgets.find((budget) => budget.metric === metric)?.value;
    expect(value('Re-layout after a rhythm edit, continuous')).toBe(7);
    expect(value('Re-layout after a segment-break-moving edit, continuous')).toBe(8);
    expect(value('Song insights note table, long score, cold')).toBe(9);
    expect(value('Renderer heap after opening the long score')).toBe(200);
    expect(value('Rhythm key over a two-bar range (apply + re-layout), continuous')).toBe(12);
    expect(value('Note entry keystroke (apply + re-layout), continuous')).toBe(8);
    expect(value('Hit test, 1 000 points, long score')).toBe(20);
  });
});

describe('row notes', () => {
  const report = (note: unknown) => ({
    testResults: [
      { assertionResults: [{ meta: { budget: { metric: 'Row', measured: 1, note } } }] },
    ],
  });

  it('reads a note and prints both trees', () => {
    const notes = readNotes(report('16 of 31 edits keep a segment break'));
    expect([...notes]).toEqual([['Row', '16 of 31 edits keep a segment break']]);
    expect(noteLines(notes, new Map())).toEqual([
      'Row: main 16 of 31 edits keep a segment break; PR -.',
    ]);
  });

  it('ignores a missing or malformed note', () => {
    expect(readNotes(report(undefined)).size).toBe(0);
    expect(readNotes(report(3)).size).toBe(0);
    expect(readNotes('nothing').size).toBe(0);
  });
});

describe('accepted rows', () => {
  it('get a line saying the label stays until removed', () => {
    const accepted = verdict(COLD, five(200), five(400), true);
    expect(acceptedLines([accepted, verdict(COLD, five(200), five(200), true)])).toEqual([
      'Full layout, cold is 2.00× main (+200.0 ms), accepted by the bench:accept-slower label. The label stays until removed, so it accepts every later push too.',
    ]);
  });
});

describe('the tables', () => {
  const pass = verdict(COLD, [200, 210, 190], [202, 208, 192], false);
  const slower = verdict(RELAYOUT, [10, 10, 10], [20, 20, 20], false);
  const title = 'Bench against main: 3 rounds';

  it('prints text', () => {
    expect(textTable([pass, slower], title)).toBe(
      [
        title,
        'Metric             main      PR        Ratio  Delta     Fails above         Status',
        'Full layout, cold  200.0 ms  202.0 ms  1.01×  +2.0 ms   ×1.20 and +42.5 ms  pass',
        'Re-layout          10.0 ms   20.0 ms   2.00×  +10.0 ms  ×1.20 and +2.7 ms   slower',
      ].join('\n'),
    );
  });

  it('prints markdown with the rounds and a line per failure', () => {
    const rows: Verdict[] = [pass, slower];
    expect(markdownSummary(rows, 3, title)).toBe(
      [
        `### ${title}`,
        '',
        '| Metric | main | PR | Ratio | Delta | Fails above | Status |',
        '| --- | --- | --- | --- | --- | --- | --- |',
        '| Full layout, cold | 200.0 ms | 202.0 ms | 1.01× | +2.0 ms | ×1.20 and +42.5 ms | pass |',
        '| Re-layout | 10.0 ms | 20.0 ms | 2.00× | +10.0 ms | ×1.20 and +2.7 ms | slower |',
        '',
        '<details>',
        '<summary>Every round</summary>',
        '',
        '| Metric | Round | main | PR |',
        '| --- | --- | --- | --- |',
        '| Full layout, cold | 1/3 | 200.0 ms | 202.0 ms |',
        '| Full layout, cold | 2/3 | 210.0 ms | 208.0 ms |',
        '| Full layout, cold | 3/3 | 190.0 ms | 192.0 ms |',
        '| Re-layout | 1/3 | 10.0 ms | 20.0 ms |',
        '| Re-layout | 2/3 | 10.0 ms | 20.0 ms |',
        '| Re-layout | 3/3 | 10.0 ms | 20.0 ms |',
        '',
        '</details>',
        '',
        'Re-layout is 2.00× main (+10.0 ms), over ×1.20 and +2.7 ms. A deliberate trade takes the bench:accept-slower label and a re-run of this job (docs/plans/roadmap.md#budgets).',
        '',
      ].join('\n'),
    );
  });
});

describe('rows in MB', () => {
  const heap = verdict(
    { metric: 'Renderer heap', threshold: 400, unit: 'MB' },
    [87, 88, 87],
    [105, 106, 107],
    false,
  );

  it('print their unit in the text table, the markdown and the failure line', () => {
    expect(textTable([heap], 'T')).toContain(
      '87.0 MB  106.0 MB  1.21×  +18.0 MB  ×1.20 and +20.0 MB',
    );
    expect(markdownSummary([heap], 3, 'T')).toContain(
      '| Renderer heap | 1/3 | 87.0 MB | 105.0 MB |',
    );
    expect(heap.status).toBe('pass');
    const slower = verdict(
      { metric: 'Renderer heap', threshold: 400, unit: 'MB' },
      [87, 88, 87],
      [110, 111, 112],
      false,
    );
    expect(failureLines([slower])[0]).toContain('(+23.0 MB), over ×1.20 and +20.0 MB.');
  });
});

describe('watched paths of an e2e row', () => {
  it('watch the row workspace and its dependencies like a bench row', () => {
    const row: ResolvedBudget = {
      metric: 'Drop',
      value: 1,
      unit: 'ms',
      assertedBy: { kind: 'e2e', path: 'apps/web/e2e/player/budgets.spec.ts' },
      threshold: 1,
      factor: 1,
    };
    const workspaces = new Map([
      ['apps/web', ['packages/layout']],
      ['packages/layout', []],
      ['packages/audio', []],
    ]);
    const watched = watchedPaths([row], workspaces);
    expect(watched.slice(0, 2)).toEqual(['apps/web/', 'packages/layout/']);
    expect(watched).not.toContain('packages/audio/');
    expect(comparedRows([row])).toEqual([]);
  });
});

describe('watched paths', () => {
  const bench = (metric: string, path: string, unit: 'ms' | 'MB' = 'ms'): ResolvedBudget => ({
    metric,
    value: 1,
    unit,
    assertedBy: { kind: 'bench', path },
    threshold: 1,
    factor: 1,
  });
  const rows = comparedRows([bench('Cold', 'packages/layout/src/layout.bench.ts')]);
  const workspaces = new Map([
    ['packages/layout', ['packages/model']],
    ['packages/model', []],
    ['apps/web', ['packages/layout']],
  ]);
  const watched = watchedPaths(rows, workspaces);

  it('holds the bench workspace, its dependencies and the fixed list', () => {
    expect(watched).toEqual([
      'packages/layout/',
      'packages/model/',
      'scripts/bench/',
      'vitest.config.ts',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.nvmrc',
      'tsconfig.base.json',
      '.github/workflows/ci.yml',
    ]);
  });

  it('lets a row watch only the paths it names, not its workspace', () => {
    const web = comparedRows([bench('Insights', 'apps/web/src/lib/insights/insights.bench.ts')]);
    const overridden = watchedPaths(web, workspaces, {
      Insights: ['apps/web/src/lib/', 'apps/web/src/test/', 'packages/model/'],
    });
    expect(overridden.slice(0, 3)).toEqual([
      'apps/web/src/lib/',
      'apps/web/src/test/',
      'packages/model/',
    ]);
    expect(touchesWatched(['apps/web/src/lib/insights/key.ts'], overridden)).toBe(true);
    expect(touchesWatched(['packages/model/src/note.ts'], overridden)).toBe(true);
    expect(touchesWatched(['apps/web/src/features/score/score.tsx'], overridden)).toBe(false);
    expect(touchesWatched(['packages/layout/src/layout.ts'], overridden)).toBe(false);
    // Without the override the same row watches the web workspace and what it depends on.
    expect(
      touchesWatched(['apps/web/src/features/score/score.tsx'], watchedPaths(web, workspaces, {})),
    ).toBe(true);
  });

  it('overrides the two song insights rows, and only rows that exist in the roadmap', () => {
    const roadmap = readFileSync(ROADMAP, 'utf8');
    expect(Object.keys(WATCH_OVERRIDES).sort()).toEqual([
      'Song insights analysis, long score',
      'Song insights note table, long score, cold',
    ]);
    for (const metric of Object.keys(WATCH_OVERRIDES)) expect(roadmap).toContain(`| ${metric}`);
    for (const paths of Object.values(WATCH_OVERRIDES)) {
      expect(paths).toEqual(['apps/web/src/lib/', 'apps/web/src/test/', 'packages/model/']);
    }
  });

  it('keeps only ms bench rows', () => {
    expect(comparedRows([bench('Heap', 'a/b.bench.ts', 'MB')])).toEqual([]);
  });

  it('matches prefixes and exact paths', () => {
    expect(touchesWatched(['packages/model/src/x.ts'], watched)).toBe(true);
    expect(touchesWatched(['apps/web/src/x.tsx'], watched)).toBe(false);
    expect(touchesWatched(['docs/plans/roadmap.md'], watched)).toBe(false);
    expect(touchesWatched(['pnpm-lock.yaml'], watched)).toBe(true);
    expect(touchesWatched(['package.json.bak'], watched)).toBe(false);
  });
});

const WORDS: Record<number, string> = { 3: 'three', 5: 'five', 7: 'seven' };

describe('the roadmap note', () => {
  const note = readFileSync(ROADMAP, 'utf8');

  it('states the rule, the floor, the label and the measured ranges', () => {
    expect(note).toContain(
      `above ×${TOLERANCE.toFixed(2)} and whose paired median delta is above a per-row floor, ${String(MIN_DELTA_SHARE * 100)}% of the row's threshold`,
    );
    expect(note).toContain(`${WORDS[ROUNDS] ?? String(ROUNDS)} alternating rounds`);
    expect(note).toContain('bench:accept-slower');
    expect(note).toContain('The label stays on the PR until it is removed');
    expect(note).toContain('0.83 to 1.14');
    expect(note).toContain('2.4 to 4.3 minutes');
    expect(note).toContain('the median of the edits that keep the segment breaks');
    expect(note).toContain('Segment breaks are stable (#147)');
    expect(note).toContain('#147');
    expect(note).toContain('1.5 × the largest unchanged delta');
    expect(note).toContain('Re-layout after a segment-break-moving edit, continuous');
  });
});
