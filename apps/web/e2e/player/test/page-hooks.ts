/**
 * What the player flows install in the page before the app's modules run: a tap on the master
 * bus, a count of the AudioContexts made, File System Access pickers served from origin-private
 * storage, a log of completed writes, and probes that sample the page every animation frame.
 * `installPageHooks` is serialized into the page, so it may close over nothing.
 */

export type ReadoutField = 'bar' | 'beat' | 'time';

export interface FollowWatch {
  frames: number;
  outside: number;
  top: [number, number];
  left: [number, number];
  timedOut: boolean;
  /** The first frame that saw the line outside the score, for the failure message. */
  firstOutside?: { frame: number; bar: string; line: number[]; view: number[] };
}

export interface FrameWatch {
  frames: number;
  /** The longest time between two animation frames, in ms. */
  maxGap: number;
  /** Which frame ended that gap, and when, in ms after the first frame (about when Play was pressed). */
  maxIndex: number;
  maxAt: number;
  /** The frame where the position readout first changed, and when: the playhead starts moving. */
  movingIndex: number;
  movingAt: number;
  /** The longest gap after the playhead started moving. */
  steadyMaxGap: number;
  /** The median gap, in ms. */
  medianGap: number;
  /** How many times the lit notes of the fretboard changed. */
  changes: number;
  timedOut: boolean;
}

export interface E2eProbe {
  /** Names the stubbed open picker returns, oldest first; empty means the user cancels. */
  picks: string[];
  /** Calls to the open picker, cancelled ones included. */
  opens: number;
  saves: { suggestedName: string | undefined; types: unknown }[];
  /** Each completed `createWritable().close()`, with the file's size once closed. */
  writes: { name: string; size: number }[];
  contexts: AudioContext[];
  level(): { rms: number; peak: number; state: AudioContextState | 'none' };
  /** Every AudioContext has loaded its meter worklet, so `mark` and `heard` see all its sound. */
  meterReady(): boolean;
  /** Starts a window for `heard` at the audio clock's now. Take it in silence. */
  mark(): void;
  /**
   * The loudest quantum RMS (128 frames) the master bus carried since the last `mark`, measured on
   * the audio thread, so a short one-shot cannot decay between two polls and a stalled main
   * thread cannot lose it.
   */
  heard(): number;
  peakWhile(field: ReadoutField, text: string): Promise<number>;
  beatInterval(changes: number): Promise<number>;
  /** Every bar the readout shows until it has jumped from `from` back to `to` `times` times. */
  barTrail(from: string, to: string, times: number): Promise<{ bars: string[]; timedOut: boolean }>;
  /**
   * Every change of the bar readout from the moment the transport runs until it stops again, which
   * is the song's end or a Stop. The readout rewinds as it stops, so that last frame is not
   * recorded. Press Play after calling it: it waits for the transport to run first.
   */
  barsUntilStopped(): Promise<{ bars: string[]; timedOut: boolean }>;
  watchFollow(untilBar: string): Promise<FollowWatch>;
  /** Frame gaps and fretboard changes until the bar readout shows `untilBar`. */
  watchFrames(untilBar: string): Promise<FrameWatch>;
}

declare global {
  interface Window {
    __e2e: E2eProbe;
  }
}

export function installPageHooks(): void {
  const GUARD_MS = 20_000;
  const contexts: AudioContext[] = [];
  const NativeContext = window.AudioContext;
  window.AudioContext = new Proxy(NativeContext, {
    construct(target, args: unknown[], newTarget: unknown) {
      const context: unknown = Reflect.construct(target, args, newTarget as never);
      if (context instanceof NativeContext) {
        contexts.push(context);
        attachMeter(context);
      }
      return context as object;
    },
  });

  // Each realtime context's destination is reached through a gain that also feeds an analyser.
  // The block meter (an AudioWorklet, see `meter-module.ts`) reports each audible quantum with its
  // audio-clock time. The reports are queued messages, so a stalled main thread loses none, and
  // `heard` counts only those at or after the mark, which is taken on the same clock.
  const METER_URL = '/__e2e-meter.js';
  const meters = new Map<
    BaseAudioContext,
    { ready: boolean; mark: number; loudest: number; error: string | undefined }
  >();
  const attachMeter = (context: AudioContext) => {
    const meter = { ready: false, mark: 0, loudest: 0, error: undefined as string | undefined };
    meters.set(context, meter);
    // The module comes from the page's own origin (the e2e preview serves it, see
    // e2e/preview-server.ts): the app's script-src is 'self', which refuses a Blob URL, and
    // Playwright's `route` does not see worklet fetches.
    context.audioWorklet.addModule(METER_URL).then(
      () => {
        // Mixed down to mono as the analyser behind `level()` is, so a hard-panned sound counts.
        const node = new AudioWorkletNode(context, 'e2e-meter', {
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: 'explicit',
        });
        // Only the loudest quantum since the mark is kept: reports from before it that arrive
        // late are skipped by their audio-clock time, and nothing grows during playback.
        node.port.onmessage = ({ data: [time, rms] }: MessageEvent<[number, number]>) => {
          if (time >= meter.mark) meter.loudest = Math.max(meter.loudest, rms);
        };
        Reflect.apply(connect, tapOf(context).gain, [node]);
        // A worklet is only pulled when it reaches the destination; it outputs silence.
        Reflect.apply(connect, node, [context.destination]);
        meter.ready = true;
      },
      (error: unknown) => {
        meter.error = `the level meter's worklet did not load (is /__e2e-meter.js served by e2e/preview-server.ts?): ${String(error)}`;
      },
    );
  };
  const taps = new WeakMap<BaseAudioContext, { gain: GainNode; analyser: AnalyserNode }>();
  const connect = Reflect.get(AudioNode.prototype, 'connect');
  const disconnect = Reflect.get(AudioNode.prototype, 'disconnect');
  const tapOf = (context: AudioContext) => {
    let tap = taps.get(context);
    if (!tap) {
      const gain = context.createGain();
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      Reflect.apply(connect, gain, [context.destination]);
      Reflect.apply(connect, gain, [analyser]);
      tap = { gain, analyser };
      taps.set(context, tap);
    }
    return tap;
  };
  const redirect = (target: unknown): unknown =>
    target instanceof AudioDestinationNode && target.context instanceof NativeContext
      ? tapOf(target.context).gain
      : target;
  Object.defineProperty(AudioNode.prototype, 'connect', {
    configurable: true,
    writable: true,
    value: function (this: AudioNode, target: unknown, ...rest: unknown[]): unknown {
      return Reflect.apply(connect, this, [redirect(target), ...rest]);
    },
  });
  Object.defineProperty(AudioNode.prototype, 'disconnect', {
    configurable: true,
    writable: true,
    value: function (this: AudioNode, ...args: unknown[]): unknown {
      const [target, ...rest] = args;
      return Reflect.apply(disconnect, this, args.length === 0 ? [] : [redirect(target), ...rest]);
    },
  });

  const meterReady = () => {
    for (const meter of meters.values()) {
      if (meter.error !== undefined) throw new Error(meter.error);
    }
    return contexts.length > 0 && [...meters.values()].every((m) => m.ready);
  };
  const mark = () => {
    for (const [context, meter] of meters) {
      meter.mark = context.currentTime;
      meter.loudest = 0;
    }
  };
  const heard = () => Math.max(0, ...[...meters.values()].map((meter) => meter.loudest));
  const samples = new Float32Array(2048);
  const level = () => {
    const context = contexts[0];
    const tap = context && taps.get(context);
    if (!context || !tap) return { rms: 0, peak: 0, state: context?.state ?? ('none' as const) };
    tap.analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    let peak = 0;
    for (const sample of samples) {
      sum += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    return { rms: Math.sqrt(sum / samples.length), peak, state: context.state };
  };

  const picks: string[] = [];
  const saves: E2eProbe['saves'] = [];
  const writes: E2eProbe['writes'] = [];
  const root = () => navigator.storage.getDirectory();
  Object.defineProperty(window, 'showOpenFilePicker', {
    configurable: true,
    value: async (options?: { multiple?: boolean }) => {
      window.__e2e.opens += 1;
      // A multiple pick takes every name that is queued.
      const names = options?.multiple === true ? picks.splice(0) : picks.splice(0, 1);
      if (names.length === 0) throw new DOMException('The user aborted a request.', 'AbortError');
      return Promise.all(names.map(async (name) => (await root()).getFileHandle(name)));
    },
  });
  Object.defineProperty(window, 'showSaveFilePicker', {
    configurable: true,
    value: async (options?: { suggestedName?: string; types?: unknown }) => {
      saves.push({ suggestedName: options?.suggestedName, types: options?.types });
      return (await root()).getFileHandle(options?.suggestedName ?? 'untitled', { create: true });
    },
  });
  // Reading a file before its writable has closed races the browser's swap file.
  const createWritable = Reflect.get(FileSystemFileHandle.prototype, 'createWritable');
  Object.defineProperty(FileSystemFileHandle.prototype, 'createWritable', {
    configurable: true,
    writable: true,
    value: async function (
      this: FileSystemFileHandle,
      ...args: unknown[]
    ): Promise<FileSystemWritableFileStream> {
      const stream = (await Reflect.apply(
        createWritable,
        this,
        args,
      )) as FileSystemWritableFileStream;
      const close = stream.close.bind(stream);
      Object.defineProperty(stream, 'close', {
        configurable: true,
        value: async () => {
          await close();
          writes.push({ name: this.name, size: (await this.getFile()).size });
        },
      });
      return stream;
    },
  });

  const field = (name: ReadoutField) =>
    document.querySelector(`[data-position-readout] [data-field="${name}"]`)?.textContent ?? '';

  /** Calls `step` every animation frame until it returns true or the guard runs out. */
  const everyFrame = (step: (time: number) => boolean): Promise<boolean> =>
    new Promise((resolve) => {
      const start = performance.now();
      const frame = (time: number) => {
        if (step(time)) resolve(false);
        else if (performance.now() - start > GUARD_MS) resolve(true);
        else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });

  const peakWhile = async (name: ReadoutField, text: string) => {
    let peak = 0;
    let seen = false;
    await everyFrame(() => {
      if (field(name) !== text) return seen;
      seen = true;
      peak = Math.max(peak, level().peak);
      return false;
    });
    return peak;
  };

  const beatInterval = async (changes: number) => {
    const times: number[] = [];
    let last = field('beat');
    await everyFrame((time) => {
      const beat = field('beat');
      if (beat !== last) {
        last = beat;
        times.push(time);
      }
      return times.length > changes;
    });
    const first = times[0];
    const final = times.at(-1);
    if (first === undefined || final === undefined || times.length < 2) return Number.NaN;
    return (final - first) / (times.length - 1);
  };

  const barTrail = async (from: string, to: string, times: number) => {
    const bars: string[] = [];
    let jumps = 0;
    const timedOut = await everyFrame(() => {
      const bar = field('bar');
      const previous = bars.at(-1);
      if (bar === previous) return false;
      if (previous === from && bar === to) jumps += 1;
      bars.push(bar);
      return jumps >= times;
    });
    return { bars, timedOut };
  };

  const barsUntilStopped = async () => {
    const bars: string[] = [];
    // The playback group's button reads Pause while the transport runs or counts in.
    const running = () =>
      document.querySelector('[role="group"][aria-label="Playback"] button[aria-label="Pause"]') !==
      null;
    let started = false;
    const timedOut = await everyFrame(() => {
      if (!running()) return started;
      started = true;
      const bar = field('bar');
      if (bar !== bars.at(-1)) bars.push(bar);
      return false;
    });
    return { bars, timedOut };
  };

  const watchFollow = async (untilBar: string): Promise<FollowWatch> => {
    const region = document.querySelector<HTMLElement>(
      '[role="region"][aria-roledescription="score"]',
    );
    const cursor = document.querySelector<HTMLElement>('[data-playhead] .score-cursor');
    const result: FollowWatch = {
      frames: 0,
      outside: 0,
      top: [Infinity, -Infinity],
      left: [Infinity, -Infinity],
      timedOut: true,
    };
    if (!region || !cursor) return result;
    result.timedOut = await everyFrame(() => {
      const view = region.getBoundingClientRect();
      const line = cursor.getBoundingClientRect();
      result.frames += 1;
      const inside =
        line.left >= view.left - 1 &&
        line.right <= view.right + 1 &&
        line.top >= view.top - 1 &&
        line.bottom <= view.bottom + 1;
      if (!inside) {
        result.outside += 1;
        result.firstOutside ??= {
          frame: result.frames,
          bar: field('bar'),
          line: [line.left, line.top, line.right, line.bottom],
          view: [view.left, view.top, view.right, view.bottom],
        };
      }
      result.top = [
        Math.min(result.top[0], region.scrollTop),
        Math.max(result.top[1], region.scrollTop),
      ];
      result.left = [
        Math.min(result.left[0], region.scrollLeft),
        Math.max(result.left[1], region.scrollLeft),
      ];
      return field('bar') === untilBar;
    });
    return result;
  };

  const watchFrames = async (untilBar: string): Promise<FrameWatch> => {
    const lit = () => document.querySelector('[data-fretboard-notes]')?.textContent ?? '';
    const times: number[] = [];
    const startTime = field('time');
    let moving = -1;
    let last = lit();
    let changes = 0;
    const timedOut = await everyFrame((time) => {
      times.push(time);
      if (moving < 0 && field('time') !== startTime) moving = times.length - 1;
      const now = lit();
      if (now !== last) {
        last = now;
        changes += 1;
      }
      return field('bar') === untilBar;
    });
    const gaps = times
      .slice(1)
      .map((time, i) => ({ gap: time - (times[i] ?? time), index: i + 1 }));
    const worst = (from: number) =>
      gaps
        .filter((g) => g.index > from)
        .reduce((a, g) => (g.gap > a.gap ? g : a), { gap: 0, index: 0 });
    const sorted = gaps.map((g) => g.gap).sort((a, b) => a - b);
    const overall = worst(0);
    const first = times[0] ?? 0;
    return {
      frames: times.length,
      maxGap: overall.gap,
      maxIndex: overall.index,
      maxAt: (times[overall.index] ?? first) - first,
      movingIndex: moving,
      movingAt: moving < 0 ? -1 : (times[moving] ?? first) - first,
      steadyMaxGap: moving < 0 ? Number.NaN : worst(moving).gap,
      medianGap: sorted[Math.floor(sorted.length / 2)] ?? 0,
      changes,
      timedOut,
    };
  };

  window.__e2e = {
    picks,
    opens: 0,
    saves,
    writes,
    contexts,
    level,
    meterReady,
    mark,
    heard,
    peakWhile,
    beatInterval,
    barTrail,
    barsUntilStopped,
    watchFollow,
    watchFrames,
  };
}
