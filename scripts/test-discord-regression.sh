#!/usr/bin/env bash
set -euo pipefail
if (( $# > 1 )) || [[ $# = 1 && "$1" != --pr ]]; then
  echo 'Expected no arguments or --pr.' >&2
  exit 1
fi
bun run test:regression
bash scripts/run-regression-postgres.sh "$@"
env -i PATH="$PATH" HOME="$HOME" bun --no-env-file scripts/validate-radio-playback.ts --offline
