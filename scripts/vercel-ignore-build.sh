#!/bin/sh
# Vercel "Ignored Build Step" (ignoreCommand).
# Exit 0 => skip the build; anything else => build.
#
# OCP's Vercel project only serves the frontend (root vercel.json builds
# frontend/), so skip deploys when nothing in frontend/ (or the root Vercel
# config) changed. Compare against the previous deployment's commit rather
# than HEAD^ so multi-commit PRs are handled correctly.
set -u

if [ -z "${VERCEL_GIT_PREVIOUS_SHA:-}" ]; then
  # No previous deployment to compare against: always build.
  exit 1
fi

# Fails open (nonzero => build) if the SHA is missing from the local clone.
git diff --quiet "$VERCEL_GIT_PREVIOUS_SHA" HEAD -- frontend vercel.json
