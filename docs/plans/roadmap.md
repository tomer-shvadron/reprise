# Roadmap

The build order for Reprise v1, with every piece of work marked as sequential or parallel. Each phase has its own plan file with the work packages in detail; every work package becomes one GitHub issue.

## Legend

| Marker        | Meaning                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `[S]`         | **Sequential.** Done by the lead, blocks everything after it. Nothing else runs while this is open unless marked otherwise. |
| `[P:score]`   | **Parallel, score lane.** Owns `packages/layout` and `apps/web/src/features/score` (later `features/editor`).               |
| `[P:audio]`   | **Parallel, audio lane.** Owns `packages/audio` (later `apps/web/src/features/sounds`).                                      |
| `[P:formats]` | **Parallel, formats lane.** Owns `packages/formats` (later `apps/web/src/features/library`).                                 |
| `[P:app]`     | **Parallel, app lane.** Owns `apps/web/src/features/trainer`. Exists only from phase 3.                                      |
| `[I]`         | **Integration.** Done by the lead, wires lane output into `apps/web`. Starts when the lane work it names is merged.          |

Sizes are by scope, never time: **S** a focused change in one file or module; **M** a module with tests; **L** a subsystem with several modules and a test suite; **XL** should have been split, and is only used when splitting would create artificial seams.

## Phases

```
Phase 0  Foundation                    [S]
Phase 1  Model core                    [S]
Phase 2  Three lanes -> Player         [P:score] [P:audio] [P:formats]  then  [I] player checkpoint
Phase 3  Four lanes -> Full feature    [P:formats] [P:app] [P:score] [P:audio]  then  [I] per checkpoint
Phase 5  Owner picks                   [P:app] [P:score] [P:audio] [P:formats]  (before the release)
Phase 4  Release                       [S]  (after phase 5: WP-100, WP-103, WP-104, then the v1.0.0 tag)
Phase 6  After v1                      candidates only, no order
```

| Phase | Plan file                          | Mode     | Exit condition                                                                                                           |
| ----- | ---------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------ |
| 0     | `phase-0-foundation.md`            | serial   | Workspace, CI, web and desktop shells, governance and fixtures exist. A deliberate boundary violation fails lint.         |
| 1     | `phase-1-model-core.md`            | serial   | The contracts in `../specs/architecture.md` are implemented in `@reprise/model` with tests. Contracts are frozen.        |
| 2     | `phase-2-lanes-to-player.md`       | parallel | **Player checkpoint**: open a downloaded gp5, read it, play it with correct repeats, loop, slow down, mix, print.         |
| 3     | `phase-3-lanes-to-full-feature.md` | parallel | **Library, trainer, editor and HQ sound checkpoints**, each integrated as its lane finishes.                              |
| 5     | `phase-5-owner-picks.md`           | parallel | The owner's 2026-11-20 layout and gap-analysis picks (#312, #333 to #355, #278), in three waves. Lands before the release. |
| 4     | `phase-4-release.md`               | serial   | v1 tagged, macOS and Windows installers on a GitHub Release, light theme audited, shortcut map complete.                  |
| 6     | `phase-6-after-v1.md`              | candidates | Not started. A list of candidates after v1, with no order and no owner picks yet.                                      |

## Dependency graph

Work-package level. Arrows mean "must be merged before". Lanes are columns; the lead's serial and integration work are the top and bottom rows.

```mermaid
flowchart TB
  subgraph P0["Phase 0 · Foundation [S]"]
    WP001[WP-001 workspace] --> WP002[WP-002 CI]
    WP001 --> WP003[WP-003 web shell]
    WP003 --> WP004[WP-004 desktop shell + platform]
    WP001 --> WP005[WP-005 governance]
    WP001 --> WP006[WP-006 fixtures]
  end

  subgraph P1["Phase 1 · Model core [S]"]
    WP010[WP-010 score types] --> WP011[WP-011 timing + playback order]
    WP010 --> WP012[WP-012 commands + history]
    WP010 --> WP013[WP-013 native format]
    WP010 --> WP014[WP-014 pitch + tuning]
    WP011 --> WP015[WP-015 model docs + builders]
    WP012 --> WP015
    WP013 --> WP015
    WP014 --> WP015
  end

  P0 --> P1

  subgraph P2S["Phase 2 · score lane [P:score]"]
    WP020[WP-020 layout core] --> WP021[WP-021 tab staff]
    WP021 --> WP022[WP-022 effect glyphs]
    WP020 --> WP023[WP-023 standard + drum staff]
    WP021 --> WP024[WP-024 SVG painter]
    WP024 --> WP025[WP-025 printing]
    WP021 --> WP026[WP-026 layout tests + visual regression]
    WP023 --> WP026
    WP024 --> WP027[WP-027 layout perf + incremental]
  end

  subgraph P2A["Phase 2 · audio lane [P:audio]"]
    WP030[WP-030 scheduler + transport] --> WP033[WP-033 articulations]
    WP031[WP-031 sampler core] --> WP033
    WP031 --> WP032[WP-032 SF2 loader + GM bundle]
    WP031 --> WP034[WP-034 memory manager]
    WP030 --> WP035[WP-035 audio tests]
    WP033 --> WP035
    WP034 --> WP035
  end

  subgraph P2F["Phase 2 · formats lane [P:formats]"]
    WP040[WP-040 gp3/4/5 reader] --> WP041[WP-041 alphaTab oracle]
    WP042[WP-042 gp reader] --> WP043[WP-043 gpx container]
    WP042 --> WP044[WP-044 gp writer]
    WP040 --> WP045[WP-045 detection + import service]
    WP043 --> WP045
  end

  P1 --> P2S
  P1 --> P2A
  P1 --> P2F

  subgraph P2I["Phase 2 · integration [I] → player checkpoint"]
    WP050[WP-050 document store + wiring] --> WP051[WP-051 transport bar]
    WP050 --> WP052[WP-052 track sidebar + mixer]
    WP051 --> WP053[WP-053 cursor + seek]
    WP053 --> WP054[WP-054 real-file correctness pass]
    WP053 --> WP055[WP-055 e2e player flows]
    WP054 --> WP056[WP-056 phase 3 fan-out prep]
  end

  WP024 --> WP050
  WP032 --> WP050
  WP045 --> WP050
  WP027 --> WP054
  WP035 --> WP054
  WP041 --> WP054

  subgraph P3F["Phase 3 · formats lane → library"]
    WP060[WP-060 library + import] --> WP061[WP-061 save, export, autosave]
  end
  subgraph P3T["Phase 3 · app lane → trainer"]
    WP070[WP-070 speed trainer]
    WP071[WP-071 tuner]
    WP072[WP-072 standalone metronome]
    WP074[WP-074 live fretboard]
    WP060 --> WP073[WP-073 practice log]
    WP070 --> WP073
  end
  subgraph P3E["Phase 3 · score lane → editor"]
    WP080[WP-080 hit-testing + selection] --> WP081[WP-081 note entry]
    WP081 --> WP082[WP-082 effects palette]
    WP080 --> WP083[WP-083 bar + track management]
    WP081 --> WP084[WP-084 clipboard + undo UI]
    WP081 --> WP085[WP-085 chords, lyrics, transpose]
    WP084 --> WP086[WP-086 editor e2e]
  end
  subgraph P3H["Phase 3 · audio lane → HQ sound"]
    WP090[WP-090 SFZ loader] --> WP091[WP-091 sound pack manager]
    WP092[WP-092 effects chains] --> WP093[WP-093 HQ articulation layers]
    WP090 --> WP093
    WP091 --> WP094[WP-094 memory UI + tuning]
  end

  WP056 --> P3F
  WP056 --> P3T
  WP056 --> P3E
  WP056 --> P3H

  subgraph P5["Phase 5 · Owner picks [P]"]
    WP101[WP-101 command palette + shortcut map, wave 1]
    P5W[the rest of phase-5-owner-picks.md, waves 1 to 3]
  end

  subgraph P4["Phase 4 · Release [S]"]
    WP100[WP-100 light theme audit] --> WP104[WP-104 v1 release]
    WP101 --> WP104
    WP102[WP-102 windows build + release workflow] --> WP104
    WP103[WP-103 budgets final] --> WP104
  end

  P3F --> P4
  P3T --> P4
  P3E --> P4
  P3H --> P4
  P3F --> P5
  P3T --> P5
  P3E --> P5
  P3H --> P5
  P5 --> WP100
  WP100 --> WP103
```

Per the owner on 2026-11-20, the phase 5 work packages ([plan](phase-5-owner-picks.md)) land before WP-100. The release, which the graph cannot show, follows WP-100. The owner first planned a release candidate for WP-103 to measure and dropped its tag on 2026-12-02: WP-103 measures `main` at the commit the hand run of `release.yml` packaged, and WP-104 comes last.

## Checkpoints and their definition of done

- **Player checkpoint** (end of phase 2). Tomer can drag a gp3, gp4, gp5, gp or gpx file onto the app, read it as tab with rhythm stems, hear it through the GM tier with repeats, alternate endings and jumps played correctly, slow it to 50% BPM-accurate, loop four bars, mute the guitar track to play along, and print it. Performance budgets hold on the benchmark score.
  **Reached on 2026-11-15 at `b17d2bb`** (WP-056, #52), except that the print check of the definition above was deferred by the owner to the end of phase 3 (#52) and again at the end of phase 3 (2026-11-17), and `e2e` stays a non-required check by the owner's decision. Budgets measured: `pnpm bench` on the reference machine (Apple M4 Pro, Node 24, local, a load of 4.5 from other work, time budgets ×1) and the two renderer rows from the `e2e` job of the CI run on that commit ([run 43752851238](https://github.com/tomer-shvadron/reprise/actions/runs/43752851238), threshold = budget ×3.4 for time).

  | Metric                                     | Budget | Measured                           | Verdict |
  | ------------------------------------------ | ------ | ---------------------------------- | ------- |
  | Full layout, cold                          | 250 ms | 148 ms p50 (bench)                 | pass    |
  | Re-layout after a single-note edit         | 16 ms  | 4.1 ms p50 (bench)                 | pass    |
  | Re-layout after a rhythm edit, continuous  | 16 ms  | 2.4 ms p50 (bench)                 | pass    |
  | Mounted SVG elements at any zoom           | 20 000 | asserted by the unit suite         | pass    |
  | Decoded audio resident, GM tier, any song  | 80 MB  | asserted by the unit suite         | pass    |
  | Renderer heap after opening the long score | 400 MB | 82.9 MB (CI e2e)                   | pass    |
  | Time from file drop to first paint         | 500 ms | 686 ms (CI e2e, threshold 1700 ms) | pass    |

  The drop-to-paint row ranged 679.8 to 1360 ms over twelve CI runs on `main` (the runs listed in the body of PR #176), all under its 1700 ms threshold. Without a budget: cold layout 92 ms (tab), 141.6 ms (standard), 202.1 ms (both); a segment-break-moving continuous edit 23.6 ms; a page-break-moving paged edit 5.2 ms. The HQ-tier row waits for WP-094.
- **Library checkpoint**. Imported songs appear in a library with search and sort; a song reopens from the library with its settings; save, save-as and export-to-gp work with a lossy warning; the editor's drafts survive a crash.
  **Reached on 2026-11-17 at `fb70f227`** (WP-060 and WP-061; phase 3 complete). The desktop smoke (#308) kills the app, relaunches it and recovers the draft. Owner-deferred: the import of the owner's local tabs, which the owner has not done yet.
- **Trainer checkpoint**. Speed trainer ramps a loop; the tuner shows cents for an open string through the mic; the standalone metronome runs without a song; the practice log shows time and tempos per song; the live fretboard follows playback.
  **Reached on 2026-11-17 at `fb70f227`** (WP-070 to WP-074). The tuner (#218) was checked by the owner by hand in Electron.
- **Editor checkpoint**. A new song can be written from scratch with the keyboard only, saved as native and exported as gp, with every effect in scope applied and heard, with undo across all of it.
  **Reached on 2026-11-17 at `fb70f227`** (WP-080 to WP-086). The e2e round trip covers it, and the owner edited, undid and redid by hand.
- **HQ sound checkpoint**. A downloaded SFZ guitar pack plays a track with palm mutes and harmonics on their own layers through a distortion preset; memory stays under budget with four HQ tracks loaded; switching songs evicts.
  **Reached on 2026-11-17 at `fb70f227`** (WP-090 to WP-094), with one deviation the owner accepted: the palm-mute and harmonic layers are proven only with the synthetic reference guitar pack, because no curated guitar pack has those layers (lead decision 1 on #197). The owner accepted this, and the sounds will be improved later.

  Phase 3 budgets, measured by `pnpm bench` on the reference machine (Apple M4 Pro, Node 24.18, local, a load of 3.7 from other work, time budgets ×1). The rows without a bench figure are asserted by their unit and e2e tests, green on `main`'s CI at that commit.

  | Metric                                                  | Budget   | Measured                                   | Verdict |
  | ------------------------------------------------------- | -------- | ------------------------------------------ | ------- |
  | Full layout, cold                                       | 250 ms   | 161.7 ms (bench)                           | pass    |
  | Re-layout after a single-note edit                      | 16 ms    | 6 ms (bench)                               | pass    |
  | Re-layout after a rhythm edit, continuous               | 16 ms    | 3 ms (bench)                               | pass    |
  | Re-layout after a segment-break-moving edit, continuous | 16 ms    | 2.8 ms (bench)                             | pass    |
  | Hit test, 1 000 points, long score                      | 20 ms    | 6.4 ms (bench)                             | pass    |
  | Effects: 16 tracks, shared reverb, 5 s offline          | 1 000 ms | 731.4 ms (bench)                           | pass    |
  | Decoded audio resident, HQ tier, default                | 300 MB   | 283.6 MiB (`hq-memory-budget.test.ts`)     | pass    |
  | Mounted SVG elements at any zoom                        | 20 000   | asserted by the unit suite                 | pass    |
  | Decoded audio resident, GM tier, any song               | 80 MB    | asserted by the unit suite                 | pass    |
  | Renderer heap after opening the long score              | 400 MB   | asserted by the e2e suite                  | pass    |
  | Time from file drop to first paint                      | 500 ms   | asserted by the e2e suite                  | pass    |

- **Release**. v1 tag, installers for macOS and Windows attached to a GitHub Release, the light theme audited screen by screen, the shortcut reference complete.
  **Shipping in v1** (2026-12-02; the owner skipped the release candidate tag, see [release.md](../reference/release.md)). Phases 0 to 3 and phase 5 are done, and so are WP-100 (the light theme audit), WP-101 (the shortcut map) and WP-102 (the Windows build and release workflow). WP-103 (the final budgets) and WP-104 (the README, screenshots and install notes) merge before the `v1.0.0` tag, which the lead pushes; the owner then publishes the draft release. What could come next is listed in [phase-6-after-v1.md](phase-6-after-v1.md).

## Budgets

Measured on the reference "long score": 8 tracks, 300 bars, in mixed notation: track i shows tab, standard notation or both, in turn (`i % 3`).

| Metric                                                  | Budget | Asserted by                                        |
| ------------------------------------------------------- | ------ | -------------------------------------------------- |
| Full layout, cold                                       | 250 ms | `packages/layout/src/layout.bench.ts`              |
| Re-layout after a single-note edit                      | 16 ms  | `packages/layout/src/layout.bench.ts`              |
| Re-layout after a rhythm edit, continuous               | 7 ms   | `packages/layout/src/layout.bench.ts`              |
| Re-layout after a segment-break-moving edit, continuous | 8 ms   | `packages/layout/src/layout.bench.ts`              |
| Re-layout after a height-changing edit, continuous      | 16 ms  | `packages/layout/src/layout.bench.ts`              |
| Re-layout follow-up call, continuous                    | 16 ms  | `packages/layout/src/layout.bench.ts`              |
| Hit test, 1 000 points, long score                      | 20 ms  | `packages/layout/src/layout.bench.ts`              |
| Note entry keystroke (apply + re-layout), continuous    | 8 ms   | `packages/layout/src/layout.bench.ts`              |
| Rhythm key over a two-bar range (apply + re-layout), continuous | 12 ms | `packages/layout/src/layout.bench.ts`       |
| Mounted SVG elements at any zoom                        | 20 000 | `apps/web/src/features/score/budget.test.ts`       |
| Decoded audio resident, GM tier, any song               | 80 MB  | `packages/audio/src/samples/memory-budget.test.ts` |
| Decoded audio resident, HQ tier, default                | 300 MB | `packages/audio/src/hq-memory-budget.test.ts`      |
| Renderer heap after opening the long score              | 200 MB | `apps/web/e2e/player/budgets.spec.ts`              |
| Time from file drop to first paint                      | 500 ms | `apps/web/e2e/player/budgets.spec.ts`              |
| Effects: 16 tracks of distortion chains and the shared reverb, 5 s rendered offline | 1 000 ms | `packages/audio/src/effects/effects.bench.ts` |
| Song insights note table, long score, cold             | 9 ms   | `apps/web/src/lib/insights/insights.bench.ts`      |
| Song insights analysis, long score                      | 100 ms | `apps/web/src/lib/insights/insights.bench.ts`      |

Measured by `pnpm bench`: the `*.bench.ts` files run one at a time after three warm-up iterations, never inside the parallel `pnpm test`, and CI runs them as their own step after the tests. A time budget holds on the reference machine, an Apple M4 Pro (14 cores) on Node 24, and is multiplied by 3.4 on CI, a GitHub-hosted `ubuntu-latest` runner (4 vCPU x64), whose pool mixes CPU models. The two CI runs of #90 measured the cold-layout bench at 2.95 times the reference machine on an AMD EPYC 7763 (199 ms against 67.5 ms) and 2.40 times on an AMD EPYC 9V74 (162 ms); 3.4 is the larger ratio with 15% to spare. The factor changes only in a PR of its own that changes no measured code and cites at least five CI Bench runs on `main` against three local runs: the largest CI-to-local ratio with 15% to spare, rounded up to one decimal, which may lower the factor as well as raise it. A PR whose own bench fails on CI fixes the code or the budget row, never the factor. The Bench step checks ceilings only: a regression fails it once it pushes a measurement past its threshold, so a 2× slowdown under a budget with more headroom passes; The `bench-compare` job is the other check (#98). On pull requests it benches the budgeted `ms` rows of the PR's merge commit and of `main` (its first parent) on one runner, five alternating rounds, and fails a row whose paired median ratio is above ×1.20 and whose paired median delta is above a per-row floor, 5% of the row's threshold unless the row overrides it in `FLOOR_SHARES` in `scripts/bench/compare.ts` (42.5 ms for cold layout and 2.7 ms for the single-note re-layout on CI). A floor rises by one rule, after a false failure on that row: to max(0.5 ms, 1.5 × the largest unchanged delta over ten CI runs, counting positive deltas only, the slowdowns), rounded up to 0.5 ms on CI. The rule may also lower a floor; WP-103 lowers none, on purpose, as the last change before the release, and leaves to a later PR the eight floors the same ten runs would lower (cold layout 42.5 to 26 ms, single-note 2.7 to 1.5, height-changing 2.7 to 2.0, follow-up 2.7 to 0.5, analysis 17 to 3.5, effects 170 to 42, segment-break-moving 2.7 to 0.5 and the note table 2.7 to 1.0). Six rows have an override in `FLOOR_SHARES`, in ms on CI. Four keep the floor they had when WP-103 tightened their budgets, a second rule, named as one: a tightened budget does not shrink its floor, which the 5% share of a smaller threshold would have done. They are "Re-layout after a rhythm edit, continuous" at 0.5 ms, its largest unchanged delta being 0.1 ms over the ten runs of #146 and 0.3 ms over the ten of WP-103, so a 1.5× slowdown is caught on every runner, "Re-layout after a segment-break-moving edit, continuous" and "Song insights note table, long score, cold" at 2.72 ms (5% of their old 16 ms × 3.4), and the heap at 20 MB. Two were raised by the first rule: "Rhythm key over a two-bar range" to 4.5 ms (+2.7 ms at 1.28× on #560, run 46782404602, a PR that changes nothing under `packages/layout` or `packages/model`) and "Note entry keystroke" to 3.0 ms (+2.0 ms and +1.9 ms at 1.24× and 1.23× on the test-only PRs #383 and #384, runs 44826376651 and 44829779459, and +2.0 ms at 1.20× in the ten runs below). "Hit test, 1 000 points" keeps the 5% share, 3.4 ms: its failure on record (run 43763186307, +4.1 ms, an audio-only PR) predates #418's change to that bench, and run 46841358736 passed at 1.26× (+2.9 ms). The ten runs are the ten latest PR runs of the job that benched PRs with no change to measured code (46855334089, 46853127906, 46850333721, 46846802937, 46846406342, 46846166915, 46841358736, 46782404602, 46780380160, 46776554565), the largest unchanged delta per row +17.3 ms for cold layout, +0.8 ms single-note, +0.3 ms rhythm, +0.0 ms segment-break, +1.2 ms height-changing, +0.3 ms follow-up, +2.9 ms hit test, +2.0 ms keystroke, +2.7 ms rhythm key, +0.6 ms note table, +2.2 ms analysis and +27.8 ms effects. The ten-PR trial before the job becomes required counts a PR when its `bench-compare` benched and passed, and restarts at each false failure since #146: the audio-only PR of run 43763186307 (2026-11-15), the test-only PRs of runs 44826376651 and 44829779459 (2026-11-20), three 10-minute step timeouts (runs 44533495718, 44961512616, 44976830433, fixed by #480) and the first push of #560 (run 46782404602, 2026-12-02, the last; one run, 44955872251 of 2026-11-21, could not be read). Five PRs have counted since: #561, #562, #563 and #565 (runs 46846166915, 46846406342, 46846802937 and 46855334089) and WP-103's own PR #567 (run 46925392875, which changes no measured code but changes the floors it ran under, and passed); #566 did not bench and does not count. The job is not required, and `scripts/github/protect-main.sh` is unchanged, until five more have. The cost, as the slowdown that now passes `bench-compare` on the ten `main` CI p50s, fastest to slowest runner: the rhythm key 1.57× to 1.35× (was 1.26× to 1.20×) and the keystroke 1.38× to 1.20× (was 1.20×). On the continuous rhythm row, whose CI values are 6.1 to 8.4 ms, the 0.5 ms floor never decides, the ×1.20 tolerance does, so slowdowns up to about 1.2× pass `bench-compare`, and its 7 ms budget row fails the Bench step only at about 2.8× to 3.9× on CI (a 23.8 ms threshold). The tolerance is fixed at ×1.20, not derived: ten unchanged CI runs of the job measured paired median ratios of 0.92 to 1.04 for cold layout and 0.83 to 1.14 for re-layout (the 1.14 was +1.1 ms, under the floor), while a 1.3× slowdown measures 1.29 to 1.32. It changes only in a PR of its own that changes no measured code and cites unchanged CI runs; a false failure on one row moves that row's floor by the rule above, not the ratio. A deliberate slowdown, or a PR that changes what a compared row measures, takes the lead's `bench:accept-slower` label and a re-run of the job, and says why in the PR body. The label stays on the PR until it is removed, so every later push is accepted while it is there; the job prints a warning for each accepted row. A `main` that produces no report fails the job. The unbudgeted measurements are not compared; the two renderer rows are compared by the `e2e-compare` job, below. The job ran for 2.4 to 4.3 minutes over ten unchanged CI runs before #146 and 2.3 to 4.0 minutes (the benching step) over the ten proof runs after it, and the step took 7 to 10 minutes on later runs (about 45 s per bench on a Xeon 6975P-C, about 60 s on an EPYC 7763, which lands near 600 s), so its limits are 20 minutes for the step and 30 for the job (#480), on a runner beside `ci` and `e2e`; a PR touching no path the rows depend on skips the benching and reports success in seconds (an estimate, not yet measured on CI). It is not a required check yet: it becomes one once it has run on ten PRs with no false failure. Byte and element budgets are deterministic and never scaled. A `.test.ts` in the last column asserts its budget in the unit suite; a work package there has not measured it yet. The re-layout row is the slowest p50 of eight single-note-edit benches: mixed, tab, standard and both notation, each paged and continuous. A continuous edit that changes a bar's width moves every later segment without re-rendering it (#101); it is measured as "Re-layout after a rhythm edit, continuous", against its 7 ms (16 ms until WP-103), as the median of the edits that keep the segment breaks (about half of the 31 timed rhythm edits, each timed alone; #146). Segment breaks are stable (#147): the cached layout keeps the previous layout's breaks while each segment stays between half and one and a half lines wide (segments are the painter's windows, and their breaks carry no spacing; a boundary still splits ties, effect lines, words and voltas in two), so an edit that would move a greedy break re-renders the edited segment and translates the rest. Those edits are measured as "Re-layout after a segment-break-moving edit, continuous", against its 8 ms (16 ms until WP-103; about 3.2 ms locally after #147, against 21.7 ms before it; 190 of 200 single rhythm edits from the unedited score would move a greedy break). The bench judges each edit by a cold greedy layout of the score before and after it, untimed, since the cached breaks no longer move. The split of the 31 timed edits is fixed at 16 keeping and 15 moving a greedy break, pinned by the bench and printed under the `bench-compare` table. Taking the median over the whole mix flipped between the two groups, so the row jumped 2× on unchanged code. Ten unchanged CI runs of the job on a stacked proof PR kept the row's paired median ratio within 0.98 to 1.02 (runs 42519334029, attempts 1 to 10, on EPYC 7763, 9V74 and 9V45), and a deliberate 1.5× slowdown of continuous re-layout failed it at 1.57× (+3.1 ms, run 42522997880). A continuous edit that changes the shared vertical layout (a lane appears or grows, #229) used to re-render every segment (about 60 to 75 ms on the long score); with `verticalReach` (the app passes 8, and the segments mounted on screen as `verticalWindow`) it re-renders those and the segments nearest the edit; the bench passes a window of the 7 segments a 1 920 px pane mounts at zoom 1 around the edit, and leaves the rest stale for follow-up calls, and the row "Re-layout after a height-changing edit, continuous", against the same 16 ms, is the slower p50 of the tab and mixed continuous benches, each alternating a `letRing` on and off at a different bar and track; the untimed follow-ups that converge between edits are reported (calls and milliseconds), and one follow-up call (a full cached layout redrawing `VERTICAL_FOLLOW_UP_REACH` = 8 stale segments, the task a scroll waits behind) is the budgeted row "Re-layout follow-up call, continuous", against the same 16 ms, as the slower p50 of the tab and mixed runs, and "Re-layout after a height-changing edit, continuous, undeferred" records the same edits without the option, with no budget. A paged edit that moves a page break re-renders every later system; it is measured as "Re-layout after a page-break-moving edit, paged" and has no budget. The hit-test row (WP-080) is 1 000 `hitTest` calls, half at note centres and half at pseudo-random points, on the long score in mixed notation; its figure is the slower of paged and continuous (7.0 to 7.9 ms in four plain local runs at 55e4b1b0 at a load of 7.5 to 11.8, 4.4 ms in a fifth at 4.6, before the CI factor; the paired runs of `bench:compare` printed paged about 4 ms and continuous 5.8 to 6.9 ms; 6.9 to 23.8 ms on CI), and a pointer move costs one call, so 20 ms leaves a frame's worth of margin. The two edit rows added by #240 time the apply of a command on the long score plus its cached continuous re-layout: "Note entry keystroke" is the editor's `enterNote`, an `insertBeat` with its own id and a note, into a bar made room for untimed, and "Rhythm key over a two-bar range" is a `setRhythm` chain of one `setBeatDurations` halving every beat (14 to 16 eighths, rests included) of two bars of one track. Locally they measured 12 ms and 65.8 ms before #240 and 4.5 ms and 4 ms after (4.8 ms and 4.4 ms at its merge, 9f3b2b33). Paired against that commit by `pnpm bench:compare` they read 5.0 ms and 4.6 ms at 55e4b1b0, so the two rows have not grown; plain runs at a load of 7.5 to 11.8 read 5.1 to 6.1 ms and 5.5 to 6.9 ms, and a loaded machine explains the 6.2 ms and 6.7 ms of a first reading. On CI, over ten runs of `main`, they read 7.8 to 21.3 ms and 7.9 to 12.7 ms; the 21.3 ms, on a Xeon Platinum 8370C (run 46843406575), is 78% of the 27.2 ms threshold, the least headroom of any row, and no budget loosens without a failure.

The HQ memory row (WP-094) is the decoded bytes resident with four distinct Swagbass-shaped packs on tracks 0, 2, 4 and 6 of `largeScore(8, 300, { structure: true })` at `tier: 'hq'`, the other four tracks on GM programs. Each pack is the shape WP-090 measured: 254 files (127 keys by two velocity layers) of 4.3 s mono at 44.1 kHz, 0.72 MiB decoded each, and the four share nothing. The pack tracks keep the long score's bars but walk all 150 string and fret positions of a 24-fret six-string guitar in standard tuning, so each reaches all 49 keys (MIDI 40 to 88) at both velocity layers: 98 files, 70.9 MiB per pack track (70.9, 70.9, 70.9 and 70.9 MiB; the test asserts the 49 keys of every track). `largeScore` itself moves string and fret in lockstep and reaches only 12 to 19 keys per track, which is why the song is rewritten for this row. The total is 283.6 MiB resident, 94.5% of the 300 MiB budget, identical after the warm-up and after a play-through of every pack note, with no miss, no eviction, no pinned eviction and no fallback (one GM instrument resident, a few hundred bytes in the synthetic soundfont). The test runs in the `audio` browser project: the budget case in about 0.25 s (load resolves in about 100 ms, warm in about 150 ms), the file in under 2 s with the case halved. A second case gives the same song half of that figure and plays it through: it stays within that budget, misses and evicts, and throws nothing. A third case (#346) covers the default sounds: four guitar tracks share one Five-voices-shaped pack (216 files of 4.2 s mono at 44.1 kHz, 36 keys by 6 layers) beside a Swagbass-shaped bass pack reaching 49 keys, and holds 223.5 MiB at the 44.1 kHz this test fixes (about 243 MiB when a 48 kHz device context resamples the same files, still under 300), because the four tracks share one resident instrument; the four-distinct-pack case above stays the measured worst. The figure holds for plain notes: a planner that loads articulation layers (WP-093) adds its shape to the same test.

The effects row (WP-092) is the median wall time of an offline render of 16 tracks, each with a three-note chord every 1.25 s through the `distortion` preset (the heaviest chain: a 4x-oversampled shaper, three biquads, a cabinet convolver) and the one shared reverb, 5 s of audio at 44.1 kHz in headless Chromium (about 0.75 to 0.8 s locally at 55e4b1b0, 0.73 s at the end of phase 3, 5 s of audio in about 6 times less time; 1.0 to 2.0 s on CI over ten runs of `main`). An offline render runs the convolvers inline, a pessimistic proxy for the audio thread. The same song with no chain is reported without a budget (about 0.25 s).

The song insights rows (#353) are measured in `apps/web/src/lib/insights/insights.bench.ts`, in the `web` project's jsdom, on the long score `largeScore(8, 300, { structure: true })`. "Note table, cold" is `noteTableOf` on a score no bar of which has been extracted yet: it is the main thread's whole cost per open, since the analysis runs in a worker and the table is transferred. "Analysis" is `analyse(table, outline)` with both built beforehand, the worker's share. They measure about 3.2 to 4.1 ms and 66 to 67 ms locally at 55e4b1b0, and 6.8 to 13.9 ms and 75 to 136 ms on CI over ten runs of `main` (against 30.6 ms and 340 ms). The cold row's median is steady but its spread is not (min 2.7 ms, max 11 ms locally, about ±17% to ±23%), because each iteration allocates the table: it is the row to look at first if `bench-compare` ever fails unchanged code, and its floor then moves by the ten-run rule above. Two unbudgeted rows sit beside them: one changed bar re-extracted (about 1 ms) and a structured clone of the score (about 40 ms, what posting the `Score` would cost and the table avoids). `bench-compare` watches only `apps/web/src/lib/`, `apps/web/src/test/` (the setup file the bench loads) and `packages/model/` for these two rows (`WATCH_OVERRIDES` in `scripts/bench/compare.ts`), because a row in `apps/web` would otherwise bench every web PR.

The two renderer rows are measured by `pnpm e2e` instead, in `apps/web/e2e/player/budgets.spec.ts`. That is the production build in headless Chromium, with the long score generated as a `.reprise` file whose track *i* shows tab, standard or both notation, dropped on a freshly loaded page. Drop to paint is the median of three pages, from the `drop` event to the first animation frame after a system mounts with fonts ready. The heap is V8's used heap after a forced garbage collection, with the audio engine built by a first key press, the song's instruments ready and the song played for a moment. The time row takes the same CI factor. The `e2e-compare` job (#534) applies the `bench-compare` rule to both rows on pull requests: it builds `main` (the merge commit's first parent) beside the PR's build, runs `budgets.spec.ts` seven times on each, alternating after one discarded warm-up run of each side (round 1 read a cold machine, and it was always main's under a fixed order; the warm-up costs about 40 s), each tree with its own spec, config and generated long score and each side filtered to the rows of its own budgets table, and gives `verdict()` unchanged (×1.20 and the 5% floor, 85 ms, for drop to paint; the heap's 20 MB comes from its `FLOOR_SHARES` entry) the median of each run's three pages and then the paired median across the rounds, with the same `bench:accept-slower` label (the heap row's 20 MB floor means it fails from about +20 MB, ×1.23). Two gates keep it cheap: it ends in seconds (26 s measured) when no path the rows depend on changed (`apps/web/`, its workspace dependencies and the fixed list of `bench-compare`), and it skips the measuring (48 s measured) when the two `apps/web/dist` trees hash the same and no measuring path changed (`HARNESS_WATCHED` in `scripts/bench/e2e-compare.ts`: the spec and its harness, the packages that write the long score, the tooling); two CI builds of one commit, on different runners, hashed the same in all ten proof runs. Measuring takes 3.8 to 5.8 minutes in all (about 18 s per run on one side; 4.6 to 5.3 minutes with the warm-up). A round is killed with its whole process group after 180 s and a timed-out round fails the job. It is not a required check, like `e2e`, and the lead reads it before queuing a merge: one re-run when red, and a red that repeats is fixed or takes the label with a reason. It becomes a candidate to be required, together with `e2e`, once it has run on ten PRs with no false failure (the owner's call); the ten PRs are not yet recorded. The numbers behind the choices: across the 23 `e2e` runs on `main` from 2026-11-22 to 2026-11-30, drop to paint read 953 to 1495 ms (the median 1071 ms, bimodal: 11 runs at 953 to 1038 ms, 12 at 1072 to 1495 ms, the runner pool's CPU mix), up to ×1.52 between consecutive commits and ×1.24 between #539 and its parent, whose web bundles are identical, so no comparison across runs can hold ×1.20; the worst run, 1495 ms, is 88% of the 1700 ms threshold. The heap read 87.1 to 87.7 MB, and 87.6 to 87.7 MB in the ten runs of 2026-12-01 and 2026-12-02. Those ten runs read drop to paint 978 to 1465 ms, the 1465 ms (86% of the threshold) being run 46858995499 at 55e4b1b0. Paired on one runner the spread vanishes: ten attempts of the job on #545, whose bundle equals `main`'s (run 46699435417, attempts 1 to 10, on EPYC 7763, EPYC 9V45, Xeon 6975P-C and Xeon 8370C), kept both rows' paired median ratio at 0.98 to 1.00 (drop to paint deltas -22.5 to +4.7 ms, the heap +0.0 to +0.1 MB), against the 0.90 to 1.10 acceptance rule, so seven rounds and the median of three pages stood (three more attempts on the final head, with the warm-up, gave 1.00, 1.00 and 1.02 for drop to paint, delta -2.0 to +16.4 ms, and 1.00 for the heap), and no rung of the fallback ladder (nine rounds, the minimum of the pages, a report-only time row) was needed. A deliberate +300 ms busy-wait in the file-open path measured 1.27× (+265.7 ms) and failed, a 32 MB array held after open measured 1.37× (+32.0 MB) and failed the heap row, and the label turned the first into `slower, accepted` (stacked throwaway PRs #550, #551, #550 again with the label, since closed). The ×1.20 tolerance is not loosened.

The final measurement (WP-103) is `pnpm bench` on `main` at 55e4b1b0, the commit the hand run of `release.yml` packaged (run 46918351151), with no release candidate tag (#541). Local figures are p50 on the reference machine at a load of 7.5 to 11.8 on its 14 cores, never quiet, so they are upper bounds; CI figures are the ten `bench` runs of `main` from 46717282002 to 46858995499 (six on a Xeon 6975P-C, two on an EPYC 7763, one on an EPYC 9V45 and one on a Xeon Platinum 8370C) and the ten `e2e` runs from 46710564882 to 46858995499. A budget is tightened by one rule: to the smallest whole number of ms below 20 ms, 5 ms to 100 ms, 50 ms above and 25 MB for bytes that is at least twice the worst local figure and at least the worst CI figure divided by 0.6 × 3.4 (a CI figure at most 60% of its threshold), and only when that is at most 75% of the current budget; otherwise the row stays; a row with no local figure (the heap, drop to paint) is read from its CI figure alone, the unscaled heap against 2× its reading. Cold layout grew about 12% since the end of phase 3 (fb70f227, #218) and the single-note re-layout about 25% to 35%, paired by `pnpm bench:compare`: cold layout 165.0 to 184.8 ms (1.13×) against fb70f227 and 163.8 to 182.8 ms (1.11×) against #240's merge (9f3b2b33); single-note re-layout 4.8 to 5.9 ms (1.23×, +1.1 ms) and 4.6 to 6.0 ms (1.36×, +1.5 ms), both printed `slower`. Landing in one PR, that growth would have failed `bench-compare`, but the job compares a PR only with its parent and cannot see creep spread across PRs. The cause is read from `git log`, not measured or bisected: 32 commits changed `packages/layout` between fb70f227 and 55e4b1b0 (28 outside tests and snapshots), phase 5 features such as fingering rows, grace-note arcs, effect lanes, chord diagrams and rigid extents. The rhythm, break-moving and hit-test rows moved by at most 11%. It does not block the release: the worst CI single-note p50 is 18.9 of 54.4 ms (35% of its ceiling) and cold layout 621.9 of 850 ms (73%). The CI factor has lost its margin: the worst CI cold-layout p50 over the lowest local one is 621.9 / 184.9 = 3.36, which the factor's own rule (15% to spare) would round up to 3.9, and the local figures are upper bounds, so the true ratio is higher. The factor stays 3.4 here, since it changes only in a PR of its own (#568); cold layout (73% of its CI ceiling) and the keystroke (78%) are the rows to watch.

| Row                                                    | Was     | Local p50 (at 55e4b1b0)   | CI p50, ten runs  | Now                                    |
| ------------------------------------------------------ | ------- | ------------------------- | ----------------- | -------------------------------------- |
| Full layout, cold                                      | 250 ms  | 184.9 to 220.6 ms         | 323.8 to 621.9 ms | 250 ms (twice 221 ms is 441 ms)        |
| Re-layout after a single-note edit                     | 16 ms   | 6.7 to 7.3 ms            | 10.5 to 18.9 ms   | 16 ms (15 ms is over 75% of it)        |
| Re-layout after a rhythm edit, continuous              | 16 ms   | 3.3 to 3.5 ms            | 6.1 to 8.4 ms     | **7 ms**                               |
| Re-layout after a segment-break-moving edit, continuous | 16 ms  | 3.4 to 3.6 ms            | 5.0 to 8.0 ms     | **8 ms**                               |
| Re-layout after a height-changing edit, continuous     | 16 ms   | 6.3 to 6.9 ms            | 11.2 to 18.8 ms   | 16 ms (14 ms is over 75% of it)        |
| Re-layout follow-up call, continuous                   | 16 ms   | 6.1 to 6.5 ms            | 9.4 to 17.8 ms    | 16 ms (13 ms is over 75% of it)        |
| Hit test, 1 000 points                                 | 20 ms   | 7.0 to 7.9 ms            | 6.9 to 23.8 ms    | 20 ms (16 ms is over 75% of it)        |
| Note entry keystroke                                   | 8 ms    | 5.1 to 6.2 ms            | 7.8 to 21.3 ms    | 8 ms (the rule asks for more; kept)    |
| Rhythm key over a two-bar range                        | 12 ms   | 5.5 to 6.9 ms            | 7.9 to 12.7 ms    | 12 ms (the rule asks for more; kept)   |
| Effects, 16 tracks                                     | 1 000 ms | 765.7 to 800.3 ms       | 1012.2 to 2042.3 ms | 1 000 ms (twice 800 ms is 1 600 ms)  |
| Song insights note table, cold                         | 16 ms   | 3.2 to 4.1 ms            | 6.8 to 13.9 ms    | **9 ms**                               |
| Song insights analysis                                 | 100 ms  | 66.1 to 67.0 ms          | 75.3 to 135.5 ms  | 100 ms (twice 67 ms is 134 ms)         |
| Mounted SVG elements at any zoom                       | 20 000  | 11 573 (continuous, both) | -                | 20 000 (twice 11 573 is 23 146)        |
| Decoded audio resident, GM tier, any song              | 80 MB   | 71.5 MiB (the whole set)  | -                | 80 MB                                  |
| Decoded audio resident, HQ tier, default               | 300 MB  | 283.6 MiB                 | -                | 300 MB                                 |
| Renderer heap after opening the long score             | 400 MB  | -                         | 87.6 to 87.7 MB   | **200 MB**                             |
| Time from file drop to first paint                     | 500 ms  | -                         | 978 to 1465 ms    | 500 ms (1465 ms is 86% of 1700 ms)     |

Budgets are starting points. Changing one is a one-line PR to the budgets table at the top of this section, with `pnpm bench` before and after in the PR body.

## Lane rules

1. A lane touches only its package, its feature folder, and their tests. Fixtures and docs for its area are fine.
2. A lane never edits `packages/model` or `apps/web/src/state`. If it needs a contract change, it opens an issue labelled `type:contract` and the lead resolves it as its own PR before the lane continues.
3. A lane works in its own git worktree on a branch named `wp-0NN-short-slug` and opens one PR per work package.
4. A PR's description states what was verified and how, links its issue, and includes measurements for anything the budgets table covers.
5. Integration PRs are lead-only and are where lanes first meet. A lane does not wire its output into the app shell; it exposes the contract and ships a demo route or a story under its feature folder instead.
6. Every PR is reviewed by an Opus agent at high effort before merge: it posts its findings on the PR as review comments and changes nothing on the branch; a Sonnet agent at medium effort fixes the blockers and shoulds on the branch with new commits and answers each thread; the lead merges in dependency order once CI is green, and a stacked branch is brought up to date by merging `main` in, never by rewriting history (ADR-0019, ADR-0020, ADR-0026).

## From work package to issue

Each work package in a phase plan maps to one issue:

- Title: `WP-0NN: <title>`.
- Labels: `area:<package>`, `type:<feature|chore|test|contract|bug>`, `phase:<0-5>`, and `lane:<score|audio|formats|app|lead>`.
- Milestone: the checkpoint it feeds.
- Body: the work package verbatim, plus the briefing list (which specs, ADRs and reference notes to read), plus the lane rules.
- Dependencies: "Blocked by #n" lines mirroring the graph above.
- Board: the issue is added to the Projects board and moved by the lead: Ready → In progress → In review → Done.

Issues are created phase by phase, not all at once, so the backlog reflects contracts that actually exist.
