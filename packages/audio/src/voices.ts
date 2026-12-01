/** Scheduled source nodes a sink can still cut, forgotten once they end. */
export class VoiceSet {
  private readonly voices = new Set<{
    source: AudioScheduledSourceNode;
    gain: GainNode;
    at: number;
  }>();

  /** `at` is when the voice starts (or is due, for an event sent ahead of its start): `cancelFrom` goes by it. */
  add(source: AudioScheduledSourceNode, gain: GainNode, at: number): void {
    const voice = { source, gain, at };
    this.voices.add(voice);
    source.addEventListener('ended', () => {
      this.voices.delete(voice);
      gain.disconnect();
    });
  }

  /** Fades every voice out from `when` and stops it; one that starts later never sounds. */
  cut(when: number, fade = 0.005): void {
    for (const { source, gain } of this.voices) {
      gain.gain.cancelAndHoldAtTime(when);
      gain.gain.linearRampToValueAtTime(0, when + fade);
      // A stop before a node's start time makes it produce nothing and end at once.
      source.stop(when + fade);
    }
  }

  /**
   * Stops the voices that start at or after `when`, so they never sound, and forgets them at
   * once. One already sounding at `when` is not touched.
   */
  cancelFrom(when: number): void {
    for (const voice of [...this.voices]) {
      if (voice.at < when) continue;
      this.voices.delete(voice);
      voice.source.stop(0);
      voice.gain.disconnect();
    }
  }

  get size(): number {
    return this.voices.size;
  }
}
