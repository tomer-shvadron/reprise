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
