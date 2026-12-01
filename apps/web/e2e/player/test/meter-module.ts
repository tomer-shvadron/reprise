// Kept apart from the page hooks, which are serialized into the page and close over nothing.
/** The meter's worklet module, served at `/__e2e-meter.js` by the e2e preview server. */
export const METER_MODULE = `
class E2eMeter extends AudioWorkletProcessor {
  process(inputs) {
    const block = inputs[0]?.[0];
    if (block) {
      let sum = 0;
      for (const sample of block) sum += sample * sample;
      const rms = Math.sqrt(sum / block.length);
      if (rms > 1e-4) this.port.postMessage([currentTime, rms]);
    }
    return true;
  }
}
registerProcessor('e2e-meter', E2eMeter);
`;
