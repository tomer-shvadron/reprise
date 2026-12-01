/** The smoothing time constant of a parameter changed "now", as the strip's fader has. */
export const PARAM_SMOOTHING = 0.005;

/** A change at `at`: a linear glide from `from` over `ramp` seconds, or a smoothed step. */
export function schedule(
  param: AudioParam,
  from: number,
  value: number,
  at: number,
  ramp: number,
): void {
  if (ramp > 0) {
    param.setValueAtTime(from, at);
    param.linearRampToValueAtTime(value, at + ramp);
  } else {
    param.setTargetAtTime(value, at, PARAM_SMOOTHING);
  }
}

/**
 * A value a parameter takes from `at` on, reached at `end` (after a ramp); an immediate set is at
 * the time of the call.
 */
export interface Target {
  at: number;
  end: number;
  value: number;
}

export function targetOf(at: number | undefined, ramp: number, now: number, value: number): Target {
  return at === undefined ? { at: now, end: now, value } : { at, end: at + ramp, value };
}

/** The target in effect at `when`: the latest at or before it, the later one set on a tie. */
export function targetAt(targets: readonly Target[], when: number): Target | undefined {
  let found: Target | undefined;
  for (const target of targets) if (target.at <= when) found = target;
  return found;
}

/** Keeps the target in effect now and every later one, then adds `next` in time order. */
export function addTarget(targets: Target[], next: Target, now: number): Target[] {
  const current = targetAt(targets, now);
  const kept = targets.filter((target) => target === current || target.at > now);
  const index = kept.findIndex((target) => target.at > next.at);
  if (index < 0) kept.push(next);
  else kept.splice(index, 0, next);
  return kept;
}

/**
 * Drops the targets after `when`, holds a ramp still moving then, and glides from there to the
 * value in effect at `when`, so a ramp cut midway neither freezes nor jumps back to where it
 * began, and a set made at `when` lands after it. `map` takes a target's value to the param's.
 */
export function cancelTargets(
  param: AudioParam,
  targets: readonly Target[],
  when: number,
  map: (value: number) => number = (value) => value,
): Target[] {
  const kept = targets.filter((target) => target.at <= when);
  // A ramp still moving at `when` would otherwise land after the caller's reset and win.
  if (kept.length === targets.length && !kept.some((target) => target.end > when)) return kept;
  // Firefox has no cancelAndHoldAtTime; there a ramp cut midway steps back before gliding.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- missing in Firefox, whatever lib.dom says
  if (param.cancelAndHoldAtTime) param.cancelAndHoldAtTime(when);
  else param.cancelScheduledValues(when);
  const target = targetAt(kept, when);
  if (target) param.setTargetAtTime(map(target.value), when, PARAM_SMOOTHING);
  return kept;
}

function hasHold(param: AudioParam): boolean {
  // Missing in Firefox, whatever lib.dom says.
  return typeof param.cancelAndHoldAtTime === 'function';
}

/** Holds `param` at its value at `when` and drops what is scheduled after; Firefox steps back instead. */
export function holdAt(param: AudioParam, when: number): void {
  if (hasHold(param)) param.cancelAndHoldAtTime(when);
  else param.cancelScheduledValues(when);
}

/**
 * Drops every target at or after `when` (a change handed out for that moment is sent again), and
 * lets a ramp already moving at `when` run on to its written end: it is held there and re-issued
 * as the same line, so the value neither freezes nor jumps. Nothing is called on the param when
 * nothing at or after `when` is scheduled, a ramp moving across `when` included. Unlike `cancelTargets`
 * a target at `when` itself goes, and a seek's glide to the earlier value is not used.
 */
export function cancelTargetsFrom(
  param: AudioParam,
  targets: readonly Target[],
  when: number,
  map: (value: number) => number = (value) => value,
): Target[] {
  const kept = targets.filter((target) => target.at < when);
  const moving = targetAt(kept, when);
  const running = moving !== undefined && moving.end > when;
  // A ramp moving across `when` with nothing dropped runs to its end on its own.
  if (kept.length === targets.length) return kept;
  const held = hasHold(param);
  holdAt(param, when);
  if (moving && running) {
    // The same line as the written ramp, on to the target by its own end. Firefox has no hold,
    // so there the line is re-anchored at its value at `when`.
    if (!held) {
      const from = kept[kept.indexOf(moving) - 1]?.value ?? moving.value;
      const progress = (when - moving.at) / (moving.end - moving.at);
      param.setValueAtTime(map(from + (moving.value - from) * progress), when);
    }
    param.linearRampToValueAtTime(map(moving.value), moving.end);
  } else if (moving) {
    // A smoothed step still settling is held mid-way: keep settling towards its value.
    param.setTargetAtTime(map(moving.value), when, PARAM_SMOOTHING);
  }
  return kept;
}

/** One param a `ScheduledValue` drives, and how it follows the lane's value. */
export interface Lane {
  param: AudioParam;
  /** The param's value for the lane's; the identity when absent. */
  map?: (value: number) => number;
}

/**
 * One value lane that drives one or more `AudioParam`s through affine maps (affine, so a linear
 * glide of the value is a linear glide of each param). A change "now" is smoothed; one at a time
 * is a step or a linear ramp, and `cancelAfter` drops what a seek or stop left scheduled.
 */
export class ScheduledValue {
  readonly #context: BaseAudioContext;
  readonly #lanes: readonly Lane[];
  #value: number;
  #targets: Target[];

  constructor(context: BaseAudioContext, lanes: readonly Lane[], initial: number) {
    this.#context = context;
    this.#lanes = lanes;
    this.#value = initial;
    this.#targets = [{ at: -Infinity, end: -Infinity, value: initial }];
  }

  /** The last target set, from the call on, before a scheduled change lands. */
  get value(): number {
    return this.#value;
  }

  set(value: number, at?: number, ramp = 0): void {
    const now = this.#context.currentTime;
    for (const { param, map = (v: number) => v } of this.#lanes) {
      if (at === undefined) param.setTargetAtTime(map(value), now, PARAM_SMOOTHING);
      else schedule(param, map(this.#value), map(value), at, ramp);
    }
    this.#value = value;
    this.#targets = addTarget(this.#targets, targetOf(at, ramp, now, value), now);
  }

  /**
   * A new starting level under the changes still pending: they are dropped, the level is set now,
   * and each is issued again in time order, so every ramp starts from the value before it (the new
   * level for the first, the earlier change's value for the next) and the lane's value is the last
   * pending one. A change already in effect is untouched. With nothing pending it is `set`.
   */
  rebase(value: number): void {
    const now = this.#context.currentTime;
    const pending = this.#targets.filter((target) => target.at > now);
    this.cancelAfter(now);
    this.set(value);
    for (const { at, end, value: next } of pending) this.set(next, at, end - at);
  }

  /**
   * Drops the changes at or after `when` so they can be issued again, and lets a ramp moving at
   * `when` run to its written end (`cancelTargetsFrom`). The lane's value is rolled back to the
   * last change kept, so the next `set` ramps from it.
   */
  cancelFrom(when: number): void {
    let kept = this.#targets;
    for (const { param, map } of this.#lanes) {
      kept = cancelTargetsFrom(param, this.#targets, when, map);
    }
    this.#targets = kept;
    this.#value = kept.at(-1)?.value ?? this.#value;
  }

  cancelAfter(when: number): void {
    let kept = this.#targets;
    for (const { param, map } of this.#lanes) {
      kept = cancelTargets(param, this.#targets, when, map);
    }
    this.#targets = kept;
    this.#value = kept.at(-1)?.value ?? this.#value;
  }
}
