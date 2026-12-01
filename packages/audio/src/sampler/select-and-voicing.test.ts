import { PPQ } from '@reprise/model';
import type { Beat, Note, Track } from '@reprise/model';
import { note, score } from '@reprise/model/testing';
import { describe, expect, it } from 'vitest';

import type { Voicing } from '../articulations/sets';
import type { NoteEvent } from '../sink';
import { RegionMap } from './region-map';
import type { Region } from './region-map';
import { SynthSampleSource } from './sample-source';
import { Sampler } from './sampler';
import type { Instrument } from './sampler';
import { createSamplerSink } from './sampler-sink';
import type { SamplerSinkOptions } from './sampler-sink';
import { SAMPLE_RATE, offline, region, toneLevel } from './test/offline';

const song = score()
  .track('guitar')
  .bar()
  .beat('4', [note(1, 5)])
  .beat('4', [note(1, 5, { hammerPull: true })])
  .build();
const [guitar] = song.tracks;
const [plain, hammered] = guitar?.bars[0]?.voices[0].beats ?? [];
if (!guitar || !plain || !hammered) throw new Error('the song has two beats');
const track: Track = guitar;

function event(beat: Beat, noteOf: Note, when: number, sequenceIndex = 0): NoteEvent {
  return {
    track,
    trackIndex: 0,
    voiceIndex: 0,
    beat,
    beatIndex: 0,
    note: noteOf,
    when,
    due: when,
    duration: 0.3,
    playbackTick: 0,
    durationTicks: PPQ / 4,
    sequenceIndex,
    masterBarIndex: 0,
    passIndex: 0,
    barEnd: when + 0.3,
    nextOnString: undefined,
    continuations: [],
  };
}

const sine = (frequency: number) => ({ kind: 'sine', frequency, duration: 3 }) as const;

function run(
  regions: Region[],
  options: SamplerSinkOptions,
  play: (sink: ReturnType<typeof createSamplerSink>) => void,
) {
  const context = offline(1.6);
  const sampler = new Sampler(context);
  sampler.master.input.disconnect();
  sampler.master.input.connect(context.destination);
  const instrument: Instrument = {
    regions: new RegionMap(regions),
    source: new SynthSampleSource(SAMPLE_RATE, { a: sine(440), b: sine(660), c: sine(770) }),
  };
  sampler.addTrack(track, instrument);
  play(createSamplerSink(sampler, options));
  return context.startRendering().then((buffer) => buffer.getChannelData(0));
}

const rootKey = 69;
const at69 = { keyLo: 69, keyHi: 69, rootKey };

describe('the sampler sink fills select', () => {
  const robin = [
    region({ ...at69, sample: 'a', sequence: { length: 2, position: 1 } }),
    region({ ...at69, sample: 'b', sequence: { length: 2, position: 2 } }),
  ];
  const fret = note(1, 5);
  // string 1 of the default tuning is E4 (64) and fret 5 makes 69, the one key the regions cover.

  it('rotates a round robin per key and starts over after allNotesOff', async () => {
    const data = await run(robin, {}, (sink) => {
      sink.noteOn(event(plain, fret, 0));
      sink.noteOn(event(plain, fret, 0.4));
      sink.noteOn(event(plain, fret, 0.8));
      sink.allNotesOff(1.1);
      sink.noteOn(event(plain, fret, 1.2));
    });
    expect(toneLevel(data, 440, 0.05, 0.3)).toBeGreaterThan(0.05);
    expect(toneLevel(data, 660, 0.45, 0.7)).toBeGreaterThan(0.05);
    expect(toneLevel(data, 440, 0.85, 1.1)).toBeGreaterThan(0.05);
    expect(toneLevel(data, 440, 1.25, 1.5)).toBeGreaterThan(0.05);
  });

  it('draws the same random take for the same note and pass, wherever the run starts', async () => {
    const chance = [
      region({ ...at69, sample: 'a', random: { lo: 0, hi: 0.5 } }),
      region({ ...at69, sample: 'b', random: { lo: 0.5, hi: 1 } }),
    ];
    const taken = async (): Promise<[number, number]> => {
      const data = await run(chance, {}, (sink) => {
        sink.noteOn(event(plain, fret, 0));
      });
      return [toneLevel(data, 440, 0.05, 0.3), toneLevel(data, 660, 0.05, 0.3)];
    };
    const [first, second] = [await taken(), await taken()];
    expect(first).toEqual(second);
    expect(first[0] + first[1]).toBeGreaterThan(0.05);
    expect(Math.min(...first)).toBeLessThan(0.001);
  });

  it('starts the legato regions on a hammer-on when the voicing has a legato trigger', async () => {
    const regions = [
      region({ ...at69, sample: 'a', trigger: 'first' }),
      region({ ...at69, sample: 'c', trigger: 'legato' }),
    ];
    const hammer = hammered.notes[0] ?? fret;
    const play = (sink: ReturnType<typeof createSamplerSink>) => {
      // The string passes straight to the hammer-on, as the scheduler's `nextOnString` says.
      sink.noteOn({
        ...event(plain, fret, 0),
        duration: 0.5,
        nextOnString: { beat: hammered, note: hammer, when: 0.5 },
      });
      sink.noteOn(event(hammered, hammer, 0.5));
    };
    const voicing: Voicing = { sets: {}, legatoTrigger: true };
    const withVoicing = await run(regions, { voicingFor: () => voicing }, play);
    expect(toneLevel(withVoicing, 440, 0.05, 0.3)).toBeGreaterThan(0.05);
    expect(toneLevel(withVoicing, 770, 0.55, 0.8)).toBeGreaterThan(0.05);
    expect(toneLevel(withVoicing, 440, 0.55, 0.8)).toBeLessThan(0.001);

    // Without a resolver nothing changes: the hammer-on is struck like any note.
    const without = await run(regions, {}, play);
    expect(toneLevel(without, 440, 0.55, 0.8)).toBeGreaterThan(0.05);
    expect(toneLevel(without, 770, 0.55, 0.8)).toBeLessThan(0.001);
  });
});

describe('a hammer-on sent again after a cancel is still a hammer-on', () => {
  const regions = [
    region({ ...at69, sample: 'a', trigger: 'first' }),
    region({ ...at69, sample: 'c', trigger: 'legato' }),
  ];
  const fret = note(1, 5);
  const hammer = hammered.notes[0] ?? fret;
  const voicing: Voicing = { sets: {}, legatoTrigger: true };
  const origin = (sink: ReturnType<typeof createSamplerSink>) => {
    sink.noteOn({
      ...event(plain, fret, 0),
      duration: 0.5,
      nextOnString: { beat: hammered, note: hammer, when: 0.5 },
    });
  };
  const expectLegato = (data: Float32Array) => {
    expect(toneLevel(data, 770, 0.55, 0.8)).toBeGreaterThan(0.05);
    expect(toneLevel(data, 440, 0.55, 0.8)).toBeLessThan(0.001);
  };

  it('keeps the handover a cancelled hammer-on took, for the same note sent again', async () => {
    const data = await run(regions, { voicingFor: () => voicing }, (sink) => {
      origin(sink);
      sink.noteOn(event(hammered, hammer, 0.5));
      sink.cancelFrom?.(0.3);
      sink.noteOn(event(hammered, hammer, 0.5));
    });
    expectLegato(data);
  });

  it('keeps the handover a kept note left for a hammer-on not yet sent', async () => {
    const data = await run(regions, { voicingFor: () => voicing }, (sink) => {
      origin(sink);
      sink.cancelFrom?.(0.3);
      sink.noteOn(event(hammered, hammer, 0.5));
    });
    expectLegato(data);
  });

  it('drops the handover a cancelled note left, so a later note on the string is struck', async () => {
    const data = await run(regions, { voicingFor: () => voicing }, (sink) => {
      // The origin is due at 0.6, after the cut: cancelled, with the handover it set.
      sink.noteOn({
        ...event(plain, fret, 0.6),
        duration: 0.5,
        nextOnString: { beat: hammered, note: hammer, when: 1.1 },
      });
      sink.cancelFrom?.(0.3);
      sink.noteOn(event(hammered, hammer, 1.1));
    });
    expect(toneLevel(data, 440, 1.15, 1.4)).toBeGreaterThan(0.05);
    expect(toneLevel(data, 770, 1.15, 1.4)).toBeLessThan(0.001);
  });
});

describe('the legato trigger follows the layer that plays', () => {
  const hammer = hammered.notes[0] ?? note(1, 5);
  const regions = [
    region({ ...at69, sample: 'a', trigger: 'first' }),
    // A hammer-on in this keyswitch layer has a legato region; one in the default layer has none.
    region({ ...at69, sample: 'c', trigger: 'legato', layer: 'sw:27' }),
  ];
  const voicing: Voicing = { sets: {}, legatoTrigger: true };

  it('plays the attack on a hammer-on in a layer without legato regions', async () => {
    const data = await run(regions, { voicingFor: () => voicing }, (sink) => {
      sink.noteOn(event(plain, note(1, 5), 0));
      sink.noteOn(event(hammered, hammer, 0.5));
    });
    expect(toneLevel(data, 440, 0.55, 0.8)).toBeGreaterThan(0.05);
  });

  it('asks the map about the layer, with the default layer as the fallback', () => {
    const map = new RegionMap(regions);
    expect(map.hasLegatoRegions).toBe(true);
    expect(map.hasLegatoRegionsIn()).toBe(false);
    expect(map.hasLegatoRegionsIn('sw:27')).toBe(true);
    expect(map.hasLegatoRegionsIn('sw:99')).toBe(false);
  });
});

describe('a legato slide carries its voice into a palm-muted note', () => {
  const sustain = region({ ...at69, sample: 'a' });
  const mute = region({ ...at69, sample: 'b', layer: 'sw:25' });
  const origin = note(1, 5, { slide: ['legato'] });
  const target = (palmMute: boolean) => note(1, 5, { palmMute });

  /** The 440 Hz level over the target's second 100 ms: the origin's voice, if it carries. */
  const carried = async (options: SamplerSinkOptions, palmMute: boolean): Promise<number> => {
    const data = await run([sustain, mute], options, (sink) => {
      sink.noteOn({
        ...event(plain, origin, 0),
        duration: 0.4,
        nextOnString: { beat: plain, note: target(palmMute), when: 0.4 },
      });
      sink.noteOn({ ...event(plain, target(palmMute), 0.4), duration: 0.5 });
    });
    return toneLevel(data, 440, 0.65, 0.75);
  };

  const withMuteLayer: SamplerSinkOptions = {
    voicingFor: () => ({ sets: { palmMute: { layer: 'sw:25' } } }),
  };

  it('keeps the synthesized palm mute, since the voice keeps the sustain sample', async () => {
    const open = await carried(withMuteLayer, false);
    const muted = await carried(withMuteLayer, true);
    const synthesized = await carried({}, true);
    expect(open).toBeGreaterThan(0.05);
    // 18 dB down by 250 ms, as on a pack without the layer.
    expect(muted).toBeLessThan(open * 0.4);
    expect(muted).toBeCloseTo(synthesized, 2);
  });

  it("keeps the first note's set across a second carry, so a palm-muted third note is not decayed twice", async () => {
    const slid = note(1, 5, { slide: ['legato'] });
    const mutedSlid = note(1, 5, { slide: ['legato'], palmMute: true });
    const data = await run([sustain, mute], withMuteLayer, (sink) => {
      // Palm mute (layer, 660 Hz) slides into an open note, which slides into a palm mute again.
      sink.noteOn({
        ...event(plain, mutedSlid, 0),
        duration: 0.4,
        nextOnString: { beat: plain, note: slid, when: 0.4 },
      });
      sink.noteOn({
        ...event(plain, slid, 0.4),
        duration: 0.4,
        nextOnString: { beat: plain, note: target(true), when: 0.8 },
      });
      sink.noteOn({ ...event(plain, target(true), 0.8), duration: 0.6 });
    });
    const first = toneLevel(data, 660, 0.15, 0.25);
    const third = toneLevel(data, 660, 1.05, 1.15);
    expect(first).toBeGreaterThan(0.05);
    // The layer's sample is already muted: no 18 dB decay is added on the third note.
    expect(third).toBeGreaterThan(first * 0.6);
  });
});
