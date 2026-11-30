# ADR-0029: Drop Intel Mac (mac-x64) support

- **Status**: Accepted
- **Date**: 2026-12-01
- **Deciders**: the owner, in #538 ("let's drop all support of intel mac")

## Context

The planned audio import feature (an audio file or a YouTube page to tab) runs its models through
`onnxruntime-node`. Since 1.24 that package ships no macOS x64 binary. Checked on the npm tarballs
on 2026-12-01:

| Version | `darwin/arm64` | `darwin/x64` |
| ------- | -------------- | ------------ |
| 1.23.2  | yes            | yes          |
| 1.31.1  | yes            | no           |

Keeping Intel Macs would mean pinning an old runtime for one architecture, or a much slower
WebAssembly fallback. `package (mac-x64)` is also the slowest packaging job and the only one that
ran after the merge instead of before it.

## Decision

Reprise ships for macOS on Apple silicon (`mac-arm64`) and for Windows x64 only. `release.yml`
packages those two targets on every trigger, and a release carries three files: the arm64 `.dmg`
and `.zip` and the Windows setup. The install notes say Reprise needs a Mac with Apple silicon.

This reverses the earlier promise of an Intel build ([phase 0 plan](../plans/phase-0-foundation.md)),
which is left as written. The generic `darwin` + `x64` handling in `scripts/desktop/fuses.ts` stays:
it only matters to a local `pnpm desktop:build` on an Intel host.

## Alternatives considered

- **Pin `onnxruntime-node` 1.23.2 for darwin/x64 only.** Rejected: two runtime versions with
  different model support, and a pin that never moves.
- **The WebAssembly runtime on Intel.** Rejected: much slower, and a second code path to test.
- **Keep shipping an x64 build without audio import.** Rejected: a feature split by architecture,
  and the slowest packaging job kept for a shrinking platform.

## Consequences

- The post-merge duty to check the `Release` run on `main` for a red `package (mac-x64)` goes away.
- The minimum macOS version is not decided here; it is decided with the audio import feature
  (`onnxruntime-node` 1.31.1 needs macOS 14.0, Electron 45 allows 13.0).
- No release has carried an x64 build yet, so no installed copy is left without updates.

## Related

- #538, the issue.
- [ADR-0003](0003-desktop-only-electron.md)
- [Phase 0 plan](../plans/phase-0-foundation.md), which promised the Intel build.
