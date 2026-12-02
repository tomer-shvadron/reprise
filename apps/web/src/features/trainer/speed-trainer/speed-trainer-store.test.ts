import { write } from '@reprise/formats';
import type { Score } from '@reprise/model';
import { act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { mirrorAudio } from '@/test/mirror-audio';
import { fourBars, positionEventAt } from '@/test/position';
import { createTestServices } from '@/test/services';

import { createSpeedTrainer, referenceBpmFor } from './speed-trainer-store';
import { speedTrainerFor } from './speed-trainer-for';

async function setup(song: Score = fourBars()) {
  const services = createTestServices();
  mirrorAudio(services);
  const { bytes } = await write(song, 'reprise');
  await act(async () => {
    await services.document.getState().openBytes('song.reprise', bytes);
  });
  const opened = services.document.getState().score;
  if (!opened) throw new Error('no score');
  const [first, , third] = opened.masterBars;
  if (!first || !third) throw new Error('bars');
  services.fakeAudio.setLoop({ startBar: first.id, endBar: first.id });
  services.fakeAudio.setLoop.mockClear();
  const trainer = createSpeedTrainer(services);
  let pass = 0;
  const loop = () => {
    pass += 1;
    services.playback.setState({ lastLoop: { pass, when: pass } });
  };
  const tempo = () => services.playback.getState().settings.tempo;
  return { services, trainer, loop, tempo, opened, first, third };
}

const ramp = { unit: 'percent', start: 100, step: 10, target: 120, repsPerStep: 2 } as const;

describe('the speed trainer store', () => {
  it('starts from the top at the start tempo and notes the loop', async () => {
    const { services, trainer } = await setup();
    trainer.getState().setConfig(ramp);
    services.practice
      .getState()
      .start({ songId: undefined, documentId: services.document.getState().id ?? '', now: 0 });

    trainer.getState().start();

    const { fakeAudio } = services;
    expect(trainer.getState().status).toBe('running');
    expect(fakeAudio.setTempo).toHaveBeenCalledWith('percent', 100);
    const order = [
      fakeAudio.stop.mock.invocationCallOrder[0],
      fakeAudio.setTempo.mock.invocationCallOrder.at(-1),
      fakeAudio.play.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => (a ?? 0) - (b ?? 0)));
    expect(services.practice.getState().session?.loops).toHaveLength(1);
    expect(services.ui.getState().rightPanelView).toBe('speedTrainer');
  });

  it('leaves fixed tempo at Start and says so', async () => {
    const { services, trainer, tempo } = await setup();
    trainer.getState().setConfig(ramp);
    services.audio.setTempo('bpm', 90);
    services.transport.getState().setFixedReturn(80);
    trainer.getState().start();
    expect(tempo()).toEqual({ mode: 'percent', value: 100 });
    expect(services.transport.getState().announcement?.text).toBe(
      'Fixed tempo off. Speed trainer: 100 percent',
    );
    expect(services.transport.getState().fixedReturn).toBeUndefined();
  });

  it('does not hold on the notifications of its own Start', async () => {
    const { services, trainer } = await setup();
    // The real service notifies on stop and play; the tempo it still shows is the user's old one.
    services.fakeAudio.setTempo('percent', 90);
    services.fakeAudio.stop.mockImplementation(() => {
      services.playback.setState({ transport: 'stopped' });
    });
    trainer.getState().start();
    expect(trainer.getState().status).toBe('running');
  });

  it('needs a score and a loop', async () => {
    const { services, trainer } = await setup();
    services.fakeAudio.setLoop(undefined);
    trainer.getState().start();
    expect(trainer.getState().status).toBe('idle');
    expect(services.fakeAudio.play).not.toHaveBeenCalled();
    expect(services.transport.getState().announcement?.text).toBe('Loop some bars first');
  });

  it('applies the next step synchronously inside the loop notification', async () => {
    const { services, trainer, loop, tempo } = await setup();
    trainer.getState().setConfig(ramp);
    trainer.getState().start();
    let seen: unknown;
    // The nested notification reaches this after the trainer's: it must already have stepped.
    services.playback.subscribe((state, previous) => {
      if (state.lastLoop !== previous.lastLoop) seen = tempo();
    });
    loop();
    expect(tempo()).toEqual({ mode: 'percent', value: 100 });
    loop();
    // No await between the event and the assertion: the engine has scheduled the next pass by then.
    expect(tempo()).toEqual({ mode: 'percent', value: 110 });
    expect(seen).toEqual({ mode: 'percent', value: 110 });
    expect(trainer.getState()).toMatchObject({ stepIndex: 1, reps: 0 });
  });

  it('does not hold on a step when an earlier listener changes the store on a loop event', async () => {
    const { services, trainer, loop, tempo } = await setup();
    // Subscribed before Start, so it runs first and nests a change inside the loop notification.
    services.playback.subscribe((state, previous) => {
      if (state.lastLoop !== previous.lastLoop) {
        services.playback.setState({ output: { status: 'ready', error: undefined } });
      }
    });
    trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
    trainer.getState().start();
    loop();
    loop();
    loop();
    expect(trainer.getState().status).toBe('done');
    expect(tempo().value).toBe(120);
  });

  it('shows no stale run after a finished run’s loop changes', async () => {
    const { services, trainer, loop, third } = await setup();
    trainer.getState().setConfig({ ...ramp, start: 110, repsPerStep: 1 });
    trainer.getState().start();
    loop();
    loop();
    expect(trainer.getState().status).toBe('done');
    services.fakeAudio.setLoop({ startBar: third.id, endBar: third.id });
    expect(trainer.getState().status).toBe('idle');
  });

  it('resets without a false hold when another document opens', async () => {
    const { services, trainer } = await setup();
    trainer.getState().start();
    services.transport.getState().announce('');
    const { bytes } = await write(fourBars(), 'reprise');
    await act(async () => {
      await services.document.getState().openBytes('other.reprise', bytes);
    });
    expect(trainer.getState().status).toBe('idle');
    expect(services.transport.getState().announcement?.text).toBe('Speed trainer reset');
  });

  it('records each completed step in a started session, and only then', async () => {
    const { services, trainer, loop } = await setup();
    trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
    trainer.getState().start();
    loop();
    expect(services.practice.getState().session).toBeUndefined();

    trainer.getState().reset();
    services.practice
      .getState()
      .start({ songId: undefined, documentId: services.document.getState().id ?? '', now: 0 });
    trainer.getState().start();
    loop();
    loop();
    expect(services.practice.getState().session?.loops[0]?.bestPercent).toBe(110);
  });

  it('ignores events while held, and sets the step tempo again on resume', async () => {
    const { services, trainer, loop, tempo } = await setup();
    trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
    trainer.getState().start();
    trainer.getState().hold();
    loop();
    expect(trainer.getState().stepIndex).toBe(0);
    services.fakeAudio.setTempo('percent', 60);
    expect(trainer.getState().status).toBe('held');
    trainer.getState().resume();
    expect(trainer.getState().status).toBe('running');
    expect(tempo()).toEqual({ mode: 'percent', value: 100 });
    loop();
    expect(tempo()).toEqual({ mode: 'percent', value: 110 });
  });

  it('repeats or steps back after a missed pass, by policy', async () => {
    const repeat = await setup();
    repeat.trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
    repeat.trainer.getState().start();
    repeat.loop();
    repeat.trainer.getState().markMissed();
    repeat.loop();
    expect(repeat.tempo().value).toBe(110);
    expect(repeat.trainer.getState().reps).toBe(0);

    const down = await setup();
    down.trainer.getState().setConfig({ ...ramp, repsPerStep: 1, onMiss: 'stepDown' });
    down.trainer.getState().start();
    down.loop();
    down.trainer.getState().markMissed();
    down.loop();
    expect(down.tempo().value).toBe(100);
    expect(down.trainer.getState().stepIndex).toBe(0);
  });

  describe('a "Missed pass" press while the wrap is not yet heard', () => {
    // The loop event fires up to the lookahead (0.5 s) before the wrap, on the audio clock; the
    // position events come from the same clock and drop to the loop's start when it is heard.
    const heard = (
      services: Awaited<ReturnType<typeof setup>>['services'],
      opened: Score,
      tick: number,
    ) => {
      services.playback.setState({ position: positionEventAt(opened, tick) });
    };

    it('marks the pass that is ending, and the tempo does not step up', async () => {
      const { services, trainer, loop, tempo, opened } = await setup();
      trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
      trainer.getState().start();
      heard(services, opened, 3000);
      loop();
      expect(tempo().value).toBe(110);
      heard(services, opened, 3500); // still in the ending pass, 0.3 s before the wrap
      trainer.getState().markMissed();
      expect(tempo().value).toBe(100);
      expect(trainer.getState().stepIndex).toBe(0);
      expect(trainer.getState().missed).toBe(false);
      heard(services, opened, 0); // the wrap is heard: the next pass is a new one
      loop();
      expect(tempo().value).toBe(110);
    });

    it('marks the new pass when it comes after the wrap is heard', async () => {
      const { services, trainer, loop, tempo, opened } = await setup();
      trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
      trainer.getState().start();
      heard(services, opened, 3000);
      loop();
      heard(services, opened, 0);
      trainer.getState().markMissed();
      expect(trainer.getState().missed).toBe(true);
      expect(tempo().value).toBe(110);
      loop();
      expect(tempo().value).toBe(110);
      expect(trainer.getState().reps).toBe(0);
    });

    it('records the step and ends the run only when the wrap is heard', async () => {
      const { services, trainer, loop, opened } = await setup();
      trainer
        .getState()
        .setConfig({ unit: 'percent', start: 100, step: 10, target: 100, repsPerStep: 1 });
      trainer.getState().start();
      heard(services, opened, 3000);
      loop();
      expect(trainer.getState().status).toBe('running');
      heard(services, opened, 0);
      expect(trainer.getState().status).toBe('done');
    });

    it('finishes the run once when two loop events come with no wrap heard between them', async () => {
      const { services, trainer, loop, opened } = await setup();
      const record = vi.spyOn(services.practice.getState(), 'recordStep');
      trainer
        .getState()
        .setConfig({ unit: 'percent', start: 100, step: 10, target: 100, repsPerStep: 1 });
      trainer.getState().start();
      heard(services, opened, 3000);
      loop();
      loop();
      expect(trainer.getState().status).toBe('done');
      heard(services, opened, 0);
      expect(record).toHaveBeenCalledTimes(1);
    });

    it('judges every pass once and in order when no position events arrive (a hidden window)', async () => {
      const { services, trainer, loop, tempo, opened } = await setup();
      const record = vi.spyOn(services.practice.getState(), 'recordStep');
      trainer
        .getState()
        .setConfig({ unit: 'percent', start: 100, step: 10, target: 130, repsPerStep: 1 });
      trainer.getState().start();
      heard(services, opened, 3000);
      loop();
      loop();
      loop();
      // The last verdict waits for its wrap; the earlier ones were settled by the next event.
      expect(trainer.getState().stepIndex).toBe(2);
      expect(tempo().value).toBe(130);
      expect(record.mock.calls.map(([, percent]) => percent)).toEqual([100, 110]);
      heard(services, opened, 0);
      expect(record.mock.calls.map(([, percent]) => percent)).toEqual([100, 110, 120]);
      expect(trainer.getState().stepIndex).toBe(3);
    });

    it('judges a pass paused between the event and the wrap once, by the resumed run', async () => {
      const { services, trainer, loop, tempo, opened } = await setup();
      trainer.getState().setConfig({ ...ramp, repsPerStep: 2 });
      trainer.getState().start();
      heard(services, opened, 3000);
      loop();
      expect(trainer.getState().reps).toBe(0);
      heard(services, opened, 3500);
      services.playback.setState({ transport: 'paused' });
      expect(trainer.getState().reps).toBe(0);
      services.playback.setState({ transport: 'playing' });
      loop(); // the resumed run crosses the loop end again
      heard(services, opened, 0);
      expect(trainer.getState().reps).toBe(1);
      expect(tempo().value).toBe(100);
    });

    it('takes a step back when the pass is paused after the event', async () => {
      const { services, trainer, loop, tempo, opened } = await setup();
      trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
      trainer.getState().start();
      heard(services, opened, 3000);
      loop();
      expect(tempo().value).toBe(110);
      services.playback.setState({ transport: 'paused' });
      expect(tempo().value).toBe(100);
      expect(trainer.getState().stepIndex).toBe(0);
      expect(trainer.getState().status).toBe('running');
    });

    describe('the panel shows the run as heard, and a take-back cuts at the wrap (#547, part C)', () => {
      const announced = (services: Awaited<ReturnType<typeof setup>>['services']) => {
        const texts: string[] = [];
        services.transport.subscribe((state) => {
          if (state.announcement) texts.push(state.announcement.text);
        });
        return texts;
      };
      const fromWrap = { fromWrap: true };

      it('publishes a step, and announces it, only when the wrap is heard', async () => {
        const { services, trainer, loop, tempo, opened } = await setup();
        const texts = announced(services);
        trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
        trainer.getState().start();
        heard(services, opened, 3000);
        loop();
        expect(tempo().value).toBe(110);
        expect(trainer.getState()).toMatchObject({ stepIndex: 0, reps: 0 });
        expect(texts).not.toContain('Speed trainer: 110 percent');
        heard(services, opened, 0);
        expect(trainer.getState().stepIndex).toBe(1);
        expect(texts.at(-1)).toBe('Speed trainer: 110 percent');
      });

      it('counts a rep when the wrap is heard', async () => {
        const { services, trainer, loop, opened } = await setup();
        trainer.getState().setConfig({ ...ramp, repsPerStep: 2 });
        trainer.getState().start();
        heard(services, opened, 3000);
        loop();
        expect(trainer.getState().reps).toBe(0);
        heard(services, opened, 0);
        expect(trainer.getState().reps).toBe(1);
      });

      it('takes a repeat back from the wrap and never shows the step taken back', async () => {
        const { services, trainer, loop, opened } = await setup();
        const texts = announced(services);
        trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
        trainer.getState().start();
        heard(services, opened, 3000);
        loop();
        heard(services, opened, 3500);
        trainer.getState().markMissed();
        expect(services.fakeAudio.setTempo).toHaveBeenLastCalledWith('percent', 100, fromWrap);
        expect(trainer.getState().stepIndex).toBe(0);
        expect(texts.at(-1)).toBe('Pass marked missed');
        heard(services, opened, 0);
        expect(trainer.getState()).toMatchObject({ stepIndex: 0, reps: 0 });
        expect(texts).not.toContain('Speed trainer: 110 percent');
      });

      const stepOne = (t: Awaited<ReturnType<typeof setup>>, repsPerStep: number, reps: number) => {
        t.trainer.getState().setConfig({ ...ramp, repsPerStep, onMiss: 'stepDown' });
        t.trainer.getState().start();
        for (let rep = 0; rep < reps; rep++) {
          heard(t.services, t.opened, 3000);
          t.loop();
          heard(t.services, t.opened, 0);
        }
      };

      it('takes a step down back from the wrap, shown when it is heard', async () => {
        const t = await setup();
        const texts = announced(t.services);
        stepOne(t, 1, 1);
        expect(t.trainer.getState().stepIndex).toBe(1);
        heard(t.services, t.opened, 3000);
        t.loop();
        heard(t.services, t.opened, 3500);
        t.trainer.getState().markMissed();
        expect(t.services.fakeAudio.setTempo).toHaveBeenLastCalledWith('percent', 100, fromWrap);
        expect(t.trainer.getState().stepIndex).toBe(1);
        heard(t.services, t.opened, 0);
        expect(t.trainer.getState().stepIndex).toBe(0);
        expect(texts.at(-1)).toBe('Speed trainer: 100 percent');
      });

      it('takes a step down back from the wrap when the judged pass took no step', async () => {
        const t = await setup();
        stepOne(t, 2, 2);
        expect(t.trainer.getState().stepIndex).toBe(1);
        heard(t.services, t.opened, 3000);
        t.loop();
        heard(t.services, t.opened, 3500);
        t.trainer.getState().markMissed();
        expect(t.services.fakeAudio.setTempo).toHaveBeenLastCalledWith('percent', 100, fromWrap);
      });

      it('leaves the tempo alone when a repeat take-back already has the applied one', async () => {
        const { services, trainer, loop, opened } = await setup();
        trainer.getState().setConfig({ ...ramp, repsPerStep: 2 });
        trainer.getState().start();
        heard(services, opened, 3000);
        loop();
        services.fakeAudio.setTempo.mockClear();
        trainer.getState().markMissed();
        expect(services.fakeAudio.setTempo).not.toHaveBeenCalled();
      });

      it('ignores a second press in the same window', async () => {
        const { services, trainer, loop, opened } = await setup();
        trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
        trainer.getState().start();
        heard(services, opened, 3000);
        loop();
        services.fakeAudio.setTempo.mockClear();
        heard(services, opened, 3500);
        trainer.getState().markMissed();
        trainer.getState().markMissed();
        expect(services.fakeAudio.setTempo).toHaveBeenCalledTimes(1);
        heard(services, opened, 0);
        expect(trainer.getState().missed).toBe(false);
        heard(services, opened, 3000);
        loop();
        heard(services, opened, 0);
        expect(trainer.getState().stepIndex).toBe(1);
      });

      it('keeps a take-back’s press over a pause, so the resumed pass is judged once, as missed', async () => {
        const t = await setup();
        const record = vi.spyOn(t.services.practice.getState(), 'recordStep');
        stepOne(t, 1, 1);
        heard(t.services, t.opened, 3000);
        t.loop();
        heard(t.services, t.opened, 3500);
        t.trainer.getState().markMissed();
        t.services.playback.setState({ transport: 'paused' });
        expect(t.tempo().value).toBe(110);
        expect(t.trainer.getState()).toMatchObject({ stepIndex: 1, missed: true });
        t.services.playback.setState({ transport: 'playing' });
        t.services.fakeAudio.setTempo.mockClear();
        t.loop();
        expect(t.tempo().value).toBe(100);
        heard(t.services, t.opened, 0);
        expect(t.trainer.getState()).toMatchObject({ stepIndex: 0, reps: 0, missed: false });
        expect(record).toHaveBeenCalledTimes(1);
      });

      it('does not announce a step while held', async () => {
        const { services, trainer, loop, opened } = await setup();
        const texts = announced(services);
        trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
        trainer.getState().start();
        heard(services, opened, 3000);
        loop();
        services.fakeAudio.setTempo('percent', 90);
        expect(trainer.getState().status).toBe('held');
        heard(services, opened, 0);
        expect(trainer.getState().stepIndex).toBe(1);
        expect(texts).not.toContain('Speed trainer: 110 percent');
      });

      it('leaves the user’s tempo alone when a pause drops a verdict while held', async () => {
        const { services, trainer, loop, tempo, opened } = await setup();
        trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
        trainer.getState().start();
        heard(services, opened, 3000);
        loop();
        services.fakeAudio.setTempo('percent', 90);
        services.playback.setState({ transport: 'paused' });
        expect(tempo().value).toBe(90);
        expect(trainer.getState().status).toBe('held');
      });

      it('resumes a held run at the step the engine plays', async () => {
        const { services, trainer, loop, tempo, opened } = await setup();
        trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
        trainer.getState().start();
        heard(services, opened, 3000);
        loop();
        services.fakeAudio.setTempo('percent', 90);
        expect(trainer.getState().status).toBe('held');
        trainer.getState().resume();
        expect(tempo().value).toBe(110);
      });

      it('settles the take-back first when a loop event comes inside its tempo call', async () => {
        const { services, trainer, loop, opened } = await setup();
        const record = vi.spyOn(services.practice.getState(), 'recordStep');
        trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
        trainer.getState().start();
        heard(services, opened, 3000);
        loop();
        services.fakeAudio.setTempo.mockImplementation((mode, value, options) => {
          services.playback.setState({
            settings: { ...services.playback.getState().settings, tempo: { mode, value } },
          });
          if (options?.fromWrap) loop();
        });
        heard(services, opened, 3500);
        trainer.getState().markMissed();
        // The take-back's verdict is published; the new pass's waits for its wrap.
        expect(trainer.getState()).toMatchObject({ stepIndex: 0, reps: 0 });
        heard(services, opened, 0);
        expect(trainer.getState().stepIndex).toBe(1);
        expect(record.mock.calls.map(([, percent]) => percent)).toEqual([100]);
      });
    });
  });

  it('holds when the user changes the tempo, not for its own steps', async () => {
    const { services, trainer, loop } = await setup();
    trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
    trainer.getState().start();
    loop();
    expect(trainer.getState().status).toBe('running');
    services.fakeAudio.setTempo('percent', 90);
    expect(trainer.getState().status).toBe('held');
  });

  it('resets when the loop changes or is cleared, and when another document opens', async () => {
    const cleared = await setup();
    cleared.trainer.getState().start();
    cleared.services.fakeAudio.setLoop(undefined);
    expect(cleared.trainer.getState().status).toBe('idle');

    const moved = await setup();
    moved.trainer.getState().start();
    moved.services.fakeAudio.setLoop({ startBar: moved.third.id, endBar: moved.third.id });
    expect(moved.trainer.getState().status).toBe('idle');

    const other = await setup();
    other.trainer.getState().start();
    const { bytes } = await write(fourBars(), 'reprise');
    await act(async () => {
      await other.services.document.getState().openBytes('other.reprise', bytes);
    });
    expect(other.trainer.getState().status).toBe('idle');
  });

  it('is done at the target and then leaves the tempo alone', async () => {
    const { services, trainer, loop, tempo } = await setup();
    trainer.getState().setConfig({ ...ramp, start: 110, repsPerStep: 1 });
    trainer.getState().start();
    loop();
    loop();
    expect(trainer.getState().status).toBe('done');
    expect(tempo().value).toBe(120);
    services.fakeAudio.setTempo.mockClear();
    loop();
    loop();
    expect(services.fakeAudio.setTempo).not.toHaveBeenCalled();
  });

  it('sets the start tempo again on reset', async () => {
    const { trainer, loop, tempo } = await setup();
    trainer.getState().setConfig({ ...ramp, repsPerStep: 1 });
    trainer.getState().start();
    loop();
    expect(tempo().value).toBe(110);
    trainer.getState().reset();
    expect(trainer.getState().status).toBe('idle');
    expect(tempo().value).toBe(100);
  });

  it('counts a loop event seen twice once', async () => {
    const { services, trainer } = await setup();
    trainer.getState().setConfig({ ...ramp, repsPerStep: 3 });
    trainer.getState().start();
    const event = { pass: 1, when: 1 };
    services.playback.setState({ lastLoop: event });
    services.playback.setState({ lastLoop: event, output: { status: 'ready', error: undefined } });
    expect(trainer.getState().reps).toBe(1);
  });

  it('reads a BPM ramp against the tempo at the loop start and records the percent', async () => {
    const { services, trainer, third, loop, tempo } = await setup();
    services.fakeAudio.setLoop({ startBar: third.id, endBar: third.id });
    expect(referenceBpmFor(services, { startBar: third.id, endBar: third.id })).toBe(160);
    trainer.getState().setConfig({ unit: 'bpm', start: 80, step: 40, target: 160, repsPerStep: 1 });
    trainer.getState().start();
    expect(tempo().value).toBe(50);
    loop();
    expect(tempo().value).toBe(75);
  });

  it('is one instance per services, so a run outlives the panel', async () => {
    const { services } = await setup();
    expect(speedTrainerFor(services)).toBe(speedTrainerFor(services));
  });
});
