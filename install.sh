#!/bin/sh
# Install the strata binary from a GitHub release.
#
#   curl -fsSL https://raw.githubusercontent.com/EngineeredDev/strata/main/install.sh | sh
#
# Settings, as environment variables:
#   STRATA_VERSION      a release tag like v0.2.0 (default: the latest release)
#   STRATA_INSTALL_DIR  where to put it (default: ~/.local/bin)
#   STRATA_NO_ST=1      don't link the short name `st`

set -eu

REPO="EngineeredDev/strata"

say() { printf '%s\n' "$*" >&2; }
fail() {
  say "strata install: $*"
  exit 1
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    fail "needs curl or wget"
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    fail "needs sha256sum or shasum to check the download"
  fi
}

target() {
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "no build for $(uname -s); download one from https://github.com/$REPO/releases" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) fail "no build for $(uname -m)" ;;
  esac
  # A shell running under Rosetta reports x86_64 on an Apple silicon Mac
  if [ "$os" = darwin ] && [ "$arch" = x64 ] &&
    [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi
  echo "$os-$arch"
}

main() {
  asset="strata-$(target)"
  version="${STRATA_VERSION:-latest}"
  case "$version" in
    latest) base="https://github.com/$REPO/releases/latest/download" ;;
    v*) base="https://github.com/$REPO/releases/download/$version" ;;
    *) base="https://github.com/$REPO/releases/download/v$version" ;;
  esac
  dir="${STRATA_INSTALL_DIR:-$HOME/.local/bin}"

  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT

  say "Downloading $asset ($version)"
  download "$base/$asset" "$tmp/$asset" || fail "couldn't download $base/$asset"
  download "$base/SHA256SUMS" "$tmp/SHA256SUMS" || fail "couldn't download $base/SHA256SUMS"

  expected="$(awk -v f="$asset" '$2 == f { print $1 }' "$tmp/SHA256SUMS")"
  [ -n "$expected" ] || fail "SHA256SUMS has no entry for $asset"
  [ "$(sha256 "$tmp/$asset")" = "$expected" ] || fail "checksum mismatch for $asset"

  mkdir -p "$dir"
  chmod 755 "$tmp/$asset"
  mv -f "$tmp/$asset" "$dir/strata"
  say "Installed $dir/strata ($("$dir/strata" --version))"

  if [ "${STRATA_NO_ST:-}" != 1 ]; then
    existing="$(command -v st 2>/dev/null || true)"
    if [ -z "$existing" ] || { [ "$existing" = "$dir/st" ] && [ -L "$dir/st" ]; }; then
      ln -sf strata "$dir/st"
      say "Linked $dir/st -> strata"
    else
      say "Skipped the short name: \`st\` is already $existing"
    fi
  fi

  case ":$PATH:" in
    *":$dir:"*) ;;
    *) say "Add $dir to your PATH, e.g.: echo 'export PATH=\"$dir:\$PATH\"' >> ~/.zshrc" ;;
  esac
}

main "$@"
