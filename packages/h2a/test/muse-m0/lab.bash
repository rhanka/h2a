#!/bin/bash
# Offline entry point only. Reject all guest and live-stage verbs.
set -euo pipefail
umask 077
[[ $# == 1 && $1 == offline ]] || { echo not_ready >&2; exit 64; }
cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")"
sha256sum --check --status SHA256SUMS
root=$(cd -P ../../../.. && pwd)
[[ ! -L "$root/tmp" ]]
mkdir -p -- "$root/tmp"
base=$(mktemp -d "$root/tmp/m0-lab.XXXXXXXXXXXXXXXX")
[[ -O $base && $(realpath -e -- "$base") == "$base" ]]
cleanup() {
  # Unknown entries are a stop, including on test failure.
  rmdir -- "$base"/{home,config,data,state,cache,run,scratch,store}
  rmdir -- "$base"
}
mkdir -m 700 -- "$base"/{home,config,data,state,cache,run,scratch,store}
trap cleanup EXIT
# Keep the selected Node executable when clearing the CI toolchain PATH.
node_bin=$(realpath -e -- "$(type -P node)")
env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME="$base/home" \
  XDG_CONFIG_HOME="$base/config" XDG_DATA_HOME="$base/data" \
  XDG_STATE_HOME="$base/state" XDG_CACHE_HOME="$base/cache" XDG_RUNTIME_DIR="$base/run" \
  TMPDIR="$base/scratch" TMP="$base/scratch" TEMP="$base/scratch" \
  H2A_MCP_CENTRAL=0 H2A_MESSAGE_BACKEND=local H2A_ROOT="$base/store" \
  H2A_NATIVE_SOCKET="$base/run/absent.sock" CARGO_BUILD_JOBS=2 \
  nice -n 19 timeout 120 prlimit --core=0 --cpu=110 -- \
  "$node_bin" --test --test-concurrency=2 offline.test.mjs
