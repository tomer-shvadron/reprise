import { REPLAN_MARGIN, REPLAN_THROTTLE } from './replan';
import type { MetronomeSink } from './sink';
import { SCHEDULER_LOOKAHEAD, workerTicker } from './ticker';
import type { Ticker } from './ticker';

/**
 * What the standalone click plays. The engine has no note value: `bpm` counts the beat the caller
 * chose from the time signature, and the caller owns that mapping. x/4 counts quarters (4/4 is
 * `beatsPerBar: 4`), x/2 halves, and a compound meter its dotted note with `subdivision: 3`
 * (6/8 at dotted quarter = 60 is `{ bpm: 60, beatsPerBar: 2, subdivision: 3 }`). An odd meter
 * counted in eighths (7/8 at eighth = 420) needs the higher bpm limit.
 */
export interface ClickSettings {
  /** Beats per minute of the chosen beat, 10 to 600. */
  bpm: number;
  /** Beats in a bar, 1 to 32. */
  beatsPerBar: number;
  /** Which beats are stressed, by position in the bar; beats past its end are not, and empty means none. `[true]` stresses the downbeat. */
  accents: readonly boolean[];
  /** Clicks per beat: 1 (quarters), 2 (eighths), 3 (triplets) or 4 (sixteenths). */
  subdivision: 1 | 2 | 3 | 4;
  /** 0 to 1. */
  volume: number;
}

export const DEFAULT_CLICK_SETTINGS: ClickSettings = {
  bpm: 100,
  beatsPerBar: 4,
  accents: [true],
  subdivision: 1,
  volume: 0.7,
};

export const CLICK_BPM_RANGE = { min: 10, max: 600 } as const;
export const CLICK_MAX_BEATS = 32;
/** Seconds ahead of now a re-timed click may land at the earliest, when it is not re-planned. */
const RETIME_FLOOR = 0.01;

export function checkClickSettings(method: string, settings: ClickSettings): void {
  const { bpm, beatsPerBar, subdivision, volume } = settings;
  if (!Number.isFinite(bpm) || bpm < CLICK_BPM_RANGE.min || bpm > CLICK_BPM_RANGE.max) {
    throw new RangeError(
      `${method}: bpm must be ${String(CLICK_BPM_RANGE.min)} to ${String(CLICK_BPM_RANGE.max)}, got ${String(bpm)}`,
    );
  }
  if (!Number.isInteger(beatsPerBar) || beatsPerBar < 1 || beatsPerBar > CLICK_MAX_BEATS) {
    throw new RangeError(
      `${method}: beatsPerBar must be a whole number from 1 to ${String(CLICK_MAX_BEATS)}, got ${String(beatsPerBar)}`,
    );
  }
  if (![1, 2, 3, 4].includes(subdivision)) {
    throw new RangeError(`${method}: subdivision must be 1, 2, 3 or 4, got ${String(subdivision)}`);
  }
  if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
    throw new RangeError(`${method}: volume must be 0 to 1, got ${String(volume)}`);
  }
}

export interface StandaloneClickOptions {
  context: { readonly currentTime: number };
  sink: MetronomeSink;
  /** Drives the lookahead; a 25 ms interval in a worker by default. */
  scheduler?: Ticker;
  /** Seconds scheduled ahead of `currentTime`; `SCHEDULER_LOOKAHEAD` (0.5) by default, as the transport's. */
  lookahead?: number;
  /** Seconds between `start` and the first click; 0.03 by default. */
  startLatency?: number;
  /**
   * Re-plan the clicks handed out when a setting changes, so it is heard within the re-plan
   * margin (default true); false, or a sink without `cancelClicksFrom`, changes it at the cursor.
   */
  replan?: boolean;
}

/** A click handed out, with the state before it, so the run can be rewound to just before it. */
interface Sent {
  when: number;
  position: number;
  sub: number;
  beat: ClickSettings;
  /** The bpm its following gap was computed at. */
  bpm: number;
}

function sameAccents(a: readonly boolean[], b: readonly boolean[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * A click with no score, on the transport's lookahead clock: the position is a beat counter, not a
 * tick, so there is no timeline to build.
 *
 * A new `bpm`, `beatsPerBar`, `accents` or `subdivision` re-plans the clicks already handed out:
 * those that start less than 50 ms from now are kept, the rest are cancelled and handed out again,
 * so it is heard within 50 ms. A new `bpm` re-times the next click from the last kept one, at the new
 * gap (never before the cut). `beatsPerBar`, `accents` and `subdivision` apply from the first beat
 * boundary at or after the cut: a new `beatsPerBar` takes the bar in progress, which ends early
 * (the next beat is a downbeat when the position is already past the new length) or runs on to the
 * new length. A change within 100 ms of the last re-plan waits for one trailing re-plan with the
 * latest settings. Without re-planning (`replan: false`, or a sink with no `cancelClicksFrom`) a
 * new `bpm` re-times from the last click sent and the rest apply at the next beat boundary, up to
 * the look-ahead later. The volume applies at once.
 */
export interface StandaloneClick {
  readonly running: boolean;
  readonly settings: ClickSettings;
  start(settings?: ClickSettings): void;
  /** Applies new settings, or keeps them for the next `start` when stopped. */
  update(settings: ClickSettings): void;
  stop(): void;
  dispose(): void;
}

export function createStandaloneClick(options: StandaloneClickOptions): StandaloneClick {
  const { context, sink } = options;
  const ticker = options.scheduler ?? workerTicker(25);
  const lookahead = options.lookahead ?? SCHEDULER_LOOKAHEAD;
  const startLatency = options.startLatency ?? 0.03;

  let settings = DEFAULT_CLICK_SETTINGS;
  /** What the beat in progress plays: `settings` as of its first click. */
  let beat = settings;
  let stopTicking: (() => void) | undefined;
  let next = 0;
  /** Position in the bar of the beat being scheduled, 0 for the downbeat. */
  let position = 0;
  let sub = 0;
  /** `when` of the last click handed out or skipped; undefined until the first. */
  let last: number | undefined;
  const replanOn = (options.replan ?? true) && typeof sink.cancelClicksFrom === 'function';
  let sent: Sent[] = [];
  let lastReplanAt = -Infinity;
  let replanPending = false;

  /** Cancels the clicks from `REPLAN_MARGIN` on and rewinds to hand them out again with the new settings. */
  function replan(): void {
    const now = context.currentTime;
    replanPending = false;
    lastReplanAt = now;
    const cut = now + REPLAN_MARGIN;
    const index = sent.findIndex((entry) => entry.when >= cut);
    const first = sent[index];
    const kept = sent[(index < 0 ? sent.length : index) - 1];
    if (first) {
      sink.cancelClicksFrom?.(cut);
      sent = sent.slice(0, index);
      position = first.position;
      sub = first.sub;
      beat = first.beat;
      next = first.when;
    }
    if (kept && kept.bpm !== settings.bpm) {
      next = Math.max(kept.when + 60 / settings.bpm / kept.beat.subdivision, cut);
      // The gap after `kept` is now at the new bpm: a later change back to the old one must re-time it.
      kept.bpm = settings.bpm;
    }
    pump();
  }

  function pump(): void {
    if (replanPending && context.currentTime - lastReplanAt >= REPLAN_THROTTLE) {
      replan();
      return;
    }
    const horizon = context.currentTime + lookahead;
    while (next < horizon) {
      if (sub === 0) {
        beat = settings;
        if (position >= beat.beatsPerBar) position = 0;
      }
      sent.push({ when: next, position, sub, beat, bpm: settings.bpm });
      // A stalled page skips what it can no longer play, keeping the bar's phase.
      if (next >= context.currentTime) {
        const stressed = sub === 0 && (beat.accents[position] ?? false);
        sink.click(next, stressed, sub !== 0);
      }
      last = next;
      next += 60 / settings.bpm / beat.subdivision;
      sub += 1;
      if (sub >= beat.subdivision) {
        sub = 0;
        position += 1;
      }
    }
    // Only the last click at or before now can be the one a later cut keeps.
    while (sent[1] && sent[1].when <= context.currentTime) sent.shift();
  }

  const click: StandaloneClick = {
    get running() {
      return stopTicking !== undefined;
    },
    get settings() {
      return settings;
    },
    start(initial) {
      if (initial) {
        checkClickSettings('startClick', initial);
        settings = initial;
      }
      if (stopTicking) return;
      sink.setVolume(settings.volume);
      next = context.currentTime + startLatency;
      position = 0;
      sub = 0;
      last = undefined;
      sent = [];
      replanPending = false;
      stopTicking = ticker(pump);
      pump();
    },
    update(updated) {
      checkClickSettings('updateClick', updated);
      const running = stopTicking !== undefined && last !== undefined;
      const changed =
        updated.bpm !== settings.bpm ||
        updated.beatsPerBar !== settings.beatsPerBar ||
        updated.subdivision !== settings.subdivision ||
        !sameAccents(updated.accents, settings.accents);
      const retime = running && updated.bpm !== settings.bpm;
      settings = updated;
      if (running && replanOn && changed) {
        sink.setVolume(updated.volume);
        if (context.currentTime - lastReplanAt >= REPLAN_THROTTLE) {
          replan();
          return;
        }
        // Within the throttle: the cursor takes the change now, the trailing re-plan fixes the rest.
        replanPending = true;
      }
      // The click at `next` is not out yet, so it can move; never into the past.
      if (retime && last !== undefined) {
        const lastSent = sent[sent.length - 1];
        if (lastSent) lastSent.bpm = updated.bpm;
        next = Math.max(
          last + 60 / updated.bpm / beat.subdivision,
          context.currentTime + RETIME_FLOOR,
        );
      }
      sink.setVolume(updated.volume);
      // Now, not at the next tick, which could pass a click re-timed to just ahead.
      if (retime) pump();
    },
    stop() {
      if (!stopTicking) return;
      stopTicking();
      stopTicking = undefined;
      sink.silence(context.currentTime);
    },
    dispose() {
      click.stop();
      sink.dispose?.();
    },
  };
  return click;
}
