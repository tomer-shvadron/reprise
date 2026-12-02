/**
 * The mixer changes of a running song around the playhead (#547, part B2): the pure half of what
 * the engine needs to put a send or chorus lane back after an edit reset it. Nothing here touches
 * Web Audio, a sink or a timer.
 */
import { PPQ } from '@reprise/model';
import type { Id } from '@reprise/model';

import { changeReaches } from './effects/mix-sends';
import { cutAtTime } from './replan';
import { secondsPerTickAt, settledMixesBefore, timeAtTick } from './scheduler';
import type { Segment } from './scheduler';
import { beatEventsInRange } from './timeline';
import type { MixOnset, Timeline } from './timeline';

const EPSILON = 1e-6;

/** A part of the mixer a beat's change can move, in the units the file writes. */
export type MixPart = 'volume' | 'pan' | 'reverb' | 'chorus';

export type MixPlanItem =
  /** A segment opens at the run's start tick: a wrap (`crossing`) or a jump back to the loop start. */
  | { kind: 'start'; when: number; crossing: boolean; settled: readonly MixOnset[] }
  /** A change handed out ahead, at `when`; `secondsPerTick` times its `duration`. */
  | { kind: 'change'; when: number; secondsPerTick: number; onset: MixOnset };

export interface MixPlan {
  /** The changes before the playhead, in time order: the run's mixer state there. */
  settled: readonly MixOnset[];
  /** What is handed out from the playhead to the cursor, in time order. */
  ahead: readonly MixPlanItem[];
}

/**
 * The mixer changes before the playhead (`now`, on the cut `cutAtTime` finds) and those already
 * handed out after it. A change exactly at the playhead is in `ahead` only.
 */
export function mixPlan(
  timeline: Timeline,
  segments: readonly Segment[],
  cursorTick: number,
  now: number,
): MixPlan {
  const found = cutAtTime(timeline, segments, now);
  // A stall (the cursor behind `now`) must not read past what was handed out: the playhead is
  // clamped to the end of its segment, so `settled` never holds a change the run has not reached.
  const reached = segments[found.index + 1]?.opensAfter ?? cursorTick;
  const cut = found.tick > reached ? { ...found, tick: reached } : found;
  const settled = settledMixesBefore(timeline, cut.tick);
  const ahead: MixPlanItem[] = [];
  for (let index = cut.index; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) break;
    const first = index === cut.index;
    // `advance` replays the settled changes whenever its cursor is at the run's start tick; the
    // first segment's replay is `settled`.
    if (!first && Math.abs(segment.anchor.tick - segment.runStartTick) < EPSILON) {
      ahead.push({
        kind: 'start',
        when: segment.anchor.time,
        crossing: segment.wrap,
        settled: settledMixesBefore(timeline, segment.runStartTick),
      });
    }
    const fromTick = first ? cut.tick : segment.anchor.tick;
    const endTick = segments[index + 1]?.opensAfter ?? cursorTick;
    const range = { runStartTick: segment.runStartTick, limitTick: endTick };
    for (const onset of beatEventsInRange(timeline, fromTick, endTick, range).mixes) {
      ahead.push({
        kind: 'change',
        when: timeAtTick(timeline, segment.anchor, onset.tick),
        secondsPerTick: secondsPerTickAt(timeline, segment.anchor.pace, onset.tick),
        onset,
      });
    }
  }
  return { settled, ahead };
}

/** The value of `part` the last of `onsets` that reaches track `id` gives it, if any does. */
export function lastValue(onsets: readonly MixOnset[], id: Id, part: MixPart): number | undefined {
  let value: number | undefined;
  for (const { track, mix } of onsets) {
    const change = mix[part];
    if (change && changeReaches(change, track.id, id)) value = change.value;
  }
  return value;
}

/** The program the last of `onsets` that is track `id`'s own beat gives it, if any does. */
export function lastProgram(onsets: readonly MixOnset[], id: Id): number | undefined {
  let value: number | undefined;
  for (const { track, mix } of onsets) {
    if (track.id === id && mix.program !== undefined) value = mix.program;
  }
  return value;
}

/** The seconds a change's `duration` (in quarters) takes at `secondsPerTick`. */
export function rampSeconds(duration: number | undefined, secondsPerTick: number): number {
  return (duration ?? 0) * PPQ * secondsPerTick;
}
