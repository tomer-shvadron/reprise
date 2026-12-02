# Phase 6: After v1

What could come next once v1 is out. This is a list of candidates, not a plan: it makes no promise about order or timing, and nothing here has an owner pick yet. A candidate becomes a work package, and then an issue, only when the owner picks it. Sizes appear only where the issue already carries one.

Sources: the items [scope-v1.md](../specs/scope-v1.md) lists as deferred, the open backlog issues on GitHub on 2026-12-02, and the limits v1 ships with.

## Deferred in the v1 scope

From the Deferred columns of [scope-v1.md](../specs/scope-v1.md). None has an issue yet.

**Player and trainer**

- Audio export to wav or mp3.
- Per-track effects editing beyond choosing a preset.
- A virtual piano keyboard view for keyboard tracks.
- Practice goals and streaks.
- Recording yourself alongside playback.

**Editor**

- A custom bend curve editor with draggable points (v1 has the quarter, half and full presets).
- A chord diagram editor (v1 draws the diagrams a file has and has a chord library).
- Editing voices three and four (v1 stores four and edits two).
- Automation lanes for volume, pan and tempo curves.
- Manual overrides of stem direction and beaming.
- Page layout customization: margins, fonts, spacing.
- Engraving extras such as ossia staves and cue notes.

**Formats**

- Export to gp5 (v1 writes gp).
- MusicXML read and write.

**Platform and app**

- Code signing and notarization, so the first launch shows no warning ([release.md](../reference/release.md), [ADR-0003](../decisions/0003-desktop-only-electron.md)).
- Auto-update.
- A Linux build.
- Localization.

## Open backlog issues

Open on GitHub on 2026-12-02, other than the release's own issues.

**Sounds** (the curated pack work, see [sound-packs.md](../reference/sound-packs.md))

- [#441](https://github.com/tomer-shvadron/reprise/issues/441) A Reprise-owned mirror for curated sound packs; an ADR amending ADR-0028. Size S.
- [#444](https://github.com/tomer-shvadron/reprise/issues/444) Build and publish the sound-pack mirror in CI. Size M.
- [#442](https://github.com/tomer-shvadron/reprise/issues/442) Raise the HQ decoded-audio budget to 512 MB. Size S.
- [#443](https://github.com/tomer-shvadron/reprise/issues/443) Controller-conditioned regions in the SFZ loader. Size M.
- [#445](https://github.com/tomer-shvadron/reprise/issues/445) AVL Red Zeppelin drums in the curated packs, then a key remap. Size S.
- [#446](https://github.com/tomer-shvadron/reprise/issues/446) FreePats steel and nylon acoustics; steel becomes the acoustic default. Size S.
- [#447](https://github.com/tomer-shvadron/reprise/issues/447) Karoryfer Pastabass, bigcat cello and Black and Green (black). Size M.
- [#448](https://github.com/tomer-shvadron/reprise/issues/448) Piano, light bass and banjo packs, plus banjo and mandolin sound families. Size M.

**Audio engine**

- [#548](https://github.com/tomer-shvadron/reprise/issues/548) Render voices in an AudioWorklet, so scheduling does not depend on the main thread.

**Layout**

- [#546](https://github.com/tomer-shvadron/reprise/issues/546) A whole-score relayout blocks the main thread at a view change or an edit on long scores.

**Budgets**

- [#568](https://github.com/tomer-shvadron/reprise/issues/568) Re-derive the CI factor, whose 15% margin is gone.

## Limits v1 ships with

The notable ones, known, documented and left on purpose; each is a candidate for a fix. The audio README documents more, in its "Known limits" and "Known gaps" sections and the contracts it describes.

- **Two re-plan corners at a loop end.** A loop change made inside the grace lead before the loop end, and a loop change within 100 ms of another change, behave as they did before the re-plan (#547): the beat with a grace note right after the loop can be lost or sound over the wrap. Rare, and described in [packages/audio/README.md](../../packages/audio/README.md) under "A re-plan" ("Limits of the loop cut").
- **A send ramp takes its final value at once.** A beat's reverb or chorus ramp that is running when a mixer edit lands jumps to its end value, as a seek does; a chorus stage brought back within its own 20 ms fade loses its restore. See [packages/audio/README.md](../../packages/audio/README.md), "Channel reverb and chorus (GM tier)".
- **The trainer chip and the tempo field disagree at a step.** At a speed-trainer step the chip shows the tempo you hear, while the transport bar's tempo field shows the new setting up to half a second early. Left for v1 by pick 45 in [#541](https://github.com/tomer-shvadron/reprise/issues/541); fixing it is a medium change with a contract change.
- **The chorus stage is about 3 dB louder.** A track whose beats raise chorus mid-song plays through the chorus stage from bar 1, and that path is about 3 dB louder than the direct one, as the channel chorus of [#235](https://github.com/tomer-shvadron/reprise/issues/235) already is. [#516](https://github.com/tomer-shvadron/reprise/issues/516) is closed and decided not to compensate it, because the same stage serves presets whose level a test pins; the measured figure is in the "Level step" paragraph under "Channel reverb and chorus (GM tier)" in [packages/audio/README.md](../../packages/audio/README.md), and the owner's listening check is in [#519](https://github.com/tomer-shvadron/reprise/issues/519).
