#!/usr/bin/env bash
# The plugin's gate: everything that has to pass before plugin/ changes merge or ship.
# Runs on this computer, not on hosted CI. Needs Bun, plus Node.js 22+ with npm (the Pi
# end-to-end tests start Pi on Node, and one packs and installs the npm package) and a C compiler
# for Remote Sudo's module (Xcode on a Mac; cc and libssl-dev on Linux).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

for tool in bun node npm cc; do
	command -v "$tool" >/dev/null 2>&1 || { echo "🚧 The plugin gate needs $tool on PATH." >&2; exit 1; }
done

echo "🚦 Plugin gate"
echo "📦 bun install --frozen-lockfile"
bun install --frozen-lockfile >/dev/null
echo "🧪 Unit tests"
bun run test
echo "🔌 Integration tests (the hub, setup.sh, Pi on Node, Oh My Pi, the packed npm package)"
bun run test:integration
echo "🔎 Type check"
bunx tsc --noEmit
echo "✅ Plugin gate passed"
