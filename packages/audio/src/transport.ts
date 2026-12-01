import { positionAtSeconds, secondsAtTick } from '@reprise/model';
import type { Id, PlaybackPosition, Score } from '@reprise/model';

import { ClickSynth } from './click-synth';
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
import type { Anchor, Pace, Run } from './scheduler';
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
  /** Context time of the wrap, up to the lookahead after the event fires. */
  when: number;
}

export interface TransportEvents {
  position: PositionEvent;
  state: PlaybackState;
  loop: LoopEvent;
}

export type TempoMode = 'bpm' | 'percent';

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
  setTempo(mode: TempoMode, value: number): void;
  setLoop(range?: { startBar: Id; endBar: Id }): void;
  setCountIn(on: boolean): void;
  setMetronome(on: boolean, volume: number): void;
  /** 0 to 1; the level of the count-in clicks alone, whatever the metronome's. */
  setCountInVolume(volume: number): void;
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
  let anchors: Anchor[] = [];
  /** Context time the run's first tick sounds: when a count-in ends. */
  let runStart = 0;
  let restTick = 0;
  let tempo: { mode: TempoMode; value: number } = { mode: 'percent', value: 100 };
  let pace: Pace = { kind: 'scaled', rate: 1 };
  let loopBars: { startBar: Id; endBar: Id } | undefined;
  let loop: TickRange | undefined;
  let countIn = false;
  let metronomeOn = false;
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

  /** The anchor in effect at `time`; anchors it has superseded are dropped. */
  function anchorAt(time: number): Anchor | undefined {
    let index = 0;
    while (index + 1 < anchors.length && (anchors[index + 1]?.time ?? Infinity) <= time) {
      index += 1;
    }
    if (index > 0) anchors.splice(0, index);
    return anchors[0];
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
    anchors = [];
  }

  function finish(): void {
    halt();
    restTick = loop?.startTick ?? 0;
    setState('stopped');
    emitPosition();
  }

  function pump(): void {
    if (!run || !timeline) return;
    const now = context.currentTime;
    for (;;) {
      const result = advance(timeline, run, {
        now,
        horizon: now + lookahead,
        metronome: metronomeOn,
      });
      run = result.run;
      anchors.push(...result.anchors);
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
      emit('loop', result.loop);
      if (!isRunning()) return;
    }
    if (state === 'counting-in' && now >= runStart) setState('playing');
    if (run.finished && run.endTime !== undefined && now >= run.endTime) finish();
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
    anchors = [run.anchor];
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

    setTempo(mode, value) {
      if (!Number.isFinite(value) || value <= 0) {
        throw new RangeError(`setTempo: value must be a positive number, got ${String(value)}`);
      }
      tempo = { mode, value };
      pace = paceFor();
      if (run && timeline) {
        run = retime(timeline, run, pace);
        anchors.push(run.anchor);
      }
    },

    setLoop(range) {
      loopBars = range;
      if (!range) loop = undefined;
      else if (timeline) loop = loopRange(timeline, range, currentTick());
      if (run) run = withLoop(run, loop);
    },

    setCountIn(on) {
      countIn = on;
    },

    setMetronome(on, volume) {
      if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
        throw new RangeError(`setMetronome: volume must be 0 to 1, got ${String(volume)}`);
      }
      metronomeOn = on;
      metronome.setVolume(volume);
      if (!on) metronome.silence(context.currentTime);
    },

    setCountInVolume(volume) {
      if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
        throw new RangeError(`setCountInVolume: volume must be 0 to 1, got ${String(volume)}`);
      }
      countInSink.setVolume(volume);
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
