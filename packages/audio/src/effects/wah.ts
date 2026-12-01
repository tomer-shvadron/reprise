import { ARTICULATION } from '../articulations/parameters';
import type { WahState } from '../wah-lane';
import { FADE_SECONDS } from './bypass-slot';
import { holdAt } from './scheduled-value';

const { closed, open, q, glide, makeup, restore: restoreSeconds } = ARTICULATION.wah;

/** One change `set` scheduled, kept so a cancel can say what state the pedal is in at a time. */
interface Change {
  state: WahState;
  at: number;
  restore: boolean;
  /** Whether the pedal was engaged just before it: an engage fades in, a move glides. */
  wasEngaged: boolean;
}

const CENTRE: Readonly<Record<'open' | 'closed', number>> = { open, closed };

/**
 * A wah pedal: `input -> dry -> output` beside `input -> band-pass -> makeup -> wet -> output`.
 * Off is dry 1 and wet 0, so the output is the input exactly. Engaging crossfades over
 * `FADE_SECONDS` (linear: the two paths are correlated), and a move between closed and open
 * glides the centre frequency with a time constant of `glide`.
 *
 * Everything is scheduled on `AudioParam`s at the time of the change, sample-accurate and with no
 * timer, so a render offline sounds as the realtime one does.
 */
export class WahPedal {
  readonly input: GainNode;
  readonly output: GainNode;
  readonly filter: BiquadFilterNode;
  readonly #dry: GainNode;
  readonly #wet: GainNode;
  readonly #makeup: GainNode;
  /** Whether the last change scheduled leaves the pedal engaged; what the next one starts from. */
  #engaged = false;
  readonly #context: BaseAudioContext;
  /** The changes scheduled, in order, from the last one in the past on. */
  #changes: Change[] = [];

  constructor(context: BaseAudioContext) {
    this.#context = context;
    this.input = context.createGain();
    this.output = context.createGain();
    this.#dry = context.createGain();
    this.#wet = context.createGain();
    this.#makeup = context.createGain();
    this.filter = context.createBiquadFilter();
    this.filter.type = 'bandpass';
    this.filter.Q.value = q;
    this.filter.frequency.value = closed;
    // Coefficients once per 128-frame block: plenty for a pedal, and far cheaper than per sample.
    this.filter.frequency.automationRate = 'k-rate';
    this.#makeup.gain.value = makeup;
    this.#wet.gain.value = 0;
    this.input.connect(this.#dry).connect(this.output);
    this.input.connect(this.filter).connect(this.#makeup).connect(this.#wet).connect(this.output);
  }

  /**
   * Moves the pedal to `state` at `when`. A `restore` settles into it over about
   * `ARTICULATION.wah.restore` seconds, from wherever the parameters are, with no fade or glide
   * of its own; otherwise an engage fades in and a move glides.
   */
  set(state: WahState, when: number, restore = false): void {
    const on = state !== 'off';
    this.#remember({ state, at: when, restore, wasEngaged: this.#engaged });
    if (restore) {
      // Three time constants reach 95%: a step would click on a note still ringing.
      const tc = restoreSeconds / 3;
      if (on) this.filter.frequency.setTargetAtTime(CENTRE[state], when, tc);
      this.#dry.gain.setTargetAtTime(on ? 0 : 1, when, tc);
      this.#wet.gain.setTargetAtTime(on ? 1 : 0, when, tc);
    } else if (on && this.#engaged) {
      this.filter.frequency.setTargetAtTime(CENTRE[state], when, glide);
    } else if (on) {
      this.filter.frequency.setValueAtTime(CENTRE[state], when);
      this.#cross(0, 1, when);
    } else if (this.#engaged) {
      this.#cross(1, 0, when);
    }
    this.#engaged = on;
  }

  #remember(change: Change): void {
    const now = this.#context.currentTime;
    // Only the last change already in the past matters to a cancel, with every later one.
    let first = 0;
    for (const [index, other] of this.#changes.entries()) if (other.at <= now) first = index;
    this.#changes = [...this.#changes.slice(first), change];
  }

  #cross(dry: number, wet: number, when: number): void {
    const end = when + FADE_SECONDS;
    this.#dry.gain.setValueAtTime(1 - dry, when);
    this.#dry.gain.linearRampToValueAtTime(dry, end);
    this.#wet.gain.setValueAtTime(1 - wet, when);
    this.#wet.gain.linearRampToValueAtTime(wet, end);
  }

  /** Drops the changes scheduled after `when`: the next run's restore sets the state again. */
  cancelAfter(when: number): void {
    this.#changes = this.#changes.filter((change) => change.at < when);
    for (const param of [this.filter.frequency, this.#dry.gain, this.#wet.gain])
      holdAt(param, when);
  }

  /**
   * Drops the changes scheduled at or after `when` so they can be handed out again, and takes the
   * pedal's tracked state back to what it was at `when`: engaged or not, as the last change before
   * it left it (the scheduler's `restore` at the cut then sets it exactly). A fade or glide of the
   * last kept change still moving at `when` runs on as written. Nothing is called when no change
   * is scheduled that late.
   */
  cancelFrom(when: number): void {
    if (!this.#changes.some((change) => change.at >= when)) return;
    this.#changes = this.#changes.filter((change) => change.at < when);
    const last = this.#changes.at(-1);
    this.#engaged = last !== undefined && last.state !== 'off';
    for (const param of [this.filter.frequency, this.#dry.gain, this.#wet.gain])
      holdAt(param, when);
    if (!last) return;
    const on = last.state !== 'off';
    if (last.restore) {
      const tc = restoreSeconds / 3;
      if (on && last.state !== 'off')
        this.filter.frequency.setTargetAtTime(CENTRE[last.state], when, tc);
      this.#dry.gain.setTargetAtTime(on ? 0 : 1, when, tc);
      this.#wet.gain.setTargetAtTime(on ? 1 : 0, when, tc);
    } else if (on && last.wasEngaged && last.state !== 'off') {
      this.filter.frequency.setTargetAtTime(CENTRE[last.state], when, glide);
    } else if (on !== last.wasEngaged && last.at + FADE_SECONDS > when) {
      this.#dry.gain.linearRampToValueAtTime(on ? 0 : 1, last.at + FADE_SECONDS);
      this.#wet.gain.linearRampToValueAtTime(on ? 1 : 0, last.at + FADE_SECONDS);
    }
  }

  dispose(): void {
    for (const node of [this.input, this.output, this.#dry, this.#wet, this.#makeup, this.filter]) {
      node.disconnect();
    }
  }
}
