import { largeScore } from '@reprise/model/testing';
import { act, screen, waitFor } from '@testing-library/react';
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

interface MeasureDetail {
  devtools?: { properties?: readonly unknown[] };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('switching tracks in single-track view', () => {
  it('gives React small props to walk: no component holds the whole score', async () => {
    const score = largeScore(2, 200);
    const [first, second] = score.tracks;
    if (!first || !second) throw new Error('the score needs two tracks');
    const p = player();
    await p.openScore(score);
    act(() => {
      p.services.document.getState().setSingleTrack(first.id);
    });
    await p.painted();
    // A bounded view, so virtualization mounts a few systems of the long score, as in use: the
    // slices are then a small part of the layout, and a layout prop put back stands out.
    const region = screen.getByRole('region', { name: /^Score: / });
    region.style.height = '500px';
    await waitFor(() => {
      expect(region.clientHeight).toBe(500);
      expect(region.querySelectorAll('[data-system-id]').length).toBeLessThan(20);
    });

    const entries = new Map<string, number>();
    const measure = performance.measure.bind(performance);
    vi.spyOn(performance, 'measure').mockImplementation(
      (name: string, options?: string | PerformanceMeasureOptions) => {
        // `detail` is `any` in lib.dom; React puts its devtools payload there.
        const detail =
          typeof options === 'object' ? (options.detail as MeasureDetail | undefined) : undefined;
        const properties = detail?.devtools?.properties;
        if (properties) {
          const component = name.startsWith(ZWSP) ? name.slice(1) : name;
          entries.set(component, (entries.get(component) ?? 0) + properties.length);
        }
        return measure(name, options);
      },
    );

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
    // ScoreView's own walk (the layout, which it keeps as a prop) is the yardstick, so the bound
    // does not depend on the score's size. With a few systems mounted, the fixed code totals about
    // 1.1x; one more component holding the layout adds a whole 1.0x and fails at about 2.1x.
    expect(total, `entries per component: ${report}`).toBeLessThanOrEqual(1.6 * view);
    p.services.dispose();
  });
});
