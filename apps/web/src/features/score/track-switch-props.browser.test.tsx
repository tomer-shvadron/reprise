import { largeScore } from '@reprise/model/testing';
import { act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { selectTrack } from '@/features/tracks/track-actions';
import { player } from '@/test/player-harness';

/**
 * #540: in a development build, React walks the props of every component that re-renders with
 * changed props and reports each entry to `performance.measure` (its component performance track).
 * A painter component holding the whole primitive array or layout makes that walk the whole score,
 * which stalled the main thread for 180 to 340 ms on a track switch, long enough to drop notes.
 * The cost is counted here as entries rather than milliseconds, so the test does not depend on
 * the machine.
 */

/** React prefixes its component measures with a zero-width space. */
const ZWSP = String.fromCodePoint(0x200b);

interface MeasureOptions {
  detail?: { devtools?: { properties?: readonly unknown[] } };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('switching tracks in single-track view', () => {
  it('gives React small props to walk: no component holds the whole score', async () => {
    const score = largeScore(2, 40);
    const [first, second] = score.tracks;
    if (!first || !second) throw new Error('the score needs two tracks');
    const p = player();
    await p.openScore(score);
    act(() => {
      p.services.document.getState().setSingleTrack(first.id);
    });
    await p.painted();

    const entries = new Map<string, number>();
    const measure = performance.measure.bind(performance);
    vi.spyOn(performance, 'measure').mockImplementation((name: string, options?: unknown) => {
      const properties = (options as MeasureOptions | undefined)?.detail?.devtools?.properties;
      if (properties) {
        const component = name.startsWith(ZWSP) ? name.slice(1) : name;
        entries.set(component, (entries.get(component) ?? 0) + properties.length);
      }
      return measure(name, options as PerformanceMeasureOptions);
    });

    act(() => {
      selectTrack(p.services, second.id);
    });
    await p.painted();

    const total = [...entries.values()].reduce((sum, count) => sum + count, 0);
    const view = entries.get('ScoreView') ?? 0;
    const report = JSON.stringify(Object.fromEntries(entries));
    // Not vacuous: ScoreView keeps the layout as a prop, so React must have walked it.
    expect(
      view,
      `React reported no prop diff for ScoreView (${report}): its development performance track changed and this test needs rewriting`,
    ).toBeGreaterThan(0);
    // ScoreView's own walk is the yardstick, so the bound does not depend on the score's size.
    expect(total, `entries per component: ${report}`).toBeLessThanOrEqual(4 * view);
    p.services.dispose();
  });
});
