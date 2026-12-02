import { describe, expect, it } from 'vitest';

import { manualTicker } from './offline-driver';
import { RecordingSink } from './recording-sink';
import { DEFAULT_CLICK_SETTINGS, createStandaloneClick } from './standalone-click';
import type { ClickSettings } from './standalone-click';

const settings = (partial: Partial<ClickSettings> = {}): ClickSettings => ({
  ...DEFAULT_CLICK_SETTINGS,
  ...partial,
});

function setup(options: { lookahead?: number; replan?: boolean } = { lookahead: 0.2 }) {
  const clock = { currentTime: 0 };
  const sink = new RecordingSink(clock);
  const scheduler = manualTicker();
  const click = createStandaloneClick({
    context: clock,
    sink,
    scheduler: scheduler.ticker,
    ...options,
    startLatency: 0.1,
  });
  /** Runs the clock to `to` in 25 ms ticks, as the worker's interval does. */
  const run = (to: number) => {
    while (clock.currentTime < to - 1e-9) {
      clock.currentTime = Math.min(to, clock.currentTime + 0.025);
      scheduler.fire();
    }
  };
  return { clock, sink, click, run, scheduler };
}

describe('the standalone click', () => {
  it.each([60, 120, 200])('clicks every beat on the grid at %d bpm', (bpm) => {
    const { sink, click, run } = setup();
    click.start(settings({ bpm }));
    run(3);
    const gap = 60 / bpm;
    const whens = sink.clicks.map((entry) => entry.when);
    expect(whens.length).toBeGreaterThanOrEqual(Math.floor(2.8 / gap));
    whens.forEach((when, index) => {
      expect(when).toBeCloseTo(0.1 + index * gap, 9);
    });
    expect(sink.clicks.every((entry) => entry.calledAt <= entry.when)).toBe(true);
  });

  it('accents the first beat of each bar, or the beats the pattern names', () => {
    const { sink, click, run } = setup();
    click.start(settings({ bpm: 240, beatsPerBar: 3 }));
    run(2);
    expect(sink.clicks.slice(0, 7).map((entry) => entry.accent)).toEqual([
      true,
      false,
      false,
      true,
      false,
      false,
      true,
    ]);
    const patterned = setup();
    patterned.click.start(
      settings({ bpm: 240, beatsPerBar: 4, accents: [true, false, true, false] }),
    );
    patterned.run(2);
    expect(patterned.sink.clicks.slice(0, 4).map((entry) => entry.accent)).toEqual([
      true,
      false,
      true,
      false,
    ]);
    const none = setup();
    none.click.start(settings({ accents: [] }));
    none.run(2);
    expect(none.sink.clicks.some((entry) => entry.accent)).toBe(false);
  });

  it.each([2, 3, 4] as const)('subdivides each beat in %d, soft between beats', (subdivision) => {
    const { sink, click, run } = setup();
    click.start(settings({ bpm: 60, beatsPerBar: 2, subdivision }));
    run(2.5);
    const clicks = sink.clicks.slice(0, subdivision * 2);
    clicks.forEach((entry, index) => {
      expect(entry.when).toBeCloseTo(0.1 + index / subdivision, 9);
      expect(entry.subdivision).toBe(index % subdivision !== 0);
      expect(entry.accent).toBe(index === 0);
    });
  });

  it('lands a tempo change on the next click, with no gap or doubled click', () => {
    const { sink, click, run, clock } = setup();
    click.start(settings({ bpm: 60 }));
    run(1.25);
    expect(clock.currentTime).toBeCloseTo(1.25, 9);
    click.update(settings({ bpm: 120 }));
    run(4);
    const whens = sink.clicks.map((entry) => entry.when);
    const gaps = whens.slice(1).map((when, index) => when - (whens[index] ?? 0));
    // 1 s gaps up to the click already scheduled in the lookahead, 0.5 s after it.
    const firstFast = gaps.findIndex((gap) => gap < 0.75);
    expect(firstFast).toBeGreaterThan(0);
    expect(gaps.slice(0, firstFast).every((gap) => Math.abs(gap - 1) < 1e-9)).toBe(true);
    expect(gaps.slice(firstFast).every((gap) => Math.abs(gap - 0.5) < 1e-9)).toBe(true);
    // The next beat after the change keeps its place; the gap after it is the new one.
    expect(whens[firstFast]).toBeLessThanOrEqual(1.25 + 1 + 1e-9);
  });

  it('applies a new subdivision at the next beat boundary, keeping the bar', () => {
    const { sink, click, run } = setup();
    click.start(settings({ bpm: 120, beatsPerBar: 4 }));
    run(0.6);
    click.update(settings({ bpm: 120, beatsPerBar: 4, subdivision: 2 }));
    run(2);
    const beatsOnly = sink.clicks.filter((entry) => !entry.subdivision);
    beatsOnly.forEach((entry, index) => {
      expect(entry.accent).toBe(index % 4 === 0);
    });
    const times = sink.clicks.map((entry) => entry.when);
    times.slice(1).forEach((when, index) => {
      const gap = when - (times[index] ?? 0);
      expect([0.5, 0.25].some((expected) => Math.abs(gap - expected) < 1e-9)).toBe(true);
    });
    expect(sink.clicks.some((entry) => entry.subdivision)).toBe(true);
  });

  it('re-times the next click at the new gap when the tempo rises from a slow one (no re-plan)', () => {
    const { sink, click, run, clock } = setup({ lookahead: 0.2, replan: false });
    click.start(settings({ bpm: 10 }));
    run(0.5);
    click.update(settings({ bpm: 200 }));
    run(1.5);
    // 10 bpm would have waited until 6.1 s; one new gap (0.3 s) after the last click, at 0.1 s,
    // is already past, so the click is clamped to now and the next follows one gap later.
    const after = sink.clicks.filter((entry) => entry.when > 0.5 - 1e-9);
    expect(after[0]?.when).toBeLessThan(clock.currentTime);
    expect(after[0]?.when).toBeCloseTo(0.51, 9);
    expect(after[1]?.when).toBeCloseTo(0.81, 9);
  });

  it('never schedules a re-timed click in the past', () => {
    const { sink, click, run, clock } = setup();
    click.start(settings({ bpm: 10 }));
    run(2);
    click.update(settings({ bpm: 600 }));
    run(2.5);
    sink.clicks
      .filter((entry) => entry.when > 2)
      .forEach((entry) => {
        expect(entry.when).toBeGreaterThanOrEqual(entry.calledAt);
      });
    expect(clock.currentTime).toBeCloseTo(2.5, 9);
  });

  it.each([
    // [from, to, beats played before the change, expected accents after it]
    { from: 4, to: 3, played: 2, accents: [false, true, false, false, true] },
    { from: 4, to: 3, played: 3, accents: [true, false, false, true] },
    { from: 3, to: 4, played: 2, accents: [false, false, true, false, false, false] },
    { from: 4, to: 3, played: 1, accents: [false, false, true, false, false, true] },
  ])(
    'takes the bar in progress when the meter goes $from to $to after $played beats',
    ({ from, to, played, accents }) => {
      const { sink, click, run } = setup();
      click.start(settings({ bpm: 120, beatsPerBar: from }));
      // Beat k sounds at 0.1 + k / 2; the change falls just after beat `played - 1`.
      run(0.1 + (played - 1) / 2 + 0.1);
      expect(
        sink.clicks.filter((entry) => entry.when < 0.1 + (played - 1) / 2 + 0.31),
      ).toHaveLength(played + 0);
      click.update(settings({ bpm: 120, beatsPerBar: to }));
      run(6);
      expect(
        sink.clicks
          .filter((entry) => entry.when > 0.1 + (played - 1) / 2 + 0.31)
          .slice(0, accents.length)
          .map((entry) => entry.accent),
      ).toEqual(accents);
    },
  );

  it('sets the volume at once and silences from now on stop', () => {
    const { sink, click, run, clock, scheduler } = setup();
    click.start(settings({ volume: 0.3 }));
    expect(sink.volume).toBe(0.3);
    run(0.5);
    click.update(settings({ volume: 0.8 }));
    expect(sink.volume).toBe(0.8);
    click.stop();
    expect(sink.cuts.at(-1)).toMatchObject({ kind: 'clicks', when: clock.currentTime });
    const count = sink.clicks.length;
    scheduler.fire();
    expect(sink.clicks).toHaveLength(count);
    expect(click.running).toBe(false);
  });

  it('restarts on the bar with its first beat', () => {
    const { sink, click, run } = setup();
    click.start(settings({ bpm: 120 }));
    run(0.8);
    click.stop();
    sink.clicks.length = 0;
    click.start();
    run(1.5);
    expect(sink.clicks[0]?.accent).toBe(true);
  });

  it('rejects settings out of range', () => {
    const { click } = setup();
    expect(() => {
      click.start(settings({ bpm: 5 }));
    }).toThrow(RangeError);
    expect(() => {
      click.update(settings({ beatsPerBar: 0 }));
    }).toThrow(RangeError);
    expect(() => {
      click.update(settings({ volume: 2 }));
    }).toThrow(RangeError);
    expect(() => {
      click.update({ ...settings(), subdivision: 5 as 1 });
    }).toThrow(RangeError);
  });

  it('loses no click to a 400 ms stall under the default look-ahead (#542)', () => {
    const { clock, sink, click, run, scheduler } = setup({});
    click.start(settings({ bpm: 120 }));
    run(1.3);
    // The timer's messages queue behind a long task: the clock moves, no tick runs.
    clock.currentTime = 1.7;
    scheduler.fire();
    run(3);
    const whens = sink.clicks.map((entry) => entry.when);
    for (let beat = 0; 0.1 + beat * 0.5 <= 3; beat++) {
      expect(whens.some((when) => Math.abs(when - (0.1 + beat * 0.5)) < 1e-6)).toBe(true);
    }
  });
});

describe('the standalone click re-plans on a setting change at the default look-ahead (#547)', () => {
  const MARGIN = 0.05;

  /** Plays to `at` (a tick boundary), applies `change`, and plays on to `to`. */
  function play(start: Partial<ClickSettings>, at: number, change: Partial<ClickSettings>, to = 6) {
    const rig = setup({});
    rig.click.start(settings(start));
    rig.run(at);
    rig.click.update(settings({ ...start, ...change }));
    rig.run(to);
    return { ...rig, calledAt: at };
  }

  const heard = (sink: RecordingSink) => sink.heard().clicks;

  it('hears a slower bpm within 50 ms, on a new grid from the last click kept', () => {
    const { sink, calledAt } = play({ bpm: 120 }, 1, { bpm: 60 });
    const clicks = heard(sink);
    const cut = calledAt + MARGIN;
    const kept = clicks.filter((click) => click.when < cut);
    const after = clicks.filter((click) => click.when >= cut);
    // Before the cut: the old grid every 0.5 s from 0.1; after it, every second from the last kept.
    for (const [index, click] of kept.entries())
      expect(click.when).toBeCloseTo(0.1 + index * 0.5, 9);
    const last = kept.at(-1)?.when ?? 0;
    expect(last).toBeGreaterThan(cut - 0.5 - 1e-9);
    expect(after[0]?.when).toBeCloseTo(last + 1, 9);
    for (const [index, click] of after.entries())
      expect(click.when).toBeCloseTo(last + 1 + index, 9);
    // Nothing doubled: every cancelled click was due at or after the cut.
    for (const click of sink.clicks.filter((entry) => entry.cancelled)) {
      expect(click.when).toBeGreaterThanOrEqual(cut);
    }
    expect(sink.cuts.filter((entry) => entry.kind === 'clicks-replan')).toHaveLength(1);
  });

  it('hears a faster bpm within 50 ms and never before the cut', () => {
    const { sink, calledAt } = play({ bpm: 60 }, 1.2, { bpm: 240 });
    const cut = calledAt + MARGIN;
    const after = heard(sink).filter((click) => click.when >= cut);
    expect(after[0]?.when).toBeGreaterThanOrEqual(cut);
    expect(after[0]?.when).toBeLessThan(cut + 0.25 + 1e-9);
    for (const [index, click] of after.entries()) {
      if (index > 0) expect(click.when - (after[index - 1]?.when ?? 0)).toBeCloseTo(0.25, 9);
      expect(click.when).toBeGreaterThanOrEqual(click.calledAt);
    }
  });

  it('keeps the phase of the beats and takes the new bar length at the first boundary after the cut', () => {
    const { sink, calledAt } = play({ bpm: 120, beatsPerBar: 4 }, 1, { beatsPerBar: 3 });
    const clicks = heard(sink);
    // The grid does not move.
    for (const [index, click] of clicks.entries())
      expect(click.when).toBeCloseTo(0.1 + index * 0.5, 9);
    const cut = calledAt + MARGIN;
    const from = clicks.findIndex((click) => click.when >= cut);
    // Beats before the cut are as played in 4/4; from the cut on every third is accented.
    const accents = clicks.slice(from).map((click) => click.accent);
    const firstDownbeat = accents.indexOf(true);
    expect(firstDownbeat).toBeGreaterThanOrEqual(0);
    for (const [index, accent] of accents.entries()) {
      if (index >= firstDownbeat) expect(accent).toBe((index - firstDownbeat) % 3 === 0);
    }
    expect(new Set(clicks.map((click) => click.when)).size).toBe(clicks.length);
  });

  it('hears a new accent pattern and subdivision from the cut', () => {
    const accented = play({ bpm: 120, accents: [true] }, 1, { accents: [true, true, true, true] });
    const cut = 1 + MARGIN;
    expect(
      heard(accented.sink)
        .filter((click) => click.when >= cut + 0.5)
        .every((c) => c.accent),
    ).toBe(true);
    const divided = play({ bpm: 120 }, 1, { subdivision: 2 });
    const after = heard(divided.sink).filter((click) => click.when >= cut);
    expect(after.some((click) => click.subdivision)).toBe(true);
    const clicks = heard(divided.sink);
    for (const [index, click] of clicks.entries()) {
      if (index > 0) expect(click.when).toBeGreaterThan(clicks[index - 1]?.when ?? 0);
    }
  });

  it('re-plans at most once per 100 ms for a burst and ends on the last bpm', () => {
    const rig = setup({});
    rig.click.start(settings({ bpm: 100 }));
    rig.run(1);
    for (let i = 0; i < 40; i++) {
      rig.click.update(settings({ bpm: 100 + i * 2 }));
      rig.clock.currentTime += 0.01;
      rig.scheduler.fire();
    }
    rig.run(4);
    expect(
      rig.sink.cuts.filter((entry) => entry.kind === 'clicks-replan').length,
    ).toBeLessThanOrEqual(6);
    const clicks = heard(rig.sink);
    const tail = clicks.slice(-5);
    for (const [index, click] of tail.entries()) {
      if (index > 0) expect(click.when - (tail[index - 1]?.when ?? 0)).toBeCloseTo(60 / 178, 9);
    }
  });

  /** Starts 30 bpm, nudges it to 40 and back, and returns every click heard. */
  function backAndForth(options: { replan?: boolean }) {
    const rig = setup(options);
    rig.click.start(settings({ bpm: 30 }));
    rig.run(0.5);
    rig.click.update(settings({ bpm: 40 }));
    rig.run(0.8);
    rig.click.update(settings({ bpm: 30 }));
    rig.run(6.2);
    return rig.sink.heard().clicks.map((click) => click.when);
  }

  it('keeps the grid when the bpm is changed and changed back', () => {
    // Without a re-plan the click at 2.1 s was already due on the old gap, and stays there.
    const expected = [0.1, 2.1, 4.1, 6.1];
    expect(backAndForth({ replan: false })).toEqual(
      expected.map((when) => expect.closeTo(when, 9) as number),
    );
    expect(backAndForth({})).toEqual(expected.map((when) => expect.closeTo(when, 9) as number));
  });

  it('re-times again when a normal tempo is halved and restored before its re-timed click', () => {
    const rig = setup({});
    rig.click.start(settings({ bpm: 120 }));
    rig.run(1);
    rig.click.update(settings({ bpm: 60 }));
    rig.run(1.12);
    rig.click.update(settings({ bpm: 120 }));
    rig.run(4);
    const whens = rig.sink.heard().clicks.map((click) => click.when);
    // 0.6 s is the last click kept; the 60 bpm gap after it (1.6 s) was taken back for 120 bpm.
    const kept = whens.indexOf(whens.find((when) => Math.abs(when - 0.6) < 1e-9) ?? -1);
    expect(kept).toBeGreaterThanOrEqual(0);
    expect(whens[kept + 1]).toBeLessThan(1.3);
    for (const [index, when] of whens.slice(kept + 1).entries()) {
      if (index > 0) expect(when - (whens[kept + index] ?? 0)).toBeCloseTo(0.5, 9);
    }
  });

  it('does nothing different without cancelClicksFrom', () => {
    const run = (plain: boolean) => {
      const clock = { currentTime: 0 };
      const recording = new RecordingSink(clock);
      const sink = plain
        ? {
            click: (when: number, accent: boolean, sub?: boolean) => {
              recording.click(when, accent, sub);
            },
            silence: (when: number) => {
              recording.silence(when);
            },
            setVolume: (volume: number) => {
              recording.setVolume(volume);
            },
          }
        : recording;
      const scheduler = manualTicker();
      const click = createStandaloneClick({
        context: clock,
        sink,
        scheduler: scheduler.ticker,
        startLatency: 0.1,
        ...(plain ? {} : { replan: false }),
      });
      click.start(settings({ bpm: 120 }));
      const tick = (to: number) => {
        while (clock.currentTime < to - 1e-9) {
          clock.currentTime += 0.025;
          scheduler.fire();
        }
      };
      tick(1);
      click.update(settings({ bpm: 60 }));
      tick(4);
      return recording.clicks.map((entry) => entry.when);
    };
    // The sink that cannot cancel plays as `replan: false` does: nothing re-sent, so nothing doubled.
    const plain = run(true);
    expect(plain).toEqual(run(false));
    expect(new Set(plain).size).toBe(plain.length);
  });
});
