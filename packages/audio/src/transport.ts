import { positionAtSeconds, secondsAtTick } from '@reprise/model';
import type { Id, PlaybackPosition, Score } from '@reprise/model';

import { ClickSynth } from './click-synth';
import { mixPlan } from './mix-plan';
import type { MixPlan } from './mix-plan';
import {
  advance,
  hitEventOf,
  noteEventOf,
  previewBeatEvents,
  retime,
  startRun,
  tickAtTime,
  wahEventOf,
  withLoop,
} from './scheduler';
import type { Anchor, Pace, Run, Segment } from './scheduler';
import {
  REPLAN_MARGIN,
  REPLAN_THROTTLE,
  afterStanding,
  clicksFrom,
  lastWrapFrom,
  loopDecision,
  paceCut,
  piecesAfter,
  samePace,
  windowChange,
} from './replan';
import type { Cut } from './replan';
import { PREVIEW_LET_RING_SECONDS, PREVIEW_MIN_SECONDS } from './sink';
import type { InstrumentSink, MetronomeSink } from './sink';
import { SCHEDULER_LOOKAHEAD, frameTicker, workerTicker } from './ticker';
import type { Ticker } from './ticker';
import { createTimeline, loopRange } from './timeline';
import type { TickRange, Timeline } from './timeline';

export type Unsubscribe = () => void;

export type PlaybackState = 'stopped' | 'counting-in' | 'playing' | 'paused';

export interface PositionEvent {
  /** Track 0, voice 0 for `beatIndex`; ask `positionAtSeconds` with `seconds` for another. */
  position: PlaybackPosition;
  masterBarId: Id;
  /** Seconds into the written tempo map, before percent or BPM scaling. */
  seconds: number;
  countingIn: boolean;
}

export interface LoopEvent {
  /** Completed passes of the loop, from 1. */
  pass: number;
  /**
   * Context time of the wrap, up to the lookahead after the event fires. It is the time when the
   * event fired: a later re-plan (a tempo or loop change) can move the wrap, so it can be out of
   * date by then (#547).
   */
  when: number;
}

export interface TransportEvents {
  position: PositionEvent;
  state: PlaybackState;
  loop: LoopEvent;
}

export type TempoMode = 'bpm' | 'percent';

export interface TempoOptions {
  /**
   * Apply from the last loop wrap handed out, when it is at least `REPLAN_MARGIN` ahead: what is
   * handed out before it keeps its time and pace, and the passes from it are re-planned at the new
   * tempo. Without such a wrap (none handed out, or closer than 50 ms), with `replan: false`, a
   * sink without `cancelFrom`, or inside a `loop` handler, this is a plain `setTempo`.
   * It re-plans at once, past the throttle, and clears a pending trailing re-plan.
   */
  fromWrap?: boolean;
}

/** The sink-driven core of the engine: the timeline, the lookahead scheduler and the clock. */
export interface Transport {
  /**
   * Over a loaded timeline, keeps the position (clamped to the new score) and the state by the
   * rule `seek` uses; otherwise `stopped` at tick 0.
   */
  load(score: Score): void;
  /** Cuts if running, drops the timeline and the loop: `stopped` at tick 0. */
  unload(): void;
  play(fromTick?: number): void;
  pause(): void;
  stop(): void;
  seek(tick: number): void;
  /**
   * Sounds one beat as playback would, effects and all, now: stopped or playing, through the
   * sink's preview path (`NoteEvent.preview`), so it neither touches the run, the mixer, the
   * sink's round robins and legato chains nor a song voice. Does nothing for a rest with no
   * golpe or a beat the loaded timeline lacks. The beat's pedal change goes to the preview's own
   * pedal, undone after its longest note, and never moves the song's.
   */
  previewBeat(trackId: Id, beatId: Id): void;
  /**
   * Heard within 50 ms (a re-plan). The re-plan can cross a wrap it hands out again for the first
   * time, so the `loop` event can be delivered synchronously, before this call returns; a caller
   * that mirrors the tempo writes it first. Inside a `loop` handler the tempo applies at the wrap.
   * `{ fromWrap: true }` applies from the last handed-out wrap instead (see `TempoOptions`), at
   * once and past the re-plan throttle.
   */
  setTempo(mode: TempoMode, value: number, options?: TempoOptions): void;
  /**
   * Re-plans like `setTempo`: a `loop` event for a wrap the new loop brings into the handed-out
   * window can be delivered synchronously, before this call returns.
   */
  setLoop(range?: { startBar: Id; endBar: Id }): void;
  setCountIn(on: boolean): void;
  setMetronome(on: boolean, volume: number): void;
  /** 0 to 1; the level of the count-in clicks alone, whatever the metronome's. */
  setCountInVolume(volume: number): void;
  /**
   * The mixer changes of the running song around the playhead: those before it and those handed
   * out after it (#547, part B2). `undefined` when nothing runs, or with `replan: false`, where
   * the callers keep the behaviour they had.
   */
  mixPlan(): MixPlan | undefined;
  on<K extends keyof TransportEvents>(
    event: K,
    handler: (payload: TransportEvents[K]) => void,
  ): Unsubscribe;
  dispose(): void;
}

export interface TransportOptions {
  context: BaseAudioContext;
  sink: InstrumentSink;
  /** Defaults to a `ClickSynth` on the context's destination. */
  metronome?: MetronomeSink;
  /** The count-in clicks' own synth, so their level is independent; defaults to a second `ClickSynth`. */
  countIn?: MetronomeSink;
  /** Drives the lookahead scheduler; defaults to a 25 ms interval in a worker. */
  scheduler?: Ticker;
  /** Drives position events; defaults to animation frames. */
  frames?: Ticker;
  /** Seconds of audio scheduled ahead of `currentTime`; `SCHEDULER_LOOKAHEAD` (0.5) by default. */
  lookahead?: number;
  /** Seconds between `play` or `seek` and the first sound; 0.03 by default. */
  startLatency?: number;
  /** A run starts (play, resume, a seek or a load while running), before its first window. */
  onRunStart?: () => void;
  /**
   * The loop wraps at context time `when`, called for every wrap the scheduler hands out, one a
   * re-plan hands out again included, and before the next pass is scheduled. The `loop` event
   * fires once per pass; this fires each time, so what a cancel took back at the wrap (the
   * engine's mixer baseline) is put again.
   */
  onWrap?: (when: number) => void;
  /**
   * Re-plan what is handed out when a tempo, loop or metronome change would otherwise wait out
   * the look-ahead (default true). False, or a sink without `cancelFrom`, applies a change at
   * the scheduling cursor, as before.
   */
  replan?: boolean;
}

export function createTransport(options: TransportOptions): Transport {
  const { context, sink } = options;
  const metronome = options.metronome ?? new ClickSynth(context);
  const countInSink = options.countIn ?? new ClickSynth(context);
  const schedulerTicker = options.scheduler ?? workerTicker(25);
  const frames = options.frames ?? frameTicker();
  const lookahead = options.lookahead ?? SCHEDULER_LOOKAHEAD;
  /** Seconds past a previewed voice's release before its pedal is undone. */
  const PREVIEW_RELEASE_MARGIN = 0.3;
  const startLatency = options.startLatency ?? 0.03;

  const handlers: { [K in keyof TransportEvents]: Set<(payload: TransportEvents[K]) => void> } = {
    position: new Set(),
    state: new Set(),
    loop: new Set(),
  };
  let timeline: Timeline | undefined;
  let state: PlaybackState = 'stopped';
  let run: Run | undefined;
  let segments: Segment[] = [];
  /** Highest loop pass a `loop` event went out for; a re-plan re-crossing a wrap does not repeat it. */
  let emittedPass = 0;
  let inLoopHandler = false;
  /** Context time of the last re-plan, and whether a change since is waiting for the next one. */
  let lastReplanAt = -Infinity;
  let replanPending = false;
  /** Context time the run's first tick sounds: when a count-in ends. */
  let runStart = 0;
  let restTick = 0;
  let tempo: { mode: TempoMode; value: number } = { mode: 'percent', value: 100 };
  let pace: Pace = { kind: 'scaled', rate: 1 };
  let loopBars: { startBar: Id; endBar: Id } | undefined;
  let loop: TickRange | undefined;
  let countIn = false;
  let metronomeOn = false;
  /** A loop change since the last re-plan: the next `loop` event counts from the cut's pass. */
  let loopRearm = false;
  const replanOn = (options.replan ?? true) && typeof sink.cancelFrom === 'function';
  let cancelScheduler: (() => void) | undefined;
  let cancelFrames: (() => void) | undefined;

  metronome.setVolume(0.7);
  countInSink.setVolume(0.7);

  function emit<K extends keyof TransportEvents>(event: K, payload: TransportEvents[K]): void {
    const set: Set<(payload: TransportEvents[K]) => void> = handlers[event];
    for (const handler of [...set]) handler(payload);
  }

  function setState(next: PlaybackState): void {
    state = next;
    emit('state', next);
  }

  function requireTimeline(method: string): Timeline {
    if (!timeline) throw new Error(`AudioEngine.${method}: load a score first`);
    return timeline;
  }

  function clampTick(line: Timeline, tick: number): number {
    if (!Number.isFinite(tick)) throw new RangeError(`tick must be finite, got ${String(tick)}`);
    return Math.min(Math.max(tick, 0), Math.max(line.endTick - 1e-6, 0));
  }

  /** The anchor in effect at `time`; segments it has superseded are dropped. */
  function anchorAt(time: number): Anchor | undefined {
    let index = 0;
    while (index + 1 < segments.length && (segments[index + 1]?.anchor.time ?? Infinity) <= time) {
      index += 1;
    }
    if (index > 0) segments.splice(0, index);
    return segments[0]?.anchor;
  }

  function currentTick(): number {
    if (!run || !timeline) return restTick;
    const anchor = anchorAt(context.currentTime);
    return anchor ? tickAtTime(timeline, anchor, context.currentTime) : restTick;
  }

  function emitPosition(): void {
    if (!timeline) return;
    const now = context.currentTime;
    const tick = currentTick();
    const seconds = secondsAtTick(timeline.map, tick);
    const position = positionAtSeconds(timeline.map, seconds);
    const masterBar = position && timeline.score.masterBars[position.masterBarIndex];
    if (!position || !masterBar) return;
    const countingIn = state === 'counting-in' && now < runStart;
    emit('position', { position, masterBarId: masterBar.id, seconds, countingIn });
  }

  function paceFor(): Pace {
    if (tempo.mode === 'percent') return { kind: 'scaled', rate: 100 / tempo.value };
    return { kind: 'fixed', bpm: tempo.value };
  }

  function silence(when: number): void {
    sink.allNotesOff(when);
    metronome.silence(when);
    countInSink.silence(when);
  }

  function halt(): void {
    cancelScheduler?.();
    cancelFrames?.();
    cancelScheduler = undefined;
    cancelFrames = undefined;
    run = undefined;
    segments = [];
    replanPending = false;
    loopRearm = false;
  }

  function finish(): void {
    halt();
    restTick = loop?.startTick ?? 0;
    setState('stopped');
    emitPosition();
  }

  function pump(): void {
    if (!run || !timeline) return;
    // Every pump, not only a frame: in a hidden window there are no frames, and a segment per
    // wrap or step would otherwise pile up for every re-plan to walk. What is left is the stretch
    // in effect at now and the window ahead of it, at most a look-ahead's worth of wraps.
    anchorAt(context.currentTime);
    if (replanPending && context.currentTime - lastReplanAt >= REPLAN_THROTTLE) {
      replan();
      return;
    }
    refill();
  }

  /** Hands out everything due within the look-ahead, from the cursor on. */
  function refill(): void {
    if (!run || !timeline) return;
    const now = context.currentTime;
    for (;;) {
      const result = advance(timeline, run, {
        now,
        horizon: now + lookahead,
        metronome: metronomeOn,
      });
      run = result.run;
      segments.push(...result.segments);
      for (const click of result.clicks) {
        (click.countIn ? countInSink : metronome).click(click.when, click.accent);
      }
      for (const mix of result.mixes) {
        sink.mix?.({
          track: mix.track,
          trackIndex: mix.trackIndex,
          voiceIndex: mix.voiceIndex,
          beat: mix.beat,
          beatIndex: mix.beatIndex,
          mix: mix.mix,
          when: mix.when,
          playbackTick: mix.tick,
          secondsPerTick: mix.secondsPerTick,
          sequenceIndex: mix.sequenceIndex,
          masterBarIndex: mix.masterBarIndex,
          passIndex: mix.passIndex,
        });
      }
      for (const wah of result.wahs) sink.wah?.(wahEventOf(wah));
      for (const hit of result.hits) sink.hit?.(hitEventOf(hit));
      for (const note of result.notes) {
        sink.noteOn(noteEventOf(note));
      }
      if (!result.loop) break;
      options.onWrap?.(result.loop.when);
      if (result.loop.pass > emittedPass) {
        emittedPass = result.loop.pass;
        inLoopHandler = true;
        try {
          emit('loop', result.loop);
        } finally {
          inLoopHandler = false;
        }
      }
      if (!isRunning()) return;
    }
    if (state === 'counting-in' && now >= runStart) setState('playing');
    if (run.finished && run.endTime !== undefined && now >= run.endTime) finish();
  }

  /** A re-plan needs a sink that cancels, and one for the metronome's clicks while it is on. */
  function canReplan(): boolean {
    return replanOn && (!metronomeOn || typeof metronome.cancelClicksFrom === 'function');
  }

  function sameLoop(a: TickRange | undefined, b: TickRange | undefined): boolean {
    if (!a || !b) return a === b;
    return a.startTick === b.startTick && a.endTick === b.endTick;
  }

  /** The legacy change: a new anchor at the cursor, so what is handed out keeps its time. */
  function retimeAtCursor(): void {
    if (!run || !timeline) return;
    const previous = segments[segments.length - 1];
    const wrap = previous?.wrap === true && previous.anchor.tick === run.cursorTick;
    run = retime(timeline, run, pace);
    segments.push({
      anchor: run.anchor,
      runStartTick: run.runStartTick,
      loopPasses: run.loopPasses,
      wrap,
      opensAfter: run.cursorTick,
    });
  }

  /**
   * Re-plans from the first moment, at least `REPLAN_MARGIN` ahead, where the handed-out plan
   * differs from the one the current pace and loop give: cancels what is due from there, rewinds
   * the run to its state there and hands the window out again before returning. `paceFrom` raises
   * only the starting point of the pace cut (a tempo change from a wrap); a loop cut keeps `d0`.
   */
  function replan(paceFrom?: number): void {
    if (!run || !timeline) return;
    const now = context.currentTime;
    replanPending = false;
    const d0 = now + REPLAN_MARGIN;
    const pieces = piecesAfter(timeline, segments, run.cursorTick, d0);
    const decision = loopDecision(
      timeline,
      segments,
      pieces,
      loop,
      run.finished ? run.endTime : undefined,
      d0,
      run.cursorTick,
    );
    let loopChange = decision.cut;
    // The cursor may have passed the grace start of a graced beat at a loop end: cut back to it.
    loopChange ??= windowChange(timeline, segments, run.loop, loop, run.cursorTick, d0);
    const pacePieces =
      paceFrom === undefined
        ? pieces
        : piecesAfter(timeline, segments, run.cursorTick, Math.max(d0, paceFrom));
    const paceChange = paceCut(timeline, segments, pacePieces, pace);
    // On a tie the loop's cut wins: it rewinds to the old loop end, not to the wrap's first tick.
    const chosen: Cut | undefined =
      loopChange && paceChange
        ? paceChange.time < loopChange.time
          ? paceChange
          : loopChange
        : (loopChange ?? paceChange);
    // A too-late loop change left decisions standing: a cut before their end would rewind under
    // the new loop and lose or double what they handed out, so it moves to their end or is dropped.
    const cut = afterStanding(timeline, segments, chosen, decision.standsUntil, run.cursorTick);
    const rearm = loopRearm;
    loopRearm = false;
    if (!cut) {
      if (!samePace(run.anchor.pace, pace)) retimeAtCursor();
      run = withLoop(run, loop);
      if (rearm) emittedPass = run.loopPasses;
      refill();
      return;
    }
    const segment = segments[cut.index];
    if (!segment) return;
    // Only a re-plan that cut starts the throttle: one that found nothing to change costs nothing.
    lastReplanAt = now;
    // Nothing before `cut.time` is touched; a note sounding at it keeps its release.
    sink.cancelFrom?.(cut.time);
    metronome.cancelClicksFrom?.(cut.time);
    const atStart = cut.time <= segment.anchor.time;
    segments = segments.slice(0, cut.index + (atStart ? 0 : 1));
    const anchor: Anchor = { time: cut.time, tick: cut.tick, pace };
    const wrap = atStart && segment.wrap;
    segments.push({
      anchor,
      runStartTick: segment.runStartTick,
      loopPasses: segment.loopPasses,
      wrap,
      opensAfter: atStart ? segment.opensAfter : cut.tick,
    });
    run = {
      ...run,
      anchor,
      cursorTick: cut.tick,
      runStartTick: segment.runStartTick,
      loopPasses: segment.loopPasses,
      loop,
      finished: false,
      endTime: undefined,
    };
    if (rearm) emittedPass = segment.loopPasses;
    // The cancel took back the baseline reset at a wrap this cut starts at; no re-crossing puts it.
    if (wrap) options.onWrap?.(cut.time);
    refill();
  }

  /** The first change re-plans at once; one within the throttle waits for the trailing re-plan. */
  function requestReplan(meanwhile: () => void): void {
    if (context.currentTime - lastReplanAt >= REPLAN_THROTTLE) {
      replan();
      return;
    }
    replanPending = true;
    meanwhile();
  }

  function frame(): void {
    if (state === 'counting-in' && context.currentTime >= runStart) setState('playing');
    emitPosition();
  }

  function begin(line: Timeline, tick: number, withCountIn: boolean): void {
    run = startRun(line, {
      tick,
      time: context.currentTime + startLatency,
      pace,
      loop,
      countIn: withCountIn,
    });
    segments = [
      { anchor: run.anchor, runStartTick: tick, loopPasses: 0, wrap: false, opensAfter: tick },
    ];
    emittedPass = 0;
    replanPending = false;
    loopRearm = false;
    runStart = run.anchor.time;
    cancelScheduler ??= schedulerTicker(pump);
    cancelFrames ??= frames(frame);
    options.onRunStart?.();
  }

  /**
   * The one placement rule `seek` and a `load` over a loaded song share: clamp the tick; if
   * running, cut and start a run there with no count-in; otherwise rest there, keeping the state.
   */
  function place(line: Timeline, tick: number): void {
    const target = clampTick(line, tick);
    if (isRunning()) {
      silence(context.currentTime);
      begin(line, target, false);
      setState('playing');
      pump();
    } else {
      restTick = target;
      setState(state);
    }
    emitPosition();
  }

  function resolveLoop(line: Timeline, near: number): void {
    try {
      loop = loopBars ? loopRange(line, loopBars, near) : undefined;
    } catch {
      loopBars = undefined;
      loop = undefined;
    }
  }

  function isRunning(): boolean {
    return state === 'playing' || state === 'counting-in';
  }

  const transport: Transport = {
    load(score) {
      const previous = timeline;
      const tick = previous ? currentTick() : 0;
      const line = createTimeline(score);
      timeline = line;
      if (!previous) {
        restTick = 0;
        resolveLoop(line, 0);
        pace = paceFor();
        if (state !== 'stopped') setState('stopped');
        emitPosition();
        return;
      }
      const target = clampTick(line, tick);
      resolveLoop(line, target);
      pace = paceFor();
      place(line, target);
    },

    previewBeat(trackId, beatId) {
      if (!timeline) return;
      const when = context.currentTime + startLatency;
      const { notes, hits, wahs } = previewBeatEvents(timeline, trackId, beatId, when);
      // The preview's own pedal: the song's, which a run restores, is never moved.
      for (const wah of wahs) sink.wah?.(wah);
      for (const hit of hits) sink.hit?.(hit);
      for (const note of notes) sink.noteOn(note);
      const first = wahs[0];
      if (first && first.state !== 'off') {
        // After the last voice has really ended: the sustain, a let-ring note's extension and
        // the release's fade.
        const end = Math.max(
          when,
          ...notes.map(
            (note) =>
              note.when +
              (note.note.letRing
                ? PREVIEW_LET_RING_SECONDS
                : Math.max(note.duration, PREVIEW_MIN_SECONDS)) +
              PREVIEW_RELEASE_MARGIN,
          ),
        );
        sink.wah?.({ ...first, state: 'off', when: end, restore: true });
      }
    },

    unload() {
      if (isRunning()) silence(context.currentTime);
      halt();
      timeline = undefined;
      loopBars = undefined;
      loop = undefined;
      restTick = 0;
      if (state !== 'stopped') setState('stopped');
    },

    play(fromTick) {
      const line = requireTimeline('play');
      if (isRunning()) {
        if (fromTick !== undefined) transport.seek(fromTick);
        return;
      }
      let tick = clampTick(line, fromTick ?? restTick);
      if (loop && (tick < loop.startTick || tick >= loop.endTick)) tick = loop.startTick;
      if (context instanceof AudioContext && context.state === 'suspended') void context.resume();
      begin(line, tick, countIn);
      setState(countIn ? 'counting-in' : 'playing');
      pump();
      emitPosition();
    },

    pause() {
      if (!isRunning()) return;
      restTick = currentTick();
      silence(context.currentTime);
      halt();
      setState('paused');
      emitPosition();
    },

    stop() {
      if (isRunning()) silence(context.currentTime);
      halt();
      restTick = loop?.startTick ?? 0;
      setState('stopped');
      emitPosition();
    },

    seek(tick) {
      place(requireTimeline('seek'), tick);
    },

    setTempo(mode, value, options) {
      if (!Number.isFinite(value) || value <= 0) {
        throw new RangeError(`setTempo: value must be a positive number, got ${String(value)}`);
      }
      tempo = { mode, value };
      pace = paceFor();
      if (!run || !timeline) return;
      if (!canReplan() || inLoopHandler) {
        retimeAtCursor();
        return;
      }
      // Decided now, nothing stored: one cut per call, so the throttle does not apply.
      const wrap = options?.fromWrap
        ? lastWrapFrom(segments, context.currentTime + REPLAN_MARGIN)
        : undefined;
      if (wrap !== undefined) replan(wrap);
      else requestReplan(retimeAtCursor);
    },

    setLoop(range) {
      const before = loop;
      loopBars = range;
      if (!range) loop = undefined;
      else if (timeline) loop = loopRange(timeline, range, currentTick());
      if (!run) return;
      const cursor = run;
      const legacy = (): void => {
        if (run) run = withLoop(run, loop);
      };
      // The same range again re-plans nothing and does not re-arm the `loop` event.
      const changed = !sameLoop(before, loop);
      if (!canReplan() || inLoopHandler || !changed) {
        run = withLoop(cursor, loop);
        return;
      }
      loopRearm = true;
      requestReplan(legacy);
    },

    setCountIn(on) {
      countIn = on;
    },

    setMetronome(on, volume) {
      if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
        throw new RangeError(`setMetronome: volume must be 0 to 1, got ${String(volume)}`);
      }
      const was = metronomeOn;
      metronomeOn = on;
      metronome.setVolume(volume);
      if (!on) metronome.silence(context.currentTime);
      if (on && !was && run && timeline && replanOn) {
        // The clicks the window handed out without it: nothing is cancelled, no note is touched.
        for (const click of clicksFrom(
          timeline,
          segments,
          run.cursorTick,
          context.currentTime + REPLAN_MARGIN,
        )) {
          metronome.click(click.when, click.accent);
        }
      }
    },

    setCountInVolume(volume) {
      if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
        throw new RangeError(`setCountInVolume: volume must be 0 to 1, got ${String(volume)}`);
      }
      countInSink.setVolume(volume);
    },

    mixPlan() {
      if (!run || !timeline || !replanOn) return undefined;
      return mixPlan(timeline, segments, run.cursorTick, context.currentTime);
    },

    on(event, handler) {
      const set: Set<(payload: TransportEvents[typeof event]) => void> = handlers[event];
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },

    dispose() {
      if (isRunning()) silence(context.currentTime);
      halt();
      for (const set of Object.values(handlers)) set.clear();
      sink.dispose?.();
      metronome.dispose?.();
      countInSink.dispose?.();
      state = 'stopped';
      timeline = undefined;
    },
  };
  return transport;
}
