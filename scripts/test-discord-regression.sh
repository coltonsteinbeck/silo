#!/usr/bin/env bash
set -euo pipefail
if (( $# > 1 )) || [[ $# = 1 && "$1" != --pr ]]; then
  echo 'Expected no arguments or --pr.' >&2
  exit 1
fi
head=$(git rev-parse HEAD)
if [[ $# = 1 ]]; then
  # The disposable database is isolated from the environment-free Bun suite.
  # Always wait for database teardown, including when the suite fails.
  bash scripts/run-regression-postgres.sh --pr &
  database=$!
  status=0
  bun run test:regression || status=$?
  wait "$database" || status=$?
  if (( status != 0 )); then exit "$status"; fi
else
  bun run test:regression
  receipt=$(node scripts/verify-postgres.mjs) || { echo 'PostgreSQL verification failed.' >&2; exit 1; }
fi
env -i PATH="$PATH" HOME="$HOME" bun --no-env-file scripts/validate-radio-playback.ts --offline
if [[ $# = 0 ]]; then
  printf '%s' "$receipt" | node scripts/verify-postgres.mjs --check "$head"
  printf '%s\n' "$receipt"
fi
