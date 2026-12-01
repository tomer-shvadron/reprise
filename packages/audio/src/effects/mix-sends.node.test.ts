import { applyCommand, setNote } from '@reprise/model';
import type { Score } from '@reprise/model';
import { beatOf, note, score } from '@reprise/model/testing';
import type { BeatSpec } from '@reprise/model/testing';
import { describe, expect, it } from 'vitest';

import { beatSendsOf, mixSendsOf } from './mix-sends';

/** One track per entry, each with two bars of one beat; `mixes[i]` is the mix of track i's first beat. */
function song(mixes: readonly BeatSpec['mix'][]): Score {
  let builder = score();
  mixes.forEach((mix) => {
    builder = builder
      .track('guitar')
      .bar()
      .beat('1', [note(1, 3)], mix ? { mix } : {});
    builder = builder.bar().beat('1', [note(1, 3)]);
  });
  return builder.build();
}

describe('beatSendsOf', () => {
  it('flags a reverb or chorus change above 0, per part', () => {
    const [track] = song([{ chorus: { value: 40 } }]).tracks;
    expect(track && beatSendsOf(track)).toEqual({
      reverb: false,
      chorus: true,
      allReverb: false,
      allChorus: false,
    });
    const [other] = song([{ reverb: { value: 1, allTracks: true } }]).tracks;
    expect(other && beatSendsOf(other)).toEqual({
      reverb: true,
      chorus: false,
      allReverb: true,
      allChorus: false,
    });
  });

  it('does not count a change to 0, nor volume, pan or program', () => {
    const [track] = song([
      { reverb: { value: 0 }, chorus: { value: 0 }, volume: { value: 90 }, pan: { value: 10 } },
    ]).tracks;
    expect(track && beatSendsOf(track)).toMatchObject({ reverb: false, chorus: false });
  });

  it('counts a rest and a beat in another voice', () => {
    const built = score()
      .track('guitar')
      .bar()
      .beat('1', [note(1, 3)])
      .build();
    const [track] = built.tracks;
    if (!track) throw new Error('no track');
    const bar = track.bars[0];
    const voice = bar?.voices[0];
    const first = voice?.beats[0];
    if (!bar || !voice || !first) throw new Error('no beat');
    const [, , third, fourth] = bar.voices;
    const quiet = { ...first, id: 'r', notes: [], mix: { reverb: { value: 50 } } };
    const mixed = {
      ...track,
      bars: [{ ...bar, voices: [voice, { ...voice, id: 'v2', beats: [quiet] }, third, fourth] }],
    } satisfies typeof track;
    expect(beatSendsOf(mixed).reverb).toBe(true);
  });

  it('memoises per track object, and rescans only the track an edit replaced', () => {
    const before = song([{ chorus: { value: 40 } }, undefined]);
    const [first, second] = before.tracks;
    if (!first || !second) throw new Error('no tracks');
    expect(beatSendsOf(first)).toBe(beatSendsOf(first));
    const after = applyCommand(
      before,
      setNote({ beatId: beatOf(before, 1, 0, 0).id }, { string: 1, fret: 5 }),
    ).score;
    const [firstAfter, secondAfter] = after.tracks;
    if (!firstAfter || !secondAfter) throw new Error('no tracks');
    expect(firstAfter).toBe(first);
    expect(beatSendsOf(firstAfter)).toBe(beatSendsOf(first));
    expect(secondAfter).not.toBe(second);
    expect(beatSendsOf(secondAfter)).not.toBe(beatSendsOf(second));
  });
});

describe('mixSendsOf', () => {
  it('maps each track to its own parts', () => {
    const built = song([{ chorus: { value: 40 } }, { reverb: { value: 40 } }, undefined]);
    const sends = mixSendsOf(built.tracks);
    const [a, b, c] = built.tracks.map((track) => track.id);
    expect(sends.get(a ?? '')).toEqual({ reverb: false, chorus: true });
    expect(sends.get(b ?? '')).toEqual({ reverb: true, chorus: false });
    expect(sends.get(c ?? '')).toEqual({ reverb: false, chorus: false });
  });

  it('spreads an allTracks change to every track', () => {
    const built = song([{ chorus: { value: 40, allTracks: true } }, undefined]);
    for (const track of built.tracks) {
      expect(mixSendsOf(built.tracks).get(track.id)).toEqual({ reverb: false, chorus: true });
    }
  });
});
