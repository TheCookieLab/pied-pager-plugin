#!/usr/bin/env bash
# Publishes plugin/ to npm as `pied-pager` from this computer, then tags the release.
#
#   plugin/scripts/publish.sh            publish package.json's version, push plugin-v<version>, sync the mirror
#   plugin/scripts/publish.sh --dry-run  every check, then `npm publish --dry-run`; no tag
#
# Run it from an up-to-date, clean main after the version bump has merged, signed in to npm
# (`npm login`).
# `npm publish` runs the gate first (prepublishOnly) and asks for your one-time code.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

mode="${1:-publish}"
case "$mode" in publish | --dry-run) ;; *) echo "Usage: $0 [--dry-run]" >&2; exit 2 ;; esac
fail() { echo "🚧 $*" >&2; exit 1; }

name="$(node -p 'require("./package.json").name')"
version="$(node -p 'require("./package.json").version')"
tag="plugin-v$version"
echo "📟 Publishing $name $version"

git fetch --quiet origin main --tags
[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || fail "Publish from main (this is $(git rev-parse --abbrev-ref HEAD))."
[ -z "$(git status --porcelain)" ] || fail "The working tree has changes. Commit or stash them first."
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || fail "main isn't the same as origin/main. Pull (or push) first."
! git rev-parse --quiet --verify "refs/tags/$tag" >/dev/null || fail "Tag $tag already exists. Bump the version in a PR first."
grep -Eq "^## \[?${version//./\\.}\]?( |$)" CHANGELOG.md || fail "CHANGELOG.md has no \"## $version\" section. Rename Unreleased to $version - <date> in the version bump PR."
if published="$(npm view "$name@$version" version 2>/dev/null)" && [ -n "$published" ]; then
	fail "$name $version is already on npm. Bump the version in a PR first."
fi

sudo/build.sh --check

if [ "$mode" = "--dry-run" ]; then
	npm publish --dry-run --access public
	echo "✅ Dry run done: nothing published, no tag."
	exit 0
fi

npm whoami >/dev/null 2>&1 || fail "Not signed in to npm. Run \`npm login\`, then this again."
npm publish --access public
git tag -a "$tag" -m "Pied Pager plugin $version"
git push origin "$tag"
echo "✅ Published $name $version and pushed $tag: https://www.npmjs.com/package/$name"

# The public mirror (github.com/TheCookieLab/pied-pager-plugin) follows every release. Its script
# lives outside plugin/, so a copy of this file in the mirror skips this step.
mirror="$(git rev-parse --show-toplevel)/scripts/mirror-plugin.sh"
if [ -x "$mirror" ]; then
	"$mirror" || echo "🚧 npm has $version, but the mirror didn't sync. Fix what it said, then run scripts/mirror-plugin.sh." >&2
fi
