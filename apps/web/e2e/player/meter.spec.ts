import { test } from './test/app';

// #556: `expectHeardSince` reads the worklet meter, which has to mix down as the analyser behind
// `level()` does, so a sound panned to one side is heard as it is by `expectSound`.
for (const [side, pan] of [
  ['right', 1],
  ['left', -1],
] as const) {
  test(`the level meter hears a one-shot panned hard ${side}`, async ({ app, page }) => {
    await app.gesture();
    await app.expectSilence();
    await app.markHearing();
    await page.evaluate((panned) => {
      const context = window.__e2e.contexts[0];
      if (!context) throw new Error('no AudioContext');
      const oscillator = context.createOscillator();
      const panner = context.createStereoPanner();
      panner.pan.value = panned;
      oscillator.connect(panner);
      panner.connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.1);
    }, pan);
    await app.expectHeardSince();
  });
}
