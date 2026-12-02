import { applyCommand, setTrackProperties } from '@reprise/model';
import type { Score } from '@reprise/model';
import { note, score } from '@reprise/model/testing';
import { describe, expect, it, vi } from 'vitest';

import { createAudioEngine, debugAudioEngine } from './engine';
import type { AudioEngineOptions, LoadOptions } from './engine';
import { drive, manualTicker } from './offline-driver';
import { Sf2Soundfont } from './sf2/soundfont';

const SAMPLE_RATE = 44_100;
const START = 0.1;
// Program 26 is the file's own change; 0 is the user's edit; 25 is the song's.
const FILE = 26;
const GM: LoadOptions = { tier: 'gm', packs: [] };
const SYNTHETIC = new URL('../test-fixtures/synthetic.sf2', import.meta.url);

let font: Promise<Sf2Soundfont> | undefined;
const synthetic = (): Promise<Sf2Soundfont> =>
  (font ??= fetch(SYNTHETIC)
    .then((response) => response.arrayBuffer())
    .then((bytes) => Sf2Soundfont.parse(new Uint8Array(bytes))));

/** Two 4/4 bars of quarters on program 25 (2 s each at 120 BPM), with an optional program change. */
function song(programAt?: { bar: number; beat: number; program: number }, eighths = false): Score {
  let builder = score().tempo(120).track('guitar', { program: 25 });
  for (let bar = 0; bar < 2; bar++) {
    builder = builder.bar();
    for (let beat = 0; beat < (eighths ? 8 : 4); beat++) {
      const change = programAt?.bar === bar && programAt.beat === beat;
      builder = builder.beat(
        eighths ? '8' : '4',
        [note(1, 3)],
        change ? { mix: { program: programAt.program } } : {},
      );
    }
  }
  return builder.build();
}

async function play(
  base: Score,
  edit: { at: number; program: number } | undefined,
  options: { loop?: boolean; engine?: Partial<AudioEngineOptions> } = {},
) {
  const context = new OfflineAudioContext({
    numberOfChannels: 2,
    length: Math.round(7 * SAMPLE_RATE),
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
    ...options.engine,
  });
  engine.setSoundfont(await synthetic());
  await engine.load(base, GM);
  const { sampler, bank } = debugAudioEngine(engine);
  if (!sampler || !bank) throw new Error('the engine is not live');
  const track = base.tracks[0];
  const first = base.masterBars[0];
  if (!track || !first) throw new Error('a track and a bar expected');
  if (options.loop !== false) engine.setLoop({ startBar: first.id, endBar: first.id });
  const seen: { when: number; instrument: unknown }[] = [];
  const cuts = [vi.spyOn(sampler, 'cancelFrom'), vi.spyOn(sampler, 'allNotesOff')];
  const at = sampler.instrumentAt.bind(sampler);
  vi.spyOn(sampler, 'instrumentAt').mockImplementation((id, when) => {
    const instrument = at(id, when);
    seen.push({ when, instrument });
    return instrument;
  });
  engine.unlock();
  engine.play();
  await drive(context, {
    tickers: [scheduler, frames],
    actions: edit
      ? [
          {
            at: edit.at,
            run: () => {
              void engine.load(
                applyCommand(
                  base,
                  setTrackProperties({ trackId: track.id }, { program: edit.program }),
                ).score,
                GM,
              );
            },
          },
        ]
      : [],
  });
  const edited = bank.instrument(track, edit?.program ?? track.program);
  const original = bank.instrument(track, track.program);
  const file = bank.instrument(track, FILE);
  const cut = cuts.some((spy) => spy.mock.calls.length > 0);
  engine.dispose();
  return { seen, edited, original, file, cut };
}

/** The instrument each note starting in `from` to `to` was started with: 'new', 'old', 'file' (program 26) or 'other'. */
const kinds = (
  run: Awaited<ReturnType<typeof play>>,
  from: number,
  to: number,
): Map<number, string> => {
  const out = new Map<number, string>();
  for (const { when, instrument } of run.seen) {
    if (when < from || when >= to) continue;
    out.set(
      Math.round(when * 1000),
      instrument === run.edited
        ? 'new'
        : instrument === run.original
          ? 'old'
          : instrument === run.file
            ? 'file'
            : 'other',
    );
  }
  return out;
};

const values = (map: Map<number, string>) => [...map.values()];

describe('a program edit during playback (#564)', () => {
  const WRAP = START + 2;

  it('plays the next pass with the edited program after an edit inside the look-ahead of the wrap', async () => {
    const run = await play(song(), { at: WRAP - 0.3, program: 0 });
    // The wrap's first note was handed out before the edit, with the old program (the look-ahead
    // cost); every note handed out after it has the new one, in the next pass and the one after.
    expect(values(kinds(run, WRAP - 0.01, WRAP + 0.01))).toEqual(['old']);
    expect(values(kinds(run, WRAP + 0.01, WRAP + 4 - 0.01))).toEqual(Array(7).fill('new'));
  });

  it('plays the same note list with and without the edit', async () => {
    const plain = await play(song(), undefined);
    const edit = await play(song(), { at: WRAP - 0.3, program: 0 });
    const times = (run: Awaited<ReturnType<typeof play>>) => run.seen.map(({ when }) => when);
    expect(times(edit)).toEqual(times(plain));
    // Nothing was cut or cancelled to put the program changes back.
    expect(edit.cut).toBe(false);
  });

  it('plays the edited program with an edit well before the wrap', async () => {
    const run = await play(song(), { at: START + 0.3, program: 0 });
    expect(values(kinds(run, START + 0.9, WRAP + 4 - 0.01))).toEqual(Array(10).fill('new'));
  });

  it('plays the edited program with an edit while stopped', async () => {
    const context = new OfflineAudioContext({
      numberOfChannels: 2,
      length: 1,
      sampleRate: SAMPLE_RATE,
    });
    const engine = createAudioEngine({
      context,
      scheduleMemory: (run) => {
        run();
      },
    });
    engine.setSoundfont(await synthetic());
    const base = song();
    await engine.load(base, GM);
    const track = base.tracks[0];
    if (!track) throw new Error('a track expected');
    await engine.load(
      applyCommand(base, setTrackProperties({ trackId: track.id }, { program: 0 })).score,
      GM,
    );
    const { sampler, bank } = debugAudioEngine(engine);
    expect(sampler?.instrumentAt(track.id, 5)).toBe(bank?.instrument(track, 0));
    engine.dispose();
  });

  it('keeps a program change of the file ahead of an edit at its own time and value', async () => {
    // The file switches to 26 on beat 3 (1.1 s), handed out from 0.6 s; the edit lands at 0.9 s,
    // which drops it on main.
    const base = song({ bar: 0, beat: 2, program: FILE });
    const run = await play(base, { at: START + 0.8, program: 0 }, { loop: false });
    // Notes handed out after the edit (from 1.6 s on) are the file's program, not the edit's.
    const after = values(kinds(run, 1.5, 4));
    expect(after.length).toBeGreaterThan(3);
    expect(after.every((kind) => kind === 'file')).toBe(true);
  });

  it('puts the new program back at the wrap after a file change ahead of it', async () => {
    // Eighths: the file switches to 26 on the last one of the pass (1.85 s), handed out from 1.35 s,
    // and the wrap (2.1 s) is handed out at 1.6 s. The edit at 1.65 s drops both, which are issued
    // again: the change, then the wrap's reset to the new program.
    const base = song({ bar: 0, beat: 7, program: FILE }, true);
    const run = await play(base, { at: START + 1.55, program: 0 });
    // The wrap's first notes were handed out before the edit; from 2.35 s the pass is the new one.
    expect(values(kinds(run, 2.34, 3.8))).toEqual(Array(6).fill('new'));
  });
});
