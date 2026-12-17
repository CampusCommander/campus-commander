#!/usr/bin/env bash
# Write the Nx comparison base for the Forgejo release gate to GITHUB_ENV.
#
# A release head is the reviewed commit plus a merge of main. On a branch,
# compare from the merge base with main so the card's own commits stay in
# range. On main, compare from the previous tip in the push event, with HEAD^
# as the fallback.
set -euo pipefail

: "${GITHUB_ENV:?GITHUB_ENV is not set}"

case "${GITHUB_REF:-}" in
  refs/heads/main)
    if [ -n "${BASE_REVISION:-}" ] && git cat-file -e "${BASE_REVISION}^{commit}" 2>/dev/null; then
      echo "NX_BASE=$BASE_REVISION" >> "$GITHUB_ENV"
    else
      echo "NX_BASE=$(git rev-parse HEAD^)" >> "$GITHUB_ENV"
    fi
    ;;
  *)
    if ! base="$(git merge-base HEAD origin/main)" || [ -z "$base" ]; then
      echo "cannot select NX_BASE: merge base of HEAD with origin/main not found for ${GITHUB_REF:-an unset ref}" >&2
      exit 1
    fi
    echo "NX_BASE=$base" >> "$GITHUB_ENV"
    ;;
esac