import { note, score } from '@reprise/model/testing';
import { describe, expect, it } from 'vitest';

import {
  afterStanding,
  clicksFrom,
  cutAtTick,
  cutAtTime,
  graceStart,
  lastWrapFrom,
  loopCut,
  loopDecision,
  paceCut,
  piecesAfter,
  samePace,
  windowChange,
} from './replan';
import { timeAtTick } from './scheduler';
import type { Pace, Segment } from './scheduler';
import { createTimeline, loopRange } from './timeline';

// 4 bars of quarters at 120 BPM: 2 s a bar, a beat every 0.5 s, 960 ticks a beat.
let builder = score().tempo(120).track('guitar');
for (let bar = 0; bar < 4; bar++) {
  builder = builder.bar();
  for (let beat = 0; beat < 4; beat++) builder = builder.beat('4', [note(1, beat)]);
}
const song = builder.build();
const timeline = createTimeline(song);
const fast: Pace = { kind: 'scaled', rate: 1 };
const slow: Pace = { kind: 'scaled', rate: 2 };
const BAR_TICKS = 3840;

function segment(time: number, tick: number, pace: Pace, extra: Partial<Segment> = {}): Segment {
  return {
    anchor: { time, tick, pace },
    runStartTick: 0,
    loopPasses: 0,
    wrap: false,
    opensAfter: tick,
    ...extra,
  };
}

describe('cutAtTime', () => {
  it('takes the segment in effect and computes the time from the tick', () => {
    const segments = [segment(0, 0, fast), segment(1, 1920, slow)];
    const cut = cutAtTime(timeline, segments, 1.5);
    expect(cut.index).toBe(1);
    expect(cut.time).toBeCloseTo(1.5, 9);
    expect(cut.tick).toBeCloseTo(1920 + 480, 6);
    expect(cut.time).toBe(
      timeAtTick(timeline, segments[1]?.anchor ?? { time: 0, tick: 0, pace: fast }, cut.tick),
    );
  });

  it('uses a segment start tick exactly, and the first segment for a time before it', () => {
    const segments = [segment(1, 0, fast), segment(2, 1920, slow)];
    expect(cutAtTime(timeline, segments, 2)).toEqual({ index: 1, tick: 1920, time: 2 });
    expect(cutAtTime(timeline, segments, 0.5)).toEqual({ index: 0, tick: 0, time: 1 });
  });

  it('snaps a tick within rounding of a whole one to it', () => {
    const segments = [segment(0, 0, fast)];
    const cut = cutAtTime(timeline, segments, 0.5 + 1e-9);
    expect(cut.tick).toBe(960);
  });
});

describe('paceCut', () => {
  it('is the start of the first handed-out stretch at another pace', () => {
    const segments = [segment(0, 0, fast), segment(2, 3840, slow, { opensAfter: 3840 })];
    const pieces = piecesAfter(timeline, segments, 4800, 1);
    expect(paceCut(timeline, segments, pieces, fast)?.time).toBe(2);
    expect(paceCut(timeline, segments, pieces, slow)?.time).toBe(1);
    expect(
      paceCut(timeline, segments, piecesAfter(timeline, segments, 1920, 1), fast),
    ).toBeUndefined();
  });

  it('compares scaled and fixed paces', () => {
    expect(samePace(fast, { kind: 'scaled', rate: 1 })).toBe(true);
    expect(samePace(fast, { kind: 'fixed', bpm: 120 })).toBe(false);
  });
});

describe('loopCut', () => {
  const loop = (startBar: number, endBar: number) => {
    const first = song.masterBars[startBar];
    const last = song.masterBars[endBar];
    if (!first || !last) throw new Error('bars');
    return loopRange(timeline, { startBar: first.id, endBar: last.id }, 0);
  };

  it('has none where the new loop makes the handed-out wrap', () => {
    // A loop over bar 1 handed out: bar 1 from 2 s, wrap at 4 s, next pass from 4 s.
    const wrapped = [
      segment(0, BAR_TICKS, fast, { runStartTick: BAR_TICKS, opensAfter: BAR_TICKS }),
      segment(2, BAR_TICKS, fast, {
        runStartTick: BAR_TICKS,
        loopPasses: 1,
        wrap: true,
        opensAfter: 2 * BAR_TICKS,
      }),
    ];
    const pieces = piecesAfter(timeline, wrapped, BAR_TICKS + 960, 1);
    expect(
      loopCut(timeline, wrapped, pieces, loop(1, 1), undefined, 1, BAR_TICKS + 960),
    ).toBeUndefined();
  });

  it('cuts at the old loop end when the loop is cleared or moved', () => {
    const wrapped = [
      segment(0, BAR_TICKS, fast, { runStartTick: BAR_TICKS, opensAfter: BAR_TICKS }),
      segment(2, BAR_TICKS, fast, {
        runStartTick: BAR_TICKS,
        loopPasses: 1,
        wrap: true,
        opensAfter: 2 * BAR_TICKS,
      }),
    ];
    const pieces = piecesAfter(timeline, wrapped, BAR_TICKS + 960, 1);
    for (const next of [undefined, loop(1, 2)]) {
      const cut = loopCut(timeline, wrapped, pieces, next, undefined, 1, BAR_TICKS + 960);
      expect(cut).toMatchObject({ index: 0, tick: 2 * BAR_TICKS });
      expect(cut?.time).toBeCloseTo(2, 9);
    }
  });

  it('cuts at the new end when it falls inside the stretch, and at once when it is behind', () => {
    const segments = [segment(0, 0, fast)];
    const pieces = piecesAfter(timeline, segments, 1920, 0.5);
    // Bar 0's end is ahead of the stretch's end: nothing differs yet.
    expect(loopCut(timeline, segments, pieces, loop(0, 0), undefined, 0.5, 1920)).toBeUndefined();
    const ahead = loopRange(
      timeline,
      { startBar: song.masterBars[0]?.id ?? '', endBar: song.masterBars[0]?.id ?? '' },
      0,
    );
    const behind = loopCut(
      timeline,
      [segment(0, 0, fast)],
      piecesAfter(timeline, [segment(0, 0, fast)], 7000, 3.6),
      ahead,
      undefined,
      3.6,
      7000,
    );
    expect(behind?.time).toBeCloseTo(3.6, 9);
    const mid = loopCut(
      timeline,
      [segment(0, 0, fast)],
      piecesAfter(timeline, [segment(0, 0, fast)], 5000, 1),
      { startTick: 0, endTick: 3000 },
      undefined,
      1,
      5000,
    );
    expect(mid).toMatchObject({ index: 0, tick: 3000 });
    expect(mid?.time).toBeCloseTo(3000 / 1920, 9);
  });
});

describe('clicksFrom', () => {
  it('gives the beats of the handed-out stretch from the cut, across a pace change', () => {
    const segments = [segment(0, 0, fast), segment(0.5, 960, slow, { opensAfter: 960 })];
    // Handed out to tick 2880: beats 960 (0.5 s) and 1920 (1.5 s, slow); 2880 is the cursor.
    const clicks = clicksFrom(timeline, segments, 2880, 0.25);
    expect(clicks.map((click) => click.when)).toEqual([0.5, 1.5]);
  });
});

describe('cutAtTick', () => {
  it('derives the time from the tick', () => {
    const segments = [segment(1, 0, fast)];
    expect(cutAtTick(timeline, segments, 0, 960)).toEqual({ index: 0, tick: 960, time: 1.5 });
  });
});

describe('a graced beat at a loop end', () => {
  // Quarters at 120 BPM; bar 2's first beat (tick 3840) has a 16th grace before it (a 240-tick lead).
  let graced = score().tempo(120).track('guitar');
  for (let bar = 0; bar < 2; bar++) {
    graced = graced.bar();
    for (let beat = 0; beat < 4; beat++) {
      graced = graced.beat(
        '4',
        [note(1, beat)],
        bar === 1 && beat === 0
          ? { grace: [{ duration: 16, before: true, notes: [note(1, 3)] }] }
          : {},
      );
    }
  }
  const line = createTimeline(graced.build());
  it('finds where the beat past a tick starts', () => {
    expect(graceStart(line, 3840)).toBe(3600);
    expect(graceStart(line, 3600)).toBeUndefined();
    expect(graceStart(line, 1920)).toBeUndefined();
  });

  it('cuts a cleared loop at its end less the grace lead, or not at all when that is too late', () => {
    // The wrap handed out at tick 3840 (2 s); a cleared loop cuts at tick 3600 (1.875 s).
    const wrapped = [
      segment(0, 0, fast, { runStartTick: 0 }),
      segment(2, 0, fast, { loopPasses: 1, wrap: true, opensAfter: 3840 }),
    ];
    const shown = piecesAfter(line, wrapped, 1000, 1);
    const cut = loopCut(line, wrapped, shown, undefined, undefined, 1, 1000);
    expect(cut).toMatchObject({ index: 0, tick: 3600 });
    expect(cut?.time).toBeCloseTo(1.875, 9);
    // The same change 0.9 s later is inside the lead: the wrap stands.
    expect(
      loopCut(
        line,
        wrapped,
        piecesAfter(line, wrapped, 1000, 1.9),
        undefined,
        undefined,
        1.9,
        1000,
      ),
    ).toBeUndefined();
  });

  it('pins the boundary of the too-late rule at the cut time', () => {
    const wrapped = [
      segment(0, 0, fast, { runStartTick: 0 }),
      segment(2, 0, fast, { loopPasses: 1, wrap: true, opensAfter: 3840 }),
    ];
    const at = (d0: number) =>
      loopCut(line, wrapped, piecesAfter(line, wrapped, 1000, d0), undefined, undefined, d0, 1000);
    expect(at(1.875)?.time).toBeCloseTo(1.875, 9);
    expect(at(1.875 + 1e-6)).toBeUndefined();
  });

  describe('a change with the cursor past the grace start and short of the end', () => {
    const range = { startTick: 0, endTick: 3840 };
    const here = [segment(0, 0, fast)];
    // The cursor at tick 3700 (1.927 s): past the grace start at 3600 (1.875 s), short of 3840.
    const decide = (
      before: typeof range | undefined,
      after: typeof range | undefined,
      d0: number,
    ) => windowChange(line, here, before, after, 3700, d0);

    it('cuts at the grace start when a cleared, lengthened or newly set loop can still take it back', () => {
      for (const [before, after] of [
        [range, undefined],
        [range, { startTick: 0, endTick: 7680 }],
        [undefined, range],
      ] as const) {
        const change = decide(before, after, 1.5);
        expect(change).toMatchObject({ index: 0, tick: 3600 });
      }
    });

    it('applies at the cursor when the grace start is closer than the margin', () => {
      // The grace start (1.875 s) is before d0: no cut, as on main.
      expect(decide(range, undefined, 1.9)).toBeUndefined();
      expect(decide(undefined, range, 1.9)).toBeUndefined();
    });

    it('takes a cursor a rounding short of the end as not yet crossed', () => {
      for (const cursor of [3840 - 1e-7, 3840 - 1e-3]) {
        expect(windowChange(line, here, range, undefined, cursor, 1.5)).toMatchObject({
          tick: 3600,
        });
      }
      // Past the end by more than the rounding: the crossing is out, `loopCut` decides.
      expect(windowChange(line, here, range, undefined, 3840 + 1e-3, 1.5)).toBeUndefined();
    });

    it('decides nothing for the same end or before the grace start', () => {
      expect(decide(range, { startTick: 960, endTick: 3840 }, 1.5)).toBeUndefined();
      expect(windowChange(line, here, range, undefined, 3500, 1.5)).toBeUndefined();
    });
  });
});

describe('loopDecision and afterStanding: a loop decision a too-late change left standing', () => {
  // The same graced song as above: the grace start of the beat at tick 3840 is 1.875 s.
  let graced = score().tempo(120).track('guitar');
  for (let bar = 0; bar < 2; bar++) {
    graced = graced.bar();
    for (let beat = 0; beat < 4; beat++) {
      graced = graced.beat(
        '4',
        [note(1, beat)],
        bar === 1 && beat === 0
          ? { grace: [{ duration: 16, before: true, notes: [note(1, 3)] }] }
          : {},
      );
    }
  }
  const line = createTimeline(graced.build());
  const range = { startTick: 0, endTick: 3840 };
  const wrapped = [
    segment(0, 0, fast, { runStartTick: 0 }),
    segment(2, 0, fast, { loopPasses: 1, wrap: true, opensAfter: 3840 }),
  ];
  const decide = (
    segments: readonly Segment[],
    loop: typeof range | undefined,
    d0: number,
    cursorTick: number,
  ) =>
    loopDecision(
      line,
      segments,
      piecesAfter(line, segments, cursorTick, d0),
      loop,
      undefined,
      d0,
      cursorTick,
    );

  it('a wrap the loop would not make, too late: it stands until the wrap and there is no cut', () => {
    expect(decide(wrapped, undefined, 1.9, 1000)).toEqual({ cut: undefined, standsUntil: 1 });
  });

  it('the same wrap in time: a cut and nothing standing', () => {
    const { cut, standsUntil } = decide(wrapped, undefined, 1, 1000);
    expect(cut).toMatchObject({ index: 0, tick: 3600 });
    expect(standsUntil).toBeUndefined();
  });

  it('the new end inside the last piece, too late: it stands to the cursor', () => {
    expect(decide([segment(0, 0, fast)], range, 1.9, 4800)).toEqual({
      cut: undefined,
      standsUntil: 'cursor',
    });
  });

  it('the same loop: nothing stands', () => {
    expect(decide(wrapped, range, 1.9, 1000)).toEqual({ cut: undefined, standsUntil: undefined });
  });

  it('two standing pieces: the later end', () => {
    const twice = [
      ...wrapped,
      segment(4, 0, fast, { loopPasses: 2, wrap: true, opensAfter: 3840 }),
    ];
    // At 3.9 s the second wrap's grace start (3.875 s) is already behind: it is too late to take back.
    expect(decide(twice, undefined, 3.9, 1000)).toEqual({
      cut: undefined,
      standsUntil: 2,
    });
  });

  describe('afterStanding', () => {
    const early = { index: 0, tick: 1000, time: 0.52 };

    it('moves an earlier cut to the start of the standing wrap', () => {
      const moved = afterStanding(line, wrapped, early, 1, 1000);
      expect(moved).toEqual({ index: 1, tick: 0, time: 2 });
    });

    it('keeps a cut at or after the end', () => {
      const late = { index: 1, tick: 2000, time: 3 };
      expect(afterStanding(line, wrapped, late, 1, 1000)).toBe(late);
      const at = { index: 1, tick: 0, time: 2 };
      expect(afterStanding(line, wrapped, at, 1, 1000)).toBe(at);
    });

    it('gives no cut for a stretch that runs to the cursor, unless the cut is at it', () => {
      const one = [segment(0, 0, fast)];
      expect(afterStanding(line, one, early, 'cursor', 4800)).toBeUndefined();
      const atCursor = { index: 0, tick: 4800, time: 2.5 };
      expect(afterStanding(line, one, atCursor, 'cursor', 4800)).toBe(atCursor);
    });

    it('keeps the cut when nothing stands, and none when there is none', () => {
      expect(afterStanding(line, wrapped, early, undefined, 1000)).toBe(early);
      expect(afterStanding(line, wrapped, undefined, 1, 1000)).toBeUndefined();
    });
  });
});

describe('lastWrapFrom', () => {
  const wrapAt = (time: number) => segment(time, 0, fast, { wrap: true });

  it('is undefined with no wrap handed out', () => {
    expect(lastWrapFrom([segment(0, 0, fast), segment(1, 1920, slow)], 0)).toBeUndefined();
  });

  it('is the time of a wrap at or after d0, and undefined for one before it', () => {
    const segments = [segment(0, 0, fast), wrapAt(2)];
    expect(lastWrapFrom(segments, 1.5)).toBe(2);
    expect(lastWrapFrom(segments, 2)).toBe(2);
    expect(lastWrapFrom(segments, 2.5)).toBeUndefined();
  });

  it('is the later of two wraps', () => {
    expect(lastWrapFrom([segment(0, 0, fast), wrapAt(1), wrapAt(2)], 0.5)).toBe(2);
  });

  it('is the time shared by a crossing and the pace step that retimes at it', () => {
    const segments = [segment(0, 0, fast), wrapAt(2), segment(2, 0, slow, { wrap: true })];
    expect(lastWrapFrom(segments, 1)).toBe(2);
  });

  it('ignores a jump back', () => {
    expect(lastWrapFrom([segment(0, 0, fast), wrapAt(1), segment(2, 0, fast)], 0.5)).toBe(1);
    expect(lastWrapFrom([segment(0, 0, fast), segment(2, 0, fast)], 0.5)).toBeUndefined();
  });
});
