import type {
  HitEvent,
  InstrumentSink,
  MetronomeSink,
  MixEvent,
  NoteEvent,
  WahEvent,
} from './sink';

/** Set on an event a `cancelFrom` or `cancelClicksFrom` took back; absent otherwise. */
export interface Cancellable {
  cancelled?: true;
}

export interface RecordedNote extends NoteEvent, Cancellable {
  /** The clock's `currentTime` when `noteOn` was called. */
  calledAt: number;
}

export interface RecordedMix extends MixEvent, Cancellable {
  calledAt: number;
}

export interface RecordedHit extends HitEvent, Cancellable {
  calledAt: number;
}

export interface RecordedWah extends WahEvent, Cancellable {
  calledAt: number;
}

export interface RecordedClick extends Cancellable {
  when: number;
  accent: boolean;
  subdivision: boolean;
  calledAt: number;
}

export interface RecordedCut {
  /** `replan` and `clicks-replan` are `cancelFrom` and `cancelClicksFrom`; the others silence. */
  kind: 'notes' | 'clicks' | 'replan' | 'clicks-replan';
  when: number;
  calledAt: number;
}

/** Collects what the scheduler hands out, with the time it did, for tests. Makes no sound. */
export class RecordingSink implements InstrumentSink, MetronomeSink {
  readonly notes: RecordedNote[] = [];
  readonly mixes: RecordedMix[] = [];
  readonly hits: RecordedHit[] = [];
  readonly wahs: RecordedWah[] = [];
  readonly clicks: RecordedClick[] = [];
  readonly cuts: RecordedCut[] = [];
  volume = 1;

  constructor(private readonly clock: { readonly currentTime: number } = { currentTime: 0 }) {}

  noteOn(event: NoteEvent): void {
    this.notes.push({ ...event, calledAt: this.clock.currentTime });
  }

  mix(event: MixEvent): void {
    this.mixes.push({ ...event, calledAt: this.clock.currentTime });
  }

  hit(event: HitEvent): void {
    this.hits.push({ ...event, calledAt: this.clock.currentTime });
  }

  wah(event: WahEvent): void {
    this.wahs.push({ ...event, calledAt: this.clock.currentTime });
  }

  allNotesOff(when: number): void {
    this.cuts.push({ kind: 'notes', when, calledAt: this.clock.currentTime });
  }

  click(when: number, accent: boolean, subdivision = false): void {
    this.clicks.push({ when, accent, subdivision, calledAt: this.clock.currentTime });
  }

  silence(when: number): void {
    this.cuts.push({ kind: 'clicks', when, calledAt: this.clock.currentTime });
  }

  /**
   * Marks what is due at or after `when` as cancelled, as a sink does (`InstrumentSink.cancelFrom`):
   * notes by `due`, every other event by its `when`. The lists keep it all; `heard()` drops it.
   */
  cancelFrom(requested: number): void {
    // The contract is `when >= currentTime`; an earlier time is taken as now, as in the real sinks.
    const when = Math.max(requested, this.clock.currentTime);
    this.cuts.push({ kind: 'replan', when, calledAt: this.clock.currentTime });
    for (const note of this.notes) if (note.due >= when) note.cancelled = true;
    for (const event of [...this.mixes, ...this.hits, ...this.wahs]) {
      if (event.when >= when) event.cancelled = true;
    }
  }

  cancelClicksFrom(requested: number): void {
    const when = Math.max(requested, this.clock.currentTime);
    this.cuts.push({ kind: 'clicks-replan', when, calledAt: this.clock.currentTime });
    for (const click of this.clicks) if (click.when >= when) click.cancelled = true;
  }

  /** What was handed out and not taken back, in the order it was handed out. */
  heard(): {
    notes: RecordedNote[];
    mixes: RecordedMix[];
    hits: RecordedHit[];
    wahs: RecordedWah[];
    clicks: RecordedClick[];
  } {
    const live = <T extends Cancellable>(events: readonly T[]): T[] =>
      events.filter((event) => !event.cancelled);
    return {
      notes: live(this.notes),
      mixes: live(this.mixes),
      hits: live(this.hits),
      wahs: live(this.wahs),
      clicks: live(this.clicks),
    };
  }

  setVolume(volume: number): void {
    this.volume = volume;
  }
}
