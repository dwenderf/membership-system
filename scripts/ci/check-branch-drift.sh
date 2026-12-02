#!/usr/bin/env bash
#
# Reports content drift between `main` and `development`.
#
# Merging `main` into `development` must change nothing: every change on `main` has to already be
# in `development`'s code. Commit history may differ (squash merges and promotion merge commits
# make that normal); only the resulting files matter. This does an in-memory merge and compares the
# result's tree with `development`'s own tree. Equal trees mean no drift.
#
# Usage: scripts/ci/check-branch-drift.sh [development-ref] [main-ref]
#        (defaults: origin/development origin/main)
# Exit:  0 no drift, 1 drift or merge conflict. Needs git 2.38+ (merge-tree --write-tree).

set -uo pipefail

DEV="${1:-origin/development}"
MAIN="${2:-origin/main}"

dev_tree="$(git rev-parse "$DEV^{tree}")" || { echo "::error::cannot resolve $DEV"; exit 1; }
git rev-parse --verify --quiet "$MAIN^{commit}" >/dev/null || { echo "::error::cannot resolve $MAIN"; exit 1; }

merged="$(git merge-tree --write-tree "$DEV" "$MAIN" 2>&1)"
status=$?
merged_tree="$(printf '%s\n' "$merged" | head -n 1)"

if [ "$status" -ne 0 ]; then
  echo "::error::$MAIN conflicts with $DEV: merging it into $DEV is not clean, so the two have drifted."
  printf '%s\n' "$merged"
  exit 1
fi

if [ "$merged_tree" = "$dev_tree" ]; then
  echo "No content drift: merging $MAIN into $DEV would change nothing."
  exit 0
fi

echo "::error::Content drift: $MAIN has changes that $DEV does not. Merging $MAIN into $DEV would change:"
git diff --stat "$dev_tree" "$merged_tree"
echo
echo "Fix: open a PR from a branch cut from $DEV with $MAIN merged in, and merge it into development."
exit 1
