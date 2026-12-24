#!/bin/sh
# Every check in the repo, from a fresh copy. Dispatch runs this before it adds
# a job's work to the shared branch, so it has to pass at the end of every job.
set -e
cd "$(dirname "$0")"
npm ci --silent
npm run check
if [ -f practice-app/package.json ]; then
  cd practice-app
  npm ci --silent
  npm run check
fi
