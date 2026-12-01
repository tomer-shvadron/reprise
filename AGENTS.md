# Reprise: agent instructions

Reprise is a Guitar Pro style tab player, trainer and editor for the desktop: it opens gp3, gp4, gp5, gpx and gp files, renders them as tab or standard notation, plays them back with sampled instruments and lets you edit them. It is a pnpm monorepo of framework-free engine packages under `packages/` and a React web core wrapped by Electron under `apps/`. It is built issue by issue, mostly by agents; [README.md](README.md) is the quick start and [docs/README.md](docs/README.md) maps the documentation and the briefing order.

**This file is the source of truth for agent instructions.** `CLAUDE.md` beside it is the single line `@AGENTS.md`, because Claude Code reads `CLAUDE.md` and other agents read `AGENTS.md`. Edit this file; never give `CLAUDE.md` content of its own.

Where things are decided, rather than repeated here:

- [CONTRIBUTING.md](CONTRIBUTING.md): issues, labels, briefing order, lane rules, branch names, commits and PRs.
- [docs/specs/](docs/specs/): the shared understanding, the v1 scope and the architecture, the frozen contracts.
- [docs/decisions/](docs/decisions/README.md): the ADRs, append-only.
- [docs/plans/](docs/plans/roadmap.md): the roadmap, the lane rules, the budgets and the work packages per phase.

## Task workflow

The rule, in the owner's words:

> Whenever the owner gives a coding task: 1) create a GitHub issue for it; 2) plan the implementation with an Opus sub-agent at high effort, posting the plan on the issue (skipped for size-S issues, where the implementer plans inline); 3) implement the plan with a Sonnet 5.5 sub-agent at medium effort that commits, pushes and opens the PR; 4) review the PR with an Opus sub-agent at high effort that posts findings as PR review comments; 5) fix the review comments with a Sonnet 5.5 sub-agent at medium effort, or by resuming the implementer. The lead merges after CI is green.

Amended on 2026-11-06 ([ADR-0020](docs/decisions/0020-plan-and-review-with-opus-at-xhigh-effort.md)) and on 2026-11-08 to the mapping above, after the weekly spend limit ran out ([ADR-0026](docs/decisions/0026-cheaper-agent-workflow-sonnet-implements-opus-high-reviews.md)); Fable is not used unless the owner says so.

The lead's ruling on PR #84, which the owner can overrule: a coding task is any change to code, tests, configuration, scripts or the build, and gets all five steps. A change that touches only Markdown files skips the plan step (step 2) and keeps implement, review and fix.

"The lead" is the Claude session the owner talks to. Around the rule:

- Issues map to the work packages in [docs/plans/](docs/plans/), one issue per work package, filed as [CONTRIBUTING.md](CONTRIBUTING.md#from-plan-to-issue) describes.
- Every PR is reviewed by Opus at high effort, a stronger model than the Sonnet that wrote it, except the transition PRs that Opus finishes ([ADR-0026](docs/decisions/0026-cheaper-agent-workflow-sonnet-implements-opus-high-reviews.md)).
- Review (step 4): the reviewer changes nothing on the branch. It posts its findings as one PR review with inline comments tagged `[blocker]`, `[should]` or `[nit]`, and a summary.
- Fix (step 5): the fixer commits on the PR branch in small commits, answers each review thread with what it did or why not, and reports back.
- The lead merges when every `[blocker]` and `[should]` is resolved and CI is green, with `gh pr merge --squash --auto --delete-branch`. The squash subject is `<PR title> (#N)`; the body is a short summary plus one `Co-Authored-By` line per distinct model that wrote commits on the branch (Sonnet and Opus today) and the `Claude-Session` line. `main` changes no other way.
- The lead moves the issue's item on the **Reprise** board: Backlog, Ready, In progress, In review, Done.
- A stacked branch is brought up to date by merging `origin/main` into it, never by rebasing.
- Branches are deleted at merge time, which closes every PR stacked on the base. Retarget stacked PRs to `main` before the base PR is merged. A PR closed that way is reopened before anything is pushed to its head (GitHub refuses to reopen a PR whose head moved), and otherwise recreated.

## Permissions and git

- The owner has approved branch commits, pushes and PR creation for the whole project ([CONTRIBUTING.md](CONTRIBUTING.md#branches-and-commits), ADR-0019). Do them without asking.
- Never commit to `main`. Never rebase, `reset --hard`, amend a pushed commit or force-push.
- Never skip the pre-commit or pre-push hook (`--no-verify`, `HUSKY=0`) except as [CONTRIBUTING.md](CONTRIBUTING.md#git-hooks) allows.
- Each branch gets its own worktree under `../reprise-worktrees/<branch>`; run `pnpm install` in it before the first commit, or the pre-commit and pre-push hooks are skipped without a word.
- Commits carry the identity `Tomer Shvadron <tomer94@gmail.com>` from the repository-local git config; do not override it.
- End a commit written by an agent with a co-author trailer naming the model that wrote the change, and with the `Claude-Session:` line when the session provides one:

  ```text
  Co-Authored-By: Claude {model} <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_...
  ```

  Keep exactly one `<...>` group on the trailer line: git reads the first one as the email, so a bracketed placeholder breaks the attribution.

## GitHub

The repository lives on the owner's personal account (`tomer-shvadron/reprise`), while the `gh` CLI is normally logged into a work account. `git push` already works through the repo-local credential helper; `gh` does not read it. Run this before `gh` commands, and never `gh auth switch`:

```sh
export GH_TOKEN="$(gh auth token --user tomer-shvadron)"
```

Labels, milestones and the **Reprise** project board come from `scripts/github/bootstrap.sh` (idempotent, `DRY_RUN=1` to preview). `scripts/github/protect-main.sh` applies the merge settings and the branch protection on `main`, which requires the CI check named `ci`. The `e2e` job runs on every PR but is not required, by the owner's decision (2026-11-17). A third job, `bench-compare`, is not required yet: it becomes required once it has run on ten PRs with no false failure, and the PR that adds it to `protect-main.sh` cites those runs. A fourth, `e2e-compare`, compares the two renderer rows against `main` the same way. It is not required, like `e2e`, and the lead reads it before queuing a merge: one re-run when it is red, and a red that repeats is fixed or takes the `bench:accept-slower` label with a reason in the PR body. Making it required is the owner's call, together with `e2e`'s, once it has run on ten PRs with no false failure.

The `release.yml` workflow's `package (mac-arm64)` and `package (windows-x64)` checks run on every `v*` tag and manual `workflow_dispatch` run, and on PRs and pushes to `main` that touch what the desktop build reads (the paths are in the workflow); every run packages both. Intel Macs are not supported ([ADR-0029](docs/decisions/0029-drop-intel-mac-support.md)). They are not required by branch protection, and a skipped one is normal; by the lead's ruling a red one on a PR blocks the merge all the same, since it is the only run of the packaged app on Windows and Apple silicon before the merge.

## Layout and boundaries

| Workspace          | Package            | What it is                                                              |
| ------------------ | ------------------ | ----------------------------------------------------------------------- |
| `packages/model`   | `@reprise/model`   | Score data model, IDs, timing, commands, history and the native format. |
| `packages/formats` | `@reprise/formats` | gp3/gp4/gp5, gp and gpx readers, the gp writer, format detection.       |
| `packages/layout`  | `@reprise/layout`  | Score to positioned glyphs plus hit-testing geometry.                   |
| `packages/audio`   | `@reprise/audio`   | Sampler, scheduler, SF2/SFZ loaders, effects, memory manager.           |
| `apps/web`         | `@reprise/web`     | The React app: painter, transport, library, trainer, editor UI.         |
| `apps/desktop`     | `@reprise/desktop` | Electron main and preload, the platform adapter, packaging.             |

The allowed dependency edges and the feature folders under `apps/web/src/features/` are in [docs/specs/architecture.md](docs/specs/architecture.md). `pnpm lint` enforces the boundaries, and [eslint.config.js](eslint.config.js) is the exact rule set:

- Packages under `packages/` are framework-free: no `react`, `react-dom`, `@radix-ui/*`, `zustand` or `dexie`.
- The engines `formats`, `layout` and `audio` never import each other; a shared helper lives in `model`. `model` imports no workspace package, and `desktop` imports `web` for types only.
- A package is imported only through its root export (`@reprise/x`), and the ban covers dynamic `import()` calls too.
- `electron` is imported only inside `apps/desktop`.
- `@reprise/model/testing` and `@reprise/audio/testing`, the only allowed subpaths, are imported only from test files.
- `@coderline/alphatab`, the dev-only oracle, is imported only under `packages/formats/test/**` and `scripts/**`.

## Commands

From the repository root, after `pnpm bootstrap` (Node 24, pnpm 11):

```sh
pnpm bootstrap             # first step on a fresh checkout: engines check, pnpm install, Chromium shell, Electron binary, GM soundfont; idempotent
pnpm lint                  # ESLint with the boundary rules, --max-warnings 0
pnpm typecheck             # tsc -b across every workspace
pnpm test                  # Vitest, every workspace as its own project
pnpm format:check          # Prettier check; pnpm format writes
pnpm conflicts:check       # fails on merge conflict markers in tracked text files, git's or Prettier-rewritten
pnpm colors:check          # fails on a hex, rgb, hsl or oklch literal or a Tailwind palette class in apps/web/src outside index.css; ALLOWED in scripts/colors/check.ts lists the exceptions
pnpm bench                 # the budgets table, one bench file at a time; scaled on CI, see the budgets note
pnpm bench:compare <base-dir>  # the budgeted bench rows against another worktree, alternating; CI runs it against main
pnpm e2e:compare <base-dir>    # the two renderer rows against another worktree's build, alternating; both trees need pnpm build and pnpm sounds:fetch; CI runs it against main
pnpm dev                   # the web app on the Vite dev server
pnpm build                 # production build of the web app
pnpm desktop:dev           # the Electron app around the web core
pnpm desktop:build         # fetches the GM sound bank first, then electron-vite build plus electron-builder installers for the host arch only; the release workflow passes --mac/--win and --arm64/--x64
pnpm desktop:smoke         # launches the packaged app, opens a fixture, plays it, copies to the clipboard, edits it, recovers a killed session and expects a clean exit; REPRISE_EXPECTED_VERSION checks the version; the release workflow runs it on macOS arm64 and Windows (after desktop:build)
pnpm fixtures:check        # re-describes fixtures/ with alphaTab, fails on a stale manifest
pnpm check:files [paths]   # the real-file pass (fixtures/ and local-tabs/ by default); reports in .check-files/
pnpm sounds:fetch          # downloads the GM soundfont, verified by SHA-256
pnpm sfz:check <dir>       # loads every SFZ file under a directory (packs in local-sounds/), checks its sample files, prints the report
pnpm layout:metrics:check  # fails when the committed layout font metrics are stale
pnpm e2e                   # the player flows: Playwright Test against the production build (vite preview) in headless Chromium; needs pnpm sounds:fetch
pnpm test:visual           # painter screenshots; locally against your own references in e2e/visual/__local__/ (gitignored, made by the first run), on CI against the committed Linux baselines; pnpm visual:accept adopts a failed CI run's images
```

The PR gate is `pnpm lint && pnpm typecheck && pnpm test && pnpm format:check`; CI also runs `pnpm conflicts:check`, `pnpm colors:check`, `pnpm bench`, `pnpm fixtures:check`, `pnpm check:files fixtures`, `pnpm build` and `pnpm test:visual`, `pnpm e2e` in its own `e2e` job, `pnpm bench:compare` against `main` in its own `bench-compare` job and `pnpm e2e:compare` against `main` in its own `e2e-compare` job ([.github/workflows/ci.yml](.github/workflows/ci.yml)). The `ci` check is an aggregator over parallel jobs (`static`, `unit` as three groups of Vitest projects, `bench`, `files`, `build`) and fails unless every one succeeded; `e2e` likewise aggregates three Playwright shards that serve the `build` job's output. A new Vitest project goes in a `unit` group in `ci.yml`, or `scripts/ci/vitest-groups.test.ts` fails.

## Testing

Vitest, one project per workspace, defined in [vitest.config.ts](vitest.config.ts): `model`, `formats`, `layout`, `audio-node`, `desktop` and `scripts` run in node, `web` in jsdom, and `audio` and `web-browser` in browser mode on the Playwright Chromium headless shell. `web-browser` runs the web app's `*.browser.test.{ts,tsx}` files, the ones that need real Web Audio (the audio service, the open-paint-play integration test); every other web test stays in jsdom. `pnpm install` downloads the shell locally; in CI the install skips it and a later step installs it without `--with-deps` (#75), so a new browser-mode test needs no workflow change. `audio-node` runs the audio package's `*.node.test.ts` files in plain Node, proving the SF2 parser and the signal measurements stay DOM-free.

- Chromium is launched with `--disable-audio-output` in the `audio` and `web-browser` Vitest projects ([vitest.config.ts](vitest.config.ts)) and in the Playwright suite ([apps/web/playwright.config.ts](apps/web/playwright.config.ts)); a spec that sets its own `launchOptions` repeats it (`tuner.spec.ts`, via `FAKE_AUDIO_OUTPUT`). Chromium then drives its AudioContexts from a timer instead of the host's audio device, because a stalled coreaudiod on a Mac froze every `currentTime` and hung the hook that ran them (#366, now the pre-push hook). Do not remove it. The other projects (`layout-worker`, the visual suite) play no audio and the node projects run no browser, so they do not need it.
- The player flows are a Playwright Test suite in `apps/web/e2e/player/`, with the editing flows beside them in `apps/web/e2e/editor/` ([README](apps/web/e2e/editor/README.md)), run by `pnpm e2e` (never by `pnpm test` or the hook) against the production build in the Chromium headless shell ([ADR-0025](docs/decisions/0025-end-to-end-on-the-web-build-in-chromium.md)). They wait on app state, never on time; see [the player README](apps/web/e2e/player/README.md).
- Build scores in tests with the builders from `@reprise/model/testing` (`score`, `note`, `ScoreBuilder`, `fullScore`, `largeScore`, `beatOf`, `noteOf`), not by hand.
- The format readers are checked against alphaTab by the oracle under `packages/formats/test/oracle/`.
- Automated tests use only the open-licensed corpus in `fixtures/` ([LICENSES.md](fixtures/LICENSES.md), `manifest.json`). `local-tabs/` holds downloaded tabs for manual testing and is never committed; a bug a local tab exposes is reproduced in a licensable fixture before it gets a test.
- `*.check.ts` files run only under `pnpm check:files` ([docs/reference/player-checklist.md](docs/reference/player-checklist.md)) or, for `packages/audio/src/sfz/real-pack.check.ts`, under `pnpm sfz:check <dir>`, never in `pnpm test`; keep their pure logic in modules a `*.test.ts` covers. A fix PR deletes its own entry in `scripts/check-files/known.ts`.
- The GeneralUser GS soundfont is fetched by hash with `pnpm sounds:fetch` (pins in `scripts/sounds/gm.json`) into `apps/web/public/sounds/gm/`, and never committed.
- Performance budgets live in the [budgets table](docs/plans/roadmap.md#budgets), the single source of their numbers, and are measured only by `*.bench.ts` files under `pnpm bench`, except the two renderer rows, which `pnpm e2e` measures in Chromium; `pnpm bench` runs each project in bench mode as `<name> (bench)`, one file at a time, never in `pnpm test` or the git hooks. A PR touching them pastes the `pnpm bench` table before and after. The `bench-compare` job also fails a budgeted row more than ×1.20 and more than 5% of its threshold slower than `main` on the same runner (the floor is per row); the `e2e-compare` job applies the same rule to the two renderer rows (seven rounds of `budgets.spec.ts` on both builds) and honours the same label; a deliberate slowdown takes the lead's `bench:accept-slower` label and a re-run of the `bench-compare` or `e2e-compare` job that failed; the label stays until removed.
- A wall-clock check left in a `*.test.ts` is a sanity bound: at least 10× the reference machine's alone measurement and 3× the worst seen in CI or under three parallel `pnpm test` runs, rounded up to the 1–2–5 series. Such a test, and any whose worst run passes 30% of its project's default timeout (5 s in Node and jsdom, 15 s in the browser), declares its own timeout, at least 4× that worst run and rounded up to 30, 60 or 120 s, so the bound fires first. Timeouts are set per test, never by raising a project default, and the unit suite uses no `retry`.

## Conventions

[CONTRIBUTING.md](CONTRIBUTING.md) and the Conventions section of [docs/specs/architecture.md](docs/specs/architecture.md) govern. In short, plus what they leave implicit:

- Comments explain why, not what.
- Source filenames are kebab-case (`unicorn/filename-case`).
- In `apps/web`, a control that runs a registered command uses `CommandTooltip` (`app/command-tooltip.tsx`) and any other tooltip uses `HintTooltip`. Lint bans raw `TooltipContent` and a literal `aria-keyshortcuts` outside the shared components; the context menu and `Slider` are the documented exceptions (#412).
- No `any`, no `as` casts without a structural reason; `noUncheckedIndexedAccess` is on.
- Zod schemas are the source of the model's types: declare the schema and derive the type with `z.infer`.
- Diagnostic identifiers (`rule`, `code`) are kebab-case; model enum values stay camelCase.
- Plans carry sizes by scope (S, M, L, XL), never time estimates.
- Documentation lives under `docs/`, in the subdirectory for its type (`specs`, `decisions`, `plans`, `reference`, `research`). Prettier ignores `docs/`.

## Quota

Running many heavy sub-agents at once (nine review agents in parallel) exhausted the account's 5-hour limit twice. Stagger reviews rather than launching them together. After a 429, resume each stopped agent by sending it a message, which continues its transcript, instead of restarting it, and check each worktree's `git status` first so no work is redone or lost. When a model's limit is exhausted outright rather than for five hours, stopped agents cannot be resumed on it: brief fresh agents, on the workflow's model, on the PR, its comments and the worktree's `git status` instead.

Cost rules for every sub-agent ([ADR-0026](docs/decisions/0026-cheaper-agent-workflow-sonnet-implements-opus-high-reviews.md)):

- Run only the affected tests locally; leave the full suite, e2e, bench and visual runs to CI unless the task is about them (the pre-push hook already runs the related tests). A push can then take minutes (about 68 s for a one-file `packages/model` change, more for a widely imported file), past the 2-minute default of an agent's shell command: run `git push` with a longer timeout or in the background, and never retry it with `--no-verify`.
- Send command output to a uniquely named log file and read the tail.
- Reviewers read the diff, the plan comment and the spec sections the diff touches, not the whole repo.
- At most three agents run at once.

The four agent types in `.claude/agents/` (`planner`, `implementer`, `reviewer`, `fixer`) carry the model and effort of each step, and `.claude/settings.json` defaults an untyped sub-agent to Sonnet. A lead session started outside the repo does not load `.claude/agents/`; it passes `model` and `effort` on each launch.
