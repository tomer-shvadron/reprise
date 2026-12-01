import { PPQ } from '@reprise/model';
import { note, score } from '@reprise/model/testing';
import { describe, expect, it } from 'vitest';

import { ClickSynth } from './click-synth';
import { offline, rms } from './sampler/test/offline';
import type { NoteEvent } from './sink';
import { ToneSink } from './tone-sink';

describe('ClickSynth.cancelClicksFrom', () => {
  const clicks = (...whens: number[]) => {
    const context = offline(1);
    const synth = new ClickSynth(context);
    for (const when of whens) synth.click(when, false);
    return { context, synth };
  };
  const render = async (context: OfflineAudioContext) =>
    (await context.startRendering()).getChannelData(0);

  it('cancels clicks that start at or after the cut, one exactly at it included, and never cuts a sounding one', async () => {
    const { context, synth } = clicks(0.1, 0.3, 0.5, 0.7);
    // Inside the 30 ms burst that starts at 0.3.
    synth.cancelClicksFrom(0.31);
    const data = await render(context);
    expect(rms(data, 0.1, 0.13)).toBeGreaterThan(0.01);
    expect(rms(data, 0.3, 0.33)).toBeGreaterThan(0.01);
    expect(rms(data, 0.5, 0.53)).toBe(0);
    expect(rms(data, 0.7, 0.73)).toBe(0);

    const exact = clicks(0.1, 0.3, 0.5);
    exact.synth.cancelClicksFrom(0.5);
    const second = await render(exact.context);
    expect(rms(second, 0.3, 0.33)).toBeGreaterThan(0.01);
    expect(rms(second, 0.5, 0.53)).toBe(0);
  });

  it('forgets the clicks at once, and a click sent again sounds once at its own level', async () => {
    const reference = clicks(0.1, 0.5);
    const refData = await render(reference.context);
    const { context, synth } = clicks(0.1, 0.5);
    synth.cancelClicksFrom(0.3);
    synth.click(0.5, false);
    const data = await render(context);
    const ratio = rms(data, 0.5, 0.53) / rms(refData, 0.5, 0.53);
    expect(ratio).toBeGreaterThan(0.99);
    expect(ratio).toBeLessThan(1.01);
  });
});

describe('ToneSink.cancelFrom', () => {
  const song = score()
    .tempo(120)
    .track('guitar')
    .bar()
    .beat('4', [note(1, 5)])
    .build();
  const [guitar] = song.tracks;
  const beat = guitar?.bars[0]?.voices[0].beats[0];
  if (!guitar || !beat) throw new Error('a guitar track with a beat');

  const event = (when: number, due: number): NoteEvent => ({
    track: guitar,
    trackIndex: 0,
    voiceIndex: 0,
    beat,
    beatIndex: 0,
    note: note(1, 5),
    when,
    due,
    duration: 0.3,
    playbackTick: 0,
    durationTicks: PPQ,
    sequenceIndex: 0,
    masterBarIndex: 0,
    passIndex: 0,
    barEnd: when + 0.3,
    nextOnString: undefined,
    continuations: [],
  });

  it('cancels a note by its due time, not its onset, and leaves the one sounding', async () => {
    const context = offline(1.5);
    const sink = new ToneSink(context);
    sink.noteOn(event(0.1, 0.1));
    // Due at 0.55, before the cut, but sounding from 0.7: kept. The next is due at 1.0: gone.
    sink.noteOn(event(0.7, 0.55));
    sink.noteOn(event(1.1, 1.0));
    sink.cancelFrom(0.6);
    const data = (await context.startRendering()).getChannelData(0);
    expect(rms(data, 0.15, 0.35)).toBeGreaterThan(0.01);
    expect(rms(data, 0.75, 0.95)).toBeGreaterThan(0.01);
    expect(rms(data, 1.15, 1.35)).toBe(0);
  });
});

describe('a cut before the context time is taken as now', () => {
  /** Runs `step` with the context suspended at 0.3 s, as a re-plan's call would be. */
  async function atNow(
    context: OfflineAudioContext,
    step: (now: number) => void,
  ): Promise<Float32Array> {
    void context.suspend(0.3).then(() => {
      step(context.currentTime);
      return context.resume();
    });
    return (await context.startRendering()).getChannelData(0);
  }

  it('ClickSynth never cuts a click already sounding, and cancels one still to come', async () => {
    const context = offline(1);
    const synth = new ClickSynth(context);
    // 0.29 is inside its 30 ms burst when the context is at 0.3.
    for (const when of [0.29, 0.5]) synth.click(when, false);
    const data = await atNow(context, (now) => {
      expect(now).toBeGreaterThan(0.29);
      synth.cancelClicksFrom(0.1);
    });
    expect(rms(data, 0.305, 0.318)).toBeGreaterThan(0.003);
    expect(rms(data, 0.5, 0.53)).toBe(0);
  });

  it('ToneSink keeps a note sounding, and cancels one still to come', async () => {
    const context = offline(1);
    const sink = new ToneSink(context);
    const built = score()
      .tempo(120)
      .track('guitar')
      .bar()
      .beat('4', [note(1, 5)])
      .build();
    const guitar = built.tracks[0];
    if (!guitar) throw new Error('a guitar track');
    const beat = guitar.bars[0]?.voices[0].beats[0];
    if (!beat) throw new Error('a beat');
    const event = (when: number): NoteEvent => ({
      track: guitar,
      trackIndex: 0,
      voiceIndex: 0,
      beat,
      beatIndex: 0,
      note: note(1, 5),
      when,
      due: when,
      duration: 0.3,
      playbackTick: 0,
      durationTicks: PPQ,
      sequenceIndex: 0,
      masterBarIndex: 0,
      passIndex: 0,
      barEnd: when + 0.3,
      nextOnString: undefined,
      continuations: [],
    });
    sink.noteOn(event(0.2));
    sink.noteOn(event(0.7));
    const data = await atNow(context, () => {
      sink.cancelFrom(0.1);
    });
    expect(rms(data, 0.35, 0.45)).toBeGreaterThan(0.01);
    expect(rms(data, 0.75, 0.95)).toBe(0);
  });
});
