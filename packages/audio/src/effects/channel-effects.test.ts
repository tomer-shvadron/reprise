import { describe, expect, it } from 'vitest';

import { Sampler } from '../sampler/sampler';
import type { SamplerTrack } from '../sampler/sampler';
import { offline, peak, rms, sineInstrument } from '../sampler/test/offline';
import { CHANNEL_CHORUS, EFFECT_PRESETS, channelEffects } from './presets';
import type { EffectSpec, MixSends } from './presets';
import { SCHEDULER_LOOKAHEAD } from '../ticker';
import { ManualDefer, render } from './test/measure';

const CHANNEL = { volume: 127, pan: 64, chorus: 0, reverb: 0, phaser: 0, tremolo: 0 };

const strip: SamplerTrack = {
  id: 'a',
  kind: 'pitched',
  tuning: [],
  capo: 0,
  channel: { ...CHANNEL, mute: false, solo: false },
};

/** A 440 Hz note from 0.05 s to 0.2 s through a GM-tier strip with the channel's effects. */
async function play(reverb: number, chorus: number, withEffects = true, spec?: EffectSpec) {
  const context = offline(1.6);
  const manual = new ManualDefer();
  const sampler = new Sampler(context, { defer: manual.defer });
  sampler.addTrack(strip, sineInstrument());
  if (withEffects) sampler.setEffects('a', spec ?? channelEffects({ reverb, chorus }));
  sampler.noteOn('a', { key: 69, velocity: 60, when: 0.05 })?.release(0.2);
  const buffer = await render(context, manual);
  sampler.dispose();
  return [buffer.getChannelData(0), buffer.getChannelData(1)] as const;
}

describe('channel reverb and chorus on a GM-tier strip', () => {
  it('is bit-identical to no effects at 0 and 0', async () => {
    const [bare] = await play(0, 0, false);
    const [zero] = await play(0, 0);
    expect(Array.from(zero)).toEqual(Array.from(bare));
  });

  it('leaves a tail at reverb 127, about 32 dB under the note, and half the send is 6 dB less', async () => {
    const [dry] = await play(0, 0);
    const [wet] = await play(127, 0);
    const [half] = await play(64, 0);
    // The dry render is silent after the release, so any tail is the reverb's.
    expect(rms(dry, 0.4, 1)).toBe(0);
    const level = (data: Float32Array) => 20 * Math.log10(rms(data, 0.4, 1) / rms(wet, 0.1, 0.2));
    // Measured -32 dB: a mapping that divided by 127 twice would be near -74.
    expect(level(wet)).toBeGreaterThan(-38);
    expect(level(wet)).toBeLessThan(-26);
    // CC 64 is 0.504 of CC 127: -5.9 dB, as the linear mapping says.
    expect(level(half) - level(wet)).toBeGreaterThan(-7.5);
    expect(level(half) - level(wet)).toBeLessThan(-4.5);
  });

  it('widens a centred note at chorus 127 and not at 0', async () => {
    const side = (left: Float32Array, right: Float32Array) =>
      left.reduce((max, value, index) => Math.max(max, Math.abs(value - (right[index] ?? 0))), 0);
    expect(side(...(await play(0, 0)))).toBe(0);
    expect(side(...(await play(0, 127)))).toBeGreaterThan(1e-3);
  });

  it('stays within the headroom of a preset and under the ceiling knee with both at 127', async () => {
    const [left, right] = await play(127, 127);
    const [reference] = await play(0, 0, true, EFFECT_PRESETS.clean);
    const top = Math.max(peak(left, 0, 1.6), peak(right, 0, 1.6));
    // The `clean` preset (chorus 0.35, send 0.12) is the nearest sound the presets' 3 dB level pin
    // covers; the knee is where the master ceiling would start to bend the signal.
    expect(top).toBeLessThan(peak(reference, 0, 1.6) * 10 ** (3 / 20));
    expect(top).toBeLessThan(10 ** (-1 / 20));
  });
});

describe("a beat's reverb and chorus changes on a prebuilt strip", () => {
  const CHORUS_AT_ZERO: EffectSpec = { modulation: { ...CHANNEL_CHORUS, mix: 0 } };
  const SEND_AT_ZERO: EffectSpec = { reverb: { send: 0 } };

  const side = (left: Float32Array, right: Float32Array, from: number, to: number) => {
    let max = 0;
    for (let i = Math.round(from * 44_100); i < Math.round(to * 44_100); i += 1) {
      max = Math.max(max, Math.abs((left[i] ?? 0) - (right[i] ?? 0)));
    }
    return max;
  };

  /** Notes `[when, release]` through a strip built from `spec`; `schedule` moves its sends. */
  async function run(
    spec: EffectSpec | undefined,
    notes: readonly (readonly [number, number])[],
    schedule: (sampler: Sampler) => void = () => undefined,
    seconds = 2,
    actions: (sampler: Sampler) => readonly { at: number; run: () => void }[] = () => [],
    driven?: MixSends,
  ) {
    const context = offline(seconds);
    const manual = new ManualDefer();
    const sampler = new Sampler(context, { defer: manual.defer });
    sampler.addTrack(strip, sineInstrument());
    if (spec) sampler.setEffects('a', spec, driven);
    for (const [when, release] of notes) {
      sampler.noteOn('a', { key: 69, velocity: 60, when })?.release(release);
    }
    schedule(sampler);
    const buffer = await render(context, manual, actions(sampler));
    sampler.dispose();
    return [buffer.getChannelData(0), buffer.getChannelData(1)] as const;
  }

  it('moves the chorus at the beat: no side signal before, some after', async () => {
    const [left, right] = await run(CHORUS_AT_ZERO, [[0.05, 1.9]], (sampler) => {
      sampler.setChannelSends('a', { chorus: 127 }, { at: 0.6 });
    });
    expect(side(left, right, 0.1, 0.55)).toBe(0);
    expect(side(left, right, 0.7, 1.9)).toBeGreaterThan(1e-3);
  });

  it('moves the reverb send at the beat: no tail from a note before, a tail from one after', async () => {
    const [left] = await run(
      SEND_AT_ZERO,
      [
        [0.05, 0.2],
        [0.7, 0.8],
      ],
      (sampler) => {
        sampler.setChannelSends('a', { reverb: 127 }, { at: 0.6 });
      },
    );
    expect(rms(left, 0.3, 0.55)).toBe(0);
    expect(rms(left, 1.0, 1.9)).toBeGreaterThan(1e-4);
  });

  it('glides a ramped change: about half the final side level at the middle of the ramp', async () => {
    const ramp = (cancel?: number) =>
      run(CHORUS_AT_ZERO, [[0.05, 1.95]], (sampler) => {
        sampler.setChannelSends('a', { chorus: 127 }, { at: 0.1, ramp: 0.8 });
        if (cancel !== undefined) sampler.strip('a')?.cancelAfter(cancel);
      });
    const [left, right] = await ramp();
    // One LFO period (1.25 s) apart, so both windows see the same sweep phase.
    const middle = side(left, right, 0.48, 0.52);
    const end = side(left, right, 1.73, 1.77);
    expect(middle / end).toBeGreaterThan(0.4);
    expect(middle / end).toBeLessThan(0.6);

    // A cut midway keeps what was reached up to it, and the change itself is not undone.
    const [cutLeft, cutRight] = await ramp(0.5);
    expect(side(cutLeft, cutRight, 0.2, 0.45)).toBeCloseTo(side(left, right, 0.2, 0.45), 6);
    expect(side(cutLeft, cutRight, 1.0, 1.9)).toBeGreaterThan(0);
  });

  it('drops a change scheduled after a cut, for the chorus and the reverb', async () => {
    // `cancelAfter` on the strip, not `allNotesOff`, which would also stop the notes.
    const cut = (sampler: Sampler) => {
      sampler.setChannelSends('a', { chorus: 127, reverb: 127 }, { at: 0.6 });
      sampler.strip('a')?.cancelAfter(0.4);
    };
    const [left, right] = await run(CHORUS_AT_ZERO, [[0.05, 1.9]], cut);
    expect(rms(left, 0.2, 1.9)).toBeGreaterThan(1e-3);
    expect(side(left, right, 0.1, 1.9)).toBe(0);
    const [tail] = await run(
      SEND_AT_ZERO,
      [
        [0.05, 0.2],
        [0.7, 0.8],
      ],
      cut,
    );
    expect(rms(tail, 1.0, 1.9)).toBe(0);
  });

  it('holds the values of a spec chosen after a change was scheduled', async () => {
    // A preset chosen mid-song while a beat's change is already handed out: the later spec wins.
    const chosen: EffectSpec = {
      modulation: { ...CHANNEL_CHORUS, mix: 0.1 },
      reverb: { send: 0.1 },
    };
    const early = (sampler: Sampler) => {
      sampler.setChannelSends('a', { chorus: 127, reverb: 127 }, { at: 0.6 });
    };
    const switchAt = (sampler: Sampler) => [
      {
        at: 0.3,
        run: () => {
          sampler.setEffects('a', chosen);
        },
      },
    ];
    const notes = [[0.05, 1.9]] as const;
    const [left, right] = await run(CHORUS_AT_ZERO, notes, early, 2, switchAt);
    const [steadyLeft, steadyRight] = await run(chosen, notes);
    const switched = side(left, right, 1.0, 1.9);
    expect(switched).toBeGreaterThan(1e-4);
    // Not the file's 127 (a mix of 0.4): the chosen 0.1 holds, as if nothing had been scheduled.
    expect(switched / side(steadyLeft, steadyRight, 1.0, 1.9)).toBeGreaterThan(0.9);
    expect(switched / side(steadyLeft, steadyRight, 1.0, 1.9)).toBeLessThan(1.1);

    const tailOf = (data: Float32Array) => rms(data, 1.0, 1.9);
    const brief = [[0.7, 0.8]] as const;
    const [moved] = await run(SEND_AT_ZERO, brief, early, 2, switchAt);
    const [steady] = await run(chosen, brief);
    expect(tailOf(moved) / tailOf(steady)).toBeGreaterThan(0.9);
    expect(tailOf(moved) / tailOf(steady)).toBeLessThan(1.1);
  });

  it('keeps a handed-out chorus change when only the reverb send moves', async () => {
    // Same stage keys either way, so the strip keeps its chain and the change reaches `update` (#542:
    // the 0.5 s window hands more changes out before a mid-song edit).
    const notes = [[0.05, 1.9]] as const;
    const driven = { reverb: false, chorus: true };
    const early = (sampler: Sampler) => {
      sampler.setChannelSends('a', { chorus: 127 }, { at: 0.6 });
    };
    const edit = (sampler: Sampler) => [
      {
        at: 0.3,
        run: () => {
          sampler.setEffects('a', { ...CHORUS_AT_ZERO, reverb: { send: 0.1 } }, driven);
        },
      },
    ];
    const [keptLeft, keptRight] = await run(CHORUS_AT_ZERO, notes, early, 2, edit, driven);
    // The change at 0.6 s lands: the chorus is on at 127's level, as with no edit.
    const [plainLeft, plainRight] = await run(CHORUS_AT_ZERO, notes, early, 2, undefined, driven);
    expect(side(keptLeft, keptRight, 1.0, 1.9)).toBeGreaterThan(1e-3);
    expect(
      side(keptLeft, keptRight, 1.0, 1.9) / side(plainLeft, plainRight, 1.0, 1.9),
    ).toBeGreaterThan(0.9);
  });

  describe('ownership of a handed-out change (#555)', () => {
    const BEAT = 0.6;
    // The edit comes inside the look-ahead before the beat, so the change is already handed out.
    const EDIT = BEAT - SCHEDULER_LOOKAHEAD + 0.1;
    const both: MixSends = { reverb: true, chorus: true };
    const neither: MixSends = { reverb: false, chorus: false };
    const early = (sampler: Sampler) => {
      sampler.setChannelSends('a', { chorus: 127, reverb: 127 }, { at: BEAT });
    };
    const editTo = (spec: EffectSpec, driven: MixSends) => (sampler: Sampler) => [
      {
        at: EDIT,
        run: () => {
          sampler.setEffects('a', spec, driven);
        },
      },
    ];
    const chorusOf = async (
      initial: MixSends,
      edit?: [EffectSpec, MixSends],
      from: EffectSpec = CHORUS_AT_ZERO,
    ) => {
      const [left, right] = await run(
        from,
        [[0.05, 1.9]],
        early,
        2,
        edit ? editTo(...edit) : undefined,
        initial,
      );
      return side(left, right, 1.0, 1.9);
    };
    const tailOf = async (initial: MixSends, edit?: [EffectSpec, MixSends]) => {
      const [left] = await run(
        SEND_AT_ZERO,
        [[0.7, 0.8]],
        early,
        2,
        edit ? editTo(...edit) : undefined,
        initial,
      );
      return rms(left, 1.0, 1.9);
    };

    it('keeps the change when the level of a part the file still drives is edited', async () => {
      expect(EDIT).toBeLessThan(BEAT);
      const plain = await chorusOf(both);
      expect(plain).toBeGreaterThan(1e-3);
      const lowered: EffectSpec = { modulation: { ...CHANNEL_CHORUS, mix: 0.1 } };
      expect(await chorusOf(both, [lowered, both])).toBeGreaterThan(plain * 0.9);
      const plainTail = await tailOf(both);
      expect(plainTail).toBeGreaterThan(1e-4);
      expect(await tailOf(both, [{ reverb: { send: 0.1 } }, both])).toBeGreaterThan(
        plainTail * 0.9,
      );
    });

    it('cancels the change when the file stops driving a part at the same level', async () => {
      expect(await chorusOf(both, [CHORUS_AT_ZERO, neither])).toBe(0);
      expect(await tailOf(both, [SEND_AT_ZERO, neither])).toBe(0);
    });

    it('keeps a change over a lowered level and over a level of 0 (#555)', async () => {
      const from: EffectSpec = { modulation: { ...CHANNEL_CHORUS, mix: 0.2 } };
      const plain = await chorusOf(both, undefined, from);
      expect(plain).toBeGreaterThan(1e-3);
      const lowered: EffectSpec = { modulation: { ...CHANNEL_CHORUS, mix: 0.05 } };
      expect(await chorusOf(both, [lowered, both], from)).toBeGreaterThan(plain * 0.9);
      expect(await chorusOf(both, [CHORUS_AT_ZERO, both], from)).toBeGreaterThan(plain * 0.9);
    });

    it('cancels one part and leaves the other part alone when only its ownership moves', async () => {
      const bothAtZero: EffectSpec = { ...CHORUS_AT_ZERO, ...SEND_AT_ZERO };
      const notes = [
        [0.05, 0.2],
        [0.7, 0.8],
      ] as const;
      const [left, right] = await run(
        bothAtZero,
        notes,
        early,
        2,
        editTo(bothAtZero, { reverb: false, chorus: true }),
        both,
      );
      expect(side(left, right, 0.75, 0.79)).toBeGreaterThan(1e-3);
      expect(rms(left, 1.2, 1.9)).toBe(0);
    });

    it('resets a part to its level when ownership moves after the change has landed', async () => {
      const late = (spec: EffectSpec, driven: MixSends) => (sampler: Sampler) => [
        {
          at: 1.2,
          run: () => {
            sampler.setEffects('a', spec, driven);
          },
        },
      ];
      const [left, right] = await run(
        CHORUS_AT_ZERO,
        [[0.05, 1.9]],
        early,
        2,
        late(CHORUS_AT_ZERO, neither),
        both,
      );
      expect(side(left, right, 1.0, 1.15)).toBeGreaterThan(1e-3);
      expect(side(left, right, 1.5, 1.9)).toBeLessThan(1e-6);
      const notes = [
        [0.7, 0.8],
        [1.5, 1.6],
      ] as const;
      const [tail] = await run(SEND_AT_ZERO, notes, early, 2, late(SEND_AT_ZERO, neither), both);
      const [stuck] = await run(SEND_AT_ZERO, notes, early, 2, undefined, both);
      // What is left is the first note's tail; the second note, past the reset, adds none.
      expect(rms(stuck, 1.75, 1.95)).toBeGreaterThan(1e-4);
      expect(rms(tail, 1.75, 1.95)).toBeLessThan(rms(stuck, 1.75, 1.95) * 0.1);
    });

    it('starts driving the reverb send: what was handed out is cancelled', async () => {
      expect(await tailOf(neither, [SEND_AT_ZERO, both])).toBe(0);
    });

    describe('a kept change with a ramp', () => {
      const startsAt = (mix: number): EffectSpec => ({ modulation: { ...CHANNEL_CHORUS, mix } });
      const ramped = (sampler: Sampler) => {
        sampler.setChannelSends('a', { chorus: 127 }, { at: BEAT, ramp: 0.4 });
      };

      it('starts from the edited level at the beat, not from the old one', async () => {
        const [left, right] = await run(
          startsAt(0.1),
          [[0.05, 1.9]],
          ramped,
          2,
          editTo(startsAt(0.25), both),
          both,
        );
        const [refLeft, refRight] = await run(
          startsAt(0.25),
          [[0.05, 1.9]],
          ramped,
          2,
          undefined,
          both,
        );
        const ratio = side(left, right, 0.61, 0.65) / side(refLeft, refRight, 0.61, 0.65);
        expect(ratio).toBeGreaterThan(0.85);
        expect(ratio).toBeLessThan(1.15);
      });

      it('starts a later ramp from the value the kept change left', async () => {
        const first = (sampler: Sampler) => {
          sampler.setChannelSends('a', { chorus: 127 }, { at: BEAT });
        };
        const later = (sampler: Sampler) => [
          {
            at: 0.5,
            run: () => {
              sampler.setChannelSends('a', { chorus: 0 }, { at: 1.0, ramp: 0.4 });
            },
          },
        ];
        const edited = (sampler: Sampler) => [
          ...editTo(startsAt(0.25), both)(sampler),
          ...later(sampler),
        ];
        const [left, right] = await run(startsAt(0.1), [[0.05, 1.9]], first, 2, edited, both);
        const [refLeft, refRight] = await run(startsAt(0.1), [[0.05, 1.9]], first, 2, later, both);
        const ratio = side(left, right, 1.1, 1.3) / side(refLeft, refRight, 1.1, 1.3);
        expect(ratio).toBeGreaterThan(0.85);
        expect(ratio).toBeLessThan(1.15);
      });
    });

    it('cancels the change when the file starts driving a part at the same level', async () => {
      expect(await chorusOf(neither, [CHORUS_AT_ZERO, both])).toBe(0);
    });
  });

  describe('what an edit reports having reset, for the engine to restore (#547)', () => {
    const BOTH_AT_ZERO: EffectSpec = { ...CHORUS_AT_ZERO, ...SEND_AT_ZERO };
    const driven: MixSends = { reverb: true, chorus: true };
    const none: MixSends = { reverb: false, chorus: false };

    function sampler() {
      const context = offline(1);
      const made = new Sampler(context, { defer: new ManualDefer().defer });
      made.addTrack(strip, sineInstrument());
      return made;
    }

    it('reports the reverb part becoming driven, and the chorus stage brought back under a driven mix', () => {
      const made = sampler();
      expect(made.setEffects('a', BOTH_AT_ZERO, none)).toEqual(none);
      expect(made.setEffects('a', BOTH_AT_ZERO, { reverb: true, chorus: false })).toEqual({
        reverb: true,
        chorus: false,
      });
      // The stage goes away and comes back, the file driving the mix throughout.
      made.setEffects('a', SEND_AT_ZERO, { reverb: true, chorus: true });
      expect(made.setEffects('a', BOTH_AT_ZERO, driven).chorus).toBe(true);
    });

    it('reports a preset swap built under a driven chorus', () => {
      const made = sampler();
      made.setEffects('a', CHORUS_AT_ZERO, driven);
      // Several stages change at once: the strip crosses over to a new chain.
      const swapped: EffectSpec = { ...EFFECT_PRESETS.distortion, ...CHORUS_AT_ZERO };
      expect(made.setEffects('a', swapped, driven).chorus).toBe(true);
    });

    it('reports a kept ownership only when the level moved', () => {
      const made = sampler();
      made.setEffects(
        'a',
        { reverb: { send: 0.1 }, modulation: { ...CHANNEL_CHORUS, mix: 0.1 } },
        driven,
      );
      expect(
        made.setEffects(
          'a',
          { reverb: { send: 0.2 }, modulation: { ...CHANNEL_CHORUS, mix: 0.2 } },
          driven,
        ),
      ).toEqual(driven);
      // Same levels, only another key part (no change to either lane): nothing reset.
      expect(
        made.setEffects(
          'a',
          { reverb: { send: 0.2 }, modulation: { ...CHANNEL_CHORUS, mix: 0.2 } },
          driven,
        ),
      ).toEqual(none);
    });

    it('reports nothing for a part the file does not drive, or for an unchanged key', () => {
      const made = sampler();
      expect(made.setEffects('a', BOTH_AT_ZERO, none)).toEqual(none);
      expect(made.setEffects('a', { reverb: { send: 0.3 } }, none)).toEqual(none);
      made.setEffects('a', BOTH_AT_ZERO, driven);
      expect(made.setEffects('a', BOTH_AT_ZERO, driven)).toEqual(none);
    });

    it("cancelChannelSends drops only the send lane's pending targets", async () => {
      const BEAT = 0.8;
      const early = (made: Sampler) => {
        made.setChannelSends('a', { chorus: 127, reverb: 127 }, { at: BEAT });
      };
      const cancelling = (made: Sampler) => [
        {
          at: 0.3,
          run: () => {
            made.cancelChannelSends('a', { reverb: true }, 0.3);
          },
        },
      ];
      const notes = [
        [0.05, 0.2],
        [0.9, 1.0],
      ] as const;
      const [left, right] = await run(BOTH_AT_ZERO, notes, early, 2, cancelling, driven);
      // The chorus change at the beat stays, the reverb one is gone: no tail after the second note.
      expect(side(left, right, 0.92, 0.99)).toBeGreaterThan(1e-3);
      expect(rms(left, 1.4, 1.9)).toBe(0);
      const [plain] = await run(BOTH_AT_ZERO, notes, early, 2, undefined, driven);
      expect(rms(plain, 1.4, 1.9)).toBeGreaterThan(1e-4);
    });
  });

  it('renders a send held at 0 exactly as no send', async () => {
    const [bare] = await run(undefined, [[0.05, 0.2]]);
    const [held] = await run(SEND_AT_ZERO, [[0.05, 0.2]]);
    expect(Array.from(held)).toEqual(Array.from(bare));
  });

  it('has no side signal from a chorus stage held at 0', async () => {
    const [left, right] = await run(CHORUS_AT_ZERO, [[0.05, 1.9]]);
    expect(side(left, right, 0.1, 1.9)).toBe(0);
  });

  it('ignores a send or chorus change on a strip with neither built', async () => {
    const [bare] = await run(undefined, [[0.05, 0.2]]);
    const [moved] = await run(undefined, [[0.05, 0.2]], (sampler) => {
      sampler.setChannelSends('a', { chorus: 127, reverb: 127 }, { at: 0.02 });
    });
    expect(Array.from(moved)).toEqual(Array.from(bare));
  });

  it('pins the level step of the chorus stage at mix 0 against the direct path', async () => {
    const [bare] = await run(undefined, [[0.05, 1.9]]);
    const [staged] = await run(CHORUS_AT_ZERO, [[0.05, 1.9]]);
    const step = 20 * Math.log10(rms(staged, 0.5, 1.5) / rms(bare, 0.5, 1.5));
    // A mono voice pans at about -3 dB per side, the stage's stereo head passes it through at
    // unity: the stage is about 3 dB louder with nothing mixed in. Not compensated; see the README.
    // Measured 3.01 dB, the equal-power pan law's 1/sqrt(2).
    expect(step).toBeCloseTo(3.01, 1);
  });
});
