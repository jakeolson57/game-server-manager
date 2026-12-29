#!/bin/bash
# Every check in one place. CI (.github/workflows/checks.yml) runs this on
# each push and PR; run it by hand before pushing:
#
#   bash scripts/check_all.sh
#
# Parses every JS and shell file, runs the release guardrails
# (scripts/guardrails.js), then the test suite. Runs everything
# even after a failure and exits non-zero if anything failed. Needs only
# Node 22 and git: no Docker, network or npm packages.

set -u
cd "$(dirname "$0")/.."

failed=()
step() { # step <name> <command...>
  local name="$1"; shift
  echo; echo "== $name"
  if "$@"; then echo "-- ok: $name"; else echo "-- FAILED: $name"; failed+=("$name"); fi
}
each_file() { # each_file <pattern> <command...>: run it on every file git knows or would add
  local pattern="$1" bad=0 n=0 f; shift
  while IFS= read -r -d '' f; do
    [ -f "$f" ] || continue
    n=$((n + 1)); "$@" "$f" || { echo "  failed: $f"; bad=1; }
  done < <(git ls-files -co --exclude-standard -z "$pattern")
  echo "  $n file(s) checked"
  [ "$n" -gt 0 ] && [ "$bad" -eq 0 ]
}

step "node --check (all JS)" each_file '*.js' node --check
step "bash -n (all shell)"   each_file '*.sh' bash -n
step "guardrails"            node scripts/guardrails.js
step "tests"                 npm test

echo
if [ ${#failed[@]} -eq 0 ]; then echo "ALL CHECKS PASSED"; exit 0; fi
echo "FAILED: ${failed[*]}"; exit 1
