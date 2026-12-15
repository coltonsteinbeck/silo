#!/usr/bin/env bash
set -euo pipefail
if (( $# > 1 )) || [[ $# = 1 && "$1" != --pr ]]; then
  echo 'Expected no arguments or --pr.' >&2
  exit 1
fi
head=$(git rev-parse HEAD)
bun run test:regression
if [[ $# = 1 ]]; then
  bash scripts/run-regression-postgres.sh --pr
else
  receipt=$(node scripts/verify-postgres.mjs) || { echo 'PostgreSQL verification failed.' >&2; exit 1; }
fi
env -i PATH="$PATH" HOME="$HOME" bun --no-env-file scripts/validate-radio-playback.ts --offline
if [[ $# = 0 ]]; then
  printf '%s' "$receipt" | node scripts/verify-postgres.mjs --check "$head"
  printf '%s\n' "$receipt"
fi
