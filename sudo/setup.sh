#!/bin/bash
# Turns Remote Sudo on or off on this Mac. `/pager sudo setup` and `/pager sudo off` print the exact command.
#
#   sudo /bin/bash setup.sh install --host-id ID --host-name NAME --socket PATH --key HEX
#   sudo /bin/bash setup.sh remove
#   /bin/bash setup.sh check          (no sudo) prints: off | on <key fingerprint> | repair <what's wrong>
#
# It adds one line to /etc/pam.d/sudo_local (Apple's place for additions to sudo) and two files in
# /Library/PiedPager, all owned by root. It never edits /etc/pam.d/sudo or /etc/sudoers. If anything goes
# wrong it puts back what was there.
#
# The order matters: a line that names a missing module stops sudo from working at all. So the module goes in
# before the line, and the line comes out before the module.
set -uo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
umask 022

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
mode="${1:-}"
[ $# -eq 0 ] || shift
prefix="" # tests work in a folder of their own instead of /
host_id="" host_name="" socket="" key=""
say() { printf '%s\n' "$*"; }
fail() { printf '🚧 %s\n' "$*" >&2; exit 1; }
while [ $# -gt 0 ]; do
	[ $# -ge 2 ] || fail "$1 needs a value. Copy the whole command from /pager sudo."
	case "$1" in
	--host-id) host_id="$2" ;;
	--host-name) host_name="$2" ;;
	--socket) socket="$2" ;;
	--key) key="$2" ;;
	--test-root) prefix="$2" ;;
	*) fail "Don't know $1. Copy the whole command from /pager sudo." ;;
	esac
	shift 2
done

team="76CB62Z6YG"
identifier="com.thecookielab.piedpager.sudo"
library="$prefix/Library/PiedPager"
module="$library/pam_piedpager.so"
settings="$library/sudo.conf"
created="$library/created-sudo_local" # there when sudo_local didn't exist before us
pam="$prefix/etc/pam.d/sudo_local"
mark="# pied-pager"
line="auth       sufficient     $module $mark"
if [ -n "$prefix" ]; then owner="$(id -u)"; else owner=0; fi

file_owner() { stat -c %u "$1" 2>/dev/null || stat -f %u "$1"; }
file_mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
owned_by_root() { # and nobody else can change it
	[ ! -L "$1" ] && [ "$(file_owner "$1")" = "$owner" ] || return 1
	local bits
	bits="$(file_mode "$1")"
	[ $((0$bits & 022)) -eq 0 ]
}
fingerprint() { # of a key in hex: eight groups of four, as the iPhone shows it
	printf "$(printf '%s' "$1" | sed 's/../\\x&/g')" | { "$prefix"/usr/bin/shasum -a 256 2>/dev/null || sha256sum; } |
		cut -c1-32 | sed 's/..../& /g; s/ $//'
}
is_ours() { # signed by us, whole, and built for sudo on this Mac
	"$prefix"/usr/bin/codesign --verify --strict -R="identifier \"$identifier\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$team\"" "$1" 2>/dev/null
}
plain_permissions() { # an access list could let someone else write where the mode says they can't
	[ -n "$prefix" ] || chmod -N "$1"
}
has_line() { [ -f "$pam" ] && grep -Fq "$mark" "$pam"; }

# What sudo says to a command with no password and no terminal, asked as the person who ran this.
sudo_says() { "$prefix"/usr/bin/su "$user" -c '/usr/bin/env LC_ALL=C /usr/bin/sudo -k -n /usr/bin/true' </dev/null 2>&1 | tail -n 1; }
sudo_works() { [ "$(sudo_says)" = "sudo: a password is required" ]; }

# Everyone else's blocks in the settings file.
other_users() {
	[ -f "$settings" ] || return 0
	awk -v uid="$uid" 'NR == 1 { next } $1 == "user" { mine = ($2 == uid) } !mine' "$settings"
}

put_file() { # put_file <from> <to> <mode>: in one move, so sudo never reads half a file
	cp "$1" "$2.pp-new" && chmod "$3" "$2.pp-new" && { [ -n "$prefix" ] || chown 0:0 "$2.pp-new"; } && plain_permissions "$2.pp-new" && mv -f "$2.pp-new" "$2"
}

without_line() { # sudo_local as others left it. Ours is normally first; the rest is kept byte for byte.
	if head -n 1 "$pam" | grep -Fq "$mark"; then tail -n +2 "$pam"; else cat "$pam"; fi | if tail -n +2 "$pam" | grep -Fq "$mark"; then grep -Fv "$mark"; else cat; fi
}

need_root() {
	[ -n "$prefix" ] || [ "$(uname)" = Darwin ] || fail "Remote Sudo is for Macs."
	[ -n "$prefix" ] || [ "$(id -u)" = 0 ] || fail "This needs sudo. Copy the whole command from /pager sudo."
	user="${SUDO_USER:-}"
	[ -n "$user" ] && [ "$user" != root ] || fail "Run it with sudo from your own account, not as root."
	uid="$(id -u "$user" 2>/dev/null)" && [ "$uid" != 0 ] || fail "Can't find the account $user."
	[ ! -L "$pam" ] || fail "$pam is a link, so something else manages it. Nothing was changed."
	[ ! -e "$pam" ] || [ -f "$pam" ] || fail "$pam isn't a file. Nothing was changed."
	grep -Eq '^auth[[:space:]]+include[[:space:]]+sudo_local' "$prefix/etc/pam.d/sudo" 2>/dev/null || fail "Sudo doesn't read sudo_local on this Mac. Remote Sudo needs macOS 14 or later. Nothing was changed."
}

# Remember all three files, and put them back unless `finished` is set by the time we leave.
finished=""
begin() {
	saved="$(mktemp -d "$prefix/private/var/tmp/pied-pager.XXXXXX")" || fail "Couldn't make a temporary folder. Nothing was changed."
	chmod 700 "$saved"
	local file
	for file in "$pam" "$module" "$settings" "$created"; do
		[ ! -e "$file" ] || cp -p "$file" "$saved/old-$(basename "$file")" || { rm -rf "$saved"; fail "Couldn't save $file. Nothing was changed."; }
	done
	had_library=""
	[ ! -d "$library" ] || had_library=1
	trap leave EXIT
	trap 'exit 1' HUP INT TERM
}
leave() {
	trap '' HUP INT TERM
	if [ -z "$finished" ]; then
		if roll_back; then
			say "↩️  Everything is back as it was."
		else
			say "🚨 Couldn't put everything back. Keep this window open. The saved files are in $saved; $pam is the one that matters."
			return
		fi
	fi
	rm -rf "$saved"
}
restore() {
	local old="$saved/old-$(basename "$1")"
	rm -f "$1.pp-new"
	if [ -e "$old" ]; then cmp -s "$old" "$1" || { cp -p "$old" "$1.pp-new" && mv -f "$1.pp-new" "$1"; }; else rm -f "$1"; fi
}
roll_back() {
	local old="$saved/old-sudo_local"
	if [ -e "$old" ] && grep -Fq "$mark" "$old"; then
		# The old line needs the old module in place first.
		restore "$module" && restore "$settings" && restore "$created" && restore "$pam"
	else
		restore "$pam" && restore "$module" && restore "$settings" && restore "$created" || return 1
		[ -n "$had_library" ] || rmdir "$library" 2>/dev/null || [ ! -d "$library" ]
	fi
}

install_it() {
	need_root
	printf '%s' "$host_id" | grep -Eq '^[A-Za-z0-9._:-]{1,128}$' && [ "$(printf '%s' "$host_id" | wc -l)" -eq 0 ] || fail "The host ID doesn't look right. Copy the whole command from /pager sudo."
	[ -n "$host_name" ] && [ "${#host_name}" -le 255 ] && [ "$(printf '%s' "$host_name" | tr -d '\000-\037\177' | wc -c)" -eq "${#host_name}" ] || fail "The computer's name can't be used. Copy the whole command from /pager sudo."
	case "$socket" in /*) ;; *) fail "The socket path doesn't look right. Copy the whole command from /pager sudo." ;; esac
	[ "${#socket}" -le 103 ] && [ "$(printf '%s' "$socket" | tr -d '\000-\037\177' | wc -c)" -eq "${#socket}" ] || fail "The socket path is too long. Set PIED_PAGER_HOME to a shorter folder."
	case "$key" in 04*[!0-9a-f]* | [!0]* | 0[!4]* | "") fail "The iPhone's key doesn't look right. Copy the whole command from /pager sudo." ;; esac
	[ "${#key}" -eq 130 ] || fail "The iPhone's key doesn't look right. Copy the whole command from /pager sudo."

	local folder
	for folder in "$prefix/" "$prefix/Library" "$prefix/etc/pam.d/"; do
		owned_by_root "$folder" || fail "$folder can be changed by someone other than root, so Remote Sudo can't be kept safe there. Nothing was changed."
	done
	[ ! -e "$library" ] || { [ -d "$library" ] && owned_by_root "$library"; } || fail "$library can be changed by someone other than root. Remove it, then try again."
	[ ! -e "$pam" ] || owned_by_root "$pam" || fail "$pam can be changed by someone other than root. Nothing was changed."
	sudo_works || fail "Sudo doesn't ask for a password here (it said: $(sudo_says)), so Remote Sudo has nothing to add. Nothing was changed."

	begin
	cp "$here/pam_piedpager.so" "$saved/module" 2>/dev/null || fail "This copy of Pied Pager has no sudo module. Install the plugin from npm, then try again."
	# Checked on the copy only root can reach, so it can't be swapped afterwards.
	is_ours "$saved/module" || fail "The sudo module isn't signed by Pied Pager. Reinstall the plugin, then try again."

	say "📟 Remote Sudo for $user on $host_name"
	say "   Your iPhone shows this code under Computers › Remote Sudo:"
	say ""
	say "   $(fingerprint "$key")"
	say ""
	say "   Anyone holding that key can approve sudo on this Mac."
	printf '   Is it exactly the same on the iPhone? Type yes: '
	local answer=""
	# Someone has to be there to compare the codes, so a pipe can't answer.
	if [ -n "$prefix" ]; then read -r answer; elif [ -t 0 ]; then read -r answer </dev/tty; else fail "Run this in Terminal yourself: it needs you to compare two codes."; fi
	case "$answer" in yes | Yes | YES) ;; *) fail "Stopped. If the codes differ, don't go on: run /pager sudo setup again." ;; esac

	{ [ -d "$library" ] || mkdir -m 755 "$library"; } && plain_permissions "$library" || fail "Couldn't make $library."
	{
		say "pied-pager-sudo 1"
		other_users
		say "user $uid"
		say "host $host_id"
		say "name $host_name"
		say "socket $socket"
		say "key $key"
	} >"$saved/settings" && put_file "$saved/settings" "$settings" 644 || fail "Couldn't write $settings."
	put_file "$saved/module" "$module" 644 || fail "Couldn't write $module."
	[ -e "$pam" ] || : >"$created" || fail "Couldn't write in $library."
	local bits=444
	[ ! -e "$pam" ] || bits="$(file_mode "$pam")"
	{
		say "$line"
		[ ! -e "$pam" ] || without_line
	} >"$saved/pam" && put_file "$saved/pam" "$pam" "$bits" || fail "Couldn't write $pam. If macOS asked to let Terminal make changes, allow it and try again."

	sudo_works || fail "Sudo didn't accept the module (it said: $(sudo_says))."
	finished=1
	say "✅ Remote Sudo is on. When an agent's sudo needs you, your iPhone asks."
	say "   Turn it off any time: /pager sudo off"
}

remove_it() {
	need_root
	if ! has_line && [ ! -e "$library" ]; then
		say "Remote Sudo isn't set up on this Mac."
		return
	fi
	begin
	other_users >"$saved/others"
	if [ -s "$saved/others" ]; then
		{ say "pied-pager-sudo 1"; cat "$saved/others"; } >"$saved/settings" && put_file "$saved/settings" "$settings" 644 || fail "Couldn't write $settings."
		finished=1
		say "✅ Remote Sudo is off for $user. It stays on for the other accounts that set it up."
		return
	fi
	if has_line; then
		without_line >"$saved/pam" || fail "Couldn't read $pam."
		if [ -e "$created" ] && [ ! -s "$saved/pam" ]; then
			rm -f "$pam" || fail "Couldn't remove $pam."
		else
			put_file "$saved/pam" "$pam" "$(file_mode "$pam")" || fail "Couldn't write $pam. If macOS asked to let Terminal make changes, allow it and try again."
		fi
	fi
	! has_line || fail "The Pied Pager line is still in $pam."
	rm -f "$module" "$settings" "$created" || fail "Couldn't remove the files in $library."
	rmdir "$library" 2>/dev/null
	finished=1
	say "✅ Remote Sudo is off, and its files are gone. Sudo asks for your password, as before."
}

check_it() {
	uid="${SUDO_UID:-$(id -u)}"
	if ! has_line; then
		if [ -e "$library" ]; then say "repair The Pied Pager line is missing from $pam."; else say "off"; fi
		return
	fi
	[ -e "$module" ] || { say "repair $module is missing, so sudo can't start."; return; }
	owned_by_root "$pam" && owned_by_root "$module" && owned_by_root "$settings" && owned_by_root "$library" || { say "repair Someone other than root can change its files."; return; }
	is_ours "$module" || { say "repair The module isn't signed by Pied Pager."; return; }
	grep -v '^[[:space:]]*#' "$pam" | head -n 1 | grep -Fq "$mark" || { say "repair Another line in $pam comes first."; return; }
	key="$(awk -v uid="$uid" '$1 == "user" { mine = ($2 == uid) } mine && $1 == "key" { print $2; exit }' "$settings")"
	if [ -n "$key" ]; then say "on $(fingerprint "$key")"; else say "off"; fi
}

case "$mode" in
install) install_it ;;
remove) remove_it ;;
check) check_it ;;
*) fail "Use /pager sudo setup, /pager sudo off or /pager sudo status." ;;
esac
