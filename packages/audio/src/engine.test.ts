import {
  addTrack,
  applyCommand,
  createTrack,
  PPQ,
  setNote,
  setTrackProperties,
} from '@reprise/model';
import type { Score } from '@reprise/model';
import { beatOf, note, score } from '@reprise/model/testing';
import type { BeatSpec } from '@reprise/model/testing';
import { describe, expect, it, vi } from 'vitest';

import { createAudioEngine, debugAudioEngine } from './engine';
import type {
  AudioEngine,
  AudioEngineOptions,
  InstrumentLoads,
  LoadOptions,
  PlaybackState,
  PositionEvent,
} from './engine';
import { drive, manualTicker } from './offline-driver';
import { SCHEDULER_LOOKAHEAD } from './ticker';
import { channelVolumeToGain } from './sampler/sampler';
import { GM_BUDGET_BYTES } from './samples/managed-sample-source';
import { Sf2Soundfont } from './sf2/soundfont';
import { loadGeneralUser } from './test/harness';
import { syntheticSfzPack } from './testing/synthetic-pack';
import { rms as signalRms, signalOf } from './test/signal';

const SAMPLE_RATE = 44_100;
const START = 0.1;
const GM: LoadOptions = { tier: 'gm', packs: [] };
const SYNTHETIC = new URL('../test-fixtures/synthetic.sf2', import.meta.url);

let syntheticFont: Promise<Sf2Soundfont> | undefined;
function synthetic(): Promise<Sf2Soundfont> {
  syntheticFont ??= fetch(SYNTHETIC)
    .then((response) => response.arrayBuffer())
    .then((bytes) => Sf2Soundfont.parse(new Uint8Array(bytes)));
  return syntheticFont;
}

const generalUser = await loadGeneralUser();

const rms = (buffer: AudioBuffer, from: number, to: number) =>
  signalRms(signalOf(buffer), from, to);

/** Quarters on string 1, fret 3, program 25, at 120 BPM: quarter `k` sounds at `START + k / 2`. */
function quarters(
  bars: number,
  options: { beat?: (bar: number, beat: number) => BeatSpec; volume?: number } = {},
): Score {
  const { channel } = createTrack('fretted');
  let builder = score()
    .tempo(120)
    .track('guitar', {
      program: 25,
      channel: { ...channel, volume: options.volume ?? channel.volume },
    });
  for (let bar = 0; bar < bars; bar++) {
    builder = builder.bar();
    for (let beat = 0; beat < 4; beat++) {
      builder = builder.beat('4', [note(1, 3)], options.beat?.(bar, beat) ?? {});
    }
  }
  return builder.build();
}

const trackOf = (song: Score) => song.tracks[0]?.id ?? '';

async function setup(
  options: {
    seconds?: number;
    lazy?: boolean;
    font?: Sf2Soundfont;
    engine?: Partial<AudioEngineOptions>;
  } = {},
) {
  const context = new OfflineAudioContext({
    numberOfChannels: 2,
    length: Math.round((options.seconds ?? 1) * SAMPLE_RATE),
    sampleRate: SAMPLE_RATE,
  });
  const factory = vi.fn(() => context);
  const scheduler = manualTicker();
  const frames = manualTicker();
  const engine = createAudioEngine({
    context: options.lazy ? factory : context,
    scheduleMemory: (run) => {
      run();
    },
    scheduler: scheduler.ticker,
    frames: frames.ticker,
    startLatency: START,
    ...options.engine,
  });
  engine.setSoundfont(options.font ?? (await synthetic()));
  const states: PlaybackState[] = [];
  const positions: PositionEvent[] = [];
  engine.on('state', (state) => states.push(state));
  engine.on('position', (position) => positions.push(position));
  const render = (actions: { at: number; run: () => void }[] = []) =>
    drive(context, { tickers: [scheduler, frames], actions });
  const live = () => {
    const { sampler, transport, source, bank } = debugAudioEngine(engine);
    if (!sampler || !transport || !source || !bank) throw new Error('the engine is not live');
    return { sampler, transport, source, bank };
  };
  return { context, factory, engine, states, positions, render, live };
}

const tickOf = (positions: readonly PositionEvent[]) => positions.at(-1)?.position.playbackTick;

describe('createAudioEngine', () => {
  it('makes its context lazily, on the first play, and only once', async () => {
    const { engine, factory } = await setup({ lazy: true });
    await expect(engine.load(quarters(1), GM)).resolves.toEqual({
      instruments: ['gm:0:25'],
      fallbacks: [],
    });
    expect(engine.memory().decodedBytes).toBeGreaterThan(0);
    expect(factory).not.toHaveBeenCalled();

    engine.play();
    engine.unlock();
    engine.unlock();
    expect(factory).toHaveBeenCalledOnce();
    engine.dispose();
  });

  it('reports the plan’s instruments as residents, with every memory event matching', async () => {
    const context = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: 44_100 });
    const bare = createAudioEngine({
      context,
      scheduleMemory: (run) => {
        run();
      },
    });
    expect(bare.memory()).toEqual({
      decodedBytes: 0,
      budgetBytes: GM_BUDGET_BYTES,
      residents: [],
      unused: [],
      shortfall: false,
    });
    bare.dispose();

    const { engine } = await setup();
    const reports: ReturnType<AudioEngine['memory']>[] = [];
    engine.on('memory', (report) => reports.push(report));
    const { instruments } = await engine.load(quarters(1), GM);
    await engine.settled();
    const report = engine.memory();
    expect(report.residents).toEqual([...instruments].sort());
    expect(report.decodedBytes).toBeGreaterThan(0);
    expect(report.decodedBytes).toBeLessThanOrEqual(GM_BUDGET_BYTES);
    expect(reports.at(-1)).toEqual(report);

    engine.unload({ evict: true });
    expect(engine.memory()).toEqual({
      decodedBytes: 0,
      budgetBytes: GM_BUDGET_BYTES,
      residents: [],
      unused: [],
      shortfall: false,
    });
    engine.dispose();
  });

  it('applies setTrack during playback, without a state change, and keeps it after a stop', async () => {
    const song = quarters(4, { volume: 100 });
    const id = trackOf(song);
    const { engine, states, render, live } = await setup({ seconds: 3 });
    await engine.load(song, GM);
    engine.play();
    const { sampler } = live();
    let gain = 0;
    let statesAt = 0;

    const buffer = await render([
      {
        at: 1,
        run: () => {
          statesAt = states.length;
          engine.setTrack(id, { volume: 30 });
          gain = sampler.strip(id)?.gain ?? 0;
        },
      },
      {
        at: 2,
        run: () => {
          engine.setTrack(id, { mute: true });
        },
      },
    ]);

    expect(gain).toBeCloseTo(channelVolumeToGain(30), 9);
    expect(states).toHaveLength(statesAt);
    expect(rms(buffer, 1.1, 1.9)).toBeLessThan(0.3 * rms(buffer, 0.2, 0.9));
    expect(rms(buffer, 2.1, 2.9)).toBeLessThan(1e-5);
    engine.stop();
    expect(sampler.strip(id)?.gain).toBeCloseTo(channelVolumeToGain(30), 9);
    expect(sampler.strip(id)?.mute).toBe(true);
    engine.dispose();
  });

  it('previews a note past mute, and checks the song and the track', async () => {
    const unloaded = await setup({ lazy: true });
    expect(() => {
      unloaded.engine.previewNote('x', { string: 1, fret: 3 });
    }).toThrow(/load a score first/);
    const lazySong = quarters(1);
    await unloaded.engine.load(lazySong, GM);
    expect(() => {
      unloaded.engine.previewNote('nope', { string: 1, fret: 3 });
    }).toThrow(RangeError);
    unloaded.engine.previewNote(trackOf(lazySong), { string: 1, fret: 3 });
    expect(unloaded.factory).toHaveBeenCalledOnce();
    unloaded.engine.dispose();

    const song = quarters(1);
    const { engine, render } = await setup({ seconds: 0.8 });
    await engine.load(song, GM);
    engine.setTrack(trackOf(song), { mute: true });
    const buffer = await render([
      {
        at: 0.2,
        run: () => {
          engine.previewNote(trackOf(song), { string: 1, fret: 3 });
        },
      },
    ]);
    expect(rms(buffer, 0.21, 0.6)).toBeGreaterThan(1e-4);
    engine.dispose();
  });

  describe('a mixer change handed out before a cut', () => {
    // Bar 2 opens at 2.1 s with volume 20, handed out within the lookahead before 2.05 s.
    const mixed = (withChange: boolean) =>
      quarters(3, {
        volume: 100,
        beat: (bar, beat) =>
          withChange && bar === 1 && beat === 0 ? { mix: { volume: { value: 20 } } } : {},
      });

    async function previewAfter(cut: 'stop' | 'pause', withChange: boolean): Promise<number> {
      const song = mixed(withChange);
      const { engine, render } = await setup({ seconds: 3 });
      await engine.load(song, GM);
      engine.play();
      const buffer = await render([
        {
          at: 2.05,
          run: () => {
            engine[cut]();
          },
        },
        {
          at: 2.4,
          run: () => {
            engine.previewNote(trackOf(song), { string: 1, fret: 3 });
          },
        },
      ]);
      engine.dispose();
      return rms(buffer, 2.41, 2.9);
    }

    it.each(['stop', 'pause'] as const)('does not land after a %s', async (cut) => {
      const ratio = (await previewAfter(cut, true)) / (await previewAfter(cut, false));
      expect(ratio).toBeGreaterThan(0.8);
      expect(ratio).toBeLessThan(1.25);
    });
  });

  describe('a mixer ramp running at a cut', () => {
    // Bar 2 ramps from volume 100 to 20 between 2.1 s and 3.1 s; every cut lands at 2.5 s.
    const ramped = (withChange: boolean) =>
      quarters(4, {
        volume: 100,
        beat: (bar, beat) =>
          withChange && bar === 1 && beat === 0
            ? { mix: { volume: { value: 20, duration: 2 } } }
            : {},
      });

    /** After a stop a preview sounds at 3.3 s; a seek or a resume from the top plays bar 1. */
    async function levelAfter(cut: 'stop' | 'pause' | 'seek', withChange: boolean) {
      const song = ramped(withChange);
      const { engine, render } = await setup({ seconds: 4 });
      await engine.load(song, GM);
      engine.play();
      const actions = {
        stop: [
          {
            at: 2.5,
            run: () => {
              engine.stop();
            },
          },
          {
            at: 3.3,
            run: () => {
              engine.previewNote(trackOf(song), { string: 1, fret: 3 });
            },
          },
        ],
        pause: [
          {
            at: 2.5,
            run: () => {
              engine.pause();
            },
          },
          {
            at: 2.6,
            run: () => {
              engine.play(0);
            },
          },
        ],
        seek: [
          {
            at: 2.5,
            run: () => {
              engine.seek(0);
            },
          },
        ],
      }[cut];
      const buffer = await render(actions);
      engine.dispose();
      return cut === 'stop' ? rms(buffer, 3.31, 3.8) : rms(buffer, 3.2, 3.9);
    }

    it.each(['stop', 'pause', 'seek'] as const)('does not land after a %s', async (cut) => {
      const ratio = (await levelAfter(cut, true)) / (await levelAfter(cut, false));
      expect(ratio).toBeGreaterThan(0.8);
      expect(ratio).toBeLessThan(1.25);
    });
  });

  describe('a load over the loaded song', () => {
    const edited = (song: Score) =>
      applyCommand(song, setNote({ beatId: beatOf(song, 0, 2, 0).id }, { string: 1, fret: 5 }))
        .score;

    it('keeps playing from the same tick', async () => {
      const song = quarters(4);
      const { engine, states, positions, render } = await setup({ seconds: 1.7 });
      await engine.load(song, GM);
      engine.play();
      let before = 0;
      let after = 0;
      let statesAt = 0;

      const buffer = await render([
        {
          at: 1,
          run: () => {
            before = tickOf(positions) ?? 0;
            statesAt = states.length;
            void engine.load(edited(song), GM);
          },
        },
        {
          at: 1.05,
          run: () => {
            after = tickOf(positions) ?? 0;
          },
        },
      ]);

      expect(states.slice(statesAt)).not.toContain('stopped');
      expect(after).toBeGreaterThanOrEqual(before);
      expect(rms(buffer, 1.2, 1.6)).toBeGreaterThan(0.5 * rms(buffer, 0.3, 0.9));
      engine.dispose();
    });

    it('keeps a paused song paused at its tick, and resumes there', async () => {
      const song = quarters(4);
      const { engine, states, positions, render } = await setup({ seconds: 1.6 });
      await engine.load(song, GM);
      engine.play();
      let paused = 0;
      let afterLoad = 0;
      let resumed = 0;

      await render([
        {
          at: 1,
          run: () => {
            engine.pause();
            paused = tickOf(positions) ?? 0;
          },
        },
        {
          at: 1.1,
          run: () => {
            void engine.load(edited(song), GM);
            afterLoad = tickOf(positions) ?? 0;
          },
        },
        {
          at: 1.2,
          run: () => {
            engine.play();
            resumed = tickOf(positions) ?? 0;
          },
        },
      ]);

      expect(states).toEqual(['playing', 'paused', 'paused', 'playing']);
      expect(afterLoad).toBeCloseTo(paused, 6);
      expect(resumed).toBeCloseTo(paused, 6);
      engine.dispose();
    });
  });

  describe('a timeline-neutral edit', () => {
    it('reaches the strip at once, with no rebuild and no state change', async () => {
      const song = quarters(2);
      const id = trackOf(song);
      const { engine, states, render, live } = await setup({ seconds: 1.4 });
      await engine.load(song, GM);
      engine.play();
      const { sampler, transport } = live();
      const load = vi.spyOn(transport, 'load');
      let gain = 0;
      let statesAt = 0;

      await render([
        {
          at: 1,
          run: () => {
            statesAt = states.length;
            const next = applyCommand(
              song,
              setTrackProperties({ trackId: id }, { channel: { volume: 40 } }),
            ).score;
            void engine.load(next, GM);
            gain = sampler.strip(id)?.gain ?? 0;
          },
        },
      ]);

      expect(load).not.toHaveBeenCalled();
      expect(gain).toBeCloseTo(channelVolumeToGain(40), 9);
      expect(states.slice(statesAt)).toEqual([]);
      engine.dispose();
    });

    it('silences the track from a mid-run file-level mute, and brings it back when unmuted', async () => {
      const song = quarters(4);
      const id = trackOf(song);
      const { engine, render } = await setup({ seconds: 2.4 });
      await engine.load(song, GM);
      engine.play();
      const mute = (muted: boolean) => () => {
        const next = applyCommand(
          song,
          setTrackProperties({ trackId: id }, { channel: { mute: muted } }),
        ).score;
        void engine.load(next, GM);
      };
      const buffer = await render([
        { at: 0.8, run: mute(true) },
        { at: 1.6, run: mute(false) },
      ]);
      const before = rms(buffer, 0.2, 0.7);
      expect(before).toBeGreaterThan(1e-4);
      // The gate's 5 ms glide ends well before this window, so nothing of the track remains.
      expect(rms(buffer, 1.0, 1.55)).toBeLessThan(before / 1e4);
      expect(rms(buffer, 1.8, 2.3)).toBeGreaterThan(before / 4);
      engine.dispose();
    });

    it('mutes at once when one load changes a note and the mute together', async () => {
      const song = quarters(4);
      const id = trackOf(song);
      const { engine, render } = await setup({ seconds: 1.6 });
      await engine.load(song, GM);
      engine.play();
      const buffer = await render([
        {
          at: 0.8,
          run: () => {
            const edited = applyCommand(
              song,
              setNote({ beatId: beatOf(song, 0, 2, 0).id }, { string: 1, fret: 5 }),
            ).score;
            const next = applyCommand(
              edited,
              setTrackProperties({ trackId: id }, { channel: { mute: true } }),
            ).score;
            void engine.load(next, GM);
          },
        },
      ]);
      const before = rms(buffer, 0.2, 0.7);
      expect(before).toBeGreaterThan(1e-4);
      expect(rms(buffer, 1.0, 1.55)).toBeLessThan(before / 1e4);
      engine.dispose();
    });

    it('lets a file-level solo on another track silence this one mid-run', async () => {
      const base = quarters(4);
      const other = createTrack('fretted');
      const song = applyCommand(base, addTrack(other)).score;
      const { engine, render } = await setup({ seconds: 1.6 });
      await engine.load(song, GM);
      engine.play();
      const buffer = await render([
        {
          at: 0.8,
          run: () => {
            const next = applyCommand(
              song,
              setTrackProperties({ trackId: other.id }, { channel: { solo: true } }),
            ).score;
            void engine.load(next, GM);
          },
        },
      ]);
      const before = rms(buffer, 0.2, 0.7);
      expect(before).toBeGreaterThan(1e-4);
      expect(rms(buffer, 1.0, 1.55)).toBeLessThan(before / 1e4);
      engine.dispose();
    });

    it('switches the instrument at once and reports its decode', async () => {
      const song = quarters(1);
      const id = trackOf(song);
      const { context, engine, live } = await setup();
      await engine.load(song, GM);
      engine.unlock();
      const { sampler, transport, bank } = live();
      const load = vi.spyOn(transport, 'load');
      const loads: InstrumentLoads[] = [];
      engine.on('instrumentLoads', (event) => loads.push(event));

      const next = applyCommand(song, setTrackProperties({ trackId: id }, { program: 0 })).score;
      const loading = engine.load(next, GM);
      const track = next.tracks[0];
      if (!track) throw new Error('no track');
      expect(sampler.instrumentAt(id, context.currentTime)).toBe(bank.instrument(track, 0));
      await expect(loading).resolves.toEqual({
        instruments: [bank.instrumentId(track, 0)],
        fallbacks: [],
      });
      await engine.settled();

      expect(load).not.toHaveBeenCalled();
      expect(loads[0]?.[id]?.loaded).toBe(0);
      expect(loads[0]?.[id]?.total).toBeGreaterThan(0);
      expect(loads.at(-1)).toEqual({});
      expect(engine.memory().residents).toContain(bank.instrumentId(track, 0));
      engine.dispose();
    });
  });

  it('previews a strip without an override, until a run restores the channel', async () => {
    const song = quarters(1, { volume: 100 });
    const id = trackOf(song);
    const { engine, live } = await setup();
    await engine.load(song, GM);
    engine.unlock();
    const { sampler } = live();
    engine.previewTrack(id, { volume: 30 });
    expect(sampler.strip(id)?.gain).toBeCloseTo(channelVolumeToGain(30), 9);
    engine.play();
    engine.stop();
    expect(sampler.strip(id)?.gain).toBeCloseTo(channelVolumeToGain(100), 9);
    engine.dispose();
  });

  it('ends a song on unload, dropping its tracks, overrides and loop', async () => {
    const song = quarters(4);
    const id = trackOf(song);
    const [first, second] = song.masterBars;
    if (!first || !second) throw new Error('two bars expected');
    const { engine, states, positions, render, live } = await setup({ seconds: 1.2 });
    await engine.load(song, GM);
    engine.setTrack(id, { volume: 30 });
    engine.setLoop({ startBar: first.id, endBar: second.id });
    engine.play();
    const { sampler } = live();
    await render([
      {
        at: 1,
        run: () => {
          engine.unload();
        },
      },
    ]);
    expect(states.at(-1)).toBe('stopped');
    expect(sampler.trackIds).toEqual([]);

    const next = quarters(2, { volume: 100 });
    const nextId = trackOf(next);
    engine.setTrack(nextId, { mute: true });
    await engine.load(next, GM);
    expect(tickOf(positions)).toBe(0);
    expect(sampler.strip(nextId)?.mute).toBe(true);
    expect(sampler.strip(nextId)?.gain).toBeCloseTo(channelVolumeToGain(100), 9);
    expect(() => {
      engine.setLoop({ startBar: first.id, endBar: second.id });
    }).toThrow();
    engine.dispose();
  });

  it('keeps the settings given before the context and applies them when it is made', async () => {
    const song = quarters(1);
    const id = trackOf(song);
    const { engine, factory, states, positions, render, live } = await setup({
      lazy: true,
      seconds: 5.5,
    });
    engine.setTempo('percent', 50);
    engine.setCountIn(true);
    engine.setMetronome(true, 0.5);
    engine.setCountInVolume(0.4);
    engine.setMasterVolume(0.5);
    engine.setTrack(id, { mute: true });
    expect(() => {
      engine.setMasterVolume(1.5);
    }).toThrow(RangeError);
    expect(() => {
      engine.setCountInVolume(-0.1);
    }).toThrow(RangeError);
    expect(() => {
      engine.setTempo('bpm', 0);
    }).toThrow(RangeError);
    expect(engine.outputLatency()).toBe(0);
    await engine.load(song, GM);
    engine.unlock();

    expect(factory).toHaveBeenCalledOnce();
    const { sampler } = live();
    expect(sampler.master.gain).toBe(0.5);
    expect(sampler.strip(id)?.mute).toBe(true);
    engine.play();
    expect(states.at(-1)).toBe('counting-in');

    // At half of 120 BPM the count-in bar lasts 4 s, so the song starts at 4.1 s.
    let stateAt3 = '';
    const ticks: number[] = [];
    const sample = () => ticks.push(tickOf(positions) ?? 0);
    const buffer = await render([
      { at: 3, run: () => (stateAt3 = states.at(-1) ?? '') },
      { at: 4.4, run: sample },
      { at: 5.4, run: sample },
    ]);
    expect(stateAt3).toBe('counting-in');
    const [early = 0, late = 0] = ticks;
    expect((late - early) / PPQ).toBeCloseTo(1, 1);
    // The track is muted, so only the metronome's clicks sound once the song starts.
    expect(rms(buffer, 4.2, 5.4)).toBeGreaterThan(0.001);
    engine.dispose();
  });

  it('plays the count-in at its own volume, whatever the metronome is set to', async () => {
    const song = quarters(1);
    const id = trackOf(song);
    const quiet = await setup({ lazy: true, seconds: 3 });
    quiet.engine.setTempo('percent', 50);
    quiet.engine.setCountIn(true);
    quiet.engine.setCountInVolume(0);
    quiet.engine.setMetronome(true, 1);
    quiet.engine.setTrack(id, { mute: true });
    await quiet.engine.load(song, GM);
    quiet.engine.unlock();
    quiet.engine.play();
    const silent = await quiet.render();
    // The count-in bar lasts 4 s at half speed; the metronome's own beats start after it.
    expect(rms(silent, 0.1, 2.9)).toBeLessThan(1e-6);
    quiet.engine.dispose();

    const loud = await setup({ lazy: true, seconds: 3 });
    loud.engine.setTempo('percent', 50);
    loud.engine.setCountIn(true);
    loud.engine.setCountInVolume(1);
    loud.engine.setMetronome(false, 0);
    loud.engine.setTrack(id, { mute: true });
    await loud.engine.load(song, GM);
    loud.engine.unlock();
    loud.engine.play();
    const audible = await loud.render();
    expect(rms(audible, 0.1, 2.9)).toBeGreaterThan(0.001);
    loud.engine.dispose();
  });

  it('needs one sound bank before a load', async () => {
    const context = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: 44_100 });
    const engine = createAudioEngine({ context });
    await expect(engine.load(quarters(1), GM)).rejects.toThrow(/setSoundfont/);
    const font = await synthetic();
    engine.setSoundfont(font);
    expect(() => {
      engine.setSoundfont(font);
    }).toThrow(/already/);
    engine.dispose();
  });

  it.skipIf(!generalUser)(
    'counts only the played preset and no eviction for an edit, on GeneralUser GS',
    async () => {
      if (!generalUser) return;
      const song = quarters(2);
      const { engine, live } = await setup({ font: generalUser });
      await engine.load(song, GM);
      await engine.settled();
      expect(engine.memory().residents).toEqual(['gm:0:25']);
      const { source } = live();
      const { evictions } = source.counters;

      await engine.load(
        applyCommand(song, setNote({ beatId: beatOf(song, 0, 1, 0).id }, { string: 1, fret: 5 }))
          .score,
        GM,
      );
      await engine.settled();
      expect(source.counters.evictions).toBe(evictions);
      engine.dispose();
    },
    60_000,
  );
});

describe('effects chains', () => {
  /** Program 30 (distortion family) on a GM track. */
  const guitar = (sound?: { preset?: string; packId?: string }) => {
    const song = quarters(2);
    const id = trackOf(song);
    return {
      id,
      song: sound
        ? applyCommand(song, setTrackProperties({ trackId: id }, { program: 30, sound })).score
        : applyCommand(song, setTrackProperties({ trackId: id }, { program: 30 })).score,
    };
  };

  it('leaves a GM track bare by default and builds the family chain once the bypass is off', async () => {
    const { id, song } = guitar();
    const { engine, live } = await setup();
    await engine.load(song, GM);
    engine.unlock();
    const strip = live().sampler.strip(id);
    expect(strip?.chain).toBeUndefined();
    expect(strip?.reverbSend).toBeUndefined();

    engine.setGmTierBypass(false);
    expect(strip?.chain?.active).toEqual(['input', 'drive', 'tone', 'cabinet', 'output']);
    expect(strip?.reverbSend).toBeDefined();

    engine.setGmTierBypass(true);
    expect(strip?.chain).toBeUndefined();
    engine.dispose();
  });

  it('applies a preset the track names even with the GM tier bypass on', async () => {
    const { id, song } = guitar({ preset: 'fuzz' });
    const { engine, live } = await setup();
    await engine.load(song, GM);
    engine.unlock();
    expect(live().sampler.strip(id)?.chain?.active).toContain('drive');
    engine.dispose();
  });

  it('applies a preset-only sound edit at once, with no rebuild and no stop', async () => {
    const { id, song } = guitar();
    const { engine, states, render, live } = await setup({ seconds: 1.4 });
    await engine.load(song, GM);
    engine.play();
    const { sampler, transport } = live();
    const load = vi.spyOn(transport, 'load');
    let statesAt = 0;
    let chain: string[] | undefined;

    await render([
      {
        at: 1,
        run: () => {
          statesAt = states.length;
          const next = applyCommand(
            song,
            setTrackProperties({ trackId: id }, { sound: { preset: 'overdrive' } }),
          ).score;
          void engine.load(next, GM);
          chain = sampler.strip(id)?.chain?.active;
        },
      },
    ]);

    expect(load).not.toHaveBeenCalled();
    expect(states.slice(statesAt)).toEqual([]);
    expect(chain).toContain('drive');
    engine.dispose();
  });

  it('rebuilds for a sound pack change', async () => {
    const { id, song } = guitar();
    const { engine, live } = await setup();
    await engine.load(song, GM);
    engine.unlock();
    const load = vi.spyOn(live().transport, 'load');
    const next = applyCommand(
      song,
      setTrackProperties({ trackId: id }, { sound: { packId: 'steelpack001' } }),
    ).score;
    await engine.load(next, GM);
    expect(load).toHaveBeenCalled();
    engine.dispose();
  });

  it('keeps a stage bypass through an edit and clears it on unload', async () => {
    const { id, song } = guitar({ preset: 'distortion' });
    const { engine, live } = await setup();
    await engine.load(song, GM);
    engine.unlock();
    const strip = live().sampler.strip(id);
    engine.setStageBypass(id, 'cabinet', true);
    expect(strip?.chain?.active).toEqual(['input', 'drive', 'tone', 'output']);

    const renamed = applyCommand(song, setTrackProperties({ trackId: id }, { name: 'Lead' })).score;
    await engine.load(renamed, GM);
    expect(live().sampler.strip(id)?.chain?.active).toEqual(['input', 'drive', 'tone', 'output']);

    engine.setStageBypass(id, 'cabinet', false);
    expect(live().sampler.strip(id)?.chain?.active).toContain('cabinet');
    engine.setStageBypass(id, 'drive', true);
    engine.unload();
    await engine.load(song, GM);
    expect(live().sampler.strip(id)?.chain?.active).toContain('drive');
    engine.dispose();
  });

  describe('channel reverb and chorus from the file', () => {
    const withChannel = (reverb: number, chorus: number, sound?: { preset?: string }) => {
      const { id, song } = guitar(sound);
      return {
        id,
        song: applyCommand(
          song,
          setTrackProperties({ trackId: id }, { channel: { reverb, chorus } }),
        ).score,
      };
    };

    it('drives the send and a chorus-only chain on a GM track, and 0 and 0 builds nothing', async () => {
      const { id, song } = withChannel(100, 50);
      const { engine, live } = await setup();
      await engine.load(song, GM);
      engine.unlock();
      const strip = live().sampler.strip(id);
      expect(strip?.reverbSend).toBeDefined();
      expect(strip?.chain?.active).toEqual(['modulation']);
      engine.dispose();

      const bare = withChannel(0, 0);
      const second = await setup();
      await second.engine.load(bare.song, GM);
      second.engine.unlock();
      const bareStrip = second.live().sampler.strip(bare.id);
      expect(bareStrip?.chain).toBeUndefined();
      expect(bareStrip?.reverbSend).toBeUndefined();
      second.engine.dispose();
    });

    it('is removed by setChannelEffects(false) and restored by true', async () => {
      const { id, song } = withChannel(100, 50);
      const { engine, live } = await setup();
      await engine.load(song, GM);
      engine.unlock();
      const strip = live().sampler.strip(id);
      engine.setChannelEffects(false);
      // The send itself is disconnected from a timer; its level is the spec's, covered by
      // `effectSpecOf`.
      expect(strip?.chain).toBeUndefined();
      engine.setChannelEffects(true);
      expect(strip?.chain?.active).toEqual(['modulation']);
      expect(strip?.reverbSend).toBeDefined();
      engine.dispose();
    });

    it('is ignored where a preset applies', async () => {
      const named = withChannel(100, 50, { preset: 'off' });
      const { engine, live } = await setup();
      await engine.load(named.song, GM);
      engine.unlock();
      expect(live().sampler.strip(named.id)?.chain).toBeUndefined();
      expect(live().sampler.strip(named.id)?.reverbSend).toBeUndefined();
      engine.dispose();

      const hq = withChannel(100, 50);
      const second = await setup();
      const pack = syntheticSfzPack();
      await second.engine.load(hq.song, {
        tier: 'hq',
        packs: [
          {
            trackId: hq.id,
            pack: { id: 'steelpack001', files: pack.files },
            entries: { default: 'default.sfz' },
          },
        ],
      });
      second.engine.unlock();
      // The family preset (distortion), not the file's chorus alone.
      expect(second.live().sampler.strip(hq.id)?.chain?.active).toEqual([
        'input',
        'drive',
        'tone',
        'cabinet',
        'output',
      ]);
      second.engine.dispose();
    });

    it('drops the chorus through a modulation stage bypass', async () => {
      const { id, song } = withChannel(100, 50);
      const { engine, live } = await setup();
      await engine.load(song, GM);
      engine.unlock();
      const strip = live().sampler.strip(id);
      engine.setStageBypass(id, 'modulation', true);
      expect(strip?.chain).toBeUndefined();
      engine.setStageBypass(id, 'modulation', false);
      expect(strip?.chain?.active).toEqual(['modulation']);
      engine.dispose();
    });

    it('applies a channel edit at once, with no rebuild and no stop', async () => {
      const { id, song } = withChannel(0, 0);
      const { engine, states, render, live } = await setup({ seconds: 1.4 });
      await engine.load(song, GM);
      engine.play();
      const { sampler, transport } = live();
      const load = vi.spyOn(transport, 'load');
      let statesAt = 0;
      let sent = false;

      await render([
        {
          at: 1,
          run: () => {
            statesAt = states.length;
            const next = applyCommand(
              song,
              setTrackProperties({ trackId: id }, { channel: { reverb: 80 } }),
            ).score;
            void engine.load(next, GM);
            sent = sampler.strip(id)?.reverbSend !== undefined;
          },
        },
      ]);

      expect(load).not.toHaveBeenCalled();
      expect(states.slice(statesAt)).toEqual([]);
      expect(sent).toBe(true);
      engine.dispose();
    });
  });

  it('uses the family preset on a track with a pack assigned, the HQ tier', async () => {
    const { id, song } = guitar();
    const { engine, live } = await setup();
    const pack = syntheticSfzPack();
    const { fallbacks } = await engine.load(song, {
      tier: 'hq',
      packs: [
        {
          trackId: id,
          pack: { id: 'steelpack001', files: pack.files },
          entries: { default: 'default.sfz' },
        },
      ],
    });
    expect(fallbacks).toEqual([]);
    engine.unlock();
    expect(live().sampler.strip(id)?.chain?.active).toContain('drive');
    engine.dispose();
  });
});

describe('Beat.mix reverb and chorus', () => {
  // Run at the default look-ahead, `SCHEDULER_LOOKAHEAD`, and follow it (#542).
  const BAR_SECONDS = 2;
  const barStart = (bar: number) => START + bar * BAR_SECONDS;

  interface TrackSpec {
    reverb?: number;
    chorus?: number;
    preset?: string;
  }

  /** Quarters per track at 120 BPM; `mix` is the mix of each track's first beat of bar `bar`. */
  function mixed(
    tracks: readonly TrackSpec[],
    options: { bars?: number; bar?: number; mix?: BeatSpec['mix'] | undefined; on?: number } = {},
  ): Score {
    const { channel } = createTrack('fretted');
    const bars = options.bars ?? 3;
    let builder = score().tempo(120);
    tracks.forEach((spec, index) => {
      builder = builder.track('guitar', {
        program: 25,
        channel: { ...channel, reverb: spec.reverb ?? 0, chorus: spec.chorus ?? 0 },
        ...(spec.preset && { sound: { preset: spec.preset } }),
      });
      for (let bar = 0; bar < bars; bar++) {
        builder = builder.bar();
        for (let beat = 0; beat < 4; beat++) {
          const carries = bar === (options.bar ?? 1) && beat === 0 && index === (options.on ?? 0);
          builder = builder.beat(
            '4',
            [note(1, 3)],
            carries && options.mix ? { mix: options.mix } : {},
          );
        }
      }
    });
    return builder.build();
  }

  /** The largest |L - R| in a window: 0 for a centred mono signal, above it with a chorus. */
  function side(buffer: AudioBuffer, from: number, to: number): number {
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    let max = 0;
    for (let i = Math.round(from * SAMPLE_RATE); i < Math.round(to * SAMPLE_RATE); i += 1) {
      max = Math.max(max, Math.abs((left[i] ?? 0) - (right[i] ?? 0)));
    }
    return max;
  }

  /** Plays `song` and returns the render and every `setChannelSends` call made on the sampler. */
  async function playSpied(
    song: Score,
    seconds: number,
    options: { before?: (engine: AudioEngine) => void; load?: LoadOptions } = {},
  ) {
    const ctx = await setup({ seconds });
    options.before?.(ctx.engine);
    await ctx.engine.load(song, options.load ?? GM);
    const calls = vi.spyOn(ctx.live().sampler, 'setChannelSends');
    ctx.engine.play();
    const buffer = await ctx.render();
    const made = [...calls.mock.calls];
    ctx.engine.dispose();
    return { buffer, calls: made };
  }

  const CHORUS = { chorus: { value: 127 } };

  it('builds the chorus stage at load on a 0/0 GM track, and moves it at the beat', async () => {
    const song = mixed([{}], { mix: CHORUS });
    const { engine, render, live } = await setup({ seconds: 4 });
    await engine.load(song, GM);
    engine.unlock();
    expect(live().sampler.strip(trackOf(song))?.chain?.active).toEqual(['modulation']);
    engine.play();
    const buffer = await render();
    expect(side(buffer, barStart(0) + 0.05, barStart(1) - 0.01)).toBeLessThan(1e-6);
    expect(side(buffer, barStart(1) + 0.3, barStart(2) - 0.05)).toBeGreaterThan(1e-3);
    engine.dispose();
  });

  const BOTH = { chorus: { value: 127 }, reverb: { value: 127 } };

  it('ignores the change under a named preset: nothing is sent to the strip', async () => {
    const { buffer, calls } = await playSpied(mixed([{ preset: 'clean' }], { mix: BOTH }), 4);
    expect(rms(buffer, barStart(1) + 0.3, barStart(2) - 0.05)).toBeGreaterThan(1e-4);
    expect(calls).toEqual([]);
  });

  it('ignores the change with the channel effects switched off, for both parts', async () => {
    const { buffer, calls } = await playSpied(mixed([{}], { mix: BOTH }), 4, {
      before: (engine) => {
        engine.setChannelEffects(false);
      },
    });
    expect(rms(buffer, barStart(1) + 0.3, barStart(2) - 0.05)).toBeGreaterThan(1e-4);
    expect(side(buffer, barStart(1) + 0.3, barStart(2) - 0.05)).toBeLessThan(1e-6);
    expect(calls).toEqual([]);
  });

  it('ignores the change on an HQ track', async () => {
    const song = mixed([{}], { mix: BOTH });
    const pack = syntheticSfzPack();
    const { calls } = await playSpied(song, 4, {
      load: {
        tier: 'hq',
        packs: [
          {
            trackId: trackOf(song),
            pack: { id: 'steelpack001', files: pack.files },
            entries: { default: 'default.sfz' },
          },
        ],
      },
    });
    expect(calls).toEqual([]);
  });

  it('turns a file-driven chorus off at a beat that changes it to 0', async () => {
    const { buffer } = await playSpied(
      mixed([{ chorus: 100 }], { mix: { chorus: { value: 0 } } }),
      4,
    );
    expect(side(buffer, barStart(0) + 0.3, barStart(1) - 0.01)).toBeGreaterThan(1e-4);
    expect(side(buffer, barStart(1) + 0.3, barStart(2) - 0.05)).toBeLessThan(1e-6);
  });

  it('turns every file-driven chorus off at an allTracks change to 0', async () => {
    const { buffer } = await playSpied(
      mixed([{ chorus: 100 }, { chorus: 100 }], { mix: { chorus: { value: 0, allTracks: true } } }),
      4,
    );
    expect(side(buffer, barStart(0) + 0.3, barStart(1) - 0.01)).toBeGreaterThan(1e-4);
    expect(side(buffer, barStart(1) + 0.3, barStart(2) - 0.05)).toBeLessThan(1e-6);
  });

  it('replays bar 1 at the baseline after a seek during a chorus ramp', async () => {
    const song = mixed([{}], { mix: { chorus: { value: 127, duration: 2 } }, bars: 3 });
    const { engine, render } = await setup({ seconds: 4.2 });
    await engine.load(song, GM);
    engine.play();
    const buffer = await render([
      {
        at: barStart(1) + 0.4,
        run: () => {
          engine.seek(0);
        },
      },
    ]);
    // After the cut, bar 1 plays again, before any beat that raises the chorus.
    expect(side(buffer, barStart(1) + 0.7, 4.1)).toBeLessThan(1e-6);
    engine.dispose();
  });

  it('has the change in effect from the start when playing from a later bar', async () => {
    const song = mixed([{}], { mix: CHORUS, bars: 3 });
    const { engine, render } = await setup({ seconds: 1.5 });
    await engine.load(song, GM);
    engine.play(2 * 4 * PPQ);
    const buffer = await render();
    expect(side(buffer, START + 0.3, 1.4)).toBeGreaterThan(1e-3);
    engine.dispose();
  });

  it('is back at the baseline for a note previewed after a stop', async () => {
    const song = mixed([{}], { mix: CHORUS });
    const { engine, render } = await setup({ seconds: 4 });
    await engine.load(song, GM);
    engine.play();
    const buffer = await render([
      {
        at: barStart(1) + 0.4,
        run: () => {
          engine.stop();
        },
      },
      {
        at: 3.3,
        run: () => {
          engine.previewNote(trackOf(song), { string: 1, fret: 3 });
        },
      },
    ]);
    expect(rms(buffer, 3.35, 3.9)).toBeGreaterThan(1e-4);
    expect(side(buffer, 3.35, 3.9)).toBeLessThan(1e-6);
    engine.dispose();
  });

  it('resets at a loop wrap', async () => {
    const song = mixed([{}], { mix: CHORUS, bars: 2 });
    const [first, second] = song.masterBars;
    if (!first || !second) throw new Error('two bars expected');
    const { engine, render } = await setup({ seconds: 8 });
    await engine.load(song, GM);
    engine.setLoop({ startBar: first.id, endBar: second.id });
    engine.play();
    const buffer = await render();
    const pass = 2 * BAR_SECONDS;
    for (const lap of [0, 1]) {
      expect(
        side(buffer, barStart(0) + lap * pass + 0.1, barStart(1) + lap * pass - 0.3),
      ).toBeLessThan(1e-6);
      expect(
        side(buffer, barStart(1) + lap * pass + 0.3, barStart(2) + lap * pass - 0.1),
      ).toBeGreaterThan(1e-3);
    }
    engine.dispose();
  });

  it('moves the file-driven tracks an allTracks reverb change reaches, and not a preset track', async () => {
    const song = mixed([{}, { reverb: 30 }, { preset: 'clean' }], {
      mix: { reverb: { value: 100, allTracks: true } },
    });
    const [a, b, c] = song.tracks.map((track) => track.id);
    const { engine, render, live } = await setup({ seconds: 3 });
    await engine.load(song, GM);
    const { sampler } = live();
    const moved = vi.spyOn(sampler, 'setChannelSends');
    engine.play();
    await render();
    // Only the sink's calls, made at the change's time: the run start's baseline has no `at`.
    const ids = new Set(
      moved.mock.calls.filter(([, , timing]) => timing?.at !== undefined).map(([id]) => id),
    );
    expect(ids).toEqual(new Set([a, b]));
    expect(ids.has(c ?? '')).toBe(false);
    engine.dispose();
  });

  describe("an edit during playback, a beat's change not yet in effect", () => {
    // The change at bar 1 is handed out SCHEDULER_LOOKAHEAD before it, so an edit 0.35 s before the
    // beat comes after the hand-out for any look-ahead above that (#542).
    const EDIT_AT = barStart(1) - 0.35;

    async function editAt(song: Score, edit: (current: Score) => Score) {
      const { engine, render } = await setup({ seconds: 4 });
      await engine.load(song, GM);
      engine.play();
      const buffer = await render([
        {
          at: EDIT_AT,
          run: () => {
            void engine.load(edit(song), GM);
          },
        },
      ]);
      engine.dispose();
      return buffer;
    }

    it('keeps the chorus change when the edit leaves the part file-driven (a reverb edit)', async () => {
      const song = mixed([{ reverb: 30 }], { mix: CHORUS });
      const buffer = await editAt(
        song,
        (current) =>
          applyCommand(
            current,
            setTrackProperties({ trackId: trackOf(current) }, { channel: { reverb: 40 } }),
          ).score,
      );
      expect(side(buffer, barStart(1) + 0.3, barStart(2) - 0.05)).toBeGreaterThan(1e-3);
    });

    it('lands the chorus change over an edited level of the part it drives (#555)', async () => {
      const song = mixed([{ chorus: 20 }], { mix: CHORUS });
      const level = (buffer: AudioBuffer) => side(buffer, barStart(1) + 0.3, barStart(2) - 0.05);
      const edited = await editAt(
        song,
        (current) =>
          applyCommand(
            current,
            setTrackProperties({ trackId: trackOf(current) }, { channel: { chorus: 40 } }),
          ).score,
      );
      const { engine, render } = await setup({ seconds: 4 });
      await engine.load(song, GM);
      engine.play();
      const steady = await render();
      engine.dispose();
      // The edit sat 0.35 s before the beat, inside the hand-out window: the change still lands.
      expect(0.35).toBeLessThan(SCHEDULER_LOOKAHEAD);
      expect(level(steady)).toBeGreaterThan(1e-3);
      expect(level(edited) / level(steady)).toBeGreaterThan(0.9);
    });

    it('keeps a reverb change when the edit moves only the chorus level', async () => {
      const song = mixed([{ chorus: 20 }], { mix: { reverb: { value: 127 } } });
      const { engine, render, live } = await setup({ seconds: 4 });
      await engine.load(song, GM);
      engine.unlock();
      const id = trackOf(song);
      engine.play();
      let send = -1;
      await render([
        {
          at: EDIT_AT,
          run: () => {
            void engine.load(
              applyCommand(song, setTrackProperties({ trackId: id }, { channel: { chorus: 40 } }))
                .score,
              GM,
            );
          },
        },
        {
          at: barStart(1) + 0.3,
          run: () => {
            send = live().sampler.strip(id)?.reverbSend?.gain.value ?? -1;
          },
        },
      ]);
      expect(send).toBeGreaterThan(0.01);
      engine.dispose();
    });
  });

  it('ends each pass of a loop shorter than the look-ahead at the right level', async () => {
    // Two 1/4 bars at 300 BPM: a 0.4 s pass, so a wrap's baseline restore and the next pass's
    // first handed-out change fall in one tick. The second bar raises the chorus.
    const { channel } = createTrack('fretted');
    let builder = score()
      .tempo(300)
      .timeSignature(1, 4)
      .track('guitar', {
        program: 25,
        channel: { ...channel, reverb: 0, chorus: 0 },
      });
    for (let bar = 0; bar < 2; bar++) {
      builder = builder.bar().beat('4', [note(1, 3)], bar === 1 ? { mix: CHORUS } : {});
    }
    const song = builder.build();
    const [first, second] = song.masterBars;
    if (!first || !second) throw new Error('two bars expected');
    expect(0.4).toBeLessThan(SCHEDULER_LOOKAHEAD);
    const { engine, render } = await setup({ seconds: 3 });
    await engine.load(song, GM);
    engine.setLoop({ startBar: first.id, endBar: second.id });
    engine.play();
    const buffer = await render();
    for (const lap of [1, 2, 3, 4]) {
      const at = START + lap * 0.4;
      expect(side(buffer, at + 0.08, at + 0.17)).toBeLessThan(1e-6);
      expect(side(buffer, at + 0.28, at + 0.39)).toBeGreaterThan(2e-4);
    }
    engine.dispose();
  });

  it('starts the next pass from the baseline when a tempo change re-plans across the wrap (#547)', async () => {
    // Two 1/4 bars at 120 BPM: a 1 s pass whose second bar turns the volume down. The tempo change
    // lands after the wrap is handed out, so the re-plan cancels the baseline reset at the wrap and
    // `onWrap` must put it again.
    const { channel } = createTrack('fretted');
    let builder = score()
      .tempo(120)
      .timeSignature(1, 4)
      .track('guitar', {
        program: 25,
        channel: { ...channel, volume: 100 },
      });
    for (let bar = 0; bar < 2; bar++) {
      builder = builder
        .bar()
        .beat('4', [note(1, 3)], bar === 1 ? { mix: { volume: { value: 10 } } } : {});
    }
    const song = builder.build();
    const [first, second] = song.masterBars;
    if (!first || !second) throw new Error('two bars expected');
    const { engine, render } = await setup({ seconds: 4 });
    await engine.load(song, GM);
    engine.setLoop({ startBar: first.id, endBar: second.id });
    engine.play();
    let at = 0;
    const buffer = await render([
      {
        at: 0.85,
        run: () => {
          at = 0.85;
          engine.setTempo('percent', 90);
        },
      },
    ]);
    engine.dispose();
    const cut = at + 0.05;
    const wrap = cut + (START + 1 - cut) * (100 / 90);
    // The second pass's first note is as loud as the first pass's.
    const loud = rms(buffer, START + 0.02, START + 0.3);
    const next = rms(buffer, wrap + 0.02, wrap + 0.3);
    expect(loud).toBeGreaterThan(1e-4);
    expect(next / loud).toBeGreaterThan(0.7);
  });

  it('never calls setChannelSends for a song with no reverb or chorus change', async () => {
    const { channel } = createTrack('fretted');
    let builder = score()
      .tempo(120)
      .track('guitar', { program: 25, channel: { ...channel, reverb: 100, chorus: 50 } });
    for (let bar = 0; bar < 3; bar++) {
      builder = builder.bar();
      for (let beat = 0; beat < 4; beat++) {
        const mix =
          bar === 1 && beat === 0
            ? { volume: { value: 60, duration: 2 }, pan: { value: 30 }, program: 26 }
            : {};
        builder = builder.beat('4', [note(1, 3)], { mix });
      }
    }
    const song = builder.build();
    const id = trackOf(song);
    const [first, second] = song.masterBars;
    if (!first || !second) throw new Error('two bars expected');
    const { engine, render, live } = await setup({ seconds: 10 });
    await engine.load(song, GM);
    engine.unlock();
    const { sampler } = live();
    const strip = sampler.strip(id);
    if (!strip) throw new Error('no strip');
    const spies = [vi.spyOn(sampler, 'setChannelSends'), vi.spyOn(strip, 'setChannelSends')];
    expect(strip.chain?.active).toEqual(['modulation']);
    expect(strip.reverbSend).toBeDefined();
    let loops = 0;
    engine.on('loop', () => {
      loops += 1;
    });
    engine.play();
    await render([
      {
        at: 1,
        run: () => {
          engine.seek(PPQ * 4);
        },
      },
      {
        at: 1.5,
        run: () => {
          engine.pause();
        },
      },
      {
        at: 2,
        run: () => {
          engine.play();
        },
      },
      // A re-plan during playback re-sends the beat events and must stay as quiet (#547).
      {
        at: 2.3,
        run: () => {
          engine.setTempo('percent', 80);
        },
      },
      {
        at: 2.5,
        run: () => {
          engine.setLoop({ startBar: first.id, endBar: second.id });
        },
      },
      {
        at: 2.7,
        run: () => {
          engine.setMetronome(true, 0.5);
        },
      },
      {
        at: 3,
        run: () => {
          engine.stop();
        },
      },
      {
        at: 3.2,
        run: () => {
          engine.setLoop({ startBar: first.id, endBar: second.id });
          engine.play();
        },
      },
      {
        // The first wrap is at about 3.2 + START + 4 s, its `loop` event a look-ahead before.
        at: 9,
        run: () => {
          engine.stop();
        },
      },
    ]);
    expect(loops).toBeGreaterThan(0);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(strip.chain?.active).toEqual(['modulation']);
    expect(strip.reverbSend).toBeDefined();
    engine.dispose();
  });
});

describe('pack assignments', () => {
  const MIB = 1024 * 1024;
  const assignment = (
    trackId: string,
    pack: { id: string; files: ReturnType<typeof syntheticSfzPack>['files'] },
    path = 'default.sfz',
  ) => ({ trackId, pack, entries: { default: path } });
  const assigned = (engine: AudioEngine) => debugAudioEngine(engine).assignments;

  it('selects the budget by tier on each load', async () => {
    const { engine } = await setup({ engine: { budgetBytes: 40 * MIB, hqBudgetBytes: 120 * MIB } });
    const song = quarters(1);
    await engine.load(song, GM);
    expect(engine.memory().budgetBytes).toBe(40 * MIB);
    await engine.load(song, { tier: 'hq', packs: [] });
    expect(engine.memory().budgetBytes).toBe(120 * MIB);
    await engine.load(song, GM);
    expect(engine.memory().budgetBytes).toBe(40 * MIB);
    engine.dispose();
  });

  it('defaults the budgets to 80 and 300 MiB', async () => {
    const { engine } = await setup();
    const song = quarters(1);
    await engine.load(song, GM);
    expect(engine.memory().budgetBytes).toBe(80 * MIB);
    await engine.load(song, { tier: 'hq', packs: [] });
    expect(engine.memory().budgetBytes).toBe(300 * MIB);
    engine.dispose();
  });

  it('reports an assigned track whose pack fails to load as a fallback and keeps it GM', async () => {
    const { engine, live } = await setup();
    const song = quarters(1);
    const id = trackOf(song);
    const pack = syntheticSfzPack();
    const result = await engine.load(song, {
      tier: 'hq',
      packs: [assignment(id, { id: 'brokenpack01', files: pack.files }, 'nope.sfz')],
    });
    expect(result.fallbacks).toHaveLength(1);
    expect(result.fallbacks[0]).toMatchObject({ trackId: id, packId: 'brokenpack01' });
    expect(result.fallbacks[0]?.error).toContain('nope.sfz');
    expect(assigned(engine)?.size).toBe(0);
    engine.unlock();
    expect(live().sampler.trackIds).toContain(id);
    engine.dispose();
  });

  it('treats a pack file that maps no region as a fallback', async () => {
    const { engine } = await setup();
    const song = quarters(1);
    const files = {
      read: () => Promise.resolve(new TextEncoder().encode('// nothing here\n')),
    };
    const { fallbacks } = await engine.load(song, {
      tier: 'hq',
      packs: [assignment(trackOf(song), { id: 'emptypack001', files }, 'default.sfz')],
    });
    expect(fallbacks.map((entry) => entry.packId)).toEqual(['emptypack001']);
    engine.dispose();
  });

  it('does not read a failed pack again until its files object changes', async () => {
    const { engine } = await setup();
    const song = quarters(1);
    const id = trackOf(song);
    const broken = syntheticSfzPack();
    const options = (files: typeof broken.files): LoadOptions => ({
      tier: 'hq',
      packs: [assignment(id, { id: 'brokenpack01', files }, 'nope.sfz')],
    });
    const first = await engine.load(song, options(broken.files));
    const again = await engine.load(song, options(broken.files));
    expect(again.fallbacks).toEqual(first.fallbacks);
    expect(broken.reads.get('nope.sfz')).toBe(1);
    const reinstalled = syntheticSfzPack();
    await engine.load(song, options(reinstalled.files));
    expect(reinstalled.reads.get('nope.sfz')).toBe(1);
    engine.dispose();
  });

  /** A pack whose reads wait for `release()`, to hold a pack check open. */
  function gatedPack() {
    const pack = syntheticSfzPack();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      release,
      files: { ...pack.files, read: (path: string) => gate.then(() => pack.files.read(path)) },
    };
  }

  it('installs no assignments from a load that a newer load overtook', async () => {
    const { engine } = await setup();
    const song = quarters(1);
    const id = trackOf(song);
    const slow = gatedPack();
    const older = engine.load(song, {
      tier: 'hq',
      packs: [assignment(id, { id: 'slowpack0001', files: slow.files })],
    });
    const quick = syntheticSfzPack();
    await engine.load(song, {
      tier: 'hq',
      packs: [assignment(id, { id: 'quickpack001', files: quick.files })],
    });
    expect(assigned(engine)?.get(id)).toBe('quickpack001:default.sfz');
    slow.release();
    await older;
    expect(assigned(engine)?.get(id)).toBe('quickpack001:default.sfz');
    engine.dispose();
  });

  it('installs no assignments when the song unloads during the pack check', async () => {
    const { engine } = await setup();
    const song = quarters(1);
    const slow = gatedPack();
    const loading = engine.load(song, {
      tier: 'hq',
      packs: [assignment(trackOf(song), { id: 'slowpack0001', files: slow.files })],
    });
    engine.unload();
    slow.release();
    await loading;
    expect(assigned(engine)?.size).toBe(0);
    engine.dispose();
  });

  it('swaps only the changed tracks when the same score loads with different packs', async () => {
    const { engine } = await setup();
    let song = quarters(1);
    song = applyCommand(song, addTrack({ kind: 'fretted' })).score;
    const [a, b] = song.tracks.map((track) => track.id);
    if (!a || !b) throw new Error('two tracks expected');
    const one = syntheticSfzPack();
    const two = syntheticSfzPack();
    const options = (packs: ReturnType<typeof assignment>[]) =>
      ({ tier: 'hq', packs }) satisfies LoadOptions;
    await engine.load(
      song,
      options([
        assignment(a, { id: 'packone00001', files: one.files }),
        assignment(b, { id: 'packtwo00001', files: two.files }),
      ]),
    );
    expect([...(assigned(engine)?.keys() ?? [])].sort()).toEqual([a, b].sort());
    expect(one.reads.get('default.sfz')).toBe(1);
    expect(two.reads.get('default.sfz')).toBe(1);

    // Track b gets another SFZ of its pack; track a is the same assignment, so it is not read again.
    const result = await engine.load(
      song,
      options([
        assignment(a, { id: 'packone00001', files: one.files }),
        assignment(b, { id: 'packtwo00001', files: two.files }, 'alt.sfz'),
      ]),
    );
    expect(result.fallbacks).toEqual([]);
    expect(one.reads.get('default.sfz')).toBe(1);
    expect(two.reads.get('alt.sfz')).toBe(1);
    expect(assigned(engine)?.get(b)).toBe('packtwo00001:alt.sfz');

    // Dropping the assignment of b leaves a alone.
    await engine.load(song, options([assignment(a, { id: 'packone00001', files: one.files })]));
    expect([...(assigned(engine)?.keys() ?? [])]).toEqual([a]);
    expect(one.reads.get('default.sfz')).toBe(1);
    engine.dispose();
  });
});
