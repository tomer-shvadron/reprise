import type { LayoutResult } from '@reprise/layout';
import { useStore } from 'zustand';

import { useAppServices } from './services-context';

/**
 * The current layout, for a component that only renders once there is one (the score pane checks
 * first). It is read from the store rather than passed as a prop: React's development build walks
 * every prop a re-rendered component holds, so a whole layout as a prop costs a pass over every
 * primitive of the score on each switch of track (#540).
 */
export function useLayoutResult(): LayoutResult {
  const result = useStore(useAppServices().layout, (state) => state.result);
  if (!result) throw new Error('This component renders only while a layout exists.');
  return result;
}
