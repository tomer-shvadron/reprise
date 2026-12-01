import { layout } from '@reprise/layout';
import { largeScore } from '@reprise/model/testing';
import { describe, expect, it } from 'vitest';

import { systemPrimitivesOf } from './system-primitives';
import { uniformNotation } from './view-options';

describe('systemPrimitivesOf', () => {
  const song = largeScore(2, 12);
  const options = {
    mode: 'paged',
    width: 800,
    zoom: 1,
    tracks: 'all',
    notation: uniformNotation(song, 'tab'),
  } as const;
  const result = layout(song, options);

  it("is the system's own range of the flat array", () => {
    expect(result.systems.length).toBeGreaterThan(1);
    for (const system of result.systems) {
      expect(systemPrimitivesOf(result, system)).toEqual(
        result.primitives.slice(system.primitives.start, system.primitives.end),
      );
    }
  });

  it('hands the same array for the same result and system', () => {
    const system = result.systems[0];
    if (!system) throw new Error('no system');
    expect(systemPrimitivesOf(result, system)).toBe(systemPrimitivesOf(result, system));
  });

  it('does not share slices between results', () => {
    const other = layout(song, options);
    const [a, b] = [result.systems[0], other.systems[0]];
    if (!a || !b) throw new Error('no system');
    expect(systemPrimitivesOf(other, b)).not.toBe(systemPrimitivesOf(result, a));
  });
});
