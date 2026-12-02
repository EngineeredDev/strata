#!/bin/sh
# Runs before `npm version` (and so `npm run release`): release only main, as
# it is on GitHub, with CI passing. npm version itself refuses a dirty tree.

set -eu

fail() {
  echo "release: $*" >&2
  exit 1
}

[ "$(git branch --show-current)" = main ] || fail "check out main first"
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] ||
  fail "main is not the same as origin/main: pull or push first"
npm run ci
