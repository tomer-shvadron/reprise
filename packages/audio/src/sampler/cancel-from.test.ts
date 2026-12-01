import { PPQ, midiNote } from '@reprise/model';
import type { Beat, GraceBeat, Note, Track } from '@reprise/model';
import { note, score } from '@reprise/model/testing';
import { describe, expect, it, vi } from 'vitest';

import type { HitEvent, NoteEvent } from '../sink';
import { RegionMap } from './region-map';
import { SynthSampleSource, midiToFrequency } from './sample-source';
import { Sampler } from './sampler';
import type { VoiceHandle } from './sampler';
import { createSamplerSink } from './sampler-sink';
import { SAMPLE_RATE, offline, region, rms, sineInstrument, toneLevel } from './test/offline';

const grace = (): GraceBeat => ({ duration: 16, before: true, notes: [note(3, 0)] });
const song = score()
  .tempo(120)
  .track('guitar')
  .bar()
  .beat('4', [note(1, 5)])
  .beat('4', [note(1, 5)], { grace: [grace()] })
  .build();
const [guitar] = song.tracks;
const [plain, graced] = guitar?.bars[0]?.voices[0].beats ?? [];
if (!guitar || !plain || !graced) throw new Error('the song has a guitar track and two beats');
const track: Track = guitar;
const plainBeat: Beat = plain;
const gracedBeat: Beat = graced;
const hz = (played: Pick<Note, 'string' | 'fret'>) => midiToFrequency(midiNote(track, played));

/** A strike's level in a window, as the Goertzel tone level of the played pitch. */
const level = (
  data: Float32Array,
  played: Pick<Note, 'string' | 'fret'>,
  from: number,
  to: number,
) => toneLevel(data, hz(played), from, to);

interface Spec {
  beat?: Beat;
  /** Onset to release, seconds. */
  duration?: number;
  due?: number;
  next?: NoteEvent['nextOnString'];
  barEnd?: number;
}

function event(played: Note, when: number, spec: Spec = {}): NoteEvent {
  const duration = spec.duration ?? 0.4;
  return {
    track,
    trackIndex: 0,
    voiceIndex: 0,
    beat: spec.beat ?? plainBeat,
    beatIndex: 0,
    note: played,
    when,
    due: spec.due ?? when,
    duration,
    playbackTick: 0,
    durationTicks: PPQ,
    sequenceIndex: 0,
    masterBarIndex: 0,
    passIndex: 0,
    barEnd: spec.barEnd ?? when + duration,
    nextOnString: spec.next,
    continuations: [],
  };
}

function setup(seconds: number, instrument = sineInstrument(undefined, seconds + 2)) {
  const context = offline(seconds);
  const sampler = new Sampler(context);
  sampler.addTrack(track, instrument);
  return { context, sampler, sink: createSamplerSink(sampler) };
}

const render = async (context: OfflineAudioContext) =>
  (await context.startRendering()).getChannelData(0);

/** Four strings, four pitches: no note chokes another. */
const N1 = note(1, 5);
const N2 = note(2, 0, { letRing: true });
const N3 = note(3, 0);
const N4 = note(4, 0);

/** The score handed out: one sounding at the cut, a let-ring one, two due after it. */
function handOut(sink: ReturnType<typeof createSamplerSink>, only?: 'kept' | 'later'): void {
  if (only !== 'later') {
    sink.noteOn(event(N1, 0.1, { duration: 1.2 }));
    sink.noteOn(event(N2, 0.2, { duration: 0.2, barEnd: 1.9 }));
  }
  if (only !== 'kept') {
    sink.noteOn(event(N3, 0.8, { duration: 0.4 }));
    sink.noteOn(event(N4, 0.9, { duration: 0.4 }));
  }
}

describe('SamplerSink.cancelFrom', () => {
  it('leaves a sounding note and a let-ring note whole, silences notes due after the cut', async () => {
    const { context, sink } = setup(2);
    handOut(sink);
    sink.cancelFrom?.(0.6);
    const data = await render(context);
    // The note sounding at the cut and the let-ring one (ringing to the bar's end) play on.
    expect(level(data, N1, 0.7, 1.2)).toBeGreaterThan(0.1);
    expect(level(data, N2, 1.0, 1.8)).toBeGreaterThan(0.1);
    // The two due later never sound.
    expect(level(data, N3, 0.85, 1.25)).toBeLessThan(0.005);
    expect(level(data, N4, 0.95, 1.25)).toBeLessThan(0.005);
  });

  it('hears a note once when the same events are sent again, as if never cancelled', async () => {
    const reference = setup(2);
    handOut(reference.sink);
    const refData = await render(reference.context);

    const { context, sink, sampler } = setup(2);
    handOut(sink);
    sink.cancelFrom?.(0.6);
    handOut(sink, 'later');
    const data = await render(context);
    // Each re-sent note is as loud as the one never cancelled: a stale voice behind it would double it.
    for (const [played, from, to] of [
      [N3, 0.85, 1.15],
      [N4, 0.95, 1.25],
      [N1, 0.7, 1.2],
    ] as const) {
      const ratio = level(data, played, from, to) / level(refData, played, from, to);
      expect(ratio).toBeGreaterThan(0.95);
      expect(ratio).toBeLessThan(1.05);
    }
    expect(sampler.voiceCount).toBeLessThanOrEqual(4);
  });

  it('keeps a beat whose grace notes are due before the cut, though its onset is after it', async () => {
    const { context, sink } = setup(2);
    // Due at 0.55, before the cut at 0.6; sounds at 0.7. Another is due at 1.05, after it.
    const lead = 0.125;
    const main = gracedBeat.notes[0] ?? N1;
    sink.noteOn(event(main, 0.7, { beat: gracedBeat, due: 0.7 - lead, duration: 0.5 }));
    sink.noteOn(event(main, 1.2, { beat: gracedBeat, due: 1.2 - lead, duration: 0.5 }));
    sink.cancelFrom?.(0.6);
    const data = await render(context);
    expect(level(data, N1, 0.75, 1.0)).toBeGreaterThan(0.1);
    expect(level(data, N3, 0.55, 0.7)).toBeGreaterThan(0.05);
    // The later beat goes whole: neither its grace note nor the note itself.
    expect(level(data, N1, 1.25, 1.6)).toBeLessThan(0.005);
    expect(level(data, N3, 1.05, 1.2)).toBeLessThan(0.005);
  });

  it('cancels an event due exactly at the cut and keeps the one before it', async () => {
    const { context, sink } = setup(1.5);
    sink.noteOn(event(N3, 0.5, { duration: 0.4, due: 0.5 - 1e-6 }));
    sink.noteOn(event(N4, 0.6, { duration: 0.4 }));
    sink.cancelFrom?.(0.6);
    const data = await render(context);
    expect(level(data, N3, 0.55, 0.85)).toBeGreaterThan(0.1);
    expect(level(data, N4, 0.65, 0.95)).toBeLessThan(0.005);
  });

  it('never touches an editor preview', async () => {
    const { context, sampler, sink } = setup(1);
    sampler.previewNote(track.id, { string: 1, fret: 5 });
    sink.cancelFrom?.(0);
    const data = await render(context);
    expect(level(data, N1, 0.1, 0.5)).toBeGreaterThan(0.1);
  });

  it('plays the release sample of a kept note, and none of a cancelled one', async () => {
    const instrument = {
      regions: new RegionMap([
        region({ sample: 'a' }),
        region({ sample: 'tail', trigger: 'release' }),
      ]),
      source: new SynthSampleSource(SAMPLE_RATE, {
        a: { kind: 'sine', frequency: 440, duration: 4 },
        tail: { kind: 'sine', frequency: 1100, duration: 0.2 },
      }),
    };
    const { context, sink } = setup(2.5, instrument);
    // Kept: due 0.2, released at 0.7, after the cut. Cancelled: due 1.2, released at 1.7.
    // On a key the sample is rooted at (A4), so the tail sounds at its own pitch.
    sink.noteOn(event(N1, 0.2, { duration: 0.5 }));
    sink.noteOn(event(N1, 1.2, { duration: 0.5 }));
    sink.cancelFrom?.(0.6);
    const data = await render(context);
    const tail = (from: number, to: number) => toneLevel(data, 1100, from, to);
    expect(tail(0.72, 0.88)).toBeGreaterThan(0.05);
    expect(tail(1.72, 1.88)).toBeLessThan(0.001);
  });

  it('plays a hit due before the cut and drops one after it', async () => {
    const { context, sink } = setup(1.5);
    const hit = (when: number): HitEvent => ({
      track,
      trackIndex: 0,
      voiceIndex: 0,
      beat: plain,
      beatIndex: 0,
      golpe: 'thumb',
      when,
      playbackTick: 0,
      sequenceIndex: 0,
      masterBarIndex: 0,
      passIndex: 0,
    });
    sink.hit?.(hit(0.3));
    sink.hit?.(hit(0.9));
    sink.cancelFrom?.(0.6);
    const data = await render(context);
    expect(rms(data, 0.3, 0.4)).toBeGreaterThan(0.001);
    expect(rms(data, 0.9, 1.0)).toBe(0);
  });
});

describe('SamplerSink.cancelFrom and a legato slide', () => {
  const FIRST = note(6, 0, { slide: ['legato'] });
  const SECOND = note(6, 5);
  const target = { note: SECOND, beat: plain, when: 0.4 };

  function pair(sink: ReturnType<typeof createSamplerSink>): void {
    sink.noteOn(event(FIRST, 0.1, { duration: 0.3, next: target }));
    sink.noteOn(event(SECOND, 0.4, { duration: 0.5 }));
  }

  it('ends the slide at its carry point when the note it slid into is cancelled', async () => {
    const { context, sink } = setup(1.5);
    pair(sink);
    sink.cancelFrom?.(0.3);
    const data = await render(context);
    // The first note sounds to the carry point, and nothing takes its voice on in the second's pitch.
    expect(level(data, FIRST, 0.15, 0.38)).toBeGreaterThan(0.1);
    expect(level(data, SECOND, 0.45, 0.9)).toBeLessThan(0.005);
    expect(level(data, FIRST, 0.5, 0.9)).toBeLessThan(0.005);
  });

  it('sounds the second note once when it is sent again: one pitch, not a doubled strike', async () => {
    const reference = setup(1.5);
    pair(reference.sink);
    const refData = await render(reference.context);

    const { context, sink, sampler } = setup(1.5);
    pair(sink);
    sink.cancelFrom?.(0.3);
    sink.noteOn(event(SECOND, 0.4, { duration: 0.5 }));
    const data = await render(context);
    const ratio = level(data, SECOND, 0.5, 0.85) / level(refData, SECOND, 0.5, 0.85);
    expect(ratio).toBeGreaterThan(0.9);
    expect(ratio).toBeLessThan(1.1);
    expect(level(data, FIRST, 0.5, 0.85)).toBeLessThan(0.005);
    expect(sampler.voiceCount).toBeLessThanOrEqual(2);
  });

  it('releases a voice held for a target that has not been sent, at its carry point', async () => {
    const { context, sampler, sink } = setup(1.5);
    const handles: VoiceHandle[] = [];
    const noteOn = sampler.noteOn.bind(sampler);
    sampler.noteOn = (id, request) => {
      const handle = noteOn(id, request);
      if (handle) handles.push(handle);
      return handle;
    };
    sink.noteOn(event(FIRST, 0.1, { duration: 0.3, next: target }));
    const [held] = handles;
    if (!held) throw new Error('the slide has a voice');
    const release = vi.spyOn(held, 'release');
    expect(release).not.toHaveBeenCalled();
    sink.cancelFrom?.(0.3);
    // Its own gain plan fades the note out at the carry point; the release is the voice's end.
    expect(release).toHaveBeenCalledExactlyOnceWith(0.4);
    const data = await render(context);
    expect(level(data, FIRST, 0.15, 0.38)).toBeGreaterThan(0.1);
    expect(level(data, FIRST, 0.5, 0.9)).toBeLessThan(0.005);
  });

  it("holds the carried voice's level, pitch and filter just before the carry point", () => {
    const { sink } = setup(1.5);
    pair(sink);
    const hold = vi.spyOn(AudioParam.prototype, 'cancelAndHoldAtTime');
    try {
      sink.cancelFrom?.(0.3);
      // Level gain, detune, and the filter's frequency, Q and gain: five params, a hair before
      // 0.4, so the events at 0.4 itself (the second note's) go with the rest.
      const held = hold.mock.calls
        .map(([time]) => time)
        .filter((time) => time < 0.4 && time > 0.4 - 1e-4);
      expect(held).toHaveLength(5);
    } finally {
      hold.mockRestore();
    }
  });

  it('withdraws the release sample the cancelled second note had queued at its old end', async () => {
    const instrument = {
      regions: new RegionMap([
        region({ sample: 'a' }),
        region({ sample: 'tail', trigger: 'release' }),
      ]),
      source: new SynthSampleSource(SAMPLE_RATE, {
        a: { kind: 'sine', frequency: 440, duration: 6 },
        tail: { kind: 'sine', frequency: 1100, duration: 0.2 },
      }),
    };
    // A legato slide on string 1 from A4 into another A4 (the sample is rooted at 69, so the
    // tail sounds at its own 1100 Hz); the carried voice's tail is what is measured.
    const first = note(1, 5, { slide: ['legato'] });
    const second = note(1, 5);
    const next = { note: second, beat: plain, when: 0.4 };
    const { context, sink } = setup(2, instrument);
    sink.noteOn(event(first, 0.1, { duration: 0.3, next }));
    sink.noteOn(event(second, 0.4, { duration: 0.5 }));
    sink.cancelFrom?.(0.3);
    const data = await render(context);
    // The cancelled note would have ended, and queued the tail, at 0.9.
    expect(toneLevel(data, 1100, 0.92, 1.08)).toBeLessThan(0.001);
  });

  it('keeps the carry when the cut is after the second note is due', async () => {
    const reference = setup(1.5);
    pair(reference.sink);
    const refData = await render(reference.context);
    const { context, sink } = setup(1.5);
    pair(sink);
    sink.cancelFrom?.(0.6);
    const data = await render(context);
    const ratio = level(data, SECOND, 0.5, 0.85) / level(refData, SECOND, 0.5, 0.85);
    expect(ratio).toBeGreaterThan(0.95);
    expect(ratio).toBeLessThan(1.05);
  });
});

describe('Sampler.cancelFrom', () => {
  it('drops cancelled voices from its sets at once, and 40 cuts in a row do not grow them', () => {
    const { sampler, sink } = setup(3);
    // A note sounding through every cut.
    sink.noteOn(event(N1, 0.05, { duration: 2.5 }));
    const kept = sampler.voiceCount;
    expect(kept).toBe(1);
    for (let cut = 0; cut < 40; cut += 1) {
      for (const [index, played] of [N2, N3, N4, note(5, 0), note(6, 0)].entries()) {
        sink.noteOn(event(played, 1 + index * 0.1, { duration: 0.4 }));
      }
      expect(sampler.voiceCount).toBe(kept + 5);
      sink.cancelFrom?.(0.5);
      // Synchronously, before any of the voices' `ended` events could remove them.
      expect(sampler.voiceCount).toBe(kept);
      expect(sampler.pool.size).toBe(kept);
    }
  });

  it('drops an instrument change due at or after the cut and keeps an earlier one', async () => {
    const octave = (frequency: number) => ({
      regions: new RegionMap([region({ sample: 'a440' })]),
      source: new SynthSampleSource(SAMPLE_RATE, {
        a440: { kind: 'sine', frequency, duration: 4 },
      }),
    });
    const { context, sampler } = setup(2);
    sampler.setInstrument(track.id, octave(880), 0.3);
    sampler.setInstrument(track.id, octave(1320), 0.8);
    sampler.cancelFrom(0.6);
    // Struck at A4 (key 69) the instrument in effect plays its own pitch: 880 from 0.3, not 1320.
    sampler.noteOn(track.id, { key: 69, velocity: 80, when: 1 })?.release(1.5);
    const data = await render(context);
    expect(toneLevel(data, 880, 1.1, 1.4)).toBeGreaterThan(0.1);
    expect(toneLevel(data, 1320, 1.1, 1.4)).toBeLessThan(0.005);
  });
});

describe('a cut before the context time is taken as now', () => {
  it('leaves a note sounding at now whole and cancels one still to come', async () => {
    const { context, sink } = setup(2);
    sink.noteOn(event(N1, 0.1, { duration: 1.2 }));
    sink.noteOn(event(N3, 0.8, { duration: 0.4 }));
    void context.suspend(0.3).then(() => {
      // 0.1 is before the context's 0.3: without the clamp the sounding N1 would be cancelled.
      sink.cancelFrom?.(0.1);
      return context.resume();
    });
    const data = await render(context);
    expect(level(data, N1, 0.5, 1.0)).toBeGreaterThan(0.1);
    expect(level(data, N3, 0.85, 1.15)).toBeLessThan(0.005);
  });
  it("the sink's clamp protects the carry undo: a slide target sounding at now is not cut", async () => {
    const FIRST = note(6, 0, { slide: ['legato'] });
    const SECOND = note(6, 5);
    const { context, sink } = setup(1.5);
    sink.noteOn(
      event(FIRST, 0.1, { duration: 0.3, next: { note: SECOND, beat: plainBeat, when: 0.4 } }),
    );
    sink.noteOn(event(SECOND, 0.4, { duration: 0.5 }));
    void context.suspend(0.45).then(() => {
      // The second note is sounding on the carried voice: its due 0.4 is after 0.3, but not after now.
      sink.cancelFrom?.(0.3);
      return context.resume();
    });
    const data = await render(context);
    expect(level(data, SECOND, 0.5, 0.85)).toBeGreaterThan(0.1);
  });

  it("the sampler's clamp protects its voices when called directly with a time before now", async () => {
    const { context, sampler } = setup(1.5);
    sampler.noteOn(track.id, { key: 69, velocity: 80, when: 0.1 })?.release(1.0);
    void context.suspend(0.3).then(() => {
      sampler.cancelFrom(0.1);
      return context.resume();
    });
    const data = await render(context);
    expect(level(data, N1, 0.5, 0.9)).toBeGreaterThan(0.1);
  });
});
