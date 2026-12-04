#!/usr/bin/env bash
# pi-sidekick gate (runs at the repo root, which is the package root)
# Usage: scripts/check.sh [--quick]
set -euo pipefail

cd "$(dirname "$0")/.."
QUICK="${1:-}"

# Slot 1: Type checking
echo "== 1/7 typecheck =="
npx tsc -p . --noEmit
echo "  typecheck: OK"

# Slot 2: Unit tests (compiled output, no test framework dependency)
echo "== 2/7 unit tests =="
npm run compile >/dev/null
node --test "test/**/*.test.js"
echo "  tests: OK"

# Slot 3: Build
echo "== 3/7 build =="
npx tsc -p .
test -f dist/extension.js
echo "  build: OK"

# Slot 4: Compile-time asset tracking
echo "== 4/7 compile-time inputs are tracked =="
untracked_leaks="$(git ls-files --others --exclude-standard | grep -iE '(^|/)(\.env|\.env\..*|.*\.pem|.*\.key|.*\.p12|id_rsa.*)$' || true)"
if [ -n "$untracked_leaks" ]; then
  echo "$untracked_leaks" | sed 's/^/  X sensitive untracked: /'
  echo "FAIL: sensitive untracked files found"
  exit 1
fi
echo "  asset tracking: OK"

# --- Fast Loop Exit Boundary ---
if [ "$QUICK" = "--quick" ]; then
  echo "fast checks passed; manifest, smoke and clean-clone skipped (--quick)"
  exit 0
fi

# Slot 5: Package manifest integrity
echo "== 5/7 manifest integrity =="
[ -f "README.md" ] || { echo "FAIL: README.md missing"; exit 1; }
[ -f "package.json" ] || { echo "FAIL: package.json missing"; exit 1; }
node -e "require('./package.json').main" >/dev/null || {
  echo "FAIL: package.json has no main"
  exit 1
}
head -n 1 README.md | grep -q '^> \*Architected and directed by Human Intelligence' || {
  echo "FAIL: README.md line 1 must be the workspace epigraph"
  exit 1
}
echo "manifest: OK"

# Slot 6: Smoke / runtime test
echo "== 6/7 smoke / runtime test =="
node --check dist/extension.js
test -f dist/pi/sessions.js
echo "smoke test: OK"

# Slot 7: Clean-clone sandbox. Standalone (this package is the repo root),
# `git clone .` verifies the committed state. Embedded as a monorepo
# package, the parent repo owns the clean-clone contract (Tier 2 slot 5),
# so cloning `.` here would clone the parent, not this package.
echo "== 7/7 clean-clone sandbox =="
if [ "$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)" != "$(pwd -P)" ]; then
  echo "  embedded package: clean-clone covered by parent repo gate; skipped"
  echo "lane: OK"
  exit 0
fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git clone -q . "$tmp/clone"
(
  cd "$tmp/clone"
  npm ci --no-audit --no-fund
  [ -f "scripts/check.sh" ] || {
    echo "FAIL: gate missing in clean clone"
    exit 1
  }
  [ -f "README.md" ] || {
    echo "FAIL: README.md missing in clean clone"
    exit 1
  }
  node -e "require('./package.json').main" >/dev/null || {
    echo "FAIL: package.json has no main"
    exit 1
  }
  ./scripts/check.sh --quick
)
echo "  clean clone: OK"

echo "lane: OK"
