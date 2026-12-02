import { SCHEDULER_LOOKAHEAD } from '@reprise/audio';
import { debugAudioEngine } from '@reprise/audio/testing';
import { write } from '@reprise/formats';
import { note, score } from '@reprise/model/testing';
import { describe, expect, it, vi } from 'vitest';

import { createAudioService } from '@/app/audio/audio-service';
import { createAppServices } from '@/app/services';
import { fetchSyntheticSf2 } from '@/test/assets';
import { drive, manualTicker } from '@/test/offline';
import { createTestSettings } from '@/test/settings-backend';
import { fakePlatform } from '@/test/services';

import { createSpeedTrainer } from './speed-trainer-store';

const SAMPLE_RATE = 44_100;
const START = 0.1;
/** The scheduler's lookahead and one driver step (1024 frames), which bound how early the event is. */
const LOOKAHEAD = SCHEDULER_LOOKAHEAD;
const STEP = 1024 / SAMPLE_RATE;

const synthetic = fetchSyntheticSf2();

/** Four bars of quarter notes at 120 BPM, so a pass of bar 2 is 2 s at 100 percent. */
function quarters() {
  let builder = score().tempo(120).track('guitar', { program: 25 });
  for (let bar = 0; bar < 4; bar++) {
    builder = builder.bar();
    for (let beat = 0; beat < 4; beat++) builder = builder.beat('4', [note(1, 3)]);
  }
  return builder.build();
}

/** One 4.6 s offline render of pass 1 at 100 percent and the passes after at 200 percent. */
async function render(step: 'trainer' | 'microtask' | 'press') {
  const scheduler = manualTicker();
  const frames = manualTicker();
  const context = new OfflineAudioContext({
    numberOfChannels: 2,
    length: Math.round(4.6 * SAMPLE_RATE),
    sampleRate: SAMPLE_RATE,
  });
  const services = createAppServices({
    platform: fakePlatform(),
    settings: createTestSettings(),
    audio: (playback) =>
      createAudioService({
        playback,
        loadSoundfont: () => synthetic,
        createContext: () => context,
        scheduler: scheduler.ticker,
        frames: frames.ticker,
        startLatency: START,
        defer: (run) => {
          run();
        },
      }),
  });
  const { bytes } = await write(quarters(), 'reprise');
  await services.document.getState().openBytes('song.reprise', bytes);
  await services.audio.settled();
  services.audio.unlock();
  const bar = services.document.getState().score?.masterBars[1];
  if (!bar) throw new Error('bar 2 expected');
  services.audio.setLoop({ startBar: bar.id, endBar: bar.id });

  const { sampler } = debugAudioEngine(services.audio.debug().engine);
  if (!sampler) throw new Error('the audio service is not running');
  const onsets: { when: number; due: number; calledAt: number; cancelled: boolean }[] = [];
  const noteOn = sampler.noteOn.bind(sampler);
  vi.spyOn(sampler, 'noteOn').mockImplementation((id, request) => {
    onsets.push({
      when: request.when,
      due: request.due ?? request.when,
      calledAt: context.currentTime,
      cancelled: false,
    });
    return noteOn(id, request);
  });
  // A re-plan takes back what is due at or after its cut (#547): those onsets are not heard.
  const cancelFrom = sampler.cancelFrom.bind(sampler);
  vi.spyOn(sampler, 'cancelFrom').mockImplementation((when) => {
    for (const onset of onsets) if (onset.due >= when) onset.cancelled = true;
    cancelFrom(when);
  });
  const loops: { when: number; arrivedAt: number }[] = [];
  services.playback.subscribe((state, previous) => {
    if (state.lastLoop && state.lastLoop !== previous.lastLoop) {
      loops.push({ when: state.lastLoop.when, arrivedAt: context.currentTime });
    }
  });

  const trainer = createSpeedTrainer(services);
  const published: { stepIndex: number; at: number }[] = [];
  trainer.subscribe((state) => {
    published.push({ stepIndex: state.stepIndex, at: context.currentTime });
  });
  const recorded = vi.spyOn(services.practice.getState(), 'recordStep');
  if (step !== 'microtask') {
    trainer
      .getState()
      .setConfig({ unit: 'percent', start: 100, step: 100, target: 200, repsPerStep: 1 });
    trainer.getState().start();
  } else {
    // The step the trainer must not take: after the event's notification, from a microtask.
    services.audio.setTempo('percent', 100);
    services.playback.subscribe((state, previous) => {
      if (state.lastLoop && state.lastLoop !== previous.lastLoop && loops.length === 1) {
        queueMicrotask(() => {
          services.audio.setTempo('percent', 200);
        });
      }
    });
    services.audio.stop();
    services.audio.play();
  }
  // The press, after the first loop event has arrived and before its wrap is heard.
  let atWrap = { recorded: 0, stepIndex: -1, tempo: services.playback.getState().settings.tempo };
  const actions =
    step === 'press'
      ? [
          {
            at: START + 2 - 0.2,
            run: () => {
              trainer.getState().markMissed();
            },
          },
          {
            // The wrap is heard at 2.1 s: the pass it ends was marked missed, so nothing is recorded.
            at: START + 2 + 0.3,
            run: () => {
              atWrap = {
                recorded: recorded.mock.calls.length,
                stepIndex: trainer.getState().stepIndex,
                tempo: services.playback.getState().settings.tempo,
              };
            },
          },
        ]
      : [];
  await drive(context, { tickers: [scheduler, frames], actions });
  services.dispose();

  const first = loops[0];
  if (!first) throw new Error('no loop event');
  const whens = onsets.filter((onset) => !onset.cancelled).map((onset) => onset.when);
  return {
    first,
    onsets,
    status: trainer.getState().status,
    published,
    atWrap,
    before: whens.filter((when) => when < first.when - 1e-6),
    after: whens.filter((when) => when >= first.when - 1e-6),
  };
}

const gaps = (times: number[]) => times.slice(1).map((time, index) => time - (times[index] ?? 0));

describe('the speed trainer on the real engine', () => {
  it('gives the new tempo to the first note of the next pass, applied from the loop event', async () => {
    const { first, onsets, status, before, after } = await render('trainer');

    // Pass 1 at 100 percent: a note every 0.5 s.
    expect(before.length).toBeGreaterThanOrEqual(4);
    for (const gap of gaps(before)) expect(gap).toBeCloseTo(0.5, 3);
    // The wrap is the first note of pass 2, which already plays at 200 percent.
    expect(after[0]).toBeCloseTo(first.when, 3);
    expect(after.length).toBeGreaterThanOrEqual(8);
    for (const gap of gaps(after)) expect(gap).toBeCloseTo(0.25, 3);
    expect(status).toBe('done');
    // Nothing was scheduled in the past.
    for (const onset of onsets) expect(onset.when).toBeGreaterThanOrEqual(onset.calledAt - 1e-6);
    // The event fires ahead of the wrap, by at most the lookahead plus one scheduler tick.
    const lead = first.when - first.arrivedAt;
    expect(lead).toBeGreaterThan(0);
    expect(lead).toBeLessThanOrEqual(LOOKAHEAD + STEP + 1e-6);
    console.info(`speed trainer loop event lead: ${(lead * 1000).toFixed(1)} ms`);
  });

  it('publishes the step when the wrap is heard, not when the loop event arrives (#547)', async () => {
    const { first, published } = await render('trainer');
    const changed = published.find(
      (entry, index) => entry.stepIndex !== published[index - 1]?.stepIndex && index > 0,
    );
    if (!changed) throw new Error('the step never changed');
    expect(first.arrivedAt).toBeLessThan(first.when - 0.1);
    // At the first frame after the wrap, within one driver step of it.
    expect(changed.at).toBeGreaterThanOrEqual(first.when - 1e-6);
    expect(changed.at).toBeLessThan(first.when + STEP + 1e-6);
  });

  it('takes a step back when the ending pass is marked missed before its wrap is heard', async () => {
    const { first, onsets, status, atWrap } = await render('press');

    expect(first.arrivedAt).toBeLessThan(first.when - 0.2);
    expect(first.when - first.arrivedAt).toBeLessThanOrEqual(LOOKAHEAD + STEP + 1e-6);
    expect(atWrap.stepIndex).toBe(0);
    expect(atWrap.tempo).toEqual({ mode: 'percent', value: 100 });
    expect(atWrap.recorded).toBe(0);
    expect(status).not.toBe('idle');
    // The take-back re-plans from the wrap (the ending pass already plays at 100 percent), so
    // every note heard from the wrap on is at 100 percent again: the first pass's 0.25 s gaps,
    // handed out for the wrap's start, were taken back.
    const heard = onsets.filter((onset) => !onset.cancelled).map((onset) => onset.when);
    const fromWrap = heard.filter((when) => when >= first.when - 1e-6 && when < first.when + 1.9);
    expect(fromWrap[0]).toBeCloseTo(first.when, 3);
    expect(fromWrap.length).toBeGreaterThanOrEqual(4);
    for (const gap of gaps(fromWrap)) expect(gap).toBeCloseTo(0.5, 3);
    expect(onsets.some((onset) => onset.cancelled)).toBe(true);
  });

  it('re-times the ending pass from the cut when the step runs after the notification, from a microtask', async () => {
    const { before } = await render('microtask');

    // The step missed the boundary: the pass was already handed out at the old tempo. The re-plan
    // (#547) re-times its tail from 50 ms on instead, so a gap in `before` is no longer 0.5: the
    // trainer path keeps every gap of the ending pass at 0.5.
    expect(gaps(before).some((gap) => Math.abs(gap - 0.5) > 1e-3)).toBe(true);
  });
});

/**
 * A trainer run (100 percent, steps of 10 to 130, a pass of bar 2 is 2 s) on the real engine, and
 * the user changing a control at `at`, 1.3 s or 1.7 s in: the re-plan the control starts can
 * deliver the loop event inside the call (#547).
 */
async function userChange(
  at: number,
  change: (services: ReturnType<typeof createAppServices>) => void,
) {
  const scheduler = manualTicker();
  const frames = manualTicker();
  const context = new OfflineAudioContext({
    numberOfChannels: 2,
    length: Math.round(5 * SAMPLE_RATE),
    sampleRate: SAMPLE_RATE,
  });
  const services = createAppServices({
    platform: fakePlatform(),
    settings: createTestSettings(),
    audio: (playback) =>
      createAudioService({
        playback,
        loadSoundfont: () => synthetic,
        createContext: () => context,
        scheduler: scheduler.ticker,
        frames: frames.ticker,
        startLatency: START,
        defer: (run) => {
          run();
        },
      }),
  });
  const { bytes } = await write(quarters(), 'reprise');
  await services.document.getState().openBytes('song.reprise', bytes);
  await services.audio.settled();
  services.audio.unlock();
  const bar = services.document.getState().score?.masterBars[1];
  if (!bar) throw new Error('bar 2 expected');
  services.audio.setLoop({ startBar: bar.id, endBar: bar.id });
  const { sampler } = debugAudioEngine(services.audio.debug().engine);
  if (!sampler) throw new Error('the audio service is not running');
  const onsets: { when: number; due: number; cancelled: boolean }[] = [];
  const noteOn = sampler.noteOn.bind(sampler);
  vi.spyOn(sampler, 'noteOn').mockImplementation((id, request) => {
    onsets.push({ when: request.when, due: request.due ?? request.when, cancelled: false });
    return noteOn(id, request);
  });
  const cancelFrom = sampler.cancelFrom.bind(sampler);
  vi.spyOn(sampler, 'cancelFrom').mockImplementation((when) => {
    for (const onset of onsets) if (onset.due >= when) onset.cancelled = true;
    cancelFrom(when);
  });
  const trainer = createSpeedTrainer(services);
  const recorded = vi.spyOn(services.practice.getState(), 'recordStep');
  trainer
    .getState()
    .setConfig({ unit: 'percent', start: 100, step: 10, target: 130, repsPerStep: 1 });
  trainer.getState().start();
  let calledAt = 0;
  await drive(context, {
    tickers: [scheduler, frames],
    actions: [
      {
        at,
        run: () => {
          calledAt = context.currentTime;
          change(services);
        },
      },
    ],
  });
  const settings = services.playback.getState().settings;
  const heard = onsets.filter((onset) => !onset.cancelled).map((onset) => onset.when);
  const status = trainer.getState().status;
  const recordedCalls = recorded.mock.calls.length;
  services.dispose();
  return { calledAt, settings, heard, status, recordedCalls };
}

describe('a user control that re-plans across a wrap, with the trainer running (#547)', () => {
  it('holds the trainer and keeps the user tempo when a faster tempo pulls the wrap into the window', async () => {
    // At 1.3 s the 100 percent window ends at 1.8 s, before the wrap at 2.1 s; at 200 percent the
    // wrap falls at about 1.725 s, inside it, so the loop event goes out inside `setTempo`.
    const { settings, heard, status, recordedCalls } = await userChange(1.3, (services) => {
      services.audio.setTempo('percent', 200);
    });
    expect(settings.tempo).toEqual({ mode: 'percent', value: 200 });
    expect(status).toBe('held');
    expect(recordedCalls).toBe(0);
    // The engine plays the user's tempo, not the step (110) a judged pass would have set.
    const next = heard.filter((when) => when > 1.8 && when < 3);
    expect(next.length).toBeGreaterThanOrEqual(4);
    for (const [index, when] of next.entries()) {
      if (index > 0) expect(when - (next[index - 1] ?? 0)).toBeCloseTo(0.25, 3);
    }
  });

  it('resets the trainer on a loop change near the wrap without judging or recording the old pass twice', async () => {
    // At 1.7 s the wrap is handed out and its event has been judged (a step to 110 percent). Moving
    // the loop's start re-crosses the same wrap inside `setLoop`.
    const { settings, status, recordedCalls } = await userChange(1.7, (services) => {
      const [first, second] = services.document.getState().score?.masterBars ?? [];
      if (!first || !second) throw new Error('two bars expected');
      services.audio.setLoop({ startBar: first.id, endBar: second.id });
    });
    expect(status).toBe('idle');
    // The pass judged at the event is recorded once, when the loop change settles it.
    expect(recordedCalls).toBe(1);
    expect(settings.tempo).toEqual({ mode: 'percent', value: 110 });
  });
});

/**
 * A stepDown ramp from 100 percent on the real engine (a pass of bar 2 is 2 s at 100, 4/3 s at 150),
 * with "Missed pass" pressed `pressAt` seconds in: the onsets heard, with the loop events.
 */
async function takeBack(repsPerStep: number, pressAt: number, seconds: number) {
  const scheduler = manualTicker();
  const frames = manualTicker();
  const context = new OfflineAudioContext({
    numberOfChannels: 2,
    length: Math.round(seconds * SAMPLE_RATE),
    sampleRate: SAMPLE_RATE,
  });
  const services = createAppServices({
    platform: fakePlatform(),
    settings: createTestSettings(),
    audio: (playback) =>
      createAudioService({
        playback,
        loadSoundfont: () => synthetic,
        createContext: () => context,
        scheduler: scheduler.ticker,
        frames: frames.ticker,
        startLatency: START,
        defer: (run) => {
          run();
        },
      }),
  });
  const { bytes } = await write(quarters(), 'reprise');
  await services.document.getState().openBytes('song.reprise', bytes);
  await services.audio.settled();
  services.audio.unlock();
  const bar = services.document.getState().score?.masterBars[1];
  if (!bar) throw new Error('bar 2 expected');
  services.audio.setLoop({ startBar: bar.id, endBar: bar.id });
  const { sampler } = debugAudioEngine(services.audio.debug().engine);
  if (!sampler) throw new Error('the audio service is not running');
  const onsets: { when: number; due: number; cancelled: boolean }[] = [];
  const noteOn = sampler.noteOn.bind(sampler);
  vi.spyOn(sampler, 'noteOn').mockImplementation((id, request) => {
    onsets.push({ when: request.when, due: request.due ?? request.when, cancelled: false });
    return noteOn(id, request);
  });
  const cancelFrom = sampler.cancelFrom.bind(sampler);
  vi.spyOn(sampler, 'cancelFrom').mockImplementation((when) => {
    for (const onset of onsets) if (onset.due >= when) onset.cancelled = true;
    cancelFrom(when);
  });
  const loops: { pass: number; when: number; arrivedAt: number }[] = [];
  services.playback.subscribe((state, previous) => {
    if (state.lastLoop && state.lastLoop !== previous.lastLoop) {
      loops.push({
        pass: state.lastLoop.pass,
        when: state.lastLoop.when,
        arrivedAt: context.currentTime,
      });
    }
  });
  const trainer = createSpeedTrainer(services);
  trainer.getState().setConfig({
    unit: 'percent',
    start: 100,
    step: 50,
    target: 200,
    repsPerStep,
    onMiss: 'stepDown',
  });
  trainer.getState().start();
  await drive(context, {
    tickers: [scheduler, frames],
    actions: [
      {
        at: pressAt,
        run: () => {
          trainer.getState().markMissed();
        },
      },
    ],
  });
  services.dispose();
  return { loops, heard: onsets.filter((onset) => !onset.cancelled).map((onset) => onset.when) };
}

describe('a stepDown take-back on the real engine (#547, part C)', () => {
  const between = (heard: number[], from: number, to: number) =>
    heard.filter((when) => when >= from - 1e-6 && when < to - 1e-6);
  const RAMP_PASS = 4 / 3;

  it('keeps the ending pass at its pace and starts the next from its first note, after a step', async () => {
    // Pass 1 (100 percent) ends at 2.1 s and steps to 150; pass 2 ends 4/3 s later. Its event
    // arrives about 0.5 s before, so a press 0.4 s before is in the ending pass's last stretch.
    const w1 = START + 2;
    const w2 = w1 + RAMP_PASS;
    const { loops, heard } = await takeBack(1, w2 - 0.4, 5.6);
    expect(loops[0]?.when).toBeCloseTo(w1, 3);
    expect(loops[1]?.arrivedAt ?? Infinity).toBeLessThan(w2 - 0.4);
    const ending = between(heard, w1, w2);
    expect(ending).toHaveLength(4);
    expect(ending[0]).toBeCloseTo(w1, 3);
    const next = between(heard, w2, w2 + 1.9);
    for (const gap of gaps([...ending, ...next.slice(0, 1)])) expect(gap).toBeCloseTo(1 / 3, 3);
    expect(next[0]).toBeCloseTo(w2, 3);
    expect(next).toHaveLength(4);
    for (const gap of gaps(next)) expect(gap).toBeCloseTo(0.5, 3);
    const passes = loops.map((loop) => loop.pass);
    expect(new Set(passes).size).toBe(passes.length);
  });

  it('does the same when the judged pass took no step', async () => {
    // Two reps a step: pass 2 ends at 4.1 s and steps to 150; pass 3 is judged without a step, and
    // the press 0.4 s before its wrap takes it back.
    const w2 = START + 4;
    const w3 = w2 + RAMP_PASS;
    const { loops, heard } = await takeBack(2, w3 - 0.4, 7);
    expect(loops[1]?.when).toBeCloseTo(w2, 3);
    // The press comes after pass 3's event, so it is the pending verdict that is taken back.
    expect(loops[2]?.arrivedAt ?? Infinity).toBeLessThan(w3 - 0.4);
    const ending = between(heard, w2, w3);
    expect(ending).toHaveLength(4);
    const next = between(heard, w3, w3 + 1.9);
    for (const gap of gaps([...ending, ...next.slice(0, 1)])) expect(gap).toBeCloseTo(1 / 3, 3);
    expect(next[0]).toBeCloseTo(w3, 3);
    expect(next).toHaveLength(4);
    for (const gap of gaps(next)) expect(gap).toBeCloseTo(0.5, 3);
  });
});
