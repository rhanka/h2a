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
