import { PPQ } from '@reprise/model';
import type { GraceBeat } from '@reprise/model';
import { note, score } from '@reprise/model/testing';
import { describe, expect, it } from 'vitest';

import { graceLeadTicks } from './grace-lead';
import { RecordingSink } from './recording-sink';
import { advance, hitEventOf, noteEventOf, startRun, wahEventOf } from './scheduler';
import type { Advanced } from './scheduler';
import { createTimeline } from './timeline';

// 120 bpm, quarters at 0, 0.5, 1.0, 1.5 s. The third carries a grace note before it, so it is due
// a grace lead ahead of its onset; the fourth carries a mixer change, a golpe and a wah mark.
const grace = (): GraceBeat => ({ duration: 16, before: true, notes: [note(1, 3)] });
const song = score()
  .tempo(120)
  .track('guitar')
  .bar()
  .beat('4', [note(1, 5)])
  .beat('4', [note(1, 5)])
  .beat('4', [note(1, 5)], { grace: [grace()] })
  .beat('4', [note(1, 5)], {
    effects: { golpe: 'thumb', wah: 'closed' },
    mix: { volume: { value: 90 } },
  })
  .build();
const timeline = createTimeline(song);
const PACE = { kind: 'scaled', rate: 1 } as const;
const [guitar] = song.tracks;
const graced = guitar?.bars[0]?.voices[0].beats[2];
if (!graced) throw new Error('the song has a graced beat');
const lead = (graceLeadTicks(graced) * 60) / (PPQ * 120);

/** Hands the first 1.7 s out the way the transport does, into a RecordingSink. */
function handOut(sink: RecordingSink): Advanced {
  const run = startRun(timeline, { tick: 0, time: 0, pace: PACE, loop: undefined, countIn: false });
  const result = advance(timeline, run, { now: 0, horizon: 1.7, metronome: true });
  for (const scheduled of result.notes) sink.noteOn(noteEventOf(scheduled));
  for (const mix of result.mixes) {
    const { tick, ...rest } = mix;
    sink.mix({ ...rest, playbackTick: tick, mix: mix.mix });
  }
  for (const hit of result.hits) sink.hit(hitEventOf(hit));
  for (const wah of result.wahs) sink.wah(wahEventOf(wah));
  for (const click of result.clicks) sink.click(click.when, click.accent);
  return result;
}

describe('NoteEvent.due', () => {
  it('is the onset for a plain note and a grace lead earlier for a graced beat', () => {
    const sink = new RecordingSink();
    handOut(sink);
    expect(sink.notes.map((event) => event.when)).toEqual([0, 0.5, 1, 1.5]);
    expect(lead).toBeGreaterThan(0);
    expect(sink.notes.map((event) => event.due)).toEqual([0, 0.5, 1 - lead, 1.5]);
  });

  it('is never after the onset, even when handed out late', () => {
    // 20 ms past the graced beat's due time: it is handed out late, at `now`.
    const now = 1 - lead + 0.02;
    const seek = startRun(timeline, {
      tick: PPQ * 2,
      time: now,
      pace: PACE,
      loop: undefined,
      countIn: false,
    });
    const result = advance(timeline, seek, { now, horizon: now + 0.5, metronome: false });
    expect(result.notes.length).toBeGreaterThan(0);
    for (const scheduled of result.notes) {
      expect(scheduled.due).toBeLessThanOrEqual(scheduled.when);
      expect(scheduled.due).toBeGreaterThanOrEqual(now);
    }
  });
});

describe('RecordingSink.cancelFrom', () => {
  it('cancels notes by due and every other event by when, and leaves what is due earlier', () => {
    const sink = new RecordingSink();
    handOut(sink);
    expect([sink.mixes.length, sink.hits.length, sink.wahs.length]).toEqual([1, 1, 2]);
    // Between the graced beat's due time and its onset.
    sink.cancelFrom(1 - lead / 2);
    const { notes, mixes, hits, wahs, clicks } = sink.heard();
    expect(notes.map((event) => event.when)).toEqual([0, 0.5, 1]);
    expect(mixes).toHaveLength(0);
    expect(hits).toHaveLength(0);
    // The run's start restore stays, the mark's engage at 1.5 goes.
    expect(wahs.map((event) => event.restore)).toEqual([true]);
    // Clicks are the metronome's, cancelled by `cancelClicksFrom` only.
    expect(clicks).toHaveLength(4);
    expect(sink.cuts.filter((cut) => cut.kind === 'replan')).toHaveLength(1);
  });

  it('cancels an event due exactly at the cut and keeps the one just before', () => {
    const sink = new RecordingSink();
    handOut(sink);
    const [, , third] = sink.notes;
    if (!third) throw new Error('a third note');
    sink.cancelFrom(third.due);
    expect(sink.heard().notes.map((event) => event.when)).toEqual([0, 0.5]);
    const kept = new RecordingSink();
    handOut(kept);
    kept.cancelFrom(third.due + 1e-9);
    expect(kept.heard().notes.map((event) => event.when)).toEqual([0, 0.5, 1]);
  });

  it('hears each event once after the same events are sent again', () => {
    const sink = new RecordingSink();
    handOut(sink);
    sink.cancelFrom(0.9);
    sink.cancelClicksFrom(0.9);
    const again = new RecordingSink();
    handOut(again);
    for (const event of again.notes) if (event.due >= 0.9) sink.noteOn(event);
    for (const click of again.clicks) if (click.when >= 0.9) sink.click(click.when, click.accent);
    const heard = sink.heard();
    expect(heard.notes.map((event) => event.playbackTick)).toEqual([0, PPQ, PPQ * 2, PPQ * 3]);
    expect(heard.clicks.map((click) => click.when)).toEqual([0, 0.5, 1, 1.5]);
  });

  it('cancels clicks that start at or after the cut with their own method, and leaves the notes', () => {
    const sink = new RecordingSink();
    handOut(sink);
    sink.cancelClicksFrom(1);
    const heard = sink.heard();
    expect(heard.clicks.map((click) => click.when)).toEqual([0, 0.5]);
    expect(heard.notes).toHaveLength(4);
    expect(sink.cuts.map((cut) => cut.kind)).toEqual(['clicks-replan']);
  });
});

describe('RecordingSink and a cut before its clock', () => {
  it('takes the cut as now, as the real sinks do', () => {
    const clock = { currentTime: 0.6 };
    const sink = new RecordingSink(clock);
    handOut(sink);
    sink.cancelFrom(0.1);
    sink.cancelClicksFrom(0.1);
    // Only what is due at or after 0.6 goes: the notes at 0 and 0.5 are kept.
    expect(sink.heard().notes.map((event) => event.when)).toEqual([0, 0.5]);
    expect(sink.heard().clicks.map((click) => click.when)).toEqual([0, 0.5]);
    expect(sink.cuts.map((cut) => cut.when)).toEqual([0.6, 0.6]);
  });
});
