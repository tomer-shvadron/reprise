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
    expect(track && beatSendsOf(track)).toMatchObject({
      reverb: false,
      chorus: true,
      changesChorus: true,
      changesReverb: false,
      allChorus: false,
    });
    const [other] = song([{ reverb: { value: 1, allTracks: true } }]).tracks;
    expect(other && beatSendsOf(other)).toMatchObject({
      reverb: true,
      chorus: false,
      allReverb: true,
      allChangesReverb: true,
      allChorus: false,
    });
  });

  it('counts a change to 0 as a change, not as a raise; volume, pan and program as neither', () => {
    const [track] = song([
      { reverb: { value: 0 }, chorus: { value: 0 }, volume: { value: 90 }, pan: { value: 10 } },
    ]).tracks;
    expect(track && beatSendsOf(track)).toMatchObject({
      reverb: false,
      chorus: false,
      changesReverb: true,
      changesChorus: true,
    });
    const [plain] = song([{ volume: { value: 90 }, program: 30 }]).tracks;
    expect(plain && beatSendsOf(plain)).toMatchObject({
      changesReverb: false,
      changesChorus: false,
    });
  });

  it('counts a rest and a beat in another voice', () => {
    const built = score()
      .track('guitar')
      .bar()
      .beat('1', [note(1, 3)])
      .voice(1)
      .rest('1', { mix: { reverb: { value: 50 } } })
      .build();
    const [track] = built.tracks;
    if (!track) throw new Error('no track');
    expect(beatSendsOf(track).reverb).toBe(true);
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
    expect(sends.get(a ?? '')?.raises).toEqual({ reverb: false, chorus: true });
    expect(sends.get(b ?? '')?.raises).toEqual({ reverb: true, chorus: false });
    expect(sends.get(c ?? '')?.raises).toEqual({ reverb: false, chorus: false });
    expect(sends.get(c ?? '')?.changes).toEqual({ reverb: false, chorus: false });
  });

  it('spreads an allTracks change to every track', () => {
    const built = song([{ chorus: { value: 40, allTracks: true } }, undefined]);
    for (const track of built.tracks) {
      const sends = mixSendsOf(built.tracks).get(track.id);
      expect(sends?.raises).toEqual({ reverb: false, chorus: true });
      expect(sends?.changes).toEqual({ reverb: false, chorus: true });
    }
  });

  it('spreads an allTracks change to 0 as a change, not a raise', () => {
    const built = song([{ chorus: { value: 0, allTracks: true } }, undefined]);
    for (const track of built.tracks) {
      const sends = mixSendsOf(built.tracks).get(track.id);
      expect(sends?.raises.chorus).toBe(false);
      expect(sends?.changes.chorus).toBe(true);
    }
  });
});
