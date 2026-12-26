# Apache-2.0 branch report

- Base: `origin/main` at `f21589e62`.
- Replaced three existing LICENSE files, added four more, and added root and package NOTICE files.
- Updated 15 package manifests, two plugin manifests, four active npm lockfiles (license fields only), and two READMEs. No tracked Cargo manifests.
- Included LICENSE and NOTICE in all six publishable package file lists.
- Excluded project-only license metadata from the Focus app fingerprint so the packaged artifact and client version stay valid.
- Recorded exclusions and evidence in [the licensing inventory](../docs/licensing/apache-2.0-inventory.md). Copied upstream notices into the affected package NOTICE files.
- Exclusions include copied upstream code, BPMN renderers and OFL fonts, third-party content in generated web bundles, and frozen npm and native archives.
- Contributors: no external human authors among 6,317 base commits. Excluded the two owner aliases and Dependabot.
- Open: complete bundle and archive attributions, BPMN font and metrics provenance and watermark display, copied Engram and session-agent licensing, fixture rights, and missing lockfile license metadata.
- Verified exact license bytes, the npm pack lists, lockfile-only license changes, plugin/package version sync, and the checked-in Focus app artifact.
- Versions and `.track/` are unchanged. No install, push, or publish.

## PR #1273 CI follow-up

- Reviewed all 16 failing job logs. The dry-run publish rehearsal, candidate build, portable Focus job, and both bulk qualifications stopped on the stale dossier. All six failing cases in each bulk job traced back to that check. Both build-and-test jobs, all eight Node shards, and the npm-test trust root stopped at the bulk qualification prerequisite. The portable Focus upload also reported missing metrics after the check stopped the job. No independent failure surfaced in these logs. [PR checks](https://github.com/rhanka/h2a/pull/1273/checks)
- Regenerated the Svelte dossier with lockfile installs and lifecycle scripts disabled. The validator and diagram view diffs are byte-for-byte Apache-2.0 banner replacements, with third-party notices and executable bytes preserved. The regenerated Svelte HTML differed only in generated scope and hydration IDs, so the checked-in HTML was retained byte for byte. The renderer manifests changed only in hashes affected by the license update, including the Vue manifest's shared validator hash.
- Verified the dossier, packaged Focus app, byte-for-byte Focus vendor comparison, Design System vendor and inline copies, Engram Live mirrors, MCP descriptor, and registry entries. The Vue runtime HTML and validator hashes agree. The standalone Vue source check still reports the pre-existing `src/style.css` mismatch, confirmed against the pre-license revision. A test rebuild changed only the Vue stylesheet in its HTML, and that unrelated delta was excluded.
- Used `nice -n 19` and `ionice -c 3` for installs and builds, with a 47,500 MiB free-space floor on `/home`. Removed all installed `node_modules` and build scratch files. The fix is committed locally. No push or publish.
