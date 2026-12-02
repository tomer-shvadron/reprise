import type { MixerChange } from '@reprise/model';
import { note, score } from '@reprise/model/testing';
import { describe, expect, it } from 'vitest';

import { lastValue, mixPlan, rampSeconds } from './mix-plan';
import type { Pace, Segment } from './scheduler';
import { createTimeline } from './timeline';

// 4 bars of quarters at 120 BPM: 2 s a bar, 960 ticks a beat, 3840 a bar.
const BAR = 3840;
const fast: Pace = { kind: 'scaled', rate: 1 };
const slow: Pace = { kind: 'scaled', rate: 2 };

/** One track; `mixes` by bar, on its first beat. */
function timelineOf(mixes: Record<number, MixerChange>) {
  let builder = score().tempo(120).track('guitar');
  for (let bar = 0; bar < 4; bar++) {
    builder = builder.bar();
    for (let beat = 0; beat < 4; beat++) {
      const mix = beat === 0 ? mixes[bar] : undefined;
      builder = builder.beat('4', [note(1, beat)], mix ? { mix } : {});
    }
  }
  return createTimeline(builder.build());
}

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

const ticks = (onsets: readonly { tick: number }[]) => onsets.map(({ tick }) => tick);
const aheadChanges = (plan: ReturnType<typeof mixPlan>) =>
  plan.ahead.flatMap((item) => (item.kind === 'change' ? [item.onset.tick] : []));

describe('mixPlan', () => {
  const line = timelineOf({ 1: { reverb: { value: 100 } }, 2: { reverb: { value: 20 } } });

  it('has a change before the playhead in settled only, and one after it in ahead only', () => {
    const plan = mixPlan(line, [segment(0, 0, fast)], 3 * BAR, 3);
    expect(ticks(plan.settled)).toEqual([BAR]);
    expect(aheadChanges(plan)).toEqual([2 * BAR]);
  });

  it('clamps the playhead to what was handed out when the cursor stalled behind now', () => {
    // Only the first second (1920 ticks) was handed out, but the clock is at 5 s: the changes of
    // bars 1 and 2 were never reached.
    const plan = mixPlan(line, [segment(0, 0, fast)], 1920, 5);
    expect(plan.settled).toEqual([]);
    expect(plan.ahead).toEqual([]);
  });

  it('has a change exactly at the playhead in ahead once', () => {
    const plan = mixPlan(line, [segment(0, 0, fast)], 3 * BAR, 4);
    expect(ticks(plan.settled)).toEqual([BAR]);
    expect(aheadChanges(plan)).toEqual([2 * BAR]);
    expect(plan.ahead).toHaveLength(1);
  });

  it('times a change on its own segment, a retime included', () => {
    const segments = [segment(0, 0, fast), segment(2, BAR, slow, { opensAfter: BAR })];
    const plan = mixPlan(line, segments, 2 * BAR + 960, 1);
    const [item] = plan.ahead;
    // Bar 1's change is at 2 s on the first anchor (before the retime, at the segment's start).
    expect(plan.ahead.map((entry) => entry.kind)).toEqual(['change', 'change']);
    expect(item?.kind === 'change' && item.when).toBeCloseTo(2, 9);
    const later = plan.ahead[1];
    // The slow anchor: bar 2 is one bar of ticks on, at 2 s a bar written, 4 s played.
    expect(later?.kind === 'change' && later.when).toBeCloseTo(2 + 4, 9);
    expect(later?.kind === 'change' && later.secondsPerTick).toBeCloseTo(2 * (60 / (960 * 120)), 9);
  });

  describe('across a loop wrap handed out', () => {
    // Loop on bars 1 and 2, started at its start: a change in bar 0 before it, one at its first
    // beat (bar 1) and one in bar 2.
    const looped = timelineOf({
      0: { reverb: { value: 60 } },
      1: { reverb: { value: 100 } },
      2: { reverb: { value: 20 } },
    });
    const wrapped = (wrap: boolean): Segment[] => [
      segment(0, BAR, fast, { runStartTick: BAR }),
      segment(4, BAR, fast, { runStartTick: BAR, wrap, loopPasses: 1, opensAfter: 3 * BAR }),
    ];

    it('gives a start item with the settled replay, as a crossing', () => {
      const plan = mixPlan(looped, wrapped(true), BAR + 960, 3);
      // The playhead is 3 s in, 1 bar and a half into the pass: both changes of the loop are behind it.
      expect(ticks(plan.settled)).toEqual([0, BAR, 2 * BAR]);
      expect(plan.ahead.map((item) => item.kind)).toEqual(['start', 'change']);
      const start = plan.ahead[0];
      expect(start?.kind === 'start' && start.crossing).toBe(true);
      expect(start?.kind === 'start' && start.when).toBe(4);
      expect(start?.kind === 'start' && ticks(start.settled)).toEqual([0]);
      expect(aheadChanges(plan)).toEqual([BAR]);
    });

    it('gives a jump back to the loop start as a start item that is no crossing', () => {
      const plan = mixPlan(looped, wrapped(false), BAR + 960, 3);
      const start = plan.ahead.find((item) => item.kind === 'start');
      expect(start?.kind === 'start' && start.crossing).toBe(false);
    });
  });

  it('during the count-in settles at the run start and has no start item for the first segment', () => {
    const early = timelineOf({ 0: { reverb: { value: 60 } }, 1: { reverb: { value: 100 } } });
    const plan = mixPlan(early, [segment(1, 0, fast)], BAR, 0.5);
    expect(plan.settled).toEqual([]);
    expect(plan.ahead.map((item) => item.kind)).toEqual(['change']);
    expect(aheadChanges(plan)).toEqual([0]);
  });
});

describe('lastValue', () => {
  it('takes the last change that reaches the track: its own, or an allTracks one', () => {
    const base = score().tempo(120).track('guitar').bar();
    const built = base
      .beat('4', [note(1, 0)], { mix: { reverb: { value: 10, allTracks: true } } })
      .beat('4', [note(1, 0)], { mix: { reverb: { value: 20 }, volume: { value: 5 } } })
      .track('guitar')
      .bar()
      .beat('4', [note(1, 0)], { mix: { reverb: { value: 30 } } })
      .build();
    const [a, b] = built.tracks;
    const onsets = mixPlan(createTimeline(built), [segment(0, 0, fast)], 1920, 100).settled;
    expect(lastValue(onsets, a?.id ?? '', 'reverb')).toBe(20);
    expect(lastValue(onsets, b?.id ?? '', 'reverb')).toBe(30);
    expect(lastValue(onsets, b?.id ?? '', 'volume')).toBeUndefined();
    expect(lastValue(onsets, a?.id ?? '', 'volume')).toBe(5);
  });
});

describe('rampSeconds', () => {
  it('turns quarters into seconds at the beat', () => {
    expect(rampSeconds(2, 0.0005)).toBeCloseTo(2 * 960 * 0.0005, 9);
    expect(rampSeconds(undefined, 0.0005)).toBe(0);
  });
});
