import { describe, expect, it } from 'vitest';

import type { Score } from '@reprise/model';
import { note, score } from '@reprise/model/testing';

import { drive, manualTicker } from './offline-driver';
import type { ManualTicker } from './offline-driver';
import { RecordingSink } from './recording-sink';
import type { RecordedNote } from './recording-sink';
import { REPLAN_MARGIN } from './replan';
import type { InstrumentSink } from './sink';
import { createTransport } from './transport';
import type { LoopEvent, Transport } from './transport';

// The default look-ahead is never passed: the latency bounds below hold under it (#547).
const SAMPLE_RATE = 44_100;
const LATENCY = 0.1;
const SIXTEENTH = 0.125;
const BAR = 2;
const NOTES = 64;
/** The scheduler's tick: 1024 frames, about 23 ms, close to the engine's 25 ms timer. */
const TICK = 1024 / SAMPLE_RATE;

/** 4 bars of sixteenths at 120 BPM; the fret is the note's index in its bar. */
function sixteenths(bars = 4, extra?: (index: number) => object): Score {
  let builder = score().tempo(120).track('guitar');
  for (let bar = 0; bar < bars; bar++) {
    builder = builder.bar();
    for (let i = 0; i < 16; i++) {
      builder = builder.beat('16', [note(1, i % 12)], extra?.(bar * 16 + i));
    }
  }
  return builder.build();
}

interface Rig {
  context: OfflineAudioContext;
  sink: RecordingSink;
  transport: Transport;
  scheduler: ManualTicker;
  loops: LoopEvent[];
  wraps: number[];
}

function rig(
  song: Score,
  seconds: number,
  options: { replan?: boolean; plain?: boolean; scheduler?: ManualTicker } = {},
): Rig {
  const context = new OfflineAudioContext({
    numberOfChannels: 1,
    length: Math.ceil(seconds * SAMPLE_RATE),
    sampleRate: SAMPLE_RATE,
  });
  const sink = new RecordingSink(context);
  const scheduler = options.scheduler ?? manualTicker();
  const wraps: number[] = [];
  // A sink with no `cancelFrom`: a transport over it falls back to the cursor behaviour.
  const plain: InstrumentSink = {
    noteOn: (event) => {
      sink.noteOn(event);
    },
    mix: (event) => {
      sink.mix(event);
    },
    hit: (event) => {
      sink.hit(event);
    },
    wah: (event) => {
      sink.wah(event);
    },
    allNotesOff: (when) => {
      sink.allNotesOff(when);
    },
  };
  const transport = createTransport({
    context,
    sink: options.plain ? plain : sink,
    metronome: sink,
    countIn: sink,
    scheduler: scheduler.ticker,
    frames: manualTicker().ticker,
    startLatency: LATENCY,
    ...(options.replan !== undefined && { replan: options.replan }),
    onWrap: (when) => wraps.push(when),
  });
  const loops: LoopEvent[] = [];
  transport.on('loop', (loop) => loops.push(loop));
  transport.load(song);
  return { context, sink, transport, scheduler, loops, wraps };
}

const byWhen = (notes: readonly RecordedNote[]): RecordedNote[] =>
  [...notes].sort((a, b) => a.when - b.when);
const keyOf = (n: RecordedNote): string => `${String(n.playbackTick)}:${String(n.note.string)}`;
const oldGrid = (index: number): number => LATENCY + index * SIXTEENTH;

/** Every event heard once, none taken back that was due before the cut, none handed out late. */
function expectNoLossNoDouble(sink: RecordingSink, count: number): void {
  const heard = sink.heard().notes;
  expect(heard).toHaveLength(count);
  expect(new Set(heard.map(keyOf)).size).toBe(count);
  const cut = sink.cuts.find((entry) => entry.kind === 'replan');
  for (const n of sink.notes.filter((entry) => entry.cancelled)) {
    expect(n.due).toBeGreaterThanOrEqual(cut?.when ?? Infinity);
  }
  const ordered = byWhen(heard);
  for (const [index, n] of ordered.entries()) {
    expect(n.when).toBeGreaterThanOrEqual(n.calledAt);
    if (index > 0) expect(n.playbackTick).toBeGreaterThan(ordered[index - 1]?.playbackTick ?? -1);
  }
}

describe('a tempo change re-plans what is handed out (#547)', () => {
  it('is heard within 50 ms, on the new grid from the cut, with nothing lost or doubled', async () => {
    const r = rig(sixteenths(), 20);
    r.transport.setMetronome(true, 1);
    r.transport.play();
    let calledAt = 0;
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 1,
          run: () => {
            calledAt = r.context.currentTime;
            r.transport.setTempo('percent', 50);
          },
        },
      ],
    });
    const cut = r.sink.cuts.find((entry) => entry.kind === 'replan');
    if (!cut) throw new Error('no re-plan');
    // The cut is the margin after the call, within a tick of rounding: heard within 50 ms.
    expect(cut.when - calledAt).toBeGreaterThanOrEqual(REPLAN_MARGIN - 1e-9);
    expect(cut.when - calledAt).toBeLessThan(REPLAN_MARGIN + 1e-3);
    expectNoLossNoDouble(r.sink, NOTES);
    for (const n of byWhen(r.sink.heard().notes)) {
      const index = Math.round(n.playbackTick / 240);
      const old = oldGrid(index);
      if (n.due < cut.when) expect(n.when).toBeCloseTo(old, 6);
      else expect(n.when).toBeCloseTo(cut.when + 2 * (old - cut.when), 6);
    }
    // The click at 1.6 s is the first the new pace moves: the one before the cut is on the old grid.
    const clicks = r.sink.heard().clicks.map((click) => click.when);
    expect(clicks).toHaveLength(16);
    for (const when of clicks) {
      if (when < cut.when) expect((when - LATENCY) % 0.5).toBeCloseTo(0, 6);
    }
  });

  it('an event exactly at the cut is heard once', async () => {
    // 48 kHz so the cut (call + 50 ms) lands on a frame that is a sixteenth: 4800 + 6000 * 6.
    const rate = 48_000;
    const context = new OfflineAudioContext({
      numberOfChannels: 1,
      length: 20 * rate,
      sampleRate: rate,
    });
    const sink = new RecordingSink(context);
    const scheduler = manualTicker();
    const transport = createTransport({
      context,
      sink,
      metronome: sink,
      countIn: sink,
      scheduler: scheduler.ticker,
      frames: manualTicker().ticker,
      startLatency: LATENCY,
    });
    transport.load(sixteenths());
    transport.play();
    await drive(context, {
      step: 1280,
      tickers: [scheduler],
      actions: [
        {
          at: 38_400 / rate,
          run: () => {
            transport.setTempo('percent', 50);
          },
        },
      ],
    });
    const cut = sink.cuts.find((entry) => entry.kind === 'replan');
    expect(cut?.when).toBeCloseTo(oldGrid(6), 9);
    expect(sink.heard().notes.filter((n) => n.playbackTick === 6 * 240)).toHaveLength(1);
    expect(sink.heard().notes).toHaveLength(NOTES);
  });

  it('keeps a graced beat whose due is before the cut and re-sends its mix, golpe and wah', async () => {
    const song = score()
      .tempo(120)
      .track('guitar')
      .bar()
      .beat('4', [note(1, 0)])
      .beat('4', [note(1, 1)])
      .beat('4', [note(1, 5)], {
        grace: [{ duration: 16, before: true, notes: [note(1, 3)] }],
        effects: { golpe: 'thumb', wah: 'closed' },
        mix: { volume: { value: 90 } },
      })
      .beat('4', [note(1, 2)])
      .build();
    const r = rig(song, 20);
    r.transport.play();
    let calledAt = 0;
    await drive(r.context, {
      step: 128,
      tickers: [r.scheduler],
      actions: [
        {
          at: 0.97,
          run: () => {
            calledAt = r.context.currentTime;
            r.transport.setTempo('percent', 50);
          },
        },
      ],
    });
    const cut = r.sink.cuts.find((entry) => entry.kind === 'replan');
    if (!cut) throw new Error('no re-plan');
    const onset = LATENCY + 1;
    // Precondition: the cut falls between the graced beat's due time and its onset.
    expect(cut.when).toBeGreaterThan(onset - SIXTEENTH);
    expect(cut.when).toBeLessThan(onset);
    expect(calledAt).toBeLessThan(onset);
    const graced = r.sink.notes.filter((n) => n.beatIndex === 2);
    expect(graced.every((n) => !n.cancelled)).toBe(true);
    expect(graced.map((n) => n.when)).toEqual(graced.map(() => onset));
    // Its mix and golpe sit at the onset, after the cut: taken back and sent once more, on the
    // new pace, while the note keeps its old time.
    const moved = cut.when + 2 * (onset - cut.when);
    for (const events of [r.sink.heard().mixes, r.sink.heard().hits]) {
      expect(events).toHaveLength(1);
      expect(events[0]?.when).toBeCloseTo(moved, 6);
    }
    // The wah change is due a grace lead before the beat, before the cut: kept. The "off" on the
    // next note is after it: sent once more, moved like the rest.
    const wahs = r.sink.heard().wahs.filter((wah) => !wah.restore);
    expect(wahs.map((wah) => wah.playbackTick)).toEqual([1680, 2880]);
    expect(wahs[0]?.when).toBeCloseTo(onset - SIXTEENTH, 6);
    expect(wahs[1]?.when).toBeCloseTo(cut.when + 2 * (LATENCY + 1.5 - cut.when), 6);
  });

  it('a series of changes re-plans at most once per 100 ms and ends on the last value', async () => {
    const r = rig(sixteenths(), 20);
    r.transport.play();
    const actions = Array.from({ length: 40 }, (_, i) => ({
      at: 1 + i * 0.01,
      run: () => {
        r.transport.setTempo('percent', 100 - i);
      },
    }));
    await drive(r.context, { tickers: [r.scheduler], actions });
    const cuts = r.sink.cuts.filter((entry) => entry.kind === 'replan');
    expect(cuts.length).toBeGreaterThan(0);
    expect(cuts.length).toBeLessThanOrEqual(6);
    expectNoLossNoDouble(r.sink, NOTES);
    const ordered = byWhen(r.sink.heard().notes);
    const tail = ordered.slice(-8);
    for (const [index, n] of tail.entries()) {
      if (index > 0) {
        expect(n.when - (tail[index - 1]?.when ?? 0)).toBeCloseTo(SIXTEENTH * (100 / 61), 6);
      }
    }
  });

  it('a re-plan right after a stall still protects against the next one', async () => {
    const r = rig(sixteenths(), 20);
    r.transport.play();
    let blocked = false;
    const gate = {
      ticker: () => () => undefined,
      active: 0,
      fire: () => {
        if (!blocked) r.scheduler.fire();
      },
    };
    await drive(r.context, {
      tickers: [gate],
      actions: [
        {
          at: 1,
          run: () => {
            r.transport.setTempo('percent', 50);
          },
        },
        // The re-plan refilled a full window; a 450 ms stall right after it loses and delays nothing.
        { at: 1 + TICK, run: () => (blocked = true) },
        { at: 1 + TICK + 0.45, run: () => (blocked = false) },
      ],
    });
    expectNoLossNoDouble(r.sink, NOTES);
    for (const n of r.sink.heard().notes) expect(n.when).toBeGreaterThanOrEqual(n.calledAt);
  });
});

describe('a loop change re-plans what is handed out (#547)', () => {
  it('the new loop end inside the window is heard as a wrap at that end', async () => {
    const song = sixteenths();
    const first = song.masterBars[0];
    if (!first) throw new Error('no bar');
    const r = rig(song, 20);
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 1.8,
          run: () => {
            r.transport.setLoop({ startBar: first.id, endBar: first.id });
          },
        },
      ],
    });
    const end = LATENCY + BAR;
    const heard = byWhen(r.sink.heard().notes);
    // Nothing of bar 1 is heard past the end of bar 0 on the first pass: the loop wrapped there.
    expect(heard.filter((n) => n.masterBarIndex === 1)).toHaveLength(0);
    const after = heard.filter((n) => n.when >= end - 1e-9);
    expect(after[0]?.when).toBeCloseTo(end, 6);
    expect(after.every((n) => n.masterBarIndex === 0)).toBe(true);
    const firstPass = heard.filter((n) => n.when < end - 1e-9);
    expect(firstPass).toHaveLength(16);
    expect(new Set(firstPass.map(keyOf)).size).toBe(16);
  });

  it('a loop whose end is already behind jumps back within 50 ms', async () => {
    const song = sixteenths();
    const first = song.masterBars[0];
    if (!first) throw new Error('no bar');
    const r = rig(song, 20);
    r.transport.play();
    let calledAt = 0;
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 2.5,
          run: () => {
            calledAt = r.context.currentTime;
            r.transport.setLoop({ startBar: first.id, endBar: first.id });
          },
        },
      ],
    });
    const cut = r.sink.cuts.find((entry) => entry.kind === 'replan');
    if (!cut) throw new Error('no re-plan');
    expect(cut.when - calledAt).toBeLessThan(REPLAN_MARGIN + 1e-3);
    const back = byWhen(r.sink.heard().notes).find(
      (n) => n.masterBarIndex === 0 && n.when >= calledAt,
    );
    expect(back?.when).toBeCloseTo(cut.when, 6);
    expect(r.sink.heard().notes.some((n) => n.when > cut.when && n.masterBarIndex === 1)).toBe(
      false,
    );
  });

  it('clearing the loop continues past the old end instead of wrapping', async () => {
    const song = sixteenths();
    const first = song.masterBars[0];
    if (!first) throw new Error('no bar');
    const r = rig(song, 20);
    r.transport.setLoop({ startBar: first.id, endBar: first.id });
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 1.8,
          run: () => {
            r.transport.setLoop(undefined);
          },
        },
      ],
    });
    const heard = byWhen(r.sink.heard().notes);
    expect(heard).toHaveLength(NOTES);
    expect(new Set(heard.map(keyOf)).size).toBe(NOTES);
    expect(heard.map((n) => n.masterBarIndex)).toEqual(heard.map((_, i) => Math.floor(i / 16)));
    // The wrap at 2.1 s went out (event and baseline reset) at 1.6 s; nothing follows the call.
    expect(r.loops.map((loop) => loop.pass)).toEqual([1]);
    expect(r.wraps).toHaveLength(1);
  });

  /** Two-bar passes' worth of sixteenths with the loop already over `bars`. */
  function loopRigOver(first: number, last: number, seconds = 20) {
    const song = sixteenths();
    const start = song.masterBars[first];
    const end = song.masterBars[last];
    if (!start || !end) throw new Error('no bar');
    const r = rig(song, seconds);
    r.transport.setLoop({ startBar: start.id, endBar: end.id });
    return { r, song };
  }
  const barsOf = (song: Score, first: number, last: number) => {
    const start = song.masterBars[first];
    const end = song.masterBars[last];
    if (!start || !end) throw new Error('no bar');
    return { startBar: start.id, endBar: end.id };
  };

  it('a loop lengthened while its wrap is handed out is cut at the old end and wraps at the new one', async () => {
    const { r, song } = loopRigOver(0, 0);
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      // The wrap at 2.1 s is handed out from 1.6 s, its event already fired.
      actions: [
        {
          at: 1.7,
          run: () => {
            r.transport.setLoop(barsOf(song, 0, 1));
          },
        },
      ],
    });
    const oldEnd = LATENCY + BAR;
    const newEnd = LATENCY + 2 * BAR;
    // The old wrap's event fired before the change; the new end's is the next, from the re-armed count.
    expect(r.loops.map((loop) => loop.pass).slice(0, 3)).toEqual([1, 1, 2]);
    expect(r.loops[1]?.when).toBeCloseTo(newEnd, 6);
    // One reset at the old end (taken back with the cut), then one at each wrap of the new loop.
    expect(r.wraps.filter((when) => Math.abs(when - oldEnd) < 1e-6)).toHaveLength(1);
    expect(r.wraps.filter((when) => Math.abs(when - newEnd) < 1e-6)).toHaveLength(1);
    // The bar after the old end is heard whole, once.
    const second = r.sink.heard().notes.filter((n) => n.masterBarIndex === 1 && n.when < newEnd);
    expect(second).toHaveLength(16);
    expect(new Set(second.map(keyOf)).size).toBe(16);
  });

  it('a loop whose start moves with the same end keeps the wrap, re-armed once', async () => {
    const { r, song } = loopRigOver(1, 1);
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 1.7,
          run: () => {
            r.transport.setLoop(barsOf(song, 0, 1));
          },
        },
      ],
    });
    const wrap = LATENCY + BAR;
    // The cut at the old end re-crosses the same wrap: its reset ran once before the cut and once
    // after it, so once in effect; the event is re-armed for the new loop.
    expect(r.wraps.filter((when) => Math.abs(when - wrap) < 1e-6)).toHaveLength(2);
    expect(r.loops.slice(0, 2).map((loop) => loop.pass)).toEqual([1, 1]);
    // The next pass starts at the new loop's first bar at the same time.
    const next = byWhen(r.sink.heard().notes).filter((n) => n.when >= wrap - 1e-9);
    expect(next[0]?.when).toBeCloseTo(wrap, 6);
    expect(next[0]?.masterBarIndex).toBe(0);
  });

  it('a tempo cut just after a handed-out wrap neither re-runs the reset nor repeats the event', async () => {
    const { r } = loopRigOver(0, 0);
    r.transport.play();
    let calledAt = 0;
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: LATENCY + BAR + 0.05,
          run: () => {
            calledAt = r.context.currentTime;
            r.transport.setTempo('percent', 50);
          },
        },
      ],
    });
    const wrap = LATENCY + BAR;
    const cut = r.sink.cuts.find((entry) => entry.kind === 'replan');
    expect(cut?.when).toBeGreaterThan(wrap + 0.05);
    expect(calledAt).toBeGreaterThan(wrap);
    expect(r.wraps.filter((when) => Math.abs(when - wrap) < 1e-6)).toHaveLength(1);
    expect(r.loops.filter((loop) => loop.pass === 1)).toHaveLength(1);
  });

  it('a change that finds nothing to change does not start the throttle', async () => {
    const r = rig(sixteenths(), 20);
    r.transport.play();
    let calledAt = 0;
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 1,
          run: () => {
            r.transport.setTempo('percent', 100);
          },
        },
        {
          at: 1 + 2 * TICK,
          run: () => {
            calledAt = r.context.currentTime;
            r.transport.setTempo('percent', 50);
          },
        },
      ],
    });
    // Straight away, not on a trailing re-plan 100 ms after the first call.
    const cuts = r.sink.cuts.filter((entry) => entry.kind === 'replan');
    expect(cuts).toHaveLength(1);
    expect(cuts[0]?.calledAt).toBeCloseTo(calledAt, 9);
  });

  it('a loop change inside the throttle does not leave its re-arm behind a seek', async () => {
    // The sequence of `seekToBar`: the loop turns off or changes, then the playhead seeks. A
    // re-plan that cuts before a handed-out wrap in the new run must not emit its pass again.
    const { r, song } = loopRigOver(0, 0, 14);
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 1,
          run: () => {
            r.transport.setTempo('percent', 90);
          },
        },
        {
          at: 1.02,
          run: () => {
            r.transport.setLoop(barsOf(song, 1, 2));
          },
        },
        {
          at: 1.04,
          run: () => {
            r.transport.seek(3840);
          },
        },
        // The pass of bars 2 and 3 at 90 percent ends at about 5.5 s; its wrap is handed out from
        // 5.0 s, and this tempo change re-plans across it.
        {
          at: 5.2,
          run: () => {
            r.transport.setTempo('percent', 80);
          },
        },
      ],
    });
    const passes = r.loops.map((loop) => loop.pass);
    expect(passes.length).toBeGreaterThanOrEqual(2);
    expect(new Set(passes).size).toBe(passes.length);
  });
});

describe('a tie crossing the old loop end (#547)', () => {
  it('is cut at the old end when the loop is cleared, and its continuation is not struck again', async () => {
    // Bar 1 ends on a note tied into bar 2's first beat; the loop is bar 1 alone, so the note was
    // handed out clipped to the loop end.
    let builder = score().tempo(120).track('guitar').bar();
    for (let beat = 0; beat < 3; beat++) builder = builder.beat('4', [note(1, beat)]);
    builder = builder
      .beat('4', [note(1, 5)])
      .bar()
      .beat('4', [note(1, 5, { tie: true })]);
    for (let beat = 0; beat < 3; beat++) builder = builder.beat('4', [note(1, beat)]);
    const song = builder.build();
    const first = song.masterBars[0];
    if (!first) throw new Error('no bar');
    const r = rig(song, 20);
    r.transport.setLoop({ startBar: first.id, endBar: first.id });
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      // The origin is out from 1.1 s; the loop is cleared in the last half second of the pass.
      actions: [
        {
          at: 1.7,
          run: () => {
            r.transport.setLoop(undefined);
          },
        },
      ],
    });
    const origins = r.sink.heard().notes.filter((n) => n.masterBarIndex === 0 && n.beatIndex === 3);
    expect(origins).toHaveLength(1);
    // Clipped at the old loop end: one beat, where the tie would have made it two.
    expect(origins[0]?.durationTicks).toBe(960);
    // The continuation is not an onset: the note stops at the barline instead of being struck again.
    const struck = r.sink.heard().notes.filter((n) => n.masterBarIndex === 1 && n.beatIndex === 0);
    expect(struck).toHaveLength(0);
    // The beats after it play on.
    expect(r.sink.heard().notes.filter((n) => n.masterBarIndex === 1)).toHaveLength(3);
  });
});

describe('metronome on (#547)', () => {
  it('hears a click for every beat from 50 ms on, and touches no note', async () => {
    const r = rig(sixteenths(), 12);
    r.transport.play();
    let calledAt = 0;
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 1,
          run: () => {
            calledAt = r.context.currentTime;
            r.transport.setMetronome(true, 1);
          },
        },
      ],
    });
    const whens = r.sink.heard().clicks.map((click) => click.when);
    const first = whens[0];
    // Beats are on 0.1 + 0.5k; the first heard is the first one due 50 ms after the call.
    expect(first).toBeGreaterThanOrEqual(calledAt + REPLAN_MARGIN);
    expect(first).toBeLessThan(calledAt + REPLAN_MARGIN + 0.5);
    for (const [index, when] of whens.entries()) {
      expect(when).toBeCloseTo((first ?? 0) + index * 0.5, 6);
    }
    expect(r.sink.cuts.filter((entry) => entry.kind !== 'notes')).toHaveLength(0);
    expectNoLossNoDouble(r.sink, NOTES);
  });
});

describe('the speed trainer around a wrap (#547)', () => {
  function loopRig(replan?: boolean) {
    const song = sixteenths();
    const bar = song.masterBars[1];
    if (!bar) throw new Error('no bar');
    const r = rig(song, 14, replan === undefined ? {} : { replan });
    r.transport.setLoop({ startBar: bar.id, endBar: bar.id });
    return r;
  }

  it('a step set inside the loop handler applies exactly at the wrap', async () => {
    const r = loopRig();
    r.transport.on('loop', (loop) => {
      if (loop.pass === 1) r.transport.setTempo('percent', 50);
    });
    r.transport.play();
    await drive(r.context, { tickers: [r.scheduler], actions: [] });
    const wrap = r.loops[0]?.when ?? 0;
    expect(r.sink.cuts.filter((entry) => entry.kind === 'replan')).toHaveLength(0);
    const second = byWhen(r.sink.notes)
      .filter((n) => n.when >= wrap - 1e-9)
      .slice(0, 4);
    expect(second.map((n) => n.when)).toEqual(
      [0, 1, 2, 3].map((i) => expect.closeTo(wrap + i * 2 * SIXTEENTH, 6) as number),
    );
  });

  it('a take-back before the wrap re-plans the next pass at the old tempo and keeps one loop event', async () => {
    const r = loopRig();
    r.transport.on('loop', (loop) => {
      if (loop.pass === 1) r.transport.setTempo('percent', 50);
    });
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      // The loop wraps at 2.1 s and the step goes out with the event, at 1.6 s: the take-back
      // comes 0.3 s before the wrap, outside the handler.
      actions: [
        {
          at: LATENCY + BAR - 0.3,
          run: () => {
            r.transport.setTempo('percent', 100);
          },
        },
      ],
    });
    const wrap = LATENCY + BAR;
    expect(r.loops.filter((loop) => loop.pass === 1)).toHaveLength(1);
    const cut = r.sink.cuts.find((entry) => entry.kind === 'replan');
    expect(cut?.when).toBeCloseTo(wrap, 6);
    // The engine's baseline reset at the wrap ran again after the cancel took it back.
    expect(r.wraps.filter((when) => Math.abs(when - wrap) < 1e-6)).toHaveLength(2);
    const next = byWhen(r.sink.heard().notes)
      .filter((n) => n.when >= wrap - 1e-9)
      .slice(0, 16);
    for (const [i, n] of next.entries()) expect(n.when).toBeCloseTo(wrap + i * SIXTEENTH, 6);
  });

  it('a tempo set across a handed-out wrap does not repeat the loop event', async () => {
    const r = loopRig();
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      // The wrap at 4.1 s is handed out from 3.6 s.
      actions: [
        {
          at: 3.75,
          run: () => {
            r.transport.setTempo('percent', 80);
          },
        },
      ],
    });
    const passes = r.loops.map((loop) => loop.pass);
    expect(new Set(passes).size).toBe(passes.length);
    expect(r.sink.cuts.some((entry) => entry.kind === 'replan')).toBe(true);
  });
});

describe('without a re-plan (#547)', () => {
  const actions = (t: Transport) => [
    {
      at: 1,
      run: () => {
        t.setTempo('percent', 50);
      },
    },
  ];

  async function record(options: { replan?: boolean; plain?: boolean }) {
    const own = rig(sixteenths(), 20, options);
    own.transport.setMetronome(true, 1);
    own.transport.play();
    await drive(own.context, { tickers: [own.scheduler], actions: actions(own.transport) });
    return own.sink.notes.map((n) => [n.when, n.playbackTick, n.calledAt]);
  }

  it('replan: false and a sink without cancelFrom give the same output', async () => {
    const off = await record({ replan: false });
    const plain = await record({ plain: true });
    expect(plain).toEqual(off);
    // And it is the cursor behaviour: the change is heard after the look-ahead, not within 50 ms.
    const on = await record({});
    expect(on).not.toEqual(off);
  });
});

describe('a tempo change during the count-in (#547)', () => {
  it('leaves the count-in alone and starts the song at the new tempo where it ends', async () => {
    const context = new OfflineAudioContext({
      numberOfChannels: 1,
      length: 20 * SAMPLE_RATE,
      sampleRate: SAMPLE_RATE,
    });
    const sink = new RecordingSink(context);
    const countIn = new RecordingSink(context);
    const scheduler = manualTicker();
    const transport = createTransport({
      context,
      sink,
      metronome: sink,
      countIn,
      scheduler: scheduler.ticker,
      frames: manualTicker().ticker,
      startLatency: LATENCY,
    });
    transport.load(sixteenths());
    transport.setCountIn(true);
    transport.play();
    await drive(context, {
      tickers: [scheduler],
      actions: [
        {
          at: 0.6,
          run: () => {
            transport.setTempo('percent', 50);
          },
        },
      ],
    });
    // One bar of 4 clicks at the old tempo, none taken back.
    expect(countIn.clicks.map((click) => click.when)).toEqual(
      [0, 1, 2, 3].map((beat) => expect.closeTo(LATENCY + beat * 0.5, 6) as number),
    );
    expect(countIn.clicks.every((click) => !click.cancelled)).toBe(true);
    // The song starts where the count-in ends, at the new tempo.
    const heard = byWhen(sink.heard().notes);
    expect(heard).toHaveLength(NOTES);
    expect(heard[0]?.when).toBeCloseTo(LATENCY + 2, 6);
    expect(heard[1]?.when).toBeCloseTo(LATENCY + 2 + 2 * SIXTEENTH, 6);
  });
});

describe('a graced beat at a loop end (#547)', () => {
  /**
   * 4 bars of sixteenths at 120 BPM; bar 2's first beat (tick 3840, sounding at 2.1 s) has a
   * 16th grace note before it, so it is handed out from 1.975 s.
   */
  const graced = (): Score =>
    sixteenths(4, (index) =>
      index === 16 ? { grace: [{ duration: 16, before: true, notes: [note(1, 3)] }] } : {},
    );
  const bars = (song: Score, first: number, last: number) => {
    const start = song.masterBars[first];
    const end = song.masterBars[last];
    if (!start || !end) throw new Error('no bar');
    return { startBar: start.id, endBar: end.id };
  };
  /** The graced beat's heard events. */
  const beatOf = (sink: RecordingSink) =>
    sink.heard().notes.filter((n) => n.masterBarIndex === 1 && n.beatIndex === 0);
  const noDoubles = (sink: RecordingSink) => {
    const whens = sink.heard().notes.map((n) => n.when.toFixed(6));
    expect(new Set(whens).size).toBe(whens.length);
  };
  const GRACE_DUE = LATENCY + BAR - SIXTEENTH;

  async function run(
    loop: [number, number] | undefined,
    at: number,
    change: (r: Rig, song: Score) => void,
  ) {
    const song = graced();
    const r = rig(song, 20);
    if (loop) r.transport.setLoop(bars(song, loop[0], loop[1]));
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at,
          run: () => {
            change(r, song);
          },
        },
      ],
    });
    return r;
  }

  it('is played once when the loop is cleared while its wrap is handed out', async () => {
    const r = await run([0, 0], 1.8, (rig2) => {
      rig2.transport.setLoop(undefined);
    });
    const beat = beatOf(r.sink);
    expect(beat).toHaveLength(1);
    expect(beat[0]?.when).toBeCloseTo(LATENCY + BAR, 6);
    expect(beat[0]?.due).toBeCloseTo(GRACE_DUE, 6);
    expect(r.sink.heard().notes).toHaveLength(NOTES);
    noDoubles(r.sink);
  });

  it('is played once when the loop is lengthened while its wrap is handed out', async () => {
    const r = await run([0, 0], 1.8, (rig2, song) => {
      rig2.transport.setLoop(bars(song, 0, 1));
    });
    const beat = beatOf(r.sink).filter((n) => n.when < LATENCY + 2 * BAR);
    expect(beat).toHaveLength(1);
    expect(beat[0]?.when).toBeCloseTo(LATENCY + BAR, 6);
    noDoubles(r.sink);
  });

  it('is not played when the new loop end inside the window falls before it', async () => {
    const r = await run([0, 1], 1.8, (rig2, song) => {
      rig2.transport.setLoop(bars(song, 0, 0));
    });
    // The beat was handed out under the longer loop; its grace was due at 1.975 s, after the
    // cut, so it is taken back whole, and the loop wraps to bar 1 at 2.1 s.
    expect(beatOf(r.sink)).toHaveLength(0);
    const at = r.sink.heard().notes.filter((n) => Math.abs(n.when - (LATENCY + BAR)) < 1e-6);
    expect(at.map((n) => n.masterBarIndex)).toEqual([0]);
    noDoubles(r.sink);
  });

  // Too late: the change comes inside 50 ms plus the grace lead of the end, so the beat's grace
  // cannot be taken back. The crossing stands as handed out and the change applies from the cursor.
  const LATE = GRACE_DUE - 0.05 + 0.03;

  it('too late to clear the loop: the wrap stands and the beat plays once, a pass later', async () => {
    const r = await run([0, 0], LATE, (rig2) => {
      rig2.transport.setLoop(undefined);
    });
    const cuts = r.sink.cuts.filter((entry) => entry.kind === 'replan');
    expect(cuts).toHaveLength(0);
    // The handed-out wrap played bar 1 again at 2.1 s; the beat comes after that pass.
    const second = r.sink.heard().notes.filter((n) => Math.abs(n.when - (LATENCY + BAR)) < 1e-6);
    expect(second.map((n) => n.masterBarIndex)).toEqual([0]);
    expect(beatOf(r.sink)).toHaveLength(1);
    expect(beatOf(r.sink)[0]?.when).toBeGreaterThan(LATENCY + 2 * BAR - 1e-6);
    noDoubles(r.sink);
  });

  it('too late to lengthen the loop: the wrap stands and the beat plays once, after that pass', async () => {
    const r = await run([0, 0], LATE, (rig2, song) => {
      rig2.transport.setLoop(bars(song, 0, 1));
    });
    expect(r.sink.cuts.filter((entry) => entry.kind === 'replan')).toHaveLength(0);
    const second = r.sink.heard().notes.filter((n) => Math.abs(n.when - (LATENCY + BAR)) < 1e-6);
    expect(second.map((n) => n.masterBarIndex)).toEqual([0]);
    // Bar 1 again from 2.1 s (the handed-out wrap), then the longer loop's bar 2 at 4.1 s.
    const first = beatOf(r.sink).filter((n) => n.when < LATENCY + 3 * BAR - 1e-6);
    expect(first).toHaveLength(1);
    expect(first[0]?.when).toBeCloseTo(LATENCY + 2 * BAR, 6);
    noDoubles(r.sink);
  });

  it('too late to shorten the loop: what is handed out stands and the jump back waits for the cursor', async () => {
    const r = await run([0, 1], LATE, (rig2, song) => {
      rig2.transport.setLoop(bars(song, 0, 0));
    });
    expect(r.sink.cuts.filter((entry) => entry.kind === 'replan')).toHaveLength(0);
    // The beat, already handed out, plays once at 2.1 s; nothing sounds twice.
    expect(beatOf(r.sink).filter((n) => n.when < LATENCY + 2 * BAR + 0.01)).toHaveLength(1);
    noDoubles(r.sink);
  });
});

describe('a graced beat when the change comes before the crossing is out (#547)', () => {
  /** `count` 16th graces: a lead of `count` times 0.125 s at 120 BPM (4: a quarter). */
  const graces = (count: number) =>
    Array.from({ length: count }, () => ({
      duration: 16 as const,
      before: true,
      notes: [note(1, 3)],
    }));
  /** Bar 2's downbeat (tick 3840, 2.1 s) has `count` grace notes before it. */
  const graced = (count: number): Score =>
    sixteenths(4, (index) => (index === 16 ? { grace: graces(count) } : {}));
  const barRange = (song: Score, first: number, last: number) => {
    const start = song.masterBars[first];
    const end = song.masterBars[last];
    if (!start || !end) throw new Error('no bar');
    return { startBar: start.id, endBar: end.id };
  };
  const beatOf = (sink: RecordingSink) =>
    sink.heard().notes.filter((n) => n.masterBarIndex === 1 && n.beatIndex === 0);
  const noDoubles = (sink: RecordingSink) => {
    const whens = sink.heard().notes.map((n) => n.when.toFixed(6));
    expect(new Set(whens).size).toBe(whens.length);
  };

  async function change(
    count: number,
    loop: [number, number] | undefined,
    at: number,
    to: (song: Score) => ReturnType<typeof barRange> | undefined,
  ) {
    const song = graced(count);
    const r = rig(song, 20);
    if (loop) r.transport.setLoop(barRange(song, loop[0], loop[1]));
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at,
          run: () => {
            r.transport.setLoop(to(song));
          },
        },
      ],
    });
    return r;
  }

  // At 1.55 s the cursor is at about 2.05 s: past the beat's due tick (1.975 s) but short of the
  // wrap at 2.1 s. The old plan has already decided the beat.
  it('is played once when the loop is cleared with the cursor past its due tick', async () => {
    const r = await change(1, [0, 0], 1.55, () => undefined);
    expect(beatOf(r.sink)).toHaveLength(1);
    expect(beatOf(r.sink)[0]?.when).toBeCloseTo(LATENCY + BAR, 6);
    expect(r.sink.heard().notes).toHaveLength(NOTES);
    noDoubles(r.sink);
  });

  it('is played once when the loop is lengthened with the cursor past its due tick', async () => {
    const r = await change(1, [0, 0], 1.55, (song) => barRange(song, 0, 1));
    const first = beatOf(r.sink).filter((n) => n.when < LATENCY + 3 * BAR - 1e-6);
    expect(first).toHaveLength(1);
    expect(first[0]?.when).toBeCloseTo(LATENCY + BAR, 6);
    noDoubles(r.sink);
  });

  it('is not played when a loop ending before it is set with the cursor past its due tick', async () => {
    const r = await change(1, undefined, 1.55, (song) => barRange(song, 0, 0));
    expect(beatOf(r.sink)).toHaveLength(0);
    const at = r.sink.heard().notes.filter((n) => Math.abs(n.when - (LATENCY + BAR)) < 1e-6);
    expect(at.map((n) => n.masterBarIndex)).toEqual([0]);
    noDoubles(r.sink);
  });

  // A quarter-long grace (0.5 s) at 1.56 s: its due tick is 1.6 s, inside the 50 ms margin, so the
  // cut cannot be made. The change is applied at the cursor, exactly as with no re-plan: it can
  // lose the beat (clear, lengthen) or sound it over the wrap (set), as it did before #547. These
  // pin that, so a later change to this corner is noticed.
  const rowsOf = (r: Rig) =>
    byWhen(r.sink.heard().notes).map((n) => [n.when, n.masterBarIndex, n.beatIndex]);

  async function lateChange(
    loop: [number, number] | undefined,
    to: (song: Score) => ReturnType<typeof barRange> | undefined,
    replan: boolean,
  ) {
    const song = graced(4);
    const r = rig(song, 20, { replan });
    if (loop) r.transport.setLoop(barRange(song, loop[0], loop[1]));
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 1.56,
          run: () => {
            r.transport.setLoop(to(song));
          },
        },
      ],
    });
    return r;
  }

  const cases = [
    ['cleared', [0, 0], () => undefined],
    ['lengthened', [0, 0], (song: Score) => barRange(song, 0, 1)],
    ['set before the beat', undefined, (song: Score) => barRange(song, 0, 0)],
  ] as const;
  it.each(cases)(
    'a long lead too late to take back, %s: as with no re-plan',
    async (_, loop, to) => {
      const r = await lateChange(loop && [loop[0], loop[1]], to, true);
      expect(r.sink.cuts.filter((entry) => entry.kind === 'replan')).toHaveLength(0);
      expect(rowsOf(r)).toEqual(rowsOf(await lateChange(loop && [loop[0], loop[1]], to, false)));
    },
  );

  it('the same loop set again changes nothing: no second re-plan, the same notes heard', async () => {
    const once = await change(1, [0, 0], 1.55, () => undefined);
    const song = graced(1);
    const twice = rig(song, 20);
    twice.transport.setLoop(barRange(song, 0, 0));
    twice.transport.play();
    await drive(twice.context, {
      tickers: [twice.scheduler],
      actions: [
        {
          at: 1.55,
          run: () => {
            twice.transport.setLoop(undefined);
          },
        },
        {
          at: 1.7,
          run: () => {
            twice.transport.setLoop(undefined);
          },
        },
      ],
    });
    expect(twice.sink.cuts.filter((entry) => entry.kind === 'replan')).toHaveLength(1);
    expect(rowsOf(twice)).toEqual(rowsOf(once));
    // A loop that was already set is the same.
    const again = rig(song, 20);
    again.transport.setLoop(barRange(song, 0, 0));
    again.transport.play();
    await drive(again.context, {
      tickers: [again.scheduler],
      actions: [
        {
          at: 1.55,
          run: () => {
            again.transport.setLoop(barRange(song, 0, 1));
          },
        },
        {
          at: 1.7,
          run: () => {
            again.transport.setLoop(barRange(song, 0, 1));
          },
        },
      ],
    });
    expect(again.sink.cuts.filter((entry) => entry.kind === 'replan')).toHaveLength(1);
  });
});

describe('a jump back waits while a grace is sounding (#547)', () => {
  /** 3 bars of quarters at 120 BPM; bar 2's beats in `graced` have `count` 16th graces. */
  function quarters(graced: readonly number[], count: number): Score {
    let builder = score().tempo(120).track('guitar');
    for (let bar = 0; bar < 3; bar++) {
      builder = builder.bar();
      for (let beat = 0; beat < 4; beat++) {
        const options =
          bar === 1 && graced.includes(beat)
            ? {
                grace: Array.from({ length: count }, () => ({
                  duration: 16 as const,
                  before: true,
                  notes: [note(1, 3)],
                })),
              }
            : {};
        builder = builder.beat('4', [note(1, bar)], options);
      }
    }
    return builder.build();
  }

  async function shorten(song: Score, at: number, replan: boolean) {
    const first = song.masterBars[0];
    const second = song.masterBars[1];
    if (!first || !second) throw new Error('no bars');
    const r = rig(song, 14, { replan });
    r.transport.setLoop({ startBar: first.id, endBar: second.id });
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at,
          run: () => {
            r.transport.setLoop({ startBar: first.id, endBar: first.id });
          },
        },
      ],
    });
    return r;
  }

  const rows = (r: Rig) =>
    byWhen(r.sink.heard().notes)
      .filter((n) => n.when < 6)
      .map((n) => [n.when, n.masterBarIndex, n.beatIndex]);

  it('does not cut through a graced beat: the beat plays once and the jump comes at the cursor', async () => {
    // Bar 2's second beat (2.6 s) has a 16th grace; the loop is shortened to bar 1 at 2.45 s,
    // inside the lead, with its end long behind the playhead.
    const song = quarters([1], 1);
    const r = await shorten(song, 2.45, true);
    expect(r.sink.cuts.filter((entry) => entry.kind === 'replan')).toHaveLength(0);
    const beat = r.sink.heard().notes.filter((n) => n.masterBarIndex === 1 && n.beatIndex === 1);
    expect(beat[0]?.when).toBeCloseTo(LATENCY + BAR + 0.5, 6);
    expect(beat.filter((n) => n.when < 3)).toHaveLength(1);
    // The same as without a re-plan: bar 1 again from the cursor.
    expect(rows(r)).toEqual(rows(await shorten(song, 2.45, false)));
    const jump = byWhen(r.sink.heard().notes).find((n) => n.when > 2.9 && n.masterBarIndex === 0);
    expect(jump?.when).toBeLessThan(2.45 + 0.5 + 0.1);
  });

  it('jumps back at the cut when the change is outside the lead', async () => {
    const r = await shorten(quarters([1], 1), 2.2, true);
    const cut = r.sink.cuts.find((entry) => entry.kind === 'replan');
    expect(cut?.when).toBeCloseTo(2.25, 1);
  });

  it('a run of graced beats still jumps within one look-ahead', async () => {
    // Every beat of bar 2 has a quarter-long grace, so every cut tick sits inside one.
    const song = quarters([0, 1, 2, 3], 4);
    const r = await shorten(song, 2.45, true);
    expect(r.sink.cuts.filter((entry) => entry.kind === 'replan')).toHaveLength(0);
    const jump = byWhen(r.sink.heard().notes).find((n) => n.when > 2.9 && n.masterBarIndex === 0);
    expect(jump?.when).toBeLessThanOrEqual(2.45 + 0.5 + 0.1);
    expect(rows(r)).toEqual(rows(await shorten(song, 2.45, false)));
    const whens = r.sink.heard().notes.map((n) => n.when.toFixed(6));
    expect(new Set(whens).size).toBe(whens.length);
  });
});

describe('a loop whose first beat has a grace note, re-planned at its wrap (#547)', () => {
  const firstGraced = (): Score =>
    sixteenths(2, (index) =>
      index === 0 ? { grace: [{ duration: 16, before: true, notes: [note(1, 3)] }] } : {},
    );

  /** The notes of the second pass of bar 1, relative to the wrap, with the pace given. */
  async function secondPass(change?: (r: Rig) => void) {
    const song = firstGraced();
    const bar = song.masterBars[0];
    if (!bar) throw new Error('no bar');
    const r = rig(song, 14);
    r.transport.setLoop({ startBar: bar.id, endBar: bar.id });
    r.transport.on('loop', (loop) => {
      // The trainer's step, applied at the wrap by the handler.
      if (change && loop.pass === 1) r.transport.setTempo('percent', 50);
    });
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: change
        ? [
            {
              at: LATENCY + BAR - 0.3,
              run: () => {
                r.transport.setTempo('percent', 100);
              },
            },
          ]
        : [],
    });
    const wrap = LATENCY + BAR;
    return byWhen(r.sink.heard().notes)
      .filter((n) => n.when >= wrap - 1e-9 && n.when < wrap + BAR - 1e-6)
      .map((n) => [n.beatIndex, n.when - wrap, n.due - wrap]);
  }

  it('plays that beat as an uncut wrap does, after a take-back that cuts at the wrap', async () => {
    const plain = await secondPass();
    const cut = await secondPass((r) => r);
    expect(plain).toHaveLength(16);
    expect(cut).toHaveLength(16);
    for (const [index, row] of cut.entries()) {
      for (const [column, value] of row.entries()) {
        expect(value).toBeCloseTo(plain[index]?.[column] ?? NaN, 6);
      }
    }
  });
});

describe('a tempo change after a loop change that came too late (#547)', () => {
  /** Bar 2's downbeat (tick 3840, sounding at 2.1 s) has a 16th grace: handed out from 1.975 s. */
  const graced = (): Score =>
    sixteenths(4, (index) =>
      index === 16 ? { grace: [{ duration: 16, before: true, notes: [note(1, 3)] }] } : {},
    );
  const barRange = (song: Score, first: number, last: number) => {
    const start = song.masterBars[first];
    const end = song.masterBars[last];
    if (!start || !end) throw new Error('no bar');
    return { startBar: start.id, endBar: end.id };
  };
  const beatOf = (sink: RecordingSink) =>
    sink.heard().notes.filter((n) => n.masterBarIndex === 1 && n.beatIndex === 0);
  const noDoubles = (sink: RecordingSink) => {
    const whens = sink.heard().notes.map((n) => n.when.toFixed(6));
    expect(new Set(whens).size).toBe(whens.length);
  };
  const rowsOf = (r: Rig) =>
    byWhen(r.sink.heard().notes).map((n) => [n.when, n.masterBarIndex, n.beatIndex]);
  const replans = (r: Rig) => r.sink.cuts.filter((entry) => entry.kind === 'replan');
  /** The 90 % tempo: a 120 BPM bar lasts 2 / 0.9 s. */
  const SLOW_BAR = BAR / 0.9;
  const WRAP = LATENCY + BAR;

  async function run(
    loop: [number, number] | undefined,
    loopTo: (song: Score) => ReturnType<typeof barRange> | undefined,
    tempoAt: number,
    replan = true,
    fromWrap = false,
  ) {
    const song = graced();
    const r = rig(song, 30, { replan });
    if (loop) r.transport.setLoop(barRange(song, loop[0], loop[1]));
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: [
        {
          at: 1.94,
          run: () => {
            r.transport.setLoop(loopTo(song));
          },
        },
        {
          at: tempoAt,
          run: () => {
            r.transport.setTempo('percent', 90, fromWrap ? { fromWrap } : undefined);
          },
        },
      ],
    });
    return r;
  }

  // The speed trainer's take-back after a loop change that came too late (part C): the cut from
  // the last handed-out wrap passes through the same standing rule as any other.
  it.each([
    ['cleared', () => undefined],
    ['lengthened', (song: Score) => barRange(song, 0, 1)],
  ] as const)(
    '%s too late, then a fromWrap take-back: the beat is heard once and the new pace starts at the standing wrap',
    async (_, to) => {
      const r = await run([0, 0], to, 1.98, true, true);
      const plain = await run([0, 0], to, 1.98);
      expect(rowsOf(r)).toEqual(rowsOf(plain));
      const cuts = replans(r);
      expect(cuts).toHaveLength(1);
      expect(cuts[0]?.when).toBeCloseTo(WRAP, 6);
      const beat = beatOf(r.sink);
      expect(beat[0]?.when).toBeCloseTo(WRAP + SLOW_BAR, 4);
      // Everything before the wrap keeps the 100 % grid; from it on the 90 % one.
      for (const n of r.sink.heard().notes.filter((entry) => entry.when < WRAP - 1e-6)) {
        expect((n.when - LATENCY) / SIXTEENTH).toBeCloseTo(n.beatIndex, 4);
      }
      const second = byWhen(r.sink.heard().notes).filter((n) => n.when >= WRAP - 1e-6);
      expect(second[1]?.when).toBeCloseTo(WRAP + SIXTEENTH / 0.9, 4);
      noDoubles(r.sink);
    },
  );

  // In these two rigs no loop crossing is handed out when the take-back is called (with a loop set
  // there is no loop yet; with one shortened the old loop's wrap is at 4.1 s, outside the window),
  // and the jump back a too-late loop change hands out is not a wrap. So `fromWrap` falls back to a
  // plain `setTempo`, and `afterStanding` moves that plain cut to the jump: the notes equal the
  // plain run. Only the cleared and lengthened cases above put a `fromWrap` cut through it.
  it.each([
    ['set', undefined],
    ['shortened', [0, 1] as [number, number]],
  ] as const)(
    '%s too late, then a fromWrap take-back: lossless, the new pace after the jump back',
    async (_, loop) => {
      const to = (song: Score) => barRange(song, 0, 0);
      const r = await run(loop, to, 1.98, true, true);
      const off = await run(loop, to, 1.98, false);
      const plain = await run(loop, to, 1.98);
      expect(beatOf(r.sink)).toHaveLength(1);
      expect(beatOf(r.sink)[0]?.when).toBeCloseTo(WRAP, 6);
      noDoubles(r.sink);
      // The plain cut moves to the jump back: the new pace starts there, nothing before it is touched.
      const jump = byWhen(off.sink.heard().notes).find(
        (n) => n.when > WRAP && n.masterBarIndex === 0,
      )?.when;
      const cuts = replans(r);
      expect(cuts).toHaveLength(1);
      expect(cuts[0]?.when).toBeCloseTo(jump ?? 0, 6);
      expect(rowsOf(r)).toEqual(rowsOf(plain));
    },
  );

  it('cleared too late, then a tempo change: the beat is heard once, from the standing wrap', async () => {
    const r = await run([0, 0], () => undefined, 1.98);
    const cuts = replans(r);
    expect(cuts).toHaveLength(1);
    // The cut is the wrap, not the grace start (2.033 s of the old grid).
    expect(cuts[0]?.when).toBeCloseTo(WRAP, 6);
    const beat = beatOf(r.sink);
    expect(beat).toHaveLength(1);
    expect(beat[0]?.when).toBeCloseTo(WRAP + SLOW_BAR, 4);
    expect(beat[0]?.due).toBeCloseTo(WRAP + SLOW_BAR - SIXTEENTH / 0.9, 4);
    // Bar 1 again from the wrap on the 90 % grid; everything before it on the 100 % grid.
    const second = byWhen(r.sink.heard().notes).filter((n) => n.when >= WRAP - 1e-6);
    expect(second[0]?.masterBarIndex).toBe(0);
    expect(second[1]?.when).toBeCloseTo(WRAP + SIXTEENTH / 0.9, 4);
    for (const n of r.sink.heard().notes.filter((entry) => entry.when < WRAP - 1e-6)) {
      expect(n.masterBarIndex).toBe(0);
      expect((n.when - LATENCY) / SIXTEENTH).toBeCloseTo(n.beatIndex, 4);
    }
    expect(r.loops.map((e) => e.pass)).toEqual([1]);
    noDoubles(r.sink);
  });

  it('lengthened too late, then a tempo change: the beat is heard once per pass', async () => {
    const r = await run([0, 0], (song) => barRange(song, 0, 1), 1.98);
    const cuts = replans(r);
    expect(cuts).toHaveLength(1);
    expect(cuts[0]?.when).toBeCloseTo(WRAP, 6);
    const beat = beatOf(r.sink);
    // Bar 2 is first heard after the pass of bar 1 the wrap handed out, then once per pass of the
    // lengthened loop; the first pass of bars 1-2 comes at 90 %.
    expect(beat.slice(0, 2).map((n) => n.when)).toEqual([
      expect.closeTo(WRAP + SLOW_BAR, 4),
      expect.closeTo(WRAP + 3 * (SLOW_BAR / 1), 3),
    ]);
    expect(r.loops.map((e) => e.pass).slice(0, 2)).toEqual([1, 2]);
    noDoubles(r.sink);
  });

  // The too-late set or shorten already handed out the jump back at the cursor of that change.
  // The kept beat sounds once at 2.1 s, and the tempo applies from that jump at the earliest: the
  // cut is the jump's own start, never before it, so nothing is lost, doubled or sounded beside it.
  it.each([
    ['set', undefined],
    ['shortened', [0, 1] as [number, number]],
  ] as const)(
    '%s too late, then a tempo change: from the jump back, not before it',
    async (_, loop) => {
      const to = (song: Score) => barRange(song, 0, 0);
      const r = await run(loop, to, 1.98);
      const same = await run(loop, to, 1.98, false);
      const jump = byWhen(same.sink.heard().notes).find(
        (n) => n.when > WRAP && n.masterBarIndex === 0,
      )?.when;
      expect(jump).toBeGreaterThan(2.1);
      // At most one cut, and only at the jump: the cut is not before the standing decision.
      for (const cut of replans(r)) expect(cut.when).toBeCloseTo(jump ?? 0, 6);
      const upTo = (rig2: Rig) =>
        rowsOf(rig2).filter((row) => (row[0] as number) < (jump ?? 0) + 1e-6);
      expect(upTo(r)).toEqual(upTo(same));
      expect(beatOf(r.sink)).toHaveLength(1);
      expect(beatOf(r.sink)[0]?.when).toBeCloseTo(WRAP, 6);
      noDoubles(r.sink);
    },
  );

  it('a tempo change after the standing end keeps its own cut', async () => {
    const r = await run([0, 0], () => undefined, 2.06);
    const cuts = replans(r);
    expect(cuts).toHaveLength(1);
    // Not moved to the wrap (2.1 s): it is the tempo's own cut, 50 ms plus a scheduler tick after 2.06 s.
    expect(cuts[0]?.when).toBeGreaterThan(2.1 + 0.005);
    expect(cuts[0]?.when).toBeLessThan(2.06 + 0.05 + 2 * TICK);
    expect(beatOf(r.sink)).toHaveLength(1);
    noDoubles(r.sink);
  });
});

describe('a take-back from the handed-out wrap (#547, part C)', () => {
  const WRAP = LATENCY + BAR;

  function wrapRig(options: { replan?: boolean; plain?: boolean } = {}) {
    const song = sixteenths();
    const bar = song.masterBars[1];
    if (!bar) throw new Error('no bar');
    const r = rig(song, 14, options);
    r.transport.setLoop({ startBar: bar.id, endBar: bar.id });
    return r;
  }

  interface Trial {
    options?: { replan?: boolean; plain?: boolean };
    /** The step the trainer takes inside the handler of pass 1. */
    step?: number;
    /** What the take-back does, at `at`. */
    actions?: { at: number; run: (t: Transport) => void }[];
    /** Runs on the rig before play. */
    setup?: (r: Rig) => void;
  }

  async function trial({ options, step, actions = [], setup }: Trial) {
    const r = wrapRig(options);
    setup?.(r);
    r.transport.on('loop', (loop) => {
      if (loop.pass === 1 && step !== undefined) r.transport.setTempo('percent', step);
    });
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: actions.map(({ at, run }) => ({
        at,
        run: () => {
          run(r.transport);
        },
      })),
    });
    return r;
  }

  const rows = (r: Rig) => byWhen(r.sink.heard().notes).map((n) => [n.when, n.playbackTick]);
  const replans = (r: Rig) => r.sink.cuts.filter((entry) => entry.kind === 'replan');
  const after = (r: Rig, from: number, count: number) =>
    byWhen(r.sink.heard().notes)
      .filter((n) => n.when >= from - 1e-9)
      .slice(0, count);

  it('keeps the ending pass at its pace and starts the next one at the new tempo (stepDown shape)', async () => {
    const r = await trial({
      step: 50,
      actions: [
        {
          at: WRAP - 0.3,
          run: (t) => {
            t.setTempo('percent', 200, { fromWrap: true });
          },
        },
      ],
    });
    const before = byWhen(r.sink.heard().notes).filter((n) => n.when < WRAP - 1e-9);
    // Every note of the ending pass, once.
    expect(before).toHaveLength(16);
    expect(new Set(before.map((n) => n.playbackTick)).size).toBe(16);
    for (const [i, n] of before.entries()) expect(n.when).toBeCloseTo(oldGrid(i), 6);
    for (const [i, n] of after(r, WRAP, 16).entries()) {
      expect(n.when).toBeCloseTo(WRAP + (i * SIXTEENTH) / 2, 6);
    }
    expect(replans(r)).toHaveLength(1);
    expect(replans(r)[0]?.when).toBeCloseTo(WRAP, 6);
    expect(r.wraps.filter((when) => Math.abs(when - WRAP) < 1e-6)).toHaveLength(2);
    expect(r.loops.filter((loop) => loop.pass === 1)).toHaveLength(1);
  });

  it('does the same when the judged pass took no step', async () => {
    const r = await trial({
      actions: [
        {
          at: WRAP - 0.3,
          run: (t) => {
            t.setTempo('percent', 50, { fromWrap: true });
          },
        },
      ],
    });
    const before = byWhen(r.sink.heard().notes).filter((n) => n.when < WRAP - 1e-9);
    // Every note of the ending pass, once.
    expect(before).toHaveLength(16);
    expect(new Set(before.map((n) => n.playbackTick)).size).toBe(16);
    for (const [i, n] of before.entries()) expect(n.when).toBeCloseTo(oldGrid(i), 6);
    for (const [i, n] of after(r, WRAP, 16).entries()) {
      expect(n.when).toBeCloseTo(WRAP + i * SIXTEENTH * 2, 6);
    }
    expect(replans(r)[0]?.when).toBeCloseTo(WRAP, 6);
  });

  it('is a plain setTempo when the wrap is closer than 50 ms', async () => {
    const at = WRAP - 0.03;
    const r = await trial({
      actions: [
        {
          at,
          run: (t) => {
            t.setTempo('percent', 50, { fromWrap: true });
          },
        },
      ],
    });
    const plain = await trial({
      actions: [
        {
          at,
          run: (t) => {
            t.setTempo('percent', 50);
          },
        },
      ],
    });
    expect(rows(r)).toEqual(rows(plain));
    // Cut within a note or two of the call plus the margin, not at the wrap.
    expect(replans(r)[0]?.when ?? 0).toBeGreaterThanOrEqual(at + REPLAN_MARGIN - 1e-6);
    expect(replans(r)[0]?.when ?? 0).toBeLessThan(at + REPLAN_MARGIN + SIXTEENTH);
    const keys = r.sink
      .heard()
      .notes.map((n) => `${String(n.playbackTick)}:${String(n.note.string)}:${n.when.toFixed(4)}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('is a plain setTempo when the crossing is not handed out yet', async () => {
    const at = WRAP - 0.8;
    const r = await trial({
      actions: [
        {
          at,
          run: (t) => {
            t.setTempo('percent', 50, { fromWrap: true });
          },
        },
      ],
    });
    const plain = await trial({
      actions: [
        {
          at,
          run: (t) => {
            t.setTempo('percent', 50);
          },
        },
      ],
    });
    expect(rows(r)).toEqual(rows(plain));
  });

  it('cuts nothing when the pace from the wrap is already the new one', async () => {
    const r = await trial({
      step: 50,
      actions: [
        {
          at: WRAP - 0.3,
          run: (t) => {
            t.setTempo('percent', 50, { fromWrap: true });
          },
        },
      ],
    });
    expect(replans(r)).toHaveLength(0);
    expect(r.sink.notes.filter((n) => n.cancelled)).toHaveLength(0);
  });

  it('re-plans at once inside the throttle, with no trailing re-plan before the wrap', async () => {
    const r = await trial({
      actions: [
        {
          at: WRAP - 0.35,
          run: (t) => {
            t.setTempo('percent', 80);
          },
        },
        {
          at: WRAP - 0.32,
          run: (t) => {
            t.setTempo('percent', 50, { fromWrap: true });
          },
        },
      ],
    });
    const cuts = replans(r);
    expect(cuts).toHaveLength(2);
    expect(cuts[0]?.when ?? 0).toBeLessThan(WRAP - 0.1);
    // The 80 % pass moved the wrap to about 2.17 s: the second cut is at that wrap.
    const wrap = cuts[1]?.when ?? 0;
    expect(wrap).toBeGreaterThan(WRAP + 0.05);
    expect(wrap).toBeLessThan(WRAP + 0.1);
    const middle = byWhen(r.sink.heard().notes).filter(
      (n) => n.when >= (cuts[0]?.when ?? 0) + 0.1 && n.when < wrap - 1e-9,
    );
    for (let i = 1; i < middle.length; i++) {
      expect((middle[i]?.when ?? 0) - (middle[i - 1]?.when ?? 0)).toBeCloseTo(SIXTEENTH / 0.8, 6);
    }
    for (const [i, n] of after(r, wrap, 8).entries()) {
      expect(n.when).toBeCloseTo(wrap + i * SIXTEENTH * 2, 6);
    }
  });

  it('is the plain setTempo with replan: false and with a sink without cancelFrom', async () => {
    for (const options of [{ replan: false }, { plain: true }]) {
      const at = WRAP - 0.3;
      const wrap = await trial({
        options,
        actions: [
          {
            at,
            run: (t) => {
              t.setTempo('percent', 50, { fromWrap: true });
            },
          },
        ],
      });
      const plain = await trial({
        options,
        actions: [
          {
            at,
            run: (t) => {
              t.setTempo('percent', 50);
            },
          },
        ],
      });
      expect(wrap.sink.notes.map((n) => [n.when, n.playbackTick, n.calledAt])).toEqual(
        plain.sink.notes.map((n) => [n.when, n.playbackTick, n.calledAt]),
      );
    }
  });

  it('cuts at the later of two handed-out wraps when the loop is shorter than the window', async () => {
    let handed: number[] = [];
    let wraps: readonly number[] = [];
    const at = 1.2;
    const r = await trial({
      setup: (rg) => {
        wraps = rg.wraps;
        rg.transport.setTempo('percent', 800);
      },
      actions: [
        {
          at,
          run: (t) => {
            // `wraps` of the rig is the sink-side list of every wrap handed out so far.
            handed = [...wraps];
            t.setTempo('percent', 400, { fromWrap: true });
          },
        },
      ],
    });
    const ahead = handed.filter((when) => when >= at + REPLAN_MARGIN);
    expect(ahead.length).toBeGreaterThanOrEqual(2);
    expect(replans(r)[0]?.when).toBeCloseTo(Math.max(...ahead), 6);
    const before = byWhen(r.sink.heard().notes).filter(
      (n) => n.when > at && n.when < (replans(r)[0]?.when ?? 0) - 1e-9,
    );
    // Every pass between the first wrap ahead and the cut keeps its 16 notes, once, at 800 %.
    const cutAt = replans(r)[0]?.when ?? 0;
    const kept = byWhen(r.sink.heard().notes).filter(
      (n) => n.when >= (ahead[0] ?? 0) - 1e-6 && n.when < cutAt - 1e-6,
    );
    expect(kept).toHaveLength(16 * (ahead.length - 1));
    expect(new Set(kept.map((n) => n.when.toFixed(6))).size).toBe(kept.length);
    for (let i = 1; i < before.length; i++) {
      expect((before[i]?.when ?? 0) - (before[i - 1]?.when ?? 0)).toBeCloseTo(SIXTEENTH / 8, 6);
    }
    // From the cut on the notes are at 400 %.
    const rest = after(r, cutAt, 16);
    expect(rest).toHaveLength(16);
    for (const [i, n] of rest.entries()) expect(n.when).toBeCloseTo(cutAt + (i * SIXTEENTH) / 4, 6);
  });

  it('inside a loop handler it applies at the wrap, as without it', async () => {
    const run = async (options?: { fromWrap: boolean }) => {
      const r = wrapRig();
      r.transport.on('loop', (loop) => {
        if (loop.pass === 1) r.transport.setTempo('percent', 50, options);
      });
      r.transport.play();
      await drive(r.context, { tickers: [r.scheduler], actions: [] });
      return r;
    };
    const withOption = await run({ fromWrap: true });
    const without = await run();
    expect(rows(withOption)).toEqual(rows(without));
    expect(replans(withOption)).toHaveLength(0);
  });
});

describe('a take-back from the wrap over a loop whose first beat has a grace note (#547, part C)', () => {
  const firstGraced = (): Score =>
    sixteenths(2, (index) =>
      index === 0 ? { grace: [{ duration: 16, before: true, notes: [note(1, 3)] }] } : {},
    );

  async function secondPass(change: (r: Rig) => ((t: Transport) => void) | undefined) {
    const song = firstGraced();
    const bar = song.masterBars[0];
    if (!bar) throw new Error('no bar');
    const r = rig(song, 14);
    r.transport.setLoop({ startBar: bar.id, endBar: bar.id });
    const action = change(r);
    r.transport.play();
    await drive(r.context, {
      tickers: [r.scheduler],
      actions: action
        ? [
            {
              at: LATENCY + BAR - 0.3,
              run: () => {
                action(r.transport);
              },
            },
          ]
        : [],
    });
    const wrap = LATENCY + BAR;
    return byWhen(r.sink.heard().notes)
      .filter((n) => n.when >= wrap - 1e-9 && n.when < wrap + BAR - 1e-6)
      .map((n) => [n.beatIndex, n.when - wrap, n.due - wrap]);
  }

  it('hears the graced beat once, at the new pace from the wrap', async () => {
    // The reference: the same pace applied exactly at the wrap, from the loop handler.
    const reference = await secondPass((r) => {
      r.transport.on('loop', (loop) => {
        if (loop.pass === 1) r.transport.setTempo('percent', 200);
      });
      return undefined;
    });
    const cut = await secondPass(() => (t) => {
      t.setTempo('percent', 200, { fromWrap: true });
    });
    expect(cut).toHaveLength(reference.length);
    expect(cut.filter((row) => row[0] === 0)).toHaveLength(
      reference.filter((row) => row[0] === 0).length,
    );
    for (const [index, row] of cut.entries()) {
      for (const [column, value] of row.entries()) {
        expect(value).toBeCloseTo(reference[index]?.[column] ?? NaN, 6);
      }
    }
  });
});
