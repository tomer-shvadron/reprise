import {
  anchorBox,
  hitTest,
  markAt,
  type Anchor,
  type Mark,
  type LayoutResult,
  type Rect,
  type System,
} from '@reprise/layout';
import type { Id } from '@reprise/model';
import {
  startTransition,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type UIEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';

import { cn } from '@/lib/utils';

import { describeLayout, type PlaybackCursor } from './anchors';
import { useScoreFonts } from './fonts';
import { FOLLOW_MARGIN, followBand, glide, pageTurn } from './follow';
import { OverlayLayer, type ScoreOverlays } from './overlay-layer';
import { followedSystem, nearestColumn, staffBand } from './playhead';
import { PlayheadLayer } from './playhead-layer';
import { ScorePage } from './score-page';
import { systemPrimitivesOf } from './system-primitives';
import {
  canvasOffset,
  centreFromScroll,
  clampScroll,
  contentSize,
  layoutExtent,
  mountedPages,
  mountedSystems,
  revealAxis,
  revealScroll,
  scrollFromCentre,
  toLayoutPoint,
  visibleWindow,
  type Point,
} from './viewport';

import './score.css';

export interface ScorePointerEvent {
  /** `cancel` ends a drag with no `up`: the OS or a touchpad gesture took the pointer. */
  type: 'down' | 'move' | 'up' | 'leave' | 'cancel';
  /** In layout px. */
  point: Point;
  /** What `hitTest` finds at the point; always undefined on `leave` and `cancel`. */
  anchor: Anchor | undefined;
  /**
   * The master-bar column at or nearest the point on the page under it, so a click between
   * systems or in a margin still names a bar; undefined on `leave` and `cancel`.
   */
  column: Anchor | undefined;
  /** The native event, for buttons and modifiers. */
  event: PointerEvent;
}

/** What lies under a point of the score, for a context menu. */
export interface ScoreHit {
  /** In layout px. */
  point: Point;
  /** What `hitTest` finds at the point. */
  anchor: Anchor | undefined;
  /** The master-bar column at or nearest the point, as on a pointer event. */
  column: Anchor | undefined;
  /** A chord name or a section marker at the point, which `hitTest` has no anchor for. */
  mark: Mark | undefined;
}

export interface ScoreViewHandle {
  /** What lies under a client point (a pointer's, from `clientX` and `clientY`). */
  hitAt(clientX: number, clientY: number): ScoreHit;
  /**
   * `rect` (layout px) in client px, for a menu opened from the keyboard, moved into the view when
   * it lies outside so the menu never opens off-screen.
   */
  clientRect(rect: Rect): DOMRect;
  /** Scrolls the least distance that shows `rect` (layout px) with `margin`; no-op when it shows. */
  revealRect(rect: Rect, options?: { margin?: number; behavior?: 'auto' | 'smooth' }): void;
  /** The visible window in layout px, from the live scroll position. */
  viewport(): Rect;
  /**
   * Calls `listener` when the window settles: the end of a scroll, and after each render of the
   * view (zoom, size, layout or new props). Never per scroll frame, so a thing that follows the window (the selection pill)
   * places itself without rendering. Returns the unsubscribe.
   */
  subscribeViewport(listener: () => void): () => void;
  /** Moves the playhead by writing its styles: no React state, no render. Undefined hides it. */
  setPlayhead(cursor: PlaybackCursor | undefined): void;
  /** Scrolls to keep the playhead in view by `policy`; see the feature README. */
  followPlayhead(policy: FollowPolicy): void;
}

export interface FollowPolicy {
  mode: 'paged' | 'continuous';
  /** Running follows every frame; otherwise the call is a request to reveal the playhead. */
  running: boolean;
  /** The followed track, whose staves stay in view when a system is taller than the window. */
  track?: Id | undefined;
  /** Re-evaluates a page turn even within the same system. */
  force?: boolean;
}

export type ScrollAxis = 'x' | 'y' | 'both';

export interface ScoreViewProps {
  layout: LayoutResult;
  /** Display scale, the ui store's zoom; never re-lays out. */
  zoom: number;
  /**
   * Px at the bottom that something floats over (the practice capsule): the follow window and the
   * reveals stop short of it, and the last system can scroll clear of it.
   */
  bottomInset?: number;
  overlays?: ScoreOverlays;
  /** Drawn inside the zoomed canvas after the overlays, in layout px × zoom: an inline editor. */
  children?: ReactNode;
  onScorePointer?: (event: ScorePointerEvent) => void;
  /** A `contextmenu` event on the region: a right-click, the Menu key or Shift+F10 from a focused score. */
  onContextMenu?: (event: ReactMouseEvent<HTMLDivElement>) => void;
  /**
   * A hand scroll, told from input rather than `scroll` events, which following and zoom also
   * fire: the wheel, a scrollbar press, touch, and a scrolling key no command took.
   */
  onUserScroll?: (axis: ScrollAxis) => void;
  /** The score region's accessible name. */
  label?: string;
  className?: string;
  ref?: Ref<ScoreViewHandle>;
}

const DEFAULT_REVEAL_MARGIN = 24;
const CURSOR_WIDTH = 2;

const KEY_AXES: Readonly<Record<string, ScrollAxis>> = {
  ArrowLeft: 'x',
  ArrowRight: 'x',
  ArrowUp: 'y',
  ArrowDown: 'y',
  PageUp: 'y',
  PageDown: 'y',
  Home: 'y',
  End: 'y',
  ' ': 'y',
};

const noop = () => undefined;

function useClientSize(element: HTMLElement | null): { width: number; height: number } {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!element) return noop;
      const observer = new ResizeObserver(onChange);
      observer.observe(element);
      return () => {
        observer.disconnect();
      };
    },
    [element],
  );
  const width = useSyncExternalStore(subscribe, () => element?.clientWidth ?? 0);
  const height = useSyncExternalStore(subscribe, () => element?.clientHeight ?? 0);
  return useMemo(() => ({ width, height }), [width, height]);
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function readScroll(target: HTMLElement): Point {
  return { x: target.scrollLeft, y: target.scrollTop };
}

function near(a: Point, b: Point, tolerance: number): boolean {
  return Math.abs(a.x - b.x) < tolerance && Math.abs(a.y - b.y) < tolerance;
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** The systems on the page under `point`, or every system when it is between pages. */
function pageSystems(layout: LayoutResult, point: Point): readonly System[] {
  const page = layout.pages.find(
    ({ bbox }) => point.y >= bbox.y && point.y <= bbox.y + bbox.height,
  );
  return page ? layout.systems.slice(page.systems.start, page.systems.end) : layout.systems;
}

/** Places the playhead's boxes by writing their styles; React never renders them again. */
function paintPlayhead(
  bar: HTMLElement | null,
  line: HTMLElement | null,
  cursor: PlaybackCursor | undefined,
  zoom: number,
): void {
  if (!bar || !line) return;
  if (!cursor) {
    bar.style.display = 'none';
    line.style.display = 'none';
    delete line.dataset['masterBar'];
    return;
  }
  const rect = cursor.box;
  const top = `${String(rect.y * zoom)}px`;
  const height = `${String(rect.height * zoom)}px`;
  bar.style.transform = `translate(${String(rect.x * zoom)}px, ${top})`;
  bar.style.width = `${String(rect.width * zoom)}px`;
  bar.style.height = height;
  line.style.transform = `translate(${String(cursor.x * zoom - CURSOR_WIDTH / 2)}px, ${top})`;
  line.style.height = height;
  line.dataset['masterBar'] = cursor.bar.id;
  bar.style.display = 'block';
  line.style.display = 'block';
}

/**
 * The scrolling score: paper for the pages in view or holding a mounted system, and SVG only for
 * the systems in view plus one either side. Pointer input is resolved from layout geometry on
 * the canvas alone.
 */
export function ScoreView({
  layout,
  zoom,
  bottomInset = 0,
  overlays,
  children,
  onScorePointer,
  onContextMenu,
  onUserScroll,
  label = 'Score',
  className,
  ref,
}: ScoreViewProps) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    scroller.current = node;
    setElement(node);
  }, []);
  const client = useClientSize(element);
  const viewport = useMemo(
    () => ({ width: client.width, height: Math.max(0, client.height - bottomInset) }),
    [client, bottomInset],
  );
  const [scrolledCentre, setCentre] = useState<Point>();
  /** The centre at the last scroll event; the state above lags it until the mounted set changes. */
  const liveCentre = useRef<Point | undefined>(undefined);
  const fontsReady = useScoreFonts();
  const descriptionId = useId();
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const barBox = useRef<HTMLDivElement | null>(null);
  const lineBox = useRef<HTMLDivElement | null>(null);
  const playhead = useRef<PlaybackCursor | undefined>(undefined);
  const followed = useRef<{ system?: number; time?: number | undefined; x?: number }>({});
  /** The destination of the view's own smooth scroll while it is in flight, in scroll px. */
  const flight = useRef<Point | undefined>(undefined);
  /** The view wrote the position instantly since the last `scrollend`, which that write fires. */
  const wroteInstantly = useRef(false);
  /** The position at the last scroll event. */
  const lastScroll = useRef<Point | undefined>(undefined);
  const viewportListeners = useRef(new Set<() => void>());
  const land = useCallback((target: HTMLElement | null, destination?: Point) => {
    flight.current = destination;
    if (!target) return;
    if (destination) target.dataset['scrolling'] = '';
    else delete target.dataset['scrolling'];
  }, []);

  const extent = useMemo(() => layoutExtent(layout), [layout]);
  const offset = canvasOffset(viewport, extent, zoom);
  const size = contentSize(offset, extent, zoom);
  // The browser clamps the scroll position, so a centre it cannot reach at this zoom moves too.
  const centre =
    scrolledCentre &&
    centreFromScroll(
      clampScroll(scrollFromCentre(scrolledCentre, viewport, zoom, offset), size, viewport),
      viewport,
      zoom,
      offset,
    );
  const visible = visibleWindow(centre, viewport, zoom, offset);
  const range = mountedSystems(layout.systems, visible);
  // A function, not the layout: React's development prop diff walks every primitive a prop holds (#540).
  const boxOf = useCallback((anchor: Anchor) => anchorBox(layout, anchor), [layout]);
  const pages = mountedPages(layout.pages, layout.systems, range, visible);

  // The centre a transition has set and not yet committed, with the mounted set it makes.
  const pending = useRef<{ centre: Point; range: typeof range; pages: number[] } | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    if (pending.current?.centre === scrolledCentre) pending.current = undefined;
  }, [scrolledCentre]);
  // The browser keeps scrolling to the same position through a resize or a new layout, clamped
  // to the new content; a zoom's anchoring then stops it.
  const reclamp = useEffectEvent(() => {
    const target = scroller.current;
    const aim = flight.current;
    if (!target || !aim) return;
    const clamped = clampScroll(aim, size, viewport);
    if (near(clamped, readScroll(target), 1)) land(target);
    else flight.current = clamped;
  });
  // The pending mounted set was for the old geometry.
  useLayoutEffect(() => {
    pending.current = undefined;
    reclamp();
  }, [zoom, viewport, layout]);

  // Rendering only when the mounted systems or pages change keeps following, which scrolls
  // every frame, from re-rendering the view every frame. The comparison is with the set the last
  // requested centre makes, so a scroll back before that commits still wins.
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const scroll = readScroll(event.currentTarget);
    const previous = lastScroll.current;
    lastScroll.current = scroll;
    // Two frames in a row: a retarget carries its speed and may pass the destination once.
    const aim = flight.current;
    if (aim && near(scroll, aim, 1) && previous && near(previous, aim, 1)) {
      land(event.currentTarget);
    }
    const next = centreFromScroll(scroll, viewport, zoom, offset);
    liveCentre.current = next;
    const window = visibleWindow(next, viewport, zoom, offset);
    const nextRange = mountedSystems(layout.systems, window);
    const nextPages = mountedPages(layout.pages, layout.systems, nextRange, window);
    const shown = pending.current ?? { range, pages };
    if (
      nextRange.start === shown.range.start &&
      nextRange.end === shown.range.end &&
      nextPages.length === shown.pages.length &&
      nextPages.every((page, index) => page === shown.pages[index])
    ) {
      return;
    }
    pending.current = { centre: next, range: nextRange, pages: nextPages };
    startTransition(() => {
      setCentre(next);
    });
  };

  // Zoom keeps the notation at the viewport centre where it was.
  const anchorZoom = useEffectEvent(() => {
    const target = scroller.current;
    if (!target) return;
    const at = liveCentre.current ?? centre;
    const from = readScroll(target);
    // With no centre yet, writing the position as it is still stops a smooth scroll.
    const scroll = at ? scrollFromCentre(at, viewport, zoom, offset) : from;
    target.scrollLeft = scroll.x;
    target.scrollTop = scroll.y;
    const to = readScroll(target);
    if (to.x !== from.x || to.y !== from.y) wroteInstantly.current = true;
    land(target);
  });
  useLayoutEffect(() => {
    anchorZoom();
  }, [zoom]);

  useLayoutEffect(() => {
    paintPlayhead(barBox.current, lineBox.current, playhead.current, zoom);
  }, [zoom, layout]);
  useLayoutEffect(() => {
    followed.current = {};
  }, [layout]);

  // eslint-plugin-react does not know `onScrollEnd` yet, so the listener is added by hand.
  useEffect(() => {
    if (!element) return;
    let check = 0;
    const onScrollEnd = () => {
      for (const listener of viewportListeners.current) listener();
      const instant = wroteInstantly.current;
      wroteInstantly.current = false;
      const aim = flight.current;
      if (!aim) return;
      const at = readScroll(element);
      if (near(at, aim, 1)) {
        land(element);
        return;
      }
      // Chromium ends an instant write on the next frame, even with a smooth scroll begun since.
      if (instant) return;
      // A short `scrollend` may be another scroll's, a wheel's or a key's that ended after the
      // flight began: the flight goes on if the position still nears its destination.
      cancelAnimationFrame(check);
      check = requestAnimationFrame(() => {
        check = requestAnimationFrame(() => {
          if (flight.current !== aim) return;
          if (distance(readScroll(element), aim) < distance(at, aim)) return;
          land(element);
        });
      });
    };
    element.addEventListener('scrollend', onScrollEnd);
    return () => {
      cancelAnimationFrame(check);
      element.removeEventListener('scrollend', onScrollEnd);
    };
  }, [element, land]);

  useImperativeHandle(ref, () => {
    const windowAt = (scroll: Point) =>
      visibleWindow(centreFromScroll(scroll, viewport, zoom, offset), viewport, zoom, offset);
    const live = (target: HTMLElement) => windowAt(readScroll(target));
    /** The window the view is headed for: its smooth scroll's destination while one is in flight. */
    const settled = (target: HTMLElement) => windowAt(flight.current ?? readScroll(target));
    const scrollTo = (target: HTMLElement, origin: Point, smooth: boolean) => {
      const scroll = clampScroll(
        { x: origin.x * zoom + offset.x, y: origin.y * zoom + offset.y },
        size,
        viewport,
      );
      const from = readScroll(target);
      // Already there, or already on the way: a second call would only restart the easing.
      if (near(scroll, flight.current ?? from, 0.5)) return;
      // Under a pixel, Chromium may round the destination to where it is and fire no event at all.
      if (smooth && !near(scroll, from, 1)) {
        // Chromium retargets a smooth scroll in flight to the new destination.
        target.scrollTo({ left: scroll.x, top: scroll.y, behavior: 'smooth' });
        land(target, scroll);
        return;
      }
      // Any write stops a smooth scroll in flight, even one that leaves the position unchanged.
      target.scrollLeft = scroll.x;
      target.scrollTop = scroll.y;
      const to = readScroll(target);
      if (to.x !== from.x || to.y !== from.y) wroteInstantly.current = true;
      land(target);
    };
    return {
      hitAt: (clientX, clientY) => {
        const box = canvasRef.current?.getBoundingClientRect();
        const point = toLayoutPoint(
          { x: clientX, y: clientY },
          { x: box?.left ?? 0, y: box?.top ?? 0 },
          zoom,
        );
        return {
          point,
          anchor: hitTest(layout, point.x, point.y),
          column: nearestColumn(layout, pageSystems(layout, point), point),
          mark: markAt(layout, point.x, point.y),
        };
      },
      clientRect: (rect) => {
        const origin = canvasRef.current?.getBoundingClientRect();
        const region = scroller.current?.getBoundingClientRect();
        const x = (origin?.left ?? 0) + rect.x * zoom;
        const y = (origin?.top ?? 0) + rect.y * zoom;
        if (!region) return new DOMRect(x, y, rect.width * zoom, rect.height * zoom);
        const left = Math.min(Math.max(x, region.left), region.right);
        const top = Math.min(Math.max(y, region.top), region.bottom - rect.height * zoom);
        return new DOMRect(left, top, rect.width * zoom, rect.height * zoom);
      },
      setPlayhead: (cursor) => {
        playhead.current = cursor;
        paintPlayhead(barBox.current, lineBox.current, cursor, zoom);
      },
      followPlayhead: ({ mode, running, track, force = false }) => {
        const target = scroller.current;
        const cursor = playhead.current;
        if (!target || !cursor) return;
        // The glide writes every frame and owns the axis; everything else is measured from where
        // the view is headed, so a seek during a smooth scroll is not judged from mid-flight.
        const window = mode === 'continuous' && running ? live(target) : settled(target);
        const reduced = prefersReducedMotion();
        const memory = followed.current;
        const bandOf = (index: number): Rect | undefined => {
          const system = layout.systems[index];
          if (!system) return undefined;
          const staves = track === undefined ? undefined : staffBand(layout, track, index);
          return followBand(system.bbox, staves, window.height);
        };
        const index = cursor.bar.system;
        let { x, y } = window;
        // A move made while the view's smooth scroll is in flight joins it rather than stopping it.
        let smooth = flight.current !== undefined;
        if (mode === 'paged') {
          const current = bandOf(index);
          if (!current) return;
          if (!running) {
            y = revealAxis(window.y, window.height, current.y, current.height, FOLLOW_MARGIN);
            smooth = !reduced;
          } else if (force || memory.system !== index) {
            const next = followedSystem(layout, index, track);
            const turn = pageTurn(window, current, next === undefined ? undefined : bandOf(next));
            if (turn) {
              y = turn.y;
              smooth = !turn.instant && !reduced;
            }
          }
          memory.system = index;
          x = revealAxis(window.x, window.width, cursor.x, 0, FOLLOW_MARGIN);
        } else if (running) {
          const now = performance.now();
          const dt = memory.time === undefined ? 0 : now - memory.time;
          // The browser rounds scrollLeft, so the glide keeps its own x while nothing else moved it.
          const from =
            memory.x !== undefined && Math.abs(memory.x - window.x) * zoom < 1.5
              ? memory.x
              : window.x;
          x = glide(from, window.width, cursor.x, dt, reduced);
          memory.time = now;
          memory.x = x;
          smooth = false;
        } else {
          x = revealAxis(window.x, window.width, cursor.x, 0, FOLLOW_MARGIN);
          smooth = !reduced;
          memory.time = undefined;
        }
        scrollTo(target, { x, y }, smooth);
      },
      viewport: () => (scroller.current ? live(scroller.current) : visible),
      subscribeViewport: (listener) => {
        viewportListeners.current.add(listener);
        return () => {
          viewportListeners.current.delete(listener);
        };
      },
      revealRect: (rect, options = {}) => {
        const target = scroller.current;
        if (!target) return;
        const origin = revealScroll(settled(target), rect, options.margin ?? DEFAULT_REVEAL_MARGIN);
        if (!origin) return;
        scrollTo(target, origin, options.behavior === 'smooth' && !prefersReducedMotion());
      },
    };
  }, [viewport, zoom, offset, size, visible, layout, land]);

  // After the handle above was rebuilt, so a listener reads the new window. Every render rather
  // than on a list of changes: a child's own layout effect runs while the handle is detached, so
  // this is the first moment a render's new geometry (zoom, size, layout, a moved selection) is
  // readable. The view renders only when its props or its mounted set change, never per scroll
  // frame.
  useLayoutEffect(() => {
    for (const listener of viewportListeners.current) listener();
  });

  const pointer =
    (type: ScorePointerEvent['type']) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!onScorePointer) return;
      const element = event.currentTarget;
      // A drag keeps its moves, and its release outside the canvas still arrives.
      if (
        type === 'down' &&
        event.button === 0 &&
        typeof element.setPointerCapture === 'function'
      ) {
        try {
          element.setPointerCapture(event.pointerId);
        } catch {
          // An id the browser no longer tracks; the press still counts.
        }
      }
      const canvas = element.getBoundingClientRect();
      const point = toLayoutPoint(
        { x: event.clientX, y: event.clientY },
        { x: canvas.left, y: canvas.top },
        zoom,
      );
      const ended = type === 'leave' || type === 'cancel';
      const anchor = ended ? undefined : hitTest(layout, point.x, point.y);
      const column = ended ? undefined : nearestColumn(layout, pageSystems(layout, point), point);
      onScorePointer({ type, point, anchor, column, event: event.nativeEvent });
    };

  // A wheel does not stop the view's smooth scroll, while a key or a scrollbar drag does; the
  // flight ends by its own signals either way: arrival, or a `scrollend` with no motion after.
  const handScroll = (axis: ScrollAxis) => {
    onUserScroll?.(axis);
  };

  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    // Ctrl with the wheel is a pinch, which zooms.
    if (event.ctrlKey) return;
    const sideways = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
    handScroll(sideways ? 'x' : 'y');
  };

  const onRegionPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button === 1) {
      handScroll('both');
      return;
    }
    // A press on the region itself, not the canvas, is a press on a scrollbar.
    if (event.target !== event.currentTarget) return;
    const { offsetX, offsetY } = event.nativeEvent;
    if (offsetX >= event.currentTarget.clientWidth) handScroll('y');
    else if (offsetY >= event.currentTarget.clientHeight) handScroll('x');
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // A control inside the canvas (the word field, the selection pill) keeps its keys: Space on a
    // button is a press, not a hand scroll.
    if (event.target !== event.currentTarget) return;
    const axis = KEY_AXES[event.key];
    if (!axis) return;
    const native = event.nativeEvent;
    // After the window's shortcut dispatcher, which prevents the keys a command took.
    setTimeout(() => {
      if (!native.defaultPrevented) handScroll(axis);
    }, 0);
  };

  return (
    <div
      ref={attach}
      role="region"
      aria-label={label}
      aria-roledescription="score"
      data-score-view
      aria-busy={!fontsReady}
      aria-describedby={descriptionId}
      tabIndex={0}
      className={cn(
        'score-view focus-visible:outline-ring relative overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2',
        className,
      )}
      style={bottomInset > 0 ? { paddingBottom: bottomInset } : undefined}
      onScroll={onScroll}
      onWheel={onWheel}
      onPointerDown={onRegionPointerDown}
      onContextMenu={onContextMenu}
      onTouchMove={() => {
        handScroll('both');
      }}
      onKeyDown={onKeyDown}
    >
      <p id={descriptionId} className="sr-only">
        {describeLayout(layout)}
      </p>
      <div className="score-sizer" style={{ width: size.width, height: size.height }}>
        <div
          ref={canvasRef}
          className="score-canvas"
          style={{
            left: offset.x,
            top: offset.y,
            width: extent.width * zoom,
            height: extent.height * zoom,
          }}
          onPointerDown={pointer('down')}
          onPointerMove={pointer('move')}
          onPointerUp={pointer('up')}
          onPointerLeave={pointer('leave')}
          onPointerCancel={pointer('cancel')}
        >
          {pages.map((index) => {
            const page = layout.pages[index];
            if (!page) return null;
            const systems = fontsReady
              ? layout.systems
                  .slice(range.start, range.end)
                  .filter((system) => system.page === index)
              : [];
            return (
              <ScorePage
                key={index}
                page={page}
                systems={systems}
                systemPrimitives={systems.map((system) => systemPrimitivesOf(layout, system))}
                zoom={zoom}
                style={{
                  position: 'absolute',
                  left: page.bbox.x * zoom,
                  top: page.bbox.y * zoom,
                }}
              />
            );
          })}
          <OverlayLayer overlays={overlays} zoom={zoom} boxOf={boxOf} range={range} />
          {children}
          <PlayheadLayer bar={barBox} line={lineBox} />
        </div>
      </div>
    </div>
  );
}
