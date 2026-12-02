import type { ChannelMixChange, Id, Track } from '@reprise/model';

import type { MixSends } from './presets';

/** What a track's beats do to the sends. */
export interface BeatSends {
  /** Some beat raises the reverb above 0: the send is built ahead. */
  reverb: boolean;
  /** Some beat raises the chorus above 0: the stage is built ahead. */
  chorus: boolean;
  /** Some beat changes the reverb to any value, 0 included: the file drives the send. */
  changesReverb: boolean;
  changesChorus: boolean;
  /** The same two, for a change that is `allTracks` (it reaches every track). */
  allReverb: boolean;
  allChorus: boolean;
  allChangesReverb: boolean;
  allChangesChorus: boolean;
}

/** Per track, the parts some beat raises (built ahead) and changes (driven by the file). */
export interface TrackMixSends {
  raises: MixSends;
  changes: MixSends;
}

// Tracks are immutable and shared across edits, so an edit rescans only the tracks it replaced.
const memo = new WeakMap<Track, BeatSends>();

/**
 * Whether any beat of the track, in any voice (rests and tied beats included, as the scheduler
 * hands out the mixer change of every beat), raises the reverb or the chorus above 0, and whether
 * it changes either to any value. A raise decides what is built ahead; a change, to 0 too, decides
 * whether the file drives the part, so a track at chorus 100 that a beat turns off follows it.
 */
export function beatSendsOf(track: Track): BeatSends {
  const known = memo.get(track);
  if (known) return known;
  const found: BeatSends = {
    reverb: false,
    chorus: false,
    changesReverb: false,
    changesChorus: false,
    allReverb: false,
    allChorus: false,
    allChangesReverb: false,
    allChangesChorus: false,
  };
  for (const bar of track.bars) {
    for (const voice of bar.voices) {
      for (const beat of voice.beats) {
        const { reverb, chorus } = beat.mix ?? {};
        if (reverb) {
          found.changesReverb = true;
          if (reverb.allTracks) found.allChangesReverb = true;
          if (reverb.value > 0) {
            found.reverb = true;
            if (reverb.allTracks) found.allReverb = true;
          }
        }
        if (chorus) {
          found.changesChorus = true;
          if (chorus.allTracks) found.allChangesChorus = true;
          if (chorus.value > 0) {
            found.chorus = true;
            if (chorus.allTracks) found.allChorus = true;
          }
        }
      }
    }
  }
  memo.set(track, found);
  return found;
}

/** Per track, what some beat of the song does to its sends: an `allTracks` change counts for every track. */
export function mixSendsOf(tracks: readonly Track[]): Map<Id, TrackMixSends> {
  const scans = tracks.map((track) => ({ id: track.id, ...beatSendsOf(track) }));
  const some = (pick: (scan: BeatSends) => boolean) => scans.some(pick);
  const allReverb = some((scan) => scan.allReverb);
  const allChorus = some((scan) => scan.allChorus);
  const allChangesReverb = some((scan) => scan.allChangesReverb);
  const allChangesChorus = some((scan) => scan.allChangesChorus);
  return new Map(
    scans.map((scan) => [
      scan.id,
      {
        raises: { reverb: allReverb || scan.reverb, chorus: allChorus || scan.chorus },
        changes: {
          reverb: allChangesReverb || scan.changesReverb,
          chorus: allChangesChorus || scan.changesChorus,
        },
      },
    ]),
  );
}

/** Whether a beat's change on track `source` reaches track `id`: its own, or every track's. */
export function changeReaches(change: ChannelMixChange, source: Id, id: Id): boolean {
  return change.allTracks === true || source === id;
}
