import type { LayoutResult, Primitive, System } from '@reprise/layout';

const slices = new WeakMap<LayoutResult, Map<string, readonly Primitive[]>>();

/**
 * The primitives one system draws, as an array of their own (indexed from 0). A painter component
 * that held the layout's flat array would make React's development prop diff walk every primitive
 * of the score on each re-render (#540); a slice keeps it to the system's own. Cached per layout
 * result, so re-rendering the same result hands React the same arrays. `system` must be one of
 * `result.systems`: the slice is cut from its range and cached under its id, so a stale system of
 * another layout would pin the wrong range.
 */
export function systemPrimitivesOf(result: LayoutResult, system: System): readonly Primitive[] {
  let bySystem = slices.get(result);
  if (!bySystem) {
    bySystem = new Map();
    slices.set(result, bySystem);
  }
  let slice = bySystem.get(system.id);
  if (!slice) {
    slice = result.primitives.slice(system.primitives.start, system.primitives.end);
    bySystem.set(system.id, slice);
  }
  return slice;
}
