/**
 * The pure part of a re-plan (#547): which handed-out stretch a control changes, and where the
 * run is cut. Nothing here touches Web Audio, a sink or a timer.
 *
 * The transport keeps one `Segment` per anchor. A re-plan finds the cut `D` (never earlier than
 * now plus `REPLAN_MARGIN`), cancels what is due at or after it, rewinds the run to its state at
 * `D` and hands the window out again. Both the cancel and the re-send are derived from one tick,
 * so an event is neither lost nor doubled.
 */
import { MAX_GRACE_LEAD } from './grace-lead';
import { clicksInRange, notesInRange } from './timeline';
import type { TickRange, Timeline } from './timeline';
import { tickAtTime, timeAtTick } from './scheduler';
import type { Pace, Segment } from './scheduler';

/** Seconds past now a re-plan cuts at the earliest; see the README's "Re-planning". */
export const REPLAN_MARGIN = 0.05;
/** Seconds a re-plan waits after the last one before the next (the trailing one). */
export const REPLAN_THROTTLE = 0.1;

const EPSILON = 1e-6;
/** A cut this close to a whole tick is that tick, so no event sits within the range slack of it. */
const SNAP = 4e-6;

export interface Cut {
  /** Index of the segment the cut falls in (or starts). */
  index: number;
  /** The playback tick the run is rewound to. */
  tick: number;
  /** `timeAtTick` of `tick` on that segment's anchor: the time to cancel from. */
  time: number;
}

/** One stretch of the handed-out window that overlaps `[d0, cursorTime)`. */
export interface Piece {
  index: number;
  /** Where the piece starts in time: the segment's start, or `d0` if later. */
  from: number;
  /** Tick range, `[fromTick, endTick)`. */
  fromTick: number;
  endTick: number;
  endTime: number;
}

export function samePace(a: Pace, b: Pace): boolean {
  if (a.kind === 'fixed') return b.kind === 'fixed' && a.bpm === b.bpm;
  return b.kind === 'scaled' && a.rate === b.rate;
}

function segmentEndTick(segments: readonly Segment[], index: number, cursorTick: number): number {
  return segments[index + 1]?.opensAfter ?? cursorTick;
}

/** The cut at a context time: the segment in effect there, or the first one's start if later. */
export function cutAtTime(timeline: Timeline, segments: readonly Segment[], time: number): Cut {
  let index = 0;
  while (index + 1 < segments.length && (segments[index + 1]?.anchor.time ?? Infinity) <= time) {
    index += 1;
  }
  const segment = segments[index];
  if (!segment) throw new Error('replan: no segment');
  const { anchor } = segment;
  if (time <= anchor.time) return { index, tick: anchor.tick, time: anchor.time };
  const raw = tickAtTime(timeline, anchor, time);
  const whole = Math.round(raw);
  const tick = Math.max(anchor.tick, Math.abs(raw - whole) < SNAP ? whole : raw);
  return { index, tick, time: timeAtTick(timeline, anchor, tick) };
}

/** The cut at an exact tick of a segment; its time is computed from the tick, as a re-send's is. */
export function cutAtTick(
  timeline: Timeline,
  segments: readonly Segment[],
  index: number,
  tick: number,
): Cut {
  const anchor = segments[index]?.anchor;
  if (!anchor) throw new Error('replan: no segment');
  return { index, tick, time: timeAtTick(timeline, anchor, tick) };
}

/** The handed-out stretches after `d0`, in time order; zero-length ones are left out. */
export function piecesAfter(
  timeline: Timeline,
  segments: readonly Segment[],
  cursorTick: number,
  d0: number,
): Piece[] {
  const pieces: Piece[] = [];
  for (const [index, segment] of segments.entries()) {
    const { anchor } = segment;
    const endTick = segmentEndTick(segments, index, cursorTick);
    const endTime = timeAtTick(timeline, anchor, endTick);
    const from = Math.max(anchor.time, d0);
    if (endTime - from <= 0) continue;
    const fromTick = from <= anchor.time ? anchor.tick : tickAtTime(timeline, anchor, from);
    pieces.push({ index, from, fromTick, endTick, endTime });
  }
  return pieces;
}

/** The first handed-out stretch after `d0` whose pace is not `pace`: cut at its start. */
export function paceCut(
  timeline: Timeline,
  segments: readonly Segment[],
  pieces: readonly Piece[],
  pace: Pace,
): Cut | undefined {
  for (const piece of pieces) {
    const segment = segments[piece.index];
    if (!segment || samePace(segment.anchor.pace, pace)) continue;
    return cutAtTime(timeline, segments, piece.from);
  }
  return undefined;
}

/**
 * The earliest due tick of the beats that land at or after `tick` but whose before-beat grace
 * notes start before it: the beats a cut at `tick` would split, because the scheduler hands a
 * beat out by its due tick. Undefined when none does.
 */
export function graceStart(timeline: Timeline, tick: number): number | undefined {
  return graceBeats(timeline, tick)?.start;
}

/** Where the beats `graceStart` finds start (`start`) and where the last of them ends (`end`). */
export function graceBeats(
  timeline: Timeline,
  tick: number,
): { start: number; end: number } | undefined {
  let found: { start: number; end: number } | undefined;
  const from = Math.max(0, tick - MAX_GRACE_LEAD);
  for (const onset of notesInRange(timeline, from, tick, {
    runStartTick: 0,
    limitTick: Number.POSITIVE_INFINITY,
  })) {
    if (onset.tick < tick - EPSILON || onset.dueTick >= tick - EPSILON) continue;
    found = {
      start: Math.min(found?.start ?? onset.dueTick, onset.dueTick),
      end: Math.max(found?.end ?? 0, onset.tick + onset.durationTicks),
    };
  }
  return found;
}

/**
 * A cut for a loop end `end`, reached on segment `index`: placed at `end` less the largest grace
 * lead of the beats landing there, so every event of such a beat is due at or after it and is
 * cancelled, or sent, as one unit. Undefined when that is earlier than `d0` (the beat's grace is
 * already sounding or about to, and cannot be taken back): the crossing then stands as handed
 * out and the change applies from the cursor, as a change that comes too late always did.
 */
function loopEndCut(
  timeline: Timeline,
  segments: readonly Segment[],
  index: number,
  end: number,
  d0: number,
): Cut | undefined {
  const tick = graceStart(timeline, end) ?? end;
  let found = index;
  // A retime within the grace lead puts the cut on an earlier segment of the same pass.
  while (found > 0 && (segments[found]?.anchor.tick ?? 0) > tick + EPSILON) {
    if (segments[found]?.wrap) return undefined;
    found -= 1;
  }
  if ((segments[found]?.anchor.tick ?? Infinity) > tick + EPSILON) return undefined;
  const cut = cutAtTick(
    timeline,
    segments,
    found,
    Math.max(tick, segments[found]?.anchor.tick ?? 0),
  );
  return cut.time >= d0 ? cut : undefined;
}

/** A loop change held back until the run reaches `at`: a wrap of the old loop, or a tick. */
export interface DeferredLoop {
  loop: TickRange | undefined;
  at: 'wrap' | number;
}

export type WindowChange = { cut: Cut } | { defer: DeferredLoop };

/**
 * A loop change that arrives after the cursor has passed the grace start of the beats at a loop
 * end, but before the run reaches the end: the old plan has already decided those beats (kept
 * them out at the old end, or handed them out past the new end), so the change cuts back to the
 * grace start. When that is earlier than `d0` the grace cannot be taken back, and the change waits
 * instead: for the crossing of the old end, or until the run is past the beats' slot, so nothing
 * of the beat is lost or sounds on top of a wrap. Undefined when no such beat is involved.
 */
export function windowChange(
  timeline: Timeline,
  segments: readonly Segment[],
  oldLoop: TickRange | undefined,
  newLoop: TickRange | undefined,
  cursorTick: number,
  d0: number,
): WindowChange | undefined {
  const active = (range: TickRange | undefined) =>
    range && range.endTick - range.startTick > EPSILON ? range : undefined;
  const before = active(oldLoop);
  const after = active(newLoop);
  if (before && after && Math.abs(before.endTick - after.endTick) < EPSILON) return undefined;
  let end: number;
  let wrap: boolean;
  if (
    before &&
    cursorTick < before.endTick - EPSILON &&
    (!after || after.endTick > before.endTick)
  ) {
    // Cleared or lengthened: the old limit kept the beat out, and the cursor is past its due tick.
    end = before.endTick;
    wrap = true;
  } else if (
    after &&
    cursorTick < after.endTick - EPSILON &&
    (!before || before.endTick > after.endTick)
  ) {
    // Set or shortened: the old plan handed the beat out, and it would sound on top of the wrap.
    end = after.endTick;
    wrap = false;
  } else {
    return undefined;
  }
  const beats = graceBeats(timeline, end);
  if (!beats || cursorTick <= beats.start + EPSILON) return undefined;
  const cut = loopEndCut(timeline, segments, segments.length - 1, end, d0);
  if (cut) return { cut };
  return { defer: { loop: newLoop, at: wrap ? 'wrap' : beats.end } };
}

/**
 * The earliest point after `d0` where `loop` (undefined: no loop) would play differently from what
 * is handed out: a handed-out wrap it would not make there, or its end inside the stretch.
 * `finishedAt` is the time a finished run's end is handed out for, if it is.
 */
export function loopCut(
  timeline: Timeline,
  segments: readonly Segment[],
  pieces: readonly Piece[],
  loop: TickRange | undefined,
  finishedAt: number | undefined,
  d0: number,
  cursorTick: number,
): Cut | undefined {
  const active = loop && loop.endTick - loop.startTick > EPSILON ? loop : undefined;
  for (const piece of pieces) {
    const segment = segments[piece.index];
    if (!segment) continue;
    if (active) {
      if (active.endTick <= piece.fromTick + EPSILON && piece.fromTick < timeline.endTick) {
        // Already at or past the new end: playback jumps back at the cut, unless a beat's grace
        // is already sounding there: it would sound on top of the new pass, so the jump waits.
        const jump = cutAtTime(timeline, segments, piece.from);
        if (graceStart(timeline, jump.tick) === undefined) return jump;
        continue;
      }
      if (active.endTick < piece.endTick - EPSILON) {
        const end = loopEndCut(timeline, segments, piece.index, active.endTick, d0);
        if (end) return end;
        continue;
      }
    }
    const next = segments[piece.index + 1];
    if (next?.wrap) {
      const same =
        active &&
        Math.abs(active.endTick - piece.endTick) < EPSILON &&
        Math.abs(active.startTick - next.anchor.tick) < EPSILON;
      // Cut at the old loop's end, not the wrap's first tick: a new plan may not wrap there.
      if (!same) {
        const end = loopEndCut(timeline, segments, piece.index, piece.endTick, d0);
        if (end) return end;
      }
    }
  }
  if (active && finishedAt !== undefined && finishedAt >= d0) {
    const last = segments.length - 1;
    if (Math.abs(active.endTick - cursorTick) < EPSILON) {
      return cutAtTick(timeline, segments, last, cursorTick);
    }
  }
  return undefined;
}

export interface FilledClick {
  when: number;
  accent: boolean;
}

/**
 * The metronome clicks of the handed-out stretch from `d0` on, which a metronome switched on
 * after the stretch was handed out is missing.
 */
export function clicksFrom(
  timeline: Timeline,
  segments: readonly Segment[],
  cursorTick: number,
  d0: number,
): FilledClick[] {
  const clicks: FilledClick[] = [];
  for (const piece of piecesAfter(timeline, segments, cursorTick, d0)) {
    const segment = segments[piece.index];
    if (!segment) continue;
    for (const click of clicksInRange(timeline, piece.fromTick, piece.endTick)) {
      const when = timeAtTick(timeline, segment.anchor, click.tick);
      if (when >= d0 && when < piece.endTime) clicks.push({ when, accent: click.accent });
    }
  }
  return clicks;
}
