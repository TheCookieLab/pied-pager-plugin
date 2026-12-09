#!/usr/bin/env bash
# Pied Pager setup: installs the plugin's dependencies and hooks it into every agent it finds
# (Oh My Pi and Pi). Safe to run again after every update.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

say() { printf '%s\n' "$*"; }
step() { printf '\n%s\n' "$*"; }

say "📟 Setting up Pied Pager from $DIR"

step "📦 Installing dependencies…"
if command -v bun >/dev/null 2>&1; then
	bun install --frozen-lockfile >/dev/null 2>&1 || bun install
elif command -v npm >/dev/null 2>&1; then
	npm install --omit=dev --no-audit --no-fund --loglevel=error
else
	say "   Pied Pager needs Bun (https://bun.sh) or Node.js with npm. Install one, then run this again."
	exit 1
fi
say "   Done."

found=0
failed=()

if command -v omp >/dev/null 2>&1; then
	found=1
	step "🥧 Oh My Pi"
	omp_ok=1
	# Before Pi support the plugin was called pied-pager-omp. Left installed, it registers `ask` a
	# second time, so it has to go before the new one is linked.
	if ! plugins="$(omp plugin list --json 2>&1)"; then
		say "   ⚠️  Couldn't list your Oh My Pi plugins, so Pied Pager can't check for the old pied-pager-omp:"
		say "$plugins" | sed 's/^/      /'
		omp_ok=0
	elif printf '%s' "$plugins" | grep -Eq '"name": *"pied-pager-omp"'; then
		if out="$(omp plugin uninstall pied-pager-omp 2>&1)"; then
			say "   Removed the old pied-pager-omp."
		else
			say "   ⚠️  Couldn't remove the old pied-pager-omp, so Pied Pager isn't linked (both would answer ask):"
			say "$out" | sed 's/^/      /'
			omp_ok=0
		fi
	fi
	if [ "$omp_ok" -eq 1 ]; then
		if out="$(omp plugin link "$DIR" 2>&1)"; then
			say "   Linked. Restart your Oh My Pi windows to pick it up."
		else
			say "   ⚠️  Linking didn't work:"
			say "$out" | sed 's/^/      /'
			omp_ok=0
		fi
	fi
	[ "$omp_ok" -eq 1 ] || failed+=("Oh My Pi")
fi

if command -v pi >/dev/null 2>&1; then
	found=1
	step "🥧 Pi"
	if out="$(pi install "$DIR" 2>&1)"; then
		say "   Installed. Restart Pi, or run /reload in it."
	else
		say "   ⚠️  Installing didn't work:"
		say "$out" | sed 's/^/      /'
		failed+=("Pi")
	fi
fi

if [ "$found" -eq 0 ]; then
	step "🤔 Didn't find Oh My Pi (omp) or Pi (pi) on this computer's PATH."
	say "   Once one is installed, run this again, or hook it up yourself:"
	say "     omp plugin link $DIR"
	say "     pi install $DIR"
	exit 1
fi

if [ "${#failed[@]}" -gt 0 ]; then
	printf -v names '%s and ' "${failed[@]}"
	step "😵 Setup didn't finish for ${names% and }. Fix what's above, then run this again; it's safe to repeat."
	exit 1
fi

step "✨ All set. Next, in your agent: /pager pair, then scan the code with Pied Pager on your iPhone."
