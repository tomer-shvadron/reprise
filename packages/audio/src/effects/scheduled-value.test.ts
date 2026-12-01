import { describe, expect, it } from 'vitest';

import { ScheduledValue } from './scheduled-value';

const RATE = 44_100;

/**
 * Renders a lane's value as the gain of a constant 1, running `steps` at their times (the
 * context is suspended there, so each sees `currentTime` at its time), and reads it at `reads`.
 */
async function render(
  setup: (lane: ScheduledValue) => void,
  steps: readonly (readonly [number, (lane: ScheduledValue) => void])[],
  initial = 0.1,
  seconds = 1.6,
): Promise<(at: number) => number> {
  const context = new OfflineAudioContext({
    numberOfChannels: 1,
    length: Math.round(seconds * RATE),
    sampleRate: RATE,
  });
  const gain = context.createGain();
  gain.gain.value = initial;
  const source = new ConstantSourceNode(context, { offset: 1 });
  source.connect(gain).connect(context.destination);
  source.start();
  const lane = new ScheduledValue(context, [{ param: gain.gain }], initial);
  setup(lane);
  for (const [at, run] of steps) {
    void context.suspend(at).then(() => {
      run(lane);
      return context.resume();
    });
  }
  const data = (await context.startRendering()).getChannelData(0);
  return (at) => data[Math.round(at * RATE)] ?? Number.NaN;
}

const TOLERANCE = 1e-3;

describe('ScheduledValue.rebase', () => {
  it('puts a level under a pending step: the edited level until the beat, the step after', async () => {
    const value = await render(
      (lane) => {
        lane.set(0.4, 0.6);
      },
      [
        [
          0.3,
          (lane) => {
            lane.rebase(0.25);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.2) - 0.1)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(0.5) - 0.25)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(0.7) - 0.4)).toBeLessThan(TOLERANCE);
  });

  it('starts a pending ramp from the edited level, and ends it at its target', async () => {
    const value = await render(
      (lane) => {
        lane.set(0.4, 0.6, 0.4);
      },
      [
        [
          0.3,
          (lane) => {
            lane.rebase(0.25);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.6) - 0.25)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(0.8) - 0.325)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(1.05) - 0.4)).toBeLessThan(TOLERANCE);
  });

  it('starts a later ramp from the value the kept change left', async () => {
    const value = await render(
      (lane) => {
        lane.set(0.4, 0.6);
      },
      [
        [
          0.3,
          (lane) => {
            lane.rebase(0.25);
          },
        ],
        [
          0.5,
          (lane) => {
            lane.set(0.1, 1.0, 0.4);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.99) - 0.4)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(1.2) - 0.25)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(1.45) - 0.1)).toBeLessThan(TOLERANCE);
  });

  it('keeps two pending changes at one time in the order they were set', async () => {
    const value = await render(
      (lane) => {
        lane.set(0.4, 0.6);
        lane.set(0.2, 0.6);
      },
      [
        [
          0.3,
          (lane) => {
            lane.rebase(0.25);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.8) - 0.2)).toBeLessThan(TOLERANCE);
  });

  it('leaves no duplicated or reordered change after two rebases in a row', async () => {
    const value = await render(
      (lane) => {
        lane.set(0.4, 0.6);
        lane.set(0.2, 0.8);
      },
      [
        [
          0.3,
          (lane) => {
            lane.rebase(0.25);
          },
        ],
        [
          0.4,
          (lane) => {
            lane.rebase(0.15);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.5) - 0.15)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(0.7) - 0.4)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(0.95) - 0.2)).toBeLessThan(TOLERANCE);
  });

  it('is what a plain set is not: set under a pending ramp restarts it from the old level', async () => {
    // The behaviour #555 replaced: `set` stores the edited level as the lane's value but leaves the
    // ramp's own start (the old level) scheduled, so the beat jumps back to it.
    const value = await render(
      (lane) => {
        lane.set(0.4, 0.6, 0.4);
      },
      [
        [
          0.3,
          (lane) => {
            lane.set(0.25);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.6) - 0.25)).toBeGreaterThan(0.1);
  });
});

describe('ScheduledValue.cancelFrom', () => {
  it('drops a change at or after the cut, and the change sent again lands once', async () => {
    const value = await render(
      (lane) => {
        lane.set(0.4, 0.6);
        lane.set(0.7, 0.9);
      },
      [
        [
          0.3,
          (lane) => {
            lane.cancelFrom(0.5);
            expect(lane.value).toBe(0.1);
          },
        ],
        [
          0.31,
          (lane) => {
            lane.set(0.4, 0.6);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.55) - 0.1)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(0.7) - 0.4)).toBeLessThan(TOLERANCE);
    // The 0.9 change was cancelled and not sent again.
    expect(Math.abs(value(1.2) - 0.4)).toBeLessThan(TOLERANCE);
  });

  it('keeps a change before the cut and takes back one exactly at it', async () => {
    const value = await render(
      (lane) => {
        lane.set(0.3, 0.4);
        lane.set(0.8, 0.6);
      },
      [
        [
          0.2,
          (lane) => {
            lane.cancelFrom(0.6);
            expect(lane.value).toBe(0.3);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.5) - 0.3)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(1.0) - 0.3)).toBeLessThan(TOLERANCE);
  });

  it('lets a ramp moving across the cut run on to its written end', async () => {
    // 0.1 to 0.5 over 0.4 s from 0.4: at 0.6 it is at 0.3, and it must neither freeze there nor
    // fall back to 0.1.
    const value = await render(
      (lane) => {
        lane.set(0.5, 0.4, 0.4);
      },
      [
        [
          0.3,
          (lane) => {
            lane.cancelFrom(0.6);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.5) - 0.2)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(0.6) - 0.3)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(0.7) - 0.4)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(0.9) - 0.5)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(1.4) - 0.5)).toBeLessThan(TOLERANCE);
  });

  it('starts a change sent again from the value the kept ramp reaches, not from a cancelled one', async () => {
    const value = await render(
      (lane) => {
        lane.set(0.5, 0.4, 0.4);
        lane.set(0.9, 1.0, 0.2);
      },
      [
        [
          0.3,
          (lane) => {
            lane.cancelFrom(0.6);
            // The cancelled ramp was never heard: the value to ramp from is the kept one's end.
            expect(lane.value).toBe(0.5);
            lane.set(0.9, 1.0, 0.2);
          },
        ],
      ],
    );
    expect(Math.abs(value(0.9) - 0.5)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(1.1) - 0.7)).toBeLessThan(TOLERANCE);
    expect(Math.abs(value(1.3) - 0.9)).toBeLessThan(TOLERANCE);
  });

  it('calls nothing on the param when nothing is scheduled that late', () => {
    const calls: string[] = [];
    const record = (name: string) => () => {
      calls.push(name);
    };
    const param = {
      setValueAtTime: record('setValueAtTime'),
      linearRampToValueAtTime: record('linearRampToValueAtTime'),
      setTargetAtTime: record('setTargetAtTime'),
      cancelAndHoldAtTime: record('cancelAndHoldAtTime'),
      cancelScheduledValues: record('cancelScheduledValues'),
    } as unknown as AudioParam;
    const lane = new ScheduledValue({ currentTime: 0 } as BaseAudioContext, [{ param }], 0.1);
    lane.set(0.3, 0.4, 0.1);
    calls.length = 0;
    lane.cancelFrom(0.6);
    expect(calls).toEqual([]);
    expect(lane.value).toBe(0.3);
  });

  it('calls nothing either when only a ramp is moving across the cut', () => {
    const calls: string[] = [];
    const record = (name: string) => () => {
      calls.push(name);
    };
    const param = {
      setValueAtTime: record('setValueAtTime'),
      linearRampToValueAtTime: record('linearRampToValueAtTime'),
      setTargetAtTime: record('setTargetAtTime'),
      cancelAndHoldAtTime: record('cancelAndHoldAtTime'),
      cancelScheduledValues: record('cancelScheduledValues'),
    } as unknown as AudioParam;
    const lane = new ScheduledValue({ currentTime: 0 } as BaseAudioContext, [{ param }], 0.1);
    // 0.4 to 0.8: running at 0.6, with nothing at or after it to drop.
    lane.set(0.3, 0.4, 0.4);
    calls.length = 0;
    lane.cancelFrom(0.6);
    expect(calls).toEqual([]);
  });
});
