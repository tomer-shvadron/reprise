import { describe, expect, it, vi } from 'vitest';

import { Sampler } from '../sampler/sampler';
import type { SamplerTrack } from '../sampler/sampler';
import { offline, rms, sineInstrument } from '../sampler/test/offline';
import { CHANNEL_CHORUS } from './presets';
import type { EffectSpec, MixSends } from './presets';
import { ManualDefer, render } from './test/measure';

const CHANNEL = { volume: 127, pan: 64, chorus: 0, reverb: 0, phaser: 0, tremolo: 0 };
const strip: SamplerTrack = {
  id: 'a',
  kind: 'fretted',
  tuning: [],
  capo: 0,
  channel: { ...CHANNEL, mute: false, solo: false },
};
const CHORUS_AT_ZERO: EffectSpec = { modulation: { ...CHANNEL_CHORUS, mix: 0 } };
const SEND_AT_ZERO: EffectSpec = { reverb: { send: 0 } };
const BOTH_DRIVEN: MixSends = { reverb: true, chorus: true };
/** 3.5 kHz, well above the closed wah's band; see `wah-strip.test.ts`. */
const HIGH_KEY = 105;

type Script = (sampler: Sampler) => void;

/**
 * One strip with `spec`, notes `[when, release]`, `schedule` run before the render, and `steps` run
 * at their times, with the context suspended there so `currentTime` is theirs (a re-plan's call).
 */
async function run(
  spec: EffectSpec | undefined,
  notes: readonly (readonly [number, number])[],
  schedule: Script,
  steps: readonly (readonly [number, Script])[] = [],
  seconds = 2,
  key = 69,
) {
  const context = offline(seconds);
  const manual = new ManualDefer();
  const sampler = new Sampler(context, { defer: manual.defer });
  sampler.addTrack(strip, sineInstrument(undefined, seconds * 8));
  if (spec) sampler.setEffects('a', spec, BOTH_DRIVEN);
  for (const [when, release] of notes)
    sampler.noteOn('a', { key, velocity: 60, when })?.release(release);
  schedule(sampler);
  const actions = steps.map(([at, step]) => ({
    at,
    run: () => {
      step(sampler);
    },
  }));
  const buffer = await render(context, manual, actions);
  sampler.dispose();
  return [buffer.getChannelData(0), buffer.getChannelData(1)] as const;
}

const side = (left: Float32Array, right: Float32Array, from: number, to: number) => {
  let max = 0;
  for (let i = Math.round(from * 44_100); i < Math.round(to * 44_100); i += 1) {
    max = Math.max(max, Math.abs((left[i] ?? 0) - (right[i] ?? 0)));
  }
  return max;
};

/** The ratio of two measurements, which the tests hold within a stated tolerance of 1. */
const near = (value: number, reference: number, tolerance: number): void => {
  expect(value / reference).toBeGreaterThan(1 - tolerance);
  expect(value / reference).toBeLessThan(1 + tolerance);
};

describe('Sampler.cancelFrom on the mixer', () => {
  const NOTE = [[0.05, 1.95]] as const;
  // Volume in the file's 0..127 units: a fall from 127 to 32 over 0.1 to 0.9 s.
  const fall: Script = (sampler) => {
    sampler.setTrack('a', { volume: 32 }, { at: 0.1, ramp: 0.8 });
  };

  it('lets a volume ramp moving across the cut run on to its written end', async () => {
    const [plain] = await run(undefined, NOTE, fall);
    const [cut] = await run(undefined, NOTE, fall, [
      [
        0.3,
        (sampler) => {
          sampler.cancelFrom(0.5);
        },
      ],
    ]);
    // Before the cut, in the middle of the ramp past it, and at its end: the same level as ever.
    near(rms(cut, 0.2, 0.3), rms(plain, 0.2, 0.3), 0.03);
    near(rms(cut, 0.6, 0.7), rms(plain, 0.6, 0.7), 0.03);
    near(rms(cut, 1.5, 1.9), rms(plain, 1.5, 1.9), 0.03);
    // Not a frozen ramp and not a jump back: the end level is the written, quieter one.
    expect(rms(cut, 1.5, 1.9)).toBeLessThan(0.5 * rms(cut, 0.1, 0.15));
  });

  it('takes back a volume change due after the cut, and a change sent again lands once', async () => {
    const drop: Script = (sampler) => {
      sampler.setTrack('a', { volume: 32 }, { at: 0.7 });
    };
    const cancel: Script = (sampler) => {
      sampler.cancelFrom(0.5);
    };
    const [dropped] = await run(undefined, NOTE, drop, [[0.3, cancel]]);
    expect(rms(dropped, 1.0, 1.9)).toBeGreaterThan(0.9 * rms(dropped, 0.2, 0.6));
    const [resent] = await run(undefined, NOTE, drop, [
      [
        0.3,
        (sampler) => {
          cancel(sampler);
          drop(sampler);
        },
      ],
    ]);
    const [plain] = await run(undefined, NOTE, drop);
    near(rms(resent, 1.0, 1.9), rms(plain, 1.0, 1.9), 0.03);
    expect(rms(resent, 1.0, 1.9)).toBeLessThan(0.5 * rms(resent, 0.2, 0.6));
  });

  it('keeps a volume change due before the cut', async () => {
    const early: Script = (sampler) => {
      sampler.setTrack('a', { volume: 32 }, { at: 0.4 });
    };
    const [cut] = await run(undefined, NOTE, early, [
      [
        0.3,
        (sampler) => {
          sampler.cancelFrom(0.5);
        },
      ],
    ]);
    expect(rms(cut, 0.8, 1.9)).toBeLessThan(0.5 * rms(cut, 0.2, 0.35));
  });

  it('leaves the notes it does not own: a sounding one plays through, one due after the cut is gone', async () => {
    const [cut] = await run(
      undefined,
      [
        [0.05, 1.95],
        [0.7, 1.95],
      ],
      () => undefined,
      [
        [
          0.3,
          (sampler) => {
            sampler.cancelFrom(0.5);
          },
        ],
      ],
    );
    expect(rms(cut, 0.2, 0.6)).toBeGreaterThan(0.01);
    // The first note rings through the cut alone: the second, due at 0.7, would have doubled it.
    const [alone] = await run(undefined, [[0.05, 1.95]], () => undefined);
    near(rms(cut, 1.0, 1.9), rms(alone, 1.0, 1.9), 0.03);
  });
});

describe('Sampler.cancelFrom on the sends a beat moves', () => {
  const NOTE = [[0.05, 1.95]] as const;

  it('lets a chorus ramp moving across the cut run on to its written end', async () => {
    const ramp: Script = (sampler) => {
      sampler.setChannelSends('a', { chorus: 127 }, { at: 0.1, ramp: 0.8 });
    };
    const [plainLeft, plainRight] = await run(CHORUS_AT_ZERO, NOTE, ramp);
    const [left, right] = await run(CHORUS_AT_ZERO, NOTE, ramp, [
      [
        0.3,
        (sampler) => {
          sampler.cancelFrom(0.5);
        },
      ],
    ]);
    // One LFO period (1.25 s) apart, so both windows see the same sweep phase.
    near(side(left, right, 0.48, 0.52), side(plainLeft, plainRight, 0.48, 0.52), 0.1);
    near(side(left, right, 1.73, 1.77), side(plainLeft, plainRight, 1.73, 1.77), 0.1);
    expect(side(left, right, 1.73, 1.77)).toBeGreaterThan(1e-3);
  });

  it('takes back a chorus change due after the cut, and sent again it lands', async () => {
    const later: Script = (sampler) => {
      sampler.setChannelSends('a', { chorus: 127 }, { at: 0.7 });
    };
    const cancel: Script = (sampler) => {
      sampler.cancelFrom(0.5);
    };
    const [left, right] = await run(CHORUS_AT_ZERO, NOTE, later, [[0.3, cancel]]);
    expect(side(left, right, 0.1, 1.9)).toBe(0);
    const [againLeft, againRight] = await run(CHORUS_AT_ZERO, NOTE, later, [
      [
        0.3,
        (sampler) => {
          cancel(sampler);
          later(sampler);
        },
      ],
    ]);
    expect(side(againLeft, againRight, 0.1, 0.65)).toBe(0);
    expect(side(againLeft, againRight, 0.8, 1.9)).toBeGreaterThan(1e-3);
  });

  it('takes back a reverb send change due after the cut, and sent again it lands', async () => {
    // One note through the cut, released after the send is due: its tail is what is heard.
    const notes = [[0.05, 0.9]] as const;
    const later: Script = (sampler) => {
      sampler.setChannelSends('a', { reverb: 127 }, { at: 0.7 });
    };
    const cancel: Script = (sampler) => {
      sampler.cancelFrom(0.5);
    };
    const [dry] = await run(SEND_AT_ZERO, notes, later, [[0.3, cancel]]);
    expect(rms(dry, 1.2, 1.9)).toBe(0);
    const [wet] = await run(SEND_AT_ZERO, notes, later, [
      [
        0.3,
        (sampler) => {
          cancel(sampler);
          later(sampler);
        },
      ],
    ]);
    const [plain] = await run(SEND_AT_ZERO, notes, later);
    expect(rms(wet, 1.2, 1.9)).toBeGreaterThan(1e-4);
    near(rms(wet, 1.2, 1.9), rms(plain, 1.2, 1.9), 0.1);
  });

  it('lets a reverb send ramp moving across the cut run on to its written end', async () => {
    const notes = [[0.05, 1.3]] as const;
    const ramp: Script = (sampler) => {
      sampler.setChannelSends('a', { reverb: 127 }, { at: 0.1, ramp: 0.8 });
    };
    const [plain] = await run(SEND_AT_ZERO, notes, ramp);
    const [cut] = await run(SEND_AT_ZERO, notes, ramp, [
      [
        0.3,
        (sampler) => {
          sampler.cancelFrom(0.5);
        },
      ],
    ]);
    expect(rms(plain, 1.5, 1.95)).toBeGreaterThan(1e-4);
    near(rms(cut, 1.5, 1.95), rms(plain, 1.5, 1.95), 0.1);
  });

  it('makes no send call and schedules nothing for a track with no send built or nothing due', () => {
    const context = offline(1);
    const sampler = new Sampler(context);
    sampler.addTrack(strip, sineInstrument());
    const sends = vi.spyOn(sampler, 'setChannelSends');
    sampler.cancelFrom(0.5);
    expect(sends).not.toHaveBeenCalled();
    expect(sampler.strip('a')?.reverbSend).toBeUndefined();

    // A send built, with no change due at or after the cut: its param is not touched at all.
    sampler.setEffects('a', SEND_AT_ZERO, BOTH_DRIVEN);
    const send = sampler.strip('a')?.reverbSend;
    if (!send) throw new Error('the send is built');
    const touched = ['cancelAndHoldAtTime', 'cancelScheduledValues', 'setTargetAtTime'] as const;
    const spies = touched.map((method) => vi.spyOn(send.gain, method));
    sampler.setChannelSends('a', { reverb: 64 }, { at: 0.2 });
    for (const spy of spies) spy.mockClear();
    sampler.cancelFrom(0.5);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(sends).toHaveBeenCalledTimes(1);
  });
});

describe('Sampler.cancelFrom on the wah pedal', () => {
  const NOTE = [[0, 1.95]] as const;
  const cancel: Script = (sampler) => {
    sampler.cancelFrom(0.5);
  };

  const play = (schedule: Script, steps: readonly (readonly [number, Script])[] = []) =>
    run(undefined, NOTE, schedule, steps, 2, HIGH_KEY).then(([left]) => left);

  it('tracks the state as of the cut: a cancelled engage leaves the pedal off, so the same engage sent again fades in', async () => {
    const engage: Script = (sampler) => {
      sampler.setWah('a', 'closed', 0.7);
    };
    const [plain] = await run(undefined, NOTE, () => undefined, [], 2, HIGH_KEY);
    const left = await play(engage, [[0.3, cancel]]);
    // Taken back: the signal stays the dry one.
    near(rms(left, 1.0, 1.9), rms(plain, 1.0, 1.9), 0.02);
    // Sent again: an engage, not a glide of a pedal the cancelled call had marked engaged.
    const again = await play(engage, [
      [
        0.3,
        (sampler) => {
          cancel(sampler);
          engage(sampler);
        },
      ],
    ]);
    near(rms(again, 0.3, 0.6), rms(plain, 0.3, 0.6), 0.02);
    expect(rms(again, 1.0, 1.9)).toBeLessThan(0.3 * rms(plain, 1.0, 1.9));
  });

  it('keeps the pedal engaged when only the later off is cancelled, then takes it from a restore', async () => {
    const script: Script = (sampler) => {
      sampler.setWah('a', 'closed', 0.2);
      sampler.setWah('a', 'off', 0.7);
    };
    const [plain] = await run(undefined, NOTE, () => undefined, [], 2, HIGH_KEY);
    const held = await play(script, [[0.3, cancel]]);
    expect(rms(held, 1.0, 1.9)).toBeLessThan(0.3 * rms(plain, 1.0, 1.9));
    const off = await play(script, [
      [
        0.3,
        (sampler) => {
          cancel(sampler);
          sampler.setWah('a', 'off', 0.7);
        },
      ],
    ]);
    near(rms(off, 1.0, 1.9), rms(plain, 1.0, 1.9), 0.02);
    expect(rms(off, 0.3, 0.6)).toBeLessThan(0.3 * rms(plain, 0.3, 0.6));
  });

  it('lets a fade moving across the cut finish', async () => {
    // The engage at 0.45 fades in over 20 ms; the cut at 0.46 falls inside it.
    const [plain] = await run(undefined, NOTE, () => undefined, [], 2, HIGH_KEY);
    const left = await play(
      (sampler) => {
        sampler.setWah('a', 'closed', 0.45);
        sampler.setWah('a', 'off', 0.9);
      },
      [
        [
          0.3,
          (sampler) => {
            sampler.cancelFrom(0.46);
          },
        ],
      ],
    );
    expect(rms(left, 0.6, 0.85)).toBeLessThan(0.3 * rms(plain, 0.6, 0.85));
  });

  /** The signal with `schedule` and the cut at 0.46, against the same without the cancelled change. */
  async function acrossTheCut(kept: Script, cancelled: Script) {
    const [reference] = await run(undefined, NOTE, kept, [], 2, HIGH_KEY);
    const [cut] = await run(
      undefined,
      NOTE,
      (sampler) => {
        kept(sampler);
        cancelled(sampler);
      },
      [
        [
          0.3,
          (sampler) => {
            sampler.cancelFrom(0.46);
          },
        ],
      ],
      2,
      HIGH_KEY,
    );
    return { reference, cut };
  }

  it('lets a glide between marks moving across the cut finish', async () => {
    // Closed to open at 0.45, a time constant of 40 ms: the cut at 0.46 is a quarter of the way.
    const { reference, cut } = await acrossTheCut(
      (sampler) => {
        sampler.setWah('a', 'closed', 0.2);
        sampler.setWah('a', 'open', 0.45);
      },
      (sampler) => {
        sampler.setWah('a', 'off', 0.9);
      },
    );
    expect(rms(reference, 0.7, 0.85)).toBeGreaterThan(0.01);
    near(rms(cut, 0.7, 0.85), rms(reference, 0.7, 0.85), 0.03);
  });

  it('lets a restore moving across the cut settle', async () => {
    // A restore to off at 0.455 settles over 20 ms: the cut at 0.46 falls inside it.
    const { reference, cut } = await acrossTheCut(
      (sampler) => {
        sampler.setWah('a', 'open', 0.1);
        sampler.setWah('a', 'off', 0.455, true);
      },
      (sampler) => {
        sampler.setWah('a', 'closed', 0.9);
      },
    );
    near(rms(cut, 0.6, 0.85), rms(reference, 0.6, 0.85), 0.03);
  });

  it('builds no pedal and calls nothing on a strip that never had one', () => {
    const sampler = new Sampler(offline(1));
    sampler.addTrack(strip, sineInstrument());
    sampler.cancelFrom(0.5);
    expect(sampler.strip('a')?.wah).toBeUndefined();
  });
});
