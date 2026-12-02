import { note, score } from '@reprise/model/testing';
import { describe, expect, it } from 'vitest';

import { drive, manualTicker } from './offline-driver';
import { RecordingSink } from './recording-sink';
import { createTransport } from './transport';

const SAMPLE_RATE = 44_100;

function rig(replan?: boolean) {
  const song = score()
    .tempo(120)
    .track('guitar')
    .bar()
    .beat('4', [note(1, 0)], { mix: { reverb: { value: 100 } } })
    .beat('4', [note(1, 1)])
    .beat('4', [note(1, 2)])
    .beat('4', [note(1, 3)])
    .build();
  const context = new OfflineAudioContext({
    numberOfChannels: 1,
    length: 4 * SAMPLE_RATE,
    sampleRate: SAMPLE_RATE,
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
    startLatency: 0.1,
    ...(replan !== undefined && { replan }),
  });
  transport.load(song);
  return { context, transport, scheduler };
}

describe('Transport.mixPlan', () => {
  it('is undefined with nothing running', () => {
    expect(rig().transport.mixPlan()).toBeUndefined();
  });

  it('is undefined with replan: false, running', async () => {
    const { context, transport, scheduler } = rig(false);
    transport.play();
    let seen: unknown = 'unset';
    await drive(context, {
      tickers: [scheduler],
      actions: [{ at: 0.3, run: () => void (seen = transport.mixPlan()) }],
    });
    expect(seen).toBeUndefined();
  });

  it('is the mixer changes around the playhead while running', async () => {
    const { context, transport, scheduler } = rig();
    transport.play();
    let ticks: number[] = [];
    await drive(context, {
      tickers: [scheduler],
      actions: [
        {
          at: 0.05,
          run: () => {
            const plan = transport.mixPlan();
            ticks =
              plan?.ahead.flatMap((item) => (item.kind === 'change' ? [item.onset.tick] : [])) ??
              [];
          },
        },
      ],
    });
    expect(ticks).toEqual([0]);
  });
});
