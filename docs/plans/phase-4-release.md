# Phase 4: Release `[S]`

Serial, done by the lead. **Order (owner, 2026-11-20):** phase 5 ([phase-5-owner-picks.md](phase-5-owner-picks.md)) lands first, then WP-100 audits the finished UI, then the release candidate is cut, then WP-103 takes its final measurement on that candidate, then WP-104. WP-101 (#312) is the shortcut map the phase 5 layout builds on and runs in wave 1 of phase 5; it keeps its Release milestone and `phase:4` label. WP-102 is not affected.

**Note, 2026-12-02:** the owner dropped the release candidate tag for v1.0.0 ("skip the RC, go"). The steps the candidate gave are kept without a tag: a hand run of `release.yml` on `main` builds and smokes both installers, the owner tries the Mac build from that run, WP-103 measures `main` at the commit the hand run packaged (#541 pick 51), then `v1.0.0` is tagged. Where the work packages below say "release candidate", read that hand run. [release.md](../reference/release.md) describes the path and keeps `-rc.N` as an optional step.

Exit condition: v1 tagged, macOS and Windows installers attached to a GitHub Release, the light theme audited, the shortcut map complete.

---

## WP-100: Light theme audit

- **Size**: S · **Blocked by**: the Phase 5 milestone ([phase-5-owner-picks.md](phase-5-owner-picks.md))
- **Packages**: `apps/web`

**Deliverables**

- Every screen and panel reviewed in the light theme: contrast of score ink on paper, cursor and selection visibility, mixer and panel chrome, dialogs, toasts, the print view. Fixes applied to tokens, not to components, wherever possible.
- Screenshots of each screen in both themes attached to the PR.

**Acceptance criteria**

- No component references a raw color; a token grep in CI confirms it.

## WP-101: Command palette and shortcut map

- **Size**: S · **Blocked by**: all phase 3 checkpoints · runs in wave 1 of phase 5
- **Packages**: `apps/web`, `docs/reference`

**Deliverables**

- Every command in the registry has a palette entry, a category and a shortcut where Guitar Pro has one; conflicts resolved; `docs/reference/keyboard-shortcuts.md` generated from the registry by a script so it cannot drift.
- A shortcuts cheat-sheet dialog in the app from the same data.

**Acceptance criteria**

- A test asserts no two commands share a shortcut in the same context and that the reference doc is up to date.

## WP-102: Windows build and release workflow

- **Size**: M · **Blocked by**: all phase 3 checkpoints
- **Packages**: `apps/desktop`, `.github/workflows`

**Deliverables**

- `release.yml` completed: on a `v*` tag, build on macOS and Windows runners with electron-builder, attach the dmg, zip and nsis installers to a GitHub Release with generated notes; unsigned, with the right-click-Open note in the release body.
- A Windows smoke test on the runner: launch the built app, open a fixture, exit cleanly.
- Version bumped from the tag; the app shows its version in the About dialog.
- Hardening before the first public installer: Electron fuses set in an `afterPack` hook through `@electron/fuses` (`RunAsNode`, `EnableNodeCliInspectArguments` and `EnableNodeOptionsEnvironmentVariable` off, `OnlyLoadAppFromAsar` on), `app.enableSandbox()` before `ready`, and an app icon for both platforms. Notes from #93:
  - `GrantFileProtocolExtraPrivileges` is already off, in the `electronFuses` block of `apps/desktop/electron-builder.yml`: since #93 nothing loads from `file://`. Measured: with it off, a `file://` build does not start, and the `reprise://` build plays.
  - electron-builder 26's `electronFuses` option, which #93 uses, can carry the other fuses instead of an `afterPack` hook. With `identity: null`, electron-builder skips signing, so it needs `resetAdHocDarwinSignature: true` on arm64, which that block sets.
  - The CSP's `'self'` is `reprise://app`, and `apps/desktop/src/main/app-protocol.ts` can send the policy as a header on `text/html` responses. The audio ticker's blob worker needs `worker-src blob:`.
  - `EnableNodeCliInspectArguments` off stops Playwright's `_electron.launch` (measured: it times out), so `pnpm desktop:smoke` needs a build without that fuse, or another way in (the e2e suite runs on the web build, ADR-0025).
- A Content-Security-Policy on the renderer. A `script-src` without `'unsafe-inline'` blocks the inline theme bootstrap in `apps/web/index.html` and brings back the dark flash for light-theme users: either hash that script in the policy or move it to a classic (non-module) script file, with a test pinning whichever is chosen, as `theme.test.ts` pins the bootstrap today.
- Local `pnpm desktop:build` packages the host architecture only; CI builds both macOS architectures and Windows.

**Acceptance criteria**

- A `v1.0.0-rc.1` tag produces a release with three installers; the macOS one runs on Tomer's machine.

## WP-103: Budgets final

- **Size**: S · **Blocked by**: the Phase 5 milestone ([phase-5-owner-picks.md](phase-5-owner-picks.md)), and the release candidate, which is cut after WP-100
- **Packages**: tests

**Deliverables**

- The budgets table in the roadmap reconciled with measured values after all checkpoints; any budget that is now comfortably met is tightened; the benchmark runs on every PR.

**Acceptance criteria**

- Budgets pass on `main` at the end of phase 5, and the final measurement is taken on the release candidate.

## WP-104: v1 release

- **Size**: S · **Blocked by**: WP-100, WP-101, WP-102, WP-103
- **Packages**: `docs`, root

**Deliverables**

- `v1.0.0` tag; the root README updated with screenshots and install instructions; `docs/plans/roadmap.md` marked with what shipped and a pointer to a new `phase-6-after-v1.md` listing the deferred items from `scope-v1.md` as candidates.
- The player checklist from WP-054 run one last time on the release build.

**Acceptance criteria**

- The release page has installers, notes and screenshots, and Tomer has learned a song on it.
