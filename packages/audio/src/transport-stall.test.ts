import { describe, expect, it } from 'vitest';

import { note, score } from '@reprise/model/testing';

import { drive, manualTicker } from './offline-driver';
import { RecordingSink } from './recording-sink';
import { createTransport } from './transport';

const SAMPLE_RATE = 44_100;
const LATENCY = 0.1;
const MS = 0.001;
/**
 * Where the stall starts, mid-passage. At 2.4 s the span a 0.2 s window loses holds the 2.6 s beat
 * click as well as notes, so the metronome path is under test too.
 */
const BLOCK_AT = 2.4;
const SIXTEENTH = 0.125;
const NOTES = 64;
/** The beats of 4 bars at 120 BPM: a click on each. */
const CLICKS = 16;

/**
 * Plays 4 bars of sixteenths at 120 BPM with the metronome on, under the DEFAULT look-ahead (the
 * value under test), and freezes the scheduler for `block` seconds from 2.0 s, as a long main-thread
 * task does: its ticks do not reach the transport until it ends.
 */
async function playThroughStall(block: number) {
  const context = new OfflineAudioContext({
    numberOfChannels: 1,
    length: Math.ceil(9 * SAMPLE_RATE),
    sampleRate: SAMPLE_RATE,
  });
  const sink = new RecordingSink(context);
  const gated = manualTicker();
  let blocked = false;
  const fires: number[] = [];
  const engine = createTransport({
    context,
    sink,
    metronome: sink,
    countIn: sink,
    scheduler: gated.ticker,
    frames: manualTicker().ticker,
    startLatency: LATENCY,
  });
  let builder = score().tempo(120).track('guitar');
  for (let bar = 0; bar < 4; bar++) {
    builder = builder.bar();
    for (let i = 0; i < 16; i++) builder = builder.beat('16', [note(1, i % 12)]);
  }
  engine.load(builder.build());
  engine.setMetronome(true, 1);
  engine.play();

  const gate = {
    ticker: () => () => undefined,
    active: 0,
    fire: () => {
      if (blocked) return;
      fires.push(context.currentTime);
      gated.fire();
    },
  };
  await drive(context, {
    tickers: [gate],
    actions: [
      { at: BLOCK_AT, run: () => (blocked = true) },
      { at: BLOCK_AT + block, run: () => (blocked = false) },
    ],
  });
  const largestGap = Math.max(...fires.slice(1).map((time, index) => time - (fires[index] ?? 0)));
  return { sink, largestGap };
}

const grid = (index: number): number => LATENCY + index * SIXTEENTH;

describe('a main-thread stall under the default look-ahead (#542)', () => {
  it('a 400 ms block loses nothing and delays nothing', async () => {
    const { sink, largestGap } = await playThroughStall(0.4);
    expect(largestGap).toBeGreaterThanOrEqual(0.4);
    expect(sink.clicks).toHaveLength(CLICKS);
    expect(sink.notes).toHaveLength(NOTES);
    const whens = sink.notes.map((n) => n.when).sort((a, b) => a - b);
    for (const [index, when] of whens.entries()) {
      expect(Math.abs(when - grid(index))).toBeLessThan(MS);
    }
    for (const scheduled of [...sink.notes, ...sink.clicks]) {
      expect(scheduled.when).toBeGreaterThanOrEqual(scheduled.calledAt);
    }
  });

  it('a 500 ms block loses nothing and nothing is more than 50 ms late', async () => {
    const { sink, largestGap } = await playThroughStall(0.5);
    expect(largestGap).toBeGreaterThanOrEqual(0.5);
    expect(sink.clicks).toHaveLength(CLICKS);
    expect(sink.notes).toHaveLength(NOTES);
    const whens = sink.notes.map((n) => n.when).sort((a, b) => a - b);
    for (const [index, when] of whens.entries()) {
      expect(Math.abs(when - grid(index))).toBeLessThanOrEqual(0.05 + 1e-6);
    }
    for (const scheduled of [...sink.notes, ...sink.clicks]) {
      expect(scheduled.when).toBeGreaterThanOrEqual(scheduled.calledAt);
    }
  });

  it('a 1.0 s block drops what fell behind but keeps time after it', async () => {
    const { sink, largestGap } = await playThroughStall(1);
    expect(largestGap).toBeGreaterThanOrEqual(1);
    const resume = BLOCK_AT + 1;
    expect(sink.notes.length).toBeLessThan(NOTES);
    for (const scheduled of sink.notes) {
      expect(scheduled.when).toBeGreaterThanOrEqual(scheduled.calledAt);
    }
    // Every note due after the resume sounds on its grid time: the song does not slip.
    const due = Array.from({ length: NOTES }, (_, index) => grid(index)).filter((t) => t > resume);
    const late = sink.notes.map((n) => n.when).filter((t) => t > resume);
    for (const time of due) {
      expect(late.some((when) => Math.abs(when - time) < MS)).toBe(true);
    }
    // At most one note, due within 50 ms of the resume, is moved to it.
    const off = late.filter((when) => !due.some((t) => Math.abs(when - t) < MS));
    expect(off.length).toBeLessThanOrEqual(1);
  });
});
