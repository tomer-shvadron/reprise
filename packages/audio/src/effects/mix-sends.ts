import type { Id, Score, Track } from '@reprise/model';

import type { MixSends } from './presets';

/** What a track's beats do to the sends: whether any raises one, and whether for every track. */
export interface BeatSends {
  reverb: boolean;
  chorus: boolean;
  allReverb: boolean;
  allChorus: boolean;
}

// Tracks are immutable and shared across edits, so an edit rescans only the tracks it replaced.
const memo = new WeakMap<Track, BeatSends>();

/**
 * Whether any beat of the track, in any voice (rests and tied beats included, as the scheduler
 * hands out the mixer change of every beat), changes the reverb or the chorus to above 0. A
 * change to 0 needs no stage built ahead: the send or stage exists already when the level was
 * above 0, and a track that never rises above 0 has nothing to turn down.
 */
export function beatSendsOf(track: Track): BeatSends {
  const known = memo.get(track);
  if (known) return known;
  const found: BeatSends = { reverb: false, chorus: false, allReverb: false, allChorus: false };
  for (const bar of track.bars) {
    for (const voice of bar.voices) {
      for (const beat of voice.beats) {
        const { reverb, chorus } = beat.mix ?? {};
        if (reverb && reverb.value > 0) {
          found.reverb = true;
          if (reverb.allTracks) found.allReverb = true;
        }
        if (chorus && chorus.value > 0) {
          found.chorus = true;
          if (chorus.allTracks) found.allChorus = true;
        }
      }
    }
  }
  memo.set(track, found);
  return found;
}

/** Per track, the sends some beat of the song raises: an `allTracks` change counts for every track. */
export function mixSendsOf(score: Pick<Score, 'tracks'>): Map<Id, MixSends> {
  const scans = score.tracks.map((track) => ({ id: track.id, ...beatSendsOf(track) }));
  const allReverb = scans.some((scan) => scan.allReverb);
  const allChorus = scans.some((scan) => scan.allChorus);
  return new Map(
    scans.map((scan) => [
      scan.id,
      { reverb: allReverb || scan.reverb, chorus: allChorus || scan.chorus },
    ]),
  );
}
