# Reprise

A Guitar Pro style tab player, trainer and editor for the desktop. Built so one person can play guitar again.

Reprise opens Guitar Pro files (gp3, gp4, gp5, gpx, gp), renders them as tab with rhythm notation or standard notation, plays them back with sampled instruments at any tempo, loops sections for practice, and lets you write and edit tabs. It runs as an Electron app on macOS (Apple silicon) and Windows (x64). Intel Macs are not supported ([ADR-0029](docs/decisions/0029-drop-intel-mac-support.md)).

Status: **v1.** The player, the library, the speed trainer, tuner and metronome, the editor and the sound packs are built, and the installers are on the [Releases page](https://github.com/tomer-shvadron/reprise/releases). What is in and what is deferred is in [Scope for v1](docs/specs/scope-v1.md); candidates for what comes next are in [phase-6-after-v1.md](docs/plans/phase-6-after-v1.md).

![The player in the dark theme: a score in tab and standard notation with chord diagrams, the track list and the transport bar; the fretboard dock below is collapsed](docs/assets/readme/player-dark.png)

![The same score in the light theme](docs/assets/readme/player-light.png)

![The editor: the note cursor on a tab, with the toolbar for the note's duration and effects](docs/assets/readme/editor-dark.png)

![The mixer: the track list with seven tracks, and the panel's first three strips with instrument, sound, effects, volume and pan, above the master volume](docs/assets/readme/mixer-dark.png)

## Install

To use the app, not build it: download the installer for your computer from the [Releases page](https://github.com/tomer-shvadron/reprise/releases).

| Your computer                      | Download                                  |
| ---------------------------------- | ----------------------------------------- |
| Mac with Apple silicon (M1 and on) | `Reprise-<version>-mac-arm64.dmg`         |
| Windows 10 or 11, 64-bit           | `Reprise-<version>-windows-x64-setup.exe` |

The builds are not signed or notarized, so macOS and Windows warn the first time you open Reprise:

- **macOS:** open the `.dmg` and drag Reprise to Applications. On macOS 15 and later, open Reprise once and choose **Done** in the warning, then go to System Settings → Privacy & Security and choose **Open Anyway**. On macOS 14 and earlier, Control-click Reprise in Finder, choose **Open**, then confirm.
- **Windows:** run the setup file. At "Windows protected your PC" choose **More info**, then **Run anyway**.

After that it opens normally. The full notes, with the microphone permission for the tuner and how to check a download against `SHA256SUMS.txt`, are in [`.github/release/install.md`](.github/release/install.md) and on each release.

## Documentation

Everything about what Reprise is and why it is built the way it is lives under [`docs/`](docs/README.md):

- [Shared understanding](docs/specs/shared-understanding.md): the agreed baseline.
- [Scope for v1](docs/specs/scope-v1.md): what is in, deferred and dropped.
- [Architecture](docs/specs/architecture.md): packages, boundaries and contracts.
- [Decisions](docs/decisions/README.md): one record per decision.
- [Roadmap](docs/plans/roadmap.md): phases, lanes, sequential and parallel work.
- [Contributing](CONTRIBUTING.md): from plan to issue to PR, the briefing order, lane rules, branch names and commit conventions.

## Prerequisites

- Node 24 (see `.nvmrc`)
- pnpm 11: `corepack enable pnpm` installs the version `package.json` pins (corepack ships with Node 24; on Node 25 or newer, `npm i -g corepack` first, or see [pnpm's installation page](https://pnpm.io/installation))

pnpm is the only package manager. npm refuses to install or run anything: at the root it stops at the `workspace:` dependencies, and every package's `devEngines` names pnpm. A `preinstall` guard stops yarn and bun.

## Commands

Run from the repository root. On a fresh clone start with `pnpm bootstrap`: it checks Node and pnpm, runs `pnpm install`, makes sure the Chromium headless shell, the Electron binary and the GM soundfont are in place, and prints the next commands. It is safe to re-run. (Not `pnpm setup`, which is a pnpm built-in that edits your shell profile.)

```
pnpm bootstrap      # first step on a fresh checkout; idempotent
```

```
pnpm lint           # ESLint, including the package boundary rules; fails on any warning
pnpm typecheck      # tsc -b across every package, incremental
pnpm test           # Vitest, every package as its own project
pnpm test:watch
pnpm format         # Prettier; format:check verifies without writing
pnpm bench          # the roadmap's budgets, measured one file at a time
pnpm dev            # the web app in the browser, Vite dev server with hot reload
pnpm build          # production build of the web app into apps/web/dist
pnpm desktop:dev    # the Electron app around the same web core; the renderer hot-reloads, main and preload restart the app
pnpm desktop:build  # fetches the GM sound bank, electron-vite build, then electron-builder for the current platform
pnpm desktop:smoke  # launches the packaged app, opens a fixture, plays it and copies to the clipboard
pnpm check:files    # the real-file pass over fixtures/ and local-tabs/ (docs/reference/player-checklist.md)
pnpm e2e            # the player flows: Playwright Test against the production build (vite preview) in headless Chromium; needs pnpm sounds:fetch
```

`pnpm --filter @reprise/web preview` serves the last build.

`pnpm desktop:build` writes installers for the machine's own architecture to `apps/desktop/release/`: on macOS a `.dmg` and a `.zip`, on Windows an NSIS installer. Releases ([how](docs/reference/release.md)) carry arm64 for macOS (Apple silicon only) and x64 for Windows. The builds are unsigned; the first-launch steps are in [Install](#install).

`pnpm install` also downloads the headless Chromium shell (about 100 MB) that the `audio` tests run in. `pnpm exec playwright install chromium` adds the full browser, needed only to watch those tests with `--browser.headless=false`, or the player flows with `pnpm e2e --headed` or `--ui`. `pnpm bootstrap` downloads the Electron binary up front; without it, the first `pnpm desktop:dev` or `pnpm desktop:build` does.
