import { applyCommand, createTrack, setTrackProperties } from '@reprise/model';
import type { Id, Score } from '@reprise/model';
import { note, score } from '@reprise/model/testing';
import type { BeatSpec } from '@reprise/model/testing';
import { describe, expect, it, vi } from 'vitest';

import { createAudioEngine, debugAudioEngine } from './engine';
import type { InstrumentLoads, LoadOptions } from './engine';
import { drive, manualTicker } from './offline-driver';
import type { Instrument } from './sampler/sampler';
import { packInstrumentsOf } from './samples/provider-router';
import { Sf2Soundfont } from './sf2/soundfont';
import { signalOf, toneLevel } from './test/signal';
import { encodeWav, sine } from './sfz/test/encode';
import { GUITAR_SELECTION, syntheticGuitarPack } from './testing/synthetic-guitar-pack';
import { syntheticSfzPack } from './testing/synthetic-pack';

const SAMPLE_RATE = 44_100;
const MIB = 1024 * 1024;
const START = 0.1;
const SYNTHETIC = new URL('../test-fixtures/synthetic.sf2', import.meta.url);
/** The pack's sample is played at key 67 (string 1, fret 3) from a root of 60: seven semitones up. */
const PACK_HZ = 300;
const HEARD_HZ = PACK_HZ * 2 ** (7 / 12);

let font: Promise<Sf2Soundfont> | undefined;
function synthetic(): Promise<Sf2Soundfont> {
  font ??= fetch(SYNTHETIC)
    .then((response) => response.arrayBuffer())
    .then((bytes) => Sf2Soundfont.parse(new Uint8Array(bytes)));
  return font;
}

/** Quarters on string 1, fret 3, program 25, at 120 BPM, on `tracks` fretted tracks. */
function quarters(bars: number, beat?: (bar: number, beat: number) => BeatSpec, tracks = 1): Score {
  const { channel } = createTrack('fretted');
  let builder = score().tempo(120);
  for (let index = 0; index < tracks; index++) {
    builder = builder.track('guitar', { program: 25, channel });
    for (let bar = 0; bar < bars; bar++) {
      builder = builder.bar();
      for (let beatIndex = 0; beatIndex < 4; beatIndex++) {
        builder = builder.beat('4', [note(1, 3)], beat?.(bar, beatIndex) ?? {});
      }
    }
  }
  return builder.build();
}

const twoTracks = (): [Score, Id, Id] => {
  const song = quarters(1, undefined, 2);
  const [a, b] = song.tracks.map((track) => track.id);
  if (!a || !b) throw new Error('two tracks expected');
  return [song, a, b];
};

async function setup(seconds = 1, engineOptions: { hqBudgetBytes?: number } = {}) {
  const context = new OfflineAudioContext({
    numberOfChannels: 2,
    length: Math.round(seconds * SAMPLE_RATE),
    sampleRate: SAMPLE_RATE,
  });
  const scheduler = manualTicker();
  const frames = manualTicker();
  const engine = createAudioEngine({
    context,
    scheduleMemory: (run) => {
      run();
    },
    scheduler: scheduler.ticker,
    frames: frames.ticker,
    startLatency: START,
    ...engineOptions,
  });
  engine.setSoundfont(await synthetic());
  const render = (actions: { at: number; run: () => void }[] = []) =>
    drive(context, { tickers: [scheduler, frames], actions });
  const live = () => {
    const { sampler, source } = debugAudioEngine(engine);
    if (!sampler || !source) throw new Error('the engine is not live');
    return { sampler, source };
  };
  return { engine, render, live };
}

const packOptions = (
  assignments: {
    trackId: Id;
    files: ReturnType<typeof syntheticSfzPack>['files'];
    id?: string;
    path?: string;
  }[],
): LoadOptions => ({
  tier: 'hq',
  packs: assignments.map(({ trackId, files, id = 'packone00001', path = 'default.sfz' }) => ({
    trackId,
    pack: { id, files },
    entries: { default: path },
  })),
});

/** Whether an instrument plays the pack's samples: its regions name `sfz:` refs. */
function isPack(instrument: Instrument): boolean {
  const regions = instrument.regions.candidates(67, 100);
  return regions.length > 0 && regions.every((region) => region.sample.startsWith('sfz:'));
}

/** A pack instrument's resident id: the install number is the engine's. */
const residentOf = (path: string, id = 'packone00001'): unknown => {
  const matcher: unknown = expect.stringMatching(
    new RegExp(`^sfz:${id}@\\d+:${path.replaceAll('.', '\\.')}$`),
  );
  return matcher;
};

const level = (buffer: AudioBuffer, from = 0.15, to = 0.45) =>
  toneLevel(signalOf(buffer), HEARD_HZ, from, to);

describe('HQ tracks play their pack', () => {
  it('renders the pack sample and not the GM one', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack({ frequency: PACK_HZ });

    const gm = await setup();
    await gm.engine.load(song, { tier: 'gm', packs: [] });
    gm.engine.play();
    const gmLevel = level(await gm.render());
    gm.engine.dispose();

    const hq = await setup();
    await hq.engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    hq.engine.play();
    const hqBuffer = await hq.render();
    expect(level(hqBuffer)).toBeGreaterThan(0.004);
    expect(level(hqBuffer)).toBeGreaterThan(5 * gmLevel);
    const { residents } = hq.engine.memory();
    expect(residents).toEqual([residentOf('default.sfz')]);
    expect(packInstrumentsOf(residents, 'packone00001')).toEqual(['default.sfz']);
    expect(packInstrumentsOf(residents, 'otherpack001')).toEqual([]);
    hq.engine.dispose();
  });

  it('leaves a GM track on the soundfont beside it', async () => {
    const [song, a, b] = twoTracks();
    const pack = syntheticSfzPack();
    const { engine, live } = await setup();
    await engine.load(song, packOptions([{ trackId: a, files: pack.files }]));
    engine.unlock();
    const { sampler } = live();
    expect(isPack(sampler.instrumentAt(a, 0))).toBe(true);
    expect(isPack(sampler.instrumentAt(b, 0))).toBe(false);
    // The pack track no longer plans a soundfont preset; the GM track's samples are resident.
    expect(engine.memory().residents).toEqual(['gm:0:25', residentOf('default.sfz')]);
    engine.dispose();
  });

  it('keeps the pack through a beat’s program change, in the planner and the sink', async () => {
    const song = quarters(2, (bar, beat) =>
      bar === 1 && beat === 0 ? { mix: { program: 30 } } : {},
    );
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack({ frequency: PACK_HZ });
    const { engine, render, live } = await setup(3);
    await engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    // The planner never asked the soundfont for program 30.
    expect(engine.memory().residents).toEqual([residentOf('default.sfz')]);
    engine.play();
    const { sampler } = live();
    let after = false;
    // The change on bar 1 sounds at 2.1 s and the sink has queued it by 2.05 s.
    const buffer = await render([
      {
        at: 2.05,
        run: () => {
          after = isPack(sampler.instrumentAt(id, 2.2));
        },
      },
    ]);
    expect(after).toBe(true);
    expect(level(buffer, 2.11, 2.19)).toBeGreaterThan(0.004);
    engine.dispose();
  });

  it('keeps the pack through a loop wrap and a stop', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const bar = song.masterBars[0]?.id ?? '';
    const pack = syntheticSfzPack({ frequency: PACK_HZ });
    const { engine, render, live } = await setup(3);
    await engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    engine.unlock();
    const { sampler } = live();
    const given: Instrument[] = [];
    const original = sampler.setInstrument.bind(sampler);
    vi.spyOn(sampler, 'setInstrument').mockImplementation((track, instrument, at) => {
      if (track === id) given.push(instrument);
      original(track, instrument, at);
    });
    engine.setLoop({ startBar: bar, endBar: bar });
    engine.play();
    const buffer = await render([
      {
        at: 2.6,
        run: () => {
          engine.stop();
        },
      },
    ]);
    // Each run start, loop wrap and the stop reset the baseline, and each puts the pack back.
    expect(given.length).toBeGreaterThanOrEqual(3);
    expect(given.every(isPack)).toBe(true);
    expect(isPack(sampler.instrumentAt(id, 3))).toBe(true);
    expect(level(buffer, 2.15, 2.45)).toBeGreaterThan(0.004);
    engine.dispose();
  });
});

describe('a same-score load with other packs', () => {
  it('swaps only the changed track and reports its decode', async () => {
    const [song, a, b] = twoTracks();
    const one = syntheticSfzPack();
    const two = syntheticSfzPack();
    const { engine, live } = await setup();
    await engine.load(
      song,
      packOptions([
        { trackId: a, files: one.files, id: 'packone00001' },
        { trackId: b, files: two.files, id: 'packtwo00001' },
      ]),
    );
    engine.unlock();
    const { sampler } = live();
    const untouched = sampler.instrumentAt(a, 0);
    const before = sampler.instrumentAt(b, 0);
    const loads: InstrumentLoads[] = [];
    engine.on('instrumentLoads', (current) => loads.push(current));

    await engine.load(
      song,
      packOptions([
        { trackId: a, files: one.files, id: 'packone00001' },
        { trackId: b, files: two.files, id: 'packtwo00001', path: 'alt.sfz' },
      ]),
    );
    expect(sampler.instrumentAt(a, 0)).toBe(untouched);
    expect(sampler.instrumentAt(b, 0)).not.toBe(before);
    expect(isPack(sampler.instrumentAt(b, 0))).toBe(true);
    expect(loads.some((current) => b in current)).toBe(true);
    expect(loads.some((current) => a in current)).toBe(false);
    expect(engine.memory().residents).toContainEqual(residentOf('alt.sfz', 'packtwo00001'));

    // Without its assignment the track is GM again.
    await engine.load(song, packOptions([{ trackId: a, files: one.files, id: 'packone00001' }]));
    expect(isPack(sampler.instrumentAt(b, 0))).toBe(false);
    expect(isPack(sampler.instrumentAt(a, 0))).toBe(true);
    engine.dispose();
  });

  it('plays a reinstalled pack, a new files object under the same id', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const first = syntheticSfzPack({ frequency: 200 });
    const second = syntheticSfzPack({ frequency: PACK_HZ });
    const { engine, render, live } = await setup();
    await engine.load(song, packOptions([{ trackId: id, files: first.files }]));
    await engine.load(song, packOptions([{ trackId: id, files: second.files }]));
    engine.play();
    expect(live().sampler.instrumentAt(id, 0)).toBeDefined();
    expect(level(await render())).toBeGreaterThan(0.004);
    engine.dispose();
  });
});

describe('a pack that cannot load', () => {
  it('plays GM when the SFZ is missing', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack({ frequency: PACK_HZ });
    const { engine, render, live } = await setup();
    const result = await engine.load(
      song,
      packOptions([{ trackId: id, files: pack.files, path: 'nope.sfz' }]),
    );
    expect(result.fallbacks.map((entry) => entry.trackId)).toEqual([id]);
    engine.play();
    const buffer = await render();
    expect(isPack(live().sampler.instrumentAt(id, 0))).toBe(false);
    expect(level(buffer)).toBeLessThan(0.002);
    engine.dispose();
  });

  it('plays GM when a sample file is missing, and still resolves', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack();
    const files = {
      ...pack.files,
      read: (path: string) =>
        path === 'samples/a.wav' ? Promise.reject(new Error('gone')) : pack.files.read(path),
    };
    const { engine, live } = await setup();
    const result = await engine.load(song, packOptions([{ trackId: id, files }]));
    expect(result.fallbacks).toHaveLength(1);
    expect(result.fallbacks[0]).toMatchObject({ trackId: id, packId: 'packone00001' });
    expect(result.fallbacks[0]?.error).toContain('gone');
    engine.unlock();
    expect(isPack(live().sampler.instrumentAt(id, 0))).toBe(false);
    expect(debugAudioEngine(engine).assignments?.size).toBe(0);
    expect(engine.memory().residents).toEqual(['gm:0:25']);
    engine.dispose();
  });
});

describe('the HQ budget', () => {
  it('counts the pack’s buffers in the memory report and the budget of the tier', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack({ sampleRate: 22_050 });
    const { engine, live } = await setup(1, { hqBudgetBytes: 1024 * 1024 });
    await engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    await engine.settled();
    const report = engine.memory();
    expect(report.budgetBytes).toBe(1024 * 1024);
    // 0.1 s of mono Float32 at 22,050 Hz.
    expect(report.decodedBytes).toBe(Math.round(0.1 * 22_050) * 4);
    expect(live().source.counters.pinnedEvictions).toBe(0);
    engine.dispose();
  });

  it('evicts under real pressure: two packs that do not fit one budget', async () => {
    const [song, a, b] = twoTracks();
    const one = syntheticSfzPack({ sampleRate: 22_050 });
    const two = syntheticSfzPack({ sampleRate: 22_050 });
    // One pack's sample is 8,820 bytes: room for one of the two.
    const { engine, live } = await setup(1, { hqBudgetBytes: 10_000 });
    await engine.load(
      song,
      packOptions([
        { trackId: a, files: one.files, id: 'packone00001' },
        { trackId: b, files: two.files, id: 'packtwo00001' },
      ]),
    );
    expect(live().source.counters.evictions).toBeGreaterThan(0);
    expect(engine.memory().decodedBytes).toBeLessThanOrEqual(10_000);
    engine.dispose();
  });

  it('caps the GM tier at 80 MiB whatever the setting, and reports the effective budget', async () => {
    const song = quarters(1);
    const { engine } = await setup(1, { hqBudgetBytes: 300 * MIB });
    await engine.load(song, { tier: 'gm', packs: [] });
    expect(engine.memory().budgetBytes).toBe(80 * MIB);
    engine.setMemoryBudget(1024 * MIB);
    expect(engine.memory().budgetBytes).toBe(80 * MIB);
    engine.setMemoryBudget(64 * MIB);
    expect(engine.memory().budgetBytes).toBe(64 * MIB);
    await engine.load(song, { tier: 'hq', packs: [] });
    expect(engine.memory().budgetBytes).toBe(64 * MIB);
    engine.setMemoryBudget(1024 * MIB);
    expect(engine.memory().budgetBytes).toBe(1024 * MIB);
    expect(() => {
      engine.setMemoryBudget(Number.NaN);
    }).toThrow(RangeError);
    expect(() => {
      engine.setMemoryBudget(-1);
    }).toThrow(RangeError);
    engine.dispose();
  });

  it('stores a budget set before the sound bank and applies it', async () => {
    const context = new OfflineAudioContext({
      numberOfChannels: 2,
      length: 441,
      sampleRate: 44_100,
    });
    const engine = createAudioEngine({
      context,
      scheduleMemory: (run) => {
        run();
      },
    });
    engine.setMemoryBudget(50 * MIB);
    expect(engine.memory().budgetBytes).toBe(50 * MIB);
    engine.setSoundfont(await synthetic());
    expect(engine.memory().budgetBytes).toBe(50 * MIB);
    engine.dispose();
  });

  it('lowering the budget evicts at once and sets shortfall; raising it warms the song again', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack({ sampleRate: 22_050 });
    const { engine } = await setup(1, { hqBudgetBytes: 1024 * 1024 });
    await engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    await engine.settled();
    const full = engine.memory();
    expect(full.decodedBytes).toBeGreaterThan(0);
    expect(full.shortfall).toBe(false);

    engine.setMemoryBudget(1000);
    const lowered = engine.memory();
    expect(lowered.budgetBytes).toBe(1000);
    expect(lowered.decodedBytes).toBeLessThanOrEqual(1000);
    expect(lowered.shortfall).toBe(true);

    engine.setMemoryBudget(1024 * 1024);
    await engine.settled();
    expect(engine.memory().decodedBytes).toBe(full.decodedBytes);
    // The raise restored everything the song uses, so nothing is short any more.
    expect(engine.memory().shortfall).toBe(false);
    engine.dispose();
  });

  it('lists the residents the song does not use and frees them on request', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack({ sampleRate: 22_050 });
    const { engine } = await setup(1, { hqBudgetBytes: 1024 * 1024 });
    await engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    await engine.settled();
    expect(engine.memory().unused).toEqual([]);
    expect(engine.unloadUnused()).toBe(0);

    const residents = engine.memory().residents;
    engine.unload();
    expect(engine.memory().unused).toEqual(residents);
    expect(engine.unloadUnused()).toBe(residents.length);
    expect(engine.memory()).toMatchObject({ residents: [], unused: [], decodedBytes: 0 });
    expect(engine.unloadUnused()).toBe(0);
    engine.dispose();
  });

  it('frees the pack at once when the song goes back to GM', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack();
    const { engine } = await setup(1, { hqBudgetBytes: 1024 * 1024 });
    await engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    expect(engine.memory().residents).toContainEqual(residentOf('default.sfz'));
    await engine.load(song, { tier: 'gm', packs: [] });
    expect(engine.memory().residents).toEqual(['gm:0:25']);
    engine.dispose();
  });
});

/** A pack whose reads of the listed files wait for `release()`. */
function gated(pack: ReturnType<typeof syntheticSfzPack>, gatedPaths: string[]) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release,
    files: {
      ...pack.files,
      read: (path: string) =>
        gatedPaths.includes(path) ? gate.then(() => pack.files.read(path)) : pack.files.read(path),
    },
  };
}

describe('a load that is overtaken', () => {
  it('does not decode the old song when it is unloaded during the recovery', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack();
    let reads = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const files = {
      ...pack.files,
      // Every read of the sample fails, the recovery's probe after the gate.
      read: (path: string) => {
        if (path !== 'samples/a.wav') return pack.files.read(path);
        reads += 1;
        if (reads === 1) return Promise.reject(new Error('gone'));
        return gate.then(() => Promise.reject(new Error('gone')));
      },
    };
    const { engine } = await setup();
    const loading = engine.load(song, packOptions([{ trackId: id, files }]));
    await vi.waitFor(() => {
      expect(reads).toBe(2);
    });
    engine.unload({ evict: true });
    release();
    await loading.catch(() => undefined);
    await engine.settled();
    // The probe's own fetch may land after the unload as a leftover (the manager lets a fetch in
    // flight finish); the old song must not have been decoded again.
    expect(engine.memory().residents.filter((id) => id.startsWith('gm:'))).toEqual([]);
    expect(debugAudioEngine(engine).assignments?.size).toBe(0);
    engine.dispose();
  });

  it('never routes a new install through a stale check over the old files', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const old = syntheticSfzPack({ frequency: 200 });
    const next = syntheticSfzPack({ frequency: PACK_HZ });
    const slow = gated(old, ['default.sfz']);
    const { engine } = await setup();
    const first = engine.load(song, packOptions([{ trackId: id, files: slow.files }]));
    await engine.load(song, packOptions([{ trackId: id, files: next.files }]));
    slow.release();
    await first;
    // Served from the known install; every sample must still come from the new files.
    engine.unload({ evict: true });
    await engine.load(song, packOptions([{ trackId: id, files: next.files }]));
    expect(old.reads.get('samples/a.wav')).toBeUndefined();
    expect(next.reads.get('samples/a.wav')).toBeGreaterThanOrEqual(1);
    expect(debugAudioEngine(engine).packs).toHaveLength(1);
    engine.dispose();
  });

  it('keeps an in-flight fetch of the old install out of the new one', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const old = syntheticSfzPack({ frequency: 200 });
    const next = syntheticSfzPack({ frequency: PACK_HZ });
    const slow = gated(old, ['samples/a.wav']);
    const { engine, render } = await setup();
    const first = engine.load(song, packOptions([{ trackId: id, files: slow.files }]));
    await vi.waitFor(() => {
      expect(old.reads.get('default.sfz')).toBe(1);
    });
    await engine.load(song, packOptions([{ trackId: id, files: next.files }]));
    slow.release();
    await first.catch(() => undefined);
    await engine.settled();
    engine.play();
    expect(level(await render())).toBeGreaterThan(0.004);
    engine.dispose();
  });

  it('plays a pack reinstalled after it was removed', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const old = syntheticSfzPack({ frequency: 200 });
    const next = syntheticSfzPack({ frequency: PACK_HZ });
    const { engine, render } = await setup();
    await engine.load(song, packOptions([{ trackId: id, files: old.files }]));
    await engine.load(song, { tier: 'gm', packs: [] });
    await engine.settled();
    await engine.load(song, packOptions([{ trackId: id, files: next.files }]));
    engine.play();
    expect(level(await render())).toBeGreaterThan(0.004);
    engine.dispose();
  });
});

describe('a track that leaves its pack in a timeline-neutral load (#564)', () => {
  it('plays the GM instrument again', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack({ frequency: PACK_HZ });
    const { engine, live } = await setup();
    await engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    expect(isPack(live().sampler.instrumentAt(id, 5))).toBe(true);
    // A channel edit is timeline-neutral; the load drops the track's pack.
    const edited = applyCommand(
      song,
      setTrackProperties({ trackId: id }, { channel: { volume: 50 } }),
    ).score;
    await engine.load(edited, { tier: 'gm', packs: [] });
    const { sampler, bank } = debugAudioEngine(engine);
    const track = edited.tracks[0];
    if (!track) throw new Error('a track expected');
    expect(isPack(live().sampler.instrumentAt(id, 5))).toBe(false);
    expect(sampler?.instrumentAt(id, 5)).toBe(bank?.instrument(track, track.program));
    engine.dispose();
  });
});

describe('a load that waits for a pack', () => {
  it('lets a preview of a new track through, and plays nothing of the old song', async () => {
    const [first] = [quarters(1)];
    const [song, a, b] = twoTracks();
    const pack = syntheticSfzPack({ frequency: PACK_HZ });
    const slow = gated(pack, ['default.sfz']);
    const { engine, render } = await setup();
    await engine.load(first, { tier: 'gm', packs: [] });
    const states: string[] = [];
    engine.on('state', (state) => states.push(state));
    const loading = engine.load(song, packOptions([{ trackId: a, files: slow.files }]));
    expect(() => {
      engine.previewNote(b, { string: 1, fret: 3 });
    }).not.toThrow();
    engine.play();
    expect(states).not.toContain('playing');
    slow.release();
    await loading;
    await vi.waitFor(() => {
      expect(states).toContain('playing');
    });
    await render();
    engine.dispose();
  });

  it('plays the pack for a preview on an attached HQ track', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack({ frequency: PACK_HZ });
    const { engine, render } = await setup();
    await engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    engine.previewNote(id, { string: 1, fret: 3 });
    await engine.settled();
    const buffer = await render();
    expect(level(buffer, 0.01, 0.1)).toBeGreaterThan(0.004);
    engine.dispose();
  });
});

describe('two SFZ files of one install', () => {
  it('play their own samples, with no fallback', async () => {
    const [song, a, b] = twoTracks();
    const pack = syntheticSfzPack({ frequency: PACK_HZ });
    const { engine, live } = await setup();
    const result = await engine.load(
      song,
      packOptions([
        { trackId: a, files: pack.files, path: 'default.sfz' },
        { trackId: b, files: pack.files, path: 'alt.sfz' },
      ]),
    );
    expect(result.fallbacks).toEqual([]);
    engine.unlock();
    const { sampler } = live();
    const sampleOf = (id: Id) =>
      sampler.instrumentAt(id, 0).regions.candidates(67, 100)[0]?.sample ?? '';
    expect(sampleOf(a)).toMatch(/\/samples\/a\.wav$/);
    expect(sampleOf(b)).toMatch(/\/samples\/b\.wav$/);
    expect(debugAudioEngine(engine).packs).toHaveLength(1);
    expect(engine.memory().residents).toEqual([residentOf('alt.sfz'), residentOf('default.sfz')]);
    engine.dispose();
  });
});

describe('a deferred play', () => {
  const stateLog = (engine: ReturnType<typeof createAudioEngine>) => {
    const states: string[] = [];
    engine.on('state', (state) => states.push(state));
    return states;
  };

  it('does not wait on an overtaken read, even one that never settles', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const stuck = gated(syntheticSfzPack(), ['default.sfz']);
    const { engine } = await setup();
    const states = stateLog(engine);
    void engine.load(song, packOptions([{ trackId: id, files: stuck.files }]));
    await engine.load(song, { tier: 'gm', packs: [] });
    engine.play();
    expect(states).toContain('playing');
    engine.dispose();
  });

  it('is cancelled by stop and by pause', async () => {
    for (const cut of ['stop', 'pause'] as const) {
      const song = quarters(1);
      const id = song.tracks[0]?.id ?? '';
      const slow = gated(syntheticSfzPack(), ['default.sfz']);
      const { engine } = await setup();
      const states = stateLog(engine);
      const loading = engine.load(song, packOptions([{ trackId: id, files: slow.files }]));
      engine.play();
      engine[cut]();
      slow.release();
      await loading;
      expect(states).not.toContain('playing');
      engine.dispose();
    }
  });
});

describe('a transient pack failure', () => {
  it('is retried when the song is opened again', async () => {
    const song = quarters(1);
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticSfzPack();
    let failing = true;
    const files = {
      ...pack.files,
      read: (path: string) =>
        failing && path === 'default.sfz'
          ? Promise.reject(new Error('ipc'))
          : pack.files.read(path),
    };
    const { engine, live } = await setup();
    const first = await engine.load(song, packOptions([{ trackId: id, files }]));
    expect(first.fallbacks).toHaveLength(1);
    failing = false;
    engine.unload();
    const second = await engine.load(song, packOptions([{ trackId: id, files }]));
    expect(second.fallbacks).toEqual([]);
    engine.unlock();
    expect(isPack(live().sampler.instrumentAt(id, 0))).toBe(true);
    engine.dispose();
  });
});

describe('the pack bookkeeping', () => {
  it('drops a pack from the router when its assignment goes', async () => {
    const [song, a, b] = twoTracks();
    const one = syntheticSfzPack();
    const two = syntheticSfzPack();
    const { engine } = await setup();
    await engine.load(
      song,
      packOptions([
        { trackId: a, files: one.files, id: 'packone00001' },
        { trackId: b, files: two.files, id: 'packtwo00001' },
      ]),
    );
    expect(debugAudioEngine(engine).packs).toHaveLength(2);
    await engine.load(song, packOptions([{ trackId: a, files: one.files, id: 'packone00001' }]));
    expect(debugAudioEngine(engine).packs).toEqual([expect.stringMatching(/^packone00001@/)]);
    engine.dispose();
  });

  it('reads one SFZ once for tracks that share it and for overlapping loads', async () => {
    const [song, a, b] = twoTracks();
    const pack = syntheticSfzPack();
    const slow = gated(pack, ['default.sfz']);
    const { engine } = await setup();
    const options = packOptions([
      { trackId: a, files: slow.files },
      { trackId: b, files: slow.files },
    ]);
    const first = engine.load(song, options);
    const second = engine.load(song, options);
    slow.release();
    await Promise.all([first, second]);
    expect(pack.reads.get('default.sfz')).toBe(1);
    engine.dispose();
  });
});

describe('a Swagbass-sized pack with seven GM tracks', () => {
  const MIB = 1024 * 1024;

  it(
    'stays under the HQ budget, and reports its load time and resident bytes',
    { timeout: 120_000 },
    async () => {
      // 254 files of 4.3 s mono at 44.1 kHz: 184 MiB decoded, the shape WP-090 measured for Swagbass.
      const rate = 44_100;
      const wav = encodeWav([sine(110, rate, 4.3)], rate);
      const lines: string[] = [];
      for (let key = 0; key < 127; key++) {
        for (const [lo, hi] of [
          [1, 63],
          [64, 127],
        ] as const) {
          lines.push(
            `<region> sample=s/${String(key)}-${String(lo)}.wav lokey=${String(key)} hikey=${String(key)} lovel=${String(lo)} hivel=${String(hi)} pitch_keycenter=${String(key)}`,
          );
        }
      }
      const sfz = new TextEncoder().encode(lines.join('\n'));
      const files = {
        read: (path: string) =>
          path === 'default.sfz'
            ? Promise.resolve(sfz)
            : path.startsWith('s/')
              ? Promise.resolve(wav)
              : Promise.reject(new Error(`No file ${path}`)),
        size: (path: string) => (path.startsWith('s/') ? wav.length : undefined),
      };

      // Track 0 plays every fret on every string, reaching 48 keys and 96 of the pack's files; seven
      // more play one note.
      let builder = score().tempo(120).track('guitar', { program: 25 });
      for (let bar = 0; bar < 6; bar++) {
        builder = builder.bar();
        for (let beat = 0; beat < 4; beat++) {
          const fret = bar * 4 + beat;
          builder = builder.beat(
            '4',
            [1, 2, 3, 4, 5, 6].map((string) => note(string, fret)),
          );
        }
      }
      for (let index = 0; index < 7; index++) {
        builder = builder.track('guitar', { program: 25 + index });
        for (let bar = 0; bar < 6; bar++) {
          builder = builder.bar();
          for (let beat = 0; beat < 4; beat++) builder = builder.beat('4', [note(1, 3)]);
        }
      }
      const song = builder.build();
      const hq = song.tracks[0]?.id ?? '';
      const { engine, live } = await setup(1);
      const started = performance.now();
      const result = await engine.load(song, packOptions([{ trackId: hq, files }]));
      const opened = performance.now() - started;
      await engine.settled();
      const settled = performance.now() - started;
      const report = engine.memory();
      const pack = packInstrumentsOf(report.residents, 'packone00001');
      console.info(
        `HQ track measured: ${String(Math.round(opened))} ms until load resolved, ${String(Math.round(settled))} ms until warm, ` +
          `${(report.decodedBytes / MIB).toFixed(1)} MiB resident of ${String(report.budgetBytes / MIB)} MiB ` +
          `(${String(pack.length)} pack instrument, ${String(report.residents.length - pack.length)} GM), ` +
          `${String(live().source.counters.fetches)} fetches`,
      );
      expect(result.fallbacks).toEqual([]);
      expect(pack).toEqual(['default.sfz']);
      expect(report.residents).toContain('gm:0:25');
      expect(report.decodedBytes).toBeLessThanOrEqual(300 * MIB);
      expect(live().source.counters.pinnedEvictions).toBe(0);
      engine.dispose();
    },
  );
});

describe('an HQ track and its legato regions', () => {
  it('plays the legato region of a pack on a hammer-on, and the attack on a plain note', async () => {
    const { key, tones } = GUITAR_SELECTION.legato;
    const song = score()
      .tempo(120)
      .track('guitar', { program: 25, tuning: [key] })
      .bar()
      .beat('4', [note(1, 0)])
      .beat('4', [note(1, 0, { hammerPull: true })])
      .rest('2')
      .build();
    const id = song.tracks[0]?.id ?? '';
    const pack = syntheticGuitarPack({ selection: true });
    const { engine, render } = await setup(1.5);
    await engine.load(song, packOptions([{ trackId: id, files: pack.files }]));
    engine.play();
    const signal = signalOf(await render());
    // Beats at START and START + 0.5 s.
    expect(toneLevel(signal, tones[0], 0.15, 0.45)).toBeGreaterThan(0.004);
    expect(toneLevel(signal, tones[1], 0.15, 0.45)).toBeLessThan(0.001);
    expect(toneLevel(signal, tones[1], 0.65, 0.95)).toBeGreaterThan(0.004);
    // The first note's release tail is still in the window, so the attack tone is only small.
    expect(toneLevel(signal, tones[0], 0.75, 0.95)).toBeLessThan(
      toneLevel(signal, tones[1], 0.75, 0.95) / 5,
    );
    engine.dispose();
  });
});
