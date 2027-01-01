#!/bin/bash
# Builds Remote Sudo's module for every Mac and signs it. Needs a Mac with Xcode and our Developer ID
# certificate. The result, pam_piedpager.so and its .record, is committed: releases carry it as it is, so
# they can run anywhere. Run this again, and commit both files, whenever the module's source changes.
#
#   sudo/build.sh            build and sign
#   sudo/build.sh --check    fail unless the committed module was built from this source (npm releases need it).
#                            On a Mac it checks our signature too; so does setup.sh, on every install.
#
# PIED_PAGER_SIGN_IDENTITY picks the certificate (default: "Developer ID Application"); "-" signs for this
# Mac only, which setup.sh refuses. Such a build gets no .record, so it can't be released.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
fail() { echo "🚧 $*" >&2; exit 1; }

sources=(message.h message.c verify.h verify_apple.c pam_piedpager.c build.sh)
hash() { { shasum -a 256 2>/dev/null || sha256sum; } | cut -c1-64; }
# What the module was built from, and the module itself.
record() { printf 'source %s\nmodule %s\n' "$(cat "${sources[@]}" | hash)" "$(hash <pam_piedpager.so)"; }
is_ours() {
	codesign --verify --strict -R='identifier "com.thecookielab.piedpager.sudo" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "76CB62Z6YG"' pam_piedpager.so
}

if [ "${1:-}" = "--check" ]; then
	[ -f pam_piedpager.so ] && [ -f pam_piedpager.so.record ] || fail "No signed sudo module. Run sudo/build.sh on a Mac and commit what it makes."
	[ "$(cat pam_piedpager.so.record)" = "$(record)" ] || fail "The sudo module doesn't match its source. Run sudo/build.sh on a Mac and commit what it makes."
	if [ "$(uname)" = Darwin ]; then
		is_ours || fail "The sudo module isn't signed with our Developer ID. Run sudo/build.sh again."
		for arch in arm64e arm64 x86_64; do lipo pam_piedpager.so -verify_arch "$arch" || fail "The sudo module has no $arch part."; done
	fi
	echo "✅ The sudo module is signed and up to date."
	exit 0
fi

[ "$(uname)" = Darwin ] || fail "Remote Sudo's module is built on a Mac."
rm -f pam_piedpager.so pam_piedpager.so.record
clang -std=c11 -Wall -Wextra -Wshadow -Wconversion -Werror -O2 -fvisibility=hidden -fstack-protector-strong -D_FORTIFY_SOURCE=2 \
	-mmacosx-version-min=14.0 -arch arm64e -arch arm64 -arch x86_64 -bundle -o pam_piedpager.so \
	message.c verify_apple.c pam_piedpager.c -framework Security -framework CoreFoundation -lpam
identity="${PIED_PAGER_SIGN_IDENTITY:-Developer ID Application}"
timestamp=--timestamp
[ "$identity" != "-" ] || timestamp=--timestamp=none
codesign --force --sign "$identity" --identifier com.thecookielab.piedpager.sudo --options runtime "$timestamp" pam_piedpager.so
if [ "$identity" != "-" ]; then
	is_ours || fail "Signed, but not with our Developer ID."
	record >pam_piedpager.so.record
fi
echo "✅ Built $(pwd)/pam_piedpager.so ($(lipo -archs pam_piedpager.so))"
