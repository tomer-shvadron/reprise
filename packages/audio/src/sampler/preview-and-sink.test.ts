import { PPQ, midiNote } from '@reprise/model';
import type { Beat, Note, Track } from '@reprise/model';
import { note, score } from '@reprise/model/testing';
import { describe, expect, it, vi } from 'vitest';

import type { NoteEvent } from '../sink';
import { midiToFrequency } from './sample-source';
import { Sampler } from './sampler';
import { createSamplerSink } from './sampler-sink';
import { cents, offline, sineInstrument, toneLevel, zeroCrossingFrequency } from './test/offline';

const song = score()
  .track('guitar')
  .bar()
  .beat('4', [note(1, 5)])
  .beat('4', [note(1, 7, { letRing: true })])
  .beat('2', [note(1, 8)])
  .track('bass')
  .bar()
  .beat('1', [note(1, 0)])
  .build();
const [guitar, bass] = song.tracks;
if (!guitar || !bass) throw new Error('the song has two tracks');
const [first, ringing, last] = guitar.bars[0]?.voices[0].beats ?? [];
const firstNote = first?.notes[0];
const ringingNote = ringing?.notes[0];
const lastNote = last?.notes[0];
if (!first || !ringing || !last || !firstNote || !ringingNote || !lastNote) {
  throw new Error('the guitar bar has three notes');
}
const guitarTrack: Track = guitar;

/** A scheduler event for the guitar's first voice; `barEnd` defaults to the note's own end. */
function event(spec: {
  note: Note;
  beat: Beat;
  when: number;
  duration: number;
  barEnd?: number;
  durationTicks?: number;
  continuations?: NoteEvent['continuations'];
}): NoteEvent {
  return {
    track: guitarTrack,
    trackIndex: 0,
    voiceIndex: 0,
    beat: spec.beat,
    beatIndex: 0,
    note: spec.note,
    when: spec.when,
    due: spec.when,
    duration: spec.duration,
    playbackTick: 0,
    durationTicks: spec.durationTicks ?? 0,
    sequenceIndex: 0,
    masterBarIndex: 0,
    passIndex: 0,
    barEnd: spec.barEnd ?? spec.when + spec.duration,
    nextOnString: undefined,
    continuations: spec.continuations ?? [],
  };
}

describe('previewNote', () => {
  it('plays the note at its pitch through its own strip', async () => {
    const context = offline(1);
    const sampler = new Sampler(context);
    sampler.addTrack(guitar, sineInstrument());
    sampler.addTrack(bass, sineInstrument());

    const voice = sampler.previewNote(guitar.id, firstNote);
    const data = (await context.startRendering()).getChannelData(0);

    const expected = midiToFrequency(midiNote(guitar, firstNote));
    expect(Math.abs(cents(zeroCrossingFrequency(data, 0.1, 0.5), expected))).toBeLessThan(1);
    expect(voice?.endTime).toBeLessThan(1);
    expect(toneLevel(data, expected, 0.8, 1)).toBeLessThan(0.001);
  });

  it('sounds on a muted track and beside a soloed one, and the gate still holds for playback', async () => {
    const context = offline(1);
    const sampler = new Sampler(context);
    sampler.addTrack({ ...guitar, channel: { ...guitar.channel, solo: true } }, sineInstrument());
    sampler.addTrack({ ...bass, channel: { ...bass.channel, mute: true } }, sineInstrument());
    const previewed = midiToFrequency(midiNote(bass, note(1, 0)));
    const played = midiToFrequency(midiNote(bass, note(2, 0)));

    sampler.previewNote(bass.id, note(1, 0));
    sampler.noteOn(bass.id, { key: midiNote(bass, note(2, 0)), velocity: 96, when: 0 });
    const data = (await context.startRendering()).getChannelData(0);

    expect(toneLevel(data, previewed, 0.1, 0.5)).toBeGreaterThan(0.1);
    expect(toneLevel(data, played, 0.1, 0.5)).toBeLessThan(0.001);
  });
});

describe('previewNote options', () => {
  const capoed: Track = { ...guitarTrack, capo: 2 };

  it('resolves a fret through the track tuning and capo', async () => {
    const context = offline(1);
    const sampler = new Sampler(context);
    sampler.addTrack(capoed, sineInstrument());

    sampler.previewNote(capoed.id, { string: 2, fret: 5 });
    const data = (await context.startRendering()).getChannelData(0);

    const expected = midiToFrequency(midiNote(capoed, { string: 2, fret: 5 }));
    expect(midiNote(capoed, { string: 2, fret: 5 })).toBe(
      midiNote(guitarTrack, { string: 2, fret: 7 }),
    );
    expect(Math.abs(cents(zeroCrossingFrequency(data, 0.1, 0.5), expected))).toBeLessThan(1);
  });

  it('sounds a bare pitch, and the velocity and length it is given', async () => {
    const context = offline(1);
    const sampler = new Sampler(context);
    sampler.addTrack(guitarTrack, sineInstrument());

    const voice = sampler.previewNote(
      guitarTrack.id,
      { pitch: 72 },
      { velocity: 127, seconds: 0.2 },
    );
    const data = (await context.startRendering()).getChannelData(0);

    expect(
      Math.abs(cents(zeroCrossingFrequency(data, 0.05, 0.15), midiToFrequency(72))),
    ).toBeLessThan(1);
    expect(voice?.endTime).toBeLessThan(0.5);
    expect(toneLevel(data, midiToFrequency(72), 0.6, 1)).toBeLessThan(0.001);
  });
});

describe('createSamplerSink', () => {
  it('plays scheduler events, letting a let-ring note ring to the next note on its string', async () => {
    const context = offline(1.5);
    const sampler = new Sampler(context);
    sampler.addTrack(guitar, sineInstrument());
    const sink = createSamplerSink(sampler);

    sink.noteOn(event({ note: firstNote, beat: first, when: 0, duration: 0.25, barEnd: 1.25 }));
    sink.noteOn(
      event({ note: ringingNote, beat: ringing, when: 0.25, duration: 0.25, barEnd: 1.25 }),
    );
    sink.noteOn(event({ note: lastNote, beat: last, when: 0.75, duration: 0.5, barEnd: 1.25 }));
    sink.allNotesOff(1.25);
    const data = (await context.startRendering()).getChannelData(0);

    const pitch = (n: typeof firstNote) => midiToFrequency(midiNote(guitar, n));
    expect(toneLevel(data, pitch(firstNote), 0.4, 0.7)).toBeLessThan(0.001);
    expect(toneLevel(data, pitch(ringingNote), 0.5, 0.7)).toBeGreaterThan(0.1);
    expect(toneLevel(data, pitch(ringingNote), 0.85, 1.2)).toBeLessThan(0.001);
    expect(toneLevel(data, pitch(lastNote), 0.85, 1.2)).toBeGreaterThan(0.1);
    expect(toneLevel(data, pitch(lastNote), 1.35, 1.5)).toBeLessThan(0.001);
  });

  it('releases a let-ring note at the bar end the scheduler supplies', async () => {
    const context = offline(1);
    const sampler = new Sampler(context);
    sampler.addTrack(guitar, sineInstrument());
    const sink = createSamplerSink(sampler);

    sink.noteOn(event({ note: ringingNote, beat: ringing, when: 0, duration: 0.2, barEnd: 0.6 }));
    const data = (await context.startRendering()).getChannelData(0);

    const frequency = midiToFrequency(midiNote(guitar, ringingNote));
    expect(toneLevel(data, frequency, 0.3, 0.55)).toBeGreaterThan(0.1);
    expect(toneLevel(data, frequency, 0.7, 1)).toBeLessThan(0.001);
  });

  it('spans a bend over a tie chain up to the first link that bends or vibrates', async () => {
    const bend = {
      kind: 'bend' as const,
      points: [
        { position: 0, value: 0 },
        { position: 60, value: 4 },
      ],
    };
    // A quarter-note origin at 0.1 s tied into a dotted half: a 2 s chain of 4 × PPQ ticks.
    const link = (spec: Parameters<typeof note>[2] = {}): NoteEvent['continuations'][number] => ({
      note: note(1, 5, { tie: true, ...spec }),
      beat: first,
      when: 0.6,
      durationTicks: 3 * PPQ,
    });
    const centsAround = async (
      continuations: NoteEvent['continuations'],
      from: number,
      to: number,
    ) => {
      const context = offline(2.2);
      const sampler = new Sampler(context);
      sampler.addTrack(guitar, sineInstrument());
      const sink = createSamplerSink(sampler);
      const held = { note: note(1, 5, { bend }), beat: first, when: 0.1, duration: 2 };
      sink.noteOn(event({ ...held, durationTicks: 4 * PPQ, continuations }));
      const data = (await context.startRendering()).getChannelData(0);
      return cents(zeroCrossingFrequency(data, from, to), midiToFrequency(69));
    };

    // Half way along the chain, a chain-long bend is half way up its two semitones.
    expect(Math.abs((await centsAround([link()], 1.05, 1.15)) - 100)).toBeLessThan(3);
    // Half way through the origin's beat, a bend spanning only that beat is half way up; spread
    // over the chain it would be an eighth of the way, 25 cents.
    const hold = {
      kind: 'hold' as const,
      points: bend.points.map((point) => ({ ...point, value: 4 })),
    };
    for (const stop of [link({ bend: hold }), link({ vibrato: 'wide' })]) {
      expect(Math.abs((await centsAround([stop], 0.3, 0.4)) - 100)).toBeLessThan(3);
    }
  });

  it('cancels a note scheduled ahead when allNotesOff comes first', async () => {
    const context = offline(1);
    const sampler = new Sampler(context);
    sampler.addTrack(guitar, sineInstrument());
    const sink = createSamplerSink(sampler);

    sink.noteOn(event({ note: firstNote, beat: first, when: 0.5, duration: 0.4 }));
    sink.allNotesOff(0.2);
    const data = (await context.startRendering()).getChannelData(0);

    expect(toneLevel(data, midiToFrequency(midiNote(guitar, firstNote)), 0.5, 1)).toBeLessThan(
      0.001,
    );
  });
});

describe('createSamplerSink preview events', () => {
  it('sounds past a muted track, and neither chokes nor is choked by a song note on its string', async () => {
    const context = offline(1.5);
    const sampler = new Sampler(context);
    sampler.addTrack({ ...guitar, channel: { ...guitar.channel, mute: true } }, sineInstrument());
    const sink = createSamplerSink(sampler);
    const frequency = midiToFrequency(midiNote(guitar, firstNote));

    sink.noteOn({
      ...event({ note: firstNote, beat: first, when: 0.1, duration: 1, barEnd: 2 }),
      preview: true,
    });
    // A song note on the same string, struck while the preview rings: muted, and chokes nothing.
    sink.noteOn(event({ note: firstNote, beat: first, when: 0.4, duration: 0.5, barEnd: 2 }));
    const data = (await context.startRendering()).getChannelData(0);

    expect(toneLevel(data, frequency, 0.5, 0.9)).toBeGreaterThan(0.1);
  });

  it('leaves the round robins and the legato chains of playback alone', () => {
    const context = offline(1);
    const sampler = new Sampler(context);
    sampler.addTrack(guitar, sineInstrument());
    const sink = createSamplerSink(sampler);
    const noteOn = vi.spyOn(sampler, 'noteOn');

    sink.noteOn({
      ...event({ note: firstNote, beat: first, when: 0, duration: 0.2, barEnd: 1 }),
      preview: true,
    });
    sink.noteOn(event({ note: firstNote, beat: first, when: 0.5, duration: 0.2, barEnd: 1 }));

    const [previewed, played] = noteOn.mock.calls.map(([, request]) => request);
    expect(previewed?.preview).toBe(true);
    expect(previewed?.select?.sequence).toBe(0);
    expect(played?.preview).toBeUndefined();
    // The preview did not advance the counter: the song's first strike is still the cycle's first.
    expect(played?.select?.sequence).toBe(0);
  });

  it('sounds a previewed note at least the minimum length, however short it is written', async () => {
    const context = offline(2);
    const sampler = new Sampler(context);
    sampler.addTrack(guitar, sineInstrument());
    const sink = createSamplerSink(sampler);
    const frequency = midiToFrequency(midiNote(guitar, firstNote));

    sink.noteOn({
      ...event({ note: firstNote, beat: first, when: 0.1, duration: 0.1, durationTicks: 1 }),
      preview: true,
    });
    const data = (await context.startRendering()).getChannelData(0);

    expect(toneLevel(data, frequency, 0.3, 0.6)).toBeGreaterThan(0.1);
    expect(toneLevel(data, frequency, 1, 1.5)).toBeLessThan(0.001);
  });

  it('lets a previewed let-ring note ring past its beat, up to a cap', async () => {
    const context = offline(3.5);
    const sampler = new Sampler(context);
    sampler.addTrack(guitar, sineInstrument());
    const sink = createSamplerSink(sampler);
    const frequency = midiToFrequency(midiNote(guitar, ringingNote));

    sink.noteOn({
      ...event({ note: ringingNote, beat: ringing, when: 0.1, duration: 0.2, barEnd: 30 }),
      preview: true,
    });
    const data = (await context.startRendering()).getChannelData(0);

    expect(toneLevel(data, frequency, 1.2, 1.8)).toBeGreaterThan(0.1);
    expect(toneLevel(data, frequency, 2.6, 3.4)).toBeLessThan(0.001);
  });

  it('gives a previewed beat a wah of its own: heard in the preview, the song pedal untouched', async () => {
    const levelOf = async (closed: boolean): Promise<number> => {
      const context = offline(2);
      const sampler = new Sampler(context);
      sampler.addTrack(guitar, sineInstrument());
      const sink = createSamplerSink(sampler);
      const high = note(1, 24);
      if (closed) {
        sink.wah?.({
          track: guitarTrack,
          trackIndex: 0,
          state: 'closed',
          when: 0,
          playbackTick: 0,
          sequenceIndex: 0,
          masterBarIndex: 0,
          passIndex: 0,
          restore: false,
          preview: true,
        });
      }
      sink.noteOn({
        ...event({ note: high, beat: first, when: 0.1, duration: 1.5 }),
        preview: true,
      });
      const data = (await context.startRendering()).getChannelData(0);
      expect(sampler.strip(guitar.id)?.wah).toBeUndefined();
      return toneLevel(data, midiToFrequency(midiNote(guitar, high)), 0.6, 1.2);
    };

    const plain = await levelOf(false);
    const wah = await levelOf(true);
    // A closed pedal is a band-pass around 400 Hz: the high note is far off its centre.
    expect(plain).toBeGreaterThan(0.1);
    expect(wah).toBeLessThan(plain * 0.6);
  });

  it('starts a previewed note clean after a wah preview: its pedal is off, not left closed', async () => {
    const context = offline(2.5);
    const sampler = new Sampler(context);
    sampler.addTrack(guitar, sineInstrument());
    const sink = createSamplerSink(sampler);
    sink.wah?.({
      track: guitarTrack,
      trackIndex: 0,
      state: 'closed',
      when: 0,
      playbackTick: 0,
      sequenceIndex: 0,
      masterBarIndex: 0,
      passIndex: 0,
      restore: false,
      preview: true,
    });
    const high = note(1, 24);
    // At 0.5 s, within the beat's wah, a plain note is previewed.
    context.suspend(0.5).then(
      () => {
        sampler.previewNote(guitar.id, high);
        return context.resume();
      },
      () => undefined,
    );
    const data = (await context.startRendering()).getChannelData(0);
    expect(toneLevel(data, midiToFrequency(midiNote(guitar, high)), 0.8, 1.0)).toBeGreaterThan(0.1);
  });
});
