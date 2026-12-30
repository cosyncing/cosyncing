#!/bin/sh
set -eu

umask 077

VERSION='@VERSION@'
BASE_URL='@BASE_URL@'
KEY_ID='@KEY_ID@'
PUBLIC_KEY_B64='@PUBLIC_KEY_B64@'
P256_PUBLIC_KEY_B64='@P256_PUBLIC_KEY_B64@'
# The JavaScript application bundle and the web client sidecar this release publishes.
APP_ASSET='@APP_ASSET@'
WEB_ASSET='@WEB_ASSET@'
# The oldest Bun this release's bundle runs under: the floor the broker itself enforces.
MINIMUM_BUN='@MINIMUM_BUN@'
# The Bun this installer places, which every BUN_TABLE build is. Never below MINIMUM_BUN.
PINNED_BUN='@PINNED_BUN@'
# One row per artifact this installer places: "<name> <sha256> <size>".
ARTIFACT_TABLE='@ARTIFACT_TABLE@'
# Official Bun builds for PINNED_BUN, most likely first: "<host> <asset> <sha256>".
BUN_TABLE='@BUN_TABLE@'
BUN_RELEASE_BASE='@BUN_RELEASE_BASE@'
# What this installer installs. `all` places the desktop GUI client too, runs setup, and hands the client
# a pairing; `server` stops after the broker's own files, which is what this installer did before the
# client joined the release. Both are rendered from THIS file, so the server installer is the all-in-one
# with one branch not taken rather than a second script that can drift from it.
INSTALL_MODE='@INSTALL_MODE@'
# One row per desktop client this release publishes: "<host> <asset> <sha256> <size>". Rows for hosts this
# script cannot resolve are inert, exactly like the Bun table's.
CLIENT_TABLE='@CLIENT_TABLE@'

fail() {
  # Mirrors install.ps1: a red marker in front of a plain sentence, and only when stderr is a terminal,
  # so a redirected log never collects escape sequences.
  if [ -t 2 ]; then
    printf '\033[31mFAILED\033[0m  cosyncing install: %s\n' "$1" >&2
  else
    printf 'FAILED  cosyncing install: %s\n' "$1" >&2
  fi
  exit 1
}

# Select before downloading or placing anything. Under `curl ... | sh`, stdin is the script,
# so answers must come from the terminal. Never consume the installer pipe as prompt input.
select_setup_language() {
  printf '选择语言 / Language\n  1) English\n  2) 简体中文\n' >&2
  while :; do
    printf '[1/2, Enter = English, q = cancel] ' >&2
    IFS= read -r language_answer || fail 'language selection cancelled'
    case "$language_answer" in
      ''|1) COSYNCING_SETUP_LANG='en'; return ;;
      2) COSYNCING_SETUP_LANG='zh-Hans'; return ;;
      q|Q) exit 0 ;;
      *) printf 'Please enter 1 or 2 / 请输入 1 或 2。\n' >&2 ;;
    esac
  done
}

# Server-only installs have no wizard. Explicit environment choices also work for unattended runs.
if [ "$INSTALL_MODE" = 'all' ]; then
  case "${COSYNCING_SETUP_LANG:-}" in
    en|zh-Hans) ;;
    *)
      if [ -t 0 ]; then
        select_setup_language
      elif [ -t 1 ]; then
        select_setup_language 0<&1
      elif [ -t 2 ]; then
        select_setup_language 0<&2
      elif ( : < /dev/tty ) 2>/dev/null; then
        select_setup_language < /dev/tty
      fi
      ;;
  esac
fi
COSYNCING_SETUP_LANG="${COSYNCING_SETUP_LANG:-en}"
export COSYNCING_SETUP_LANG

installer_message() {
  if [ "$COSYNCING_SETUP_LANG" = 'zh-Hans' ]; then
    printf '%s\n' "$2"
  else
    printf '%s\n' "$1"
  fi
}

# A copied command must survive spaces and apostrophes and must not depend on Bun being on PATH.
shell_quote() {
  printf "'"
  printf '%s' "$1" | sed "s/'/'\\\\''/g"
  printf "'"
}

print_setup_command() {
  printf '  '
  shell_quote "$BUN_BIN"
  printf ' '
  shell_quote "$APPLICATION"
  printf ' setup\n'
}

# A pipe runs in a child shell: persist discovery for future terminals, then print
# the activation command for the caller. Keep the signed application unchanged.
register_shell_commands() {
  SHELL_ENV="$STATE_HOME/shell-path.sh"
  SHELL_ENV_MARKER='# cosyncing shell environment v1'
  COMMAND_PATH="$STATE_HOME/shell-bin"
  LAUNCHER_MARKER='# cosyncing command launcher v1'
  ENV_QUOTED="$(shell_quote "$SHELL_ENV")"
  SOURCE_LINE="[ ! -f $ENV_QUOTED ] || . $ENV_QUOTED"

  # This file is generated, but an unrelated file or symlink is never ours to replace.
  if [ -e "$SHELL_ENV" ] || [ -L "$SHELL_ENV" ]; then
    if [ ! -f "$SHELL_ENV" ] || [ -L "$SHELL_ENV" ] \
      || [ "$(stat_owner "$SHELL_ENV")" != "$(id -u)" ] \
      || [ "$(head -n 1 "$SHELL_ENV")" != "$SHELL_ENV_MARKER" ]; then
      printf 'Shell commands were not registered: refusing to replace %s\n' "$SHELL_ENV" >&2
      print_setup_command
      return
    fi
  fi
  ensure_owned_directory "$COMMAND_PATH"
  for command_name in cosyncing cosy; do
    launcher="$COMMAND_PATH/$command_name"
    if [ -e "$launcher" ] || [ -L "$launcher" ]; then
      if [ ! -f "$launcher" ] || [ -L "$launcher" ] \
        || [ "$(stat_owner "$launcher")" != "$(id -u)" ] \
        || [ "$(sed -n '2p' "$launcher")" != "$LAUNCHER_MARKER" ]; then
        printf 'Shell commands were not registered: refusing to replace %s\n' "$launcher" >&2
        print_setup_command
        return
      fi
    fi
  done
  # Pin the exact runtime, not its directory: an explicit runtime may have a
  # different filename, or its directory may contain an older executable called bun.
  {
    printf '#!/bin/sh\n%s\nif [ -z "${COSYNCING_HOME:-}" ]; then\n  export COSYNCING_HOME=' "$LAUNCHER_MARKER"
    shell_quote "$STATE_HOME"
    printf '\nfi\nexec '
    shell_quote "$BUN_BIN"
    printf ' '
    shell_quote "$APPLICATION"
    printf ' "$@"\n'
  } > "$WORK/command-launcher"
  for command_name in cosyncing cosy; do
    STAGED_SHELL_ENV="$(mktemp "$COMMAND_PATH/.launcher.XXXXXXXX")"
    cp "$WORK/command-launcher" "$STAGED_SHELL_ENV"
    chmod 700 "$STAGED_SHELL_ENV"
    mv "$STAGED_SHELL_ENV" "$COMMAND_PATH/$command_name"
    STAGED_SHELL_ENV=''
  done
  {
    printf '%s\n' "$SHELL_ENV_MARKER"
    # A single prefix makes repeated activation idempotent.
    printf 'case "${PATH-}" in\n  '
    shell_quote "$COMMAND_PATH"
    printf '|'
    shell_quote "$COMMAND_PATH:"
    printf '*) ;;\n  *) '
    print_shell_path_export
    printf ' ;;\nesac\n'
  } > "$WORK/shell-path.sh"
  chmod 600 "$WORK/shell-path.sh"
  # STATE_HOME is already checked as an owner-only, non-symlink directory.
  STAGED_SHELL_ENV="$(mktemp "$STATE_HOME/.shell-path.XXXXXXXX")"
  cp "$WORK/shell-path.sh" "$STAGED_SHELL_ENV"
  chmod 600 "$STAGED_SHELL_ENV"
  mv "$STAGED_SHELL_ENV" "$SHELL_ENV"
  STAGED_SHELL_ENV=''

  # Bash login shells read only the first existing login file. Do not create a
  # .bash_profile that would hide an operator's .profile. Interactive shells use rc.
  register_shell_profile "$HOME/.profile"
  register_shell_profile "$HOME/.bashrc"
  if [ -e "$HOME/.bash_profile" ] || [ -L "$HOME/.bash_profile" ]; then
    register_shell_profile "$HOME/.bash_profile"
  elif [ -e "$HOME/.bash_login" ] || [ -L "$HOME/.bash_login" ]; then
    register_shell_profile "$HOME/.bash_login"
  fi
  ZSH_PROFILE_HOME="${ZDOTDIR:-$HOME}"
  case "${SHELL:-}" in
    */zsh) REGISTER_ZSH=1 ;;
    *) REGISTER_ZSH=0 ;;
  esac
  if [ "$REGISTER_ZSH" = 1 ] || [ -f "$ZSH_PROFILE_HOME/.zshrc" ] || [ -f "$ZSH_PROFILE_HOME/.zprofile" ]; then
    case "$ZSH_PROFILE_HOME" in
      /*) register_shell_profile "$ZSH_PROFILE_HOME/.zprofile"
          register_shell_profile "$ZSH_PROFILE_HOME/.zshrc" ;;
      *) printf 'Shell profile not changed: ZDOTDIR must be absolute.\n' >&2 ;;
    esac
  fi
  installer_message 'Commands: cosyncing and cosy. Open a new Bash/Zsh terminal, or run in this terminal:' \
    '命令：cosyncing 和 cosy。请打开新的 Bash/Zsh 终端，或在当前终端运行：'
  printf '  . %s\n' "$ENV_QUOTED"
  case "${SHELL:-}" in
    ''|*/bash|*/zsh|*/sh|*/dash|*/ksh) ;;
    *) printf 'For other shells, add this directory to PATH using your shell configuration:\n  %s\n' \
         "$COMMAND_PATH" ;;
  esac
}

print_shell_path_export() {
  printf 'export PATH='
  shell_quote "$COMMAND_PATH"
  printf '${PATH:+:"$PATH"}'
}

register_shell_profile() {
  profile="$1"
  # Dotfiles may be managed elsewhere. Report those rather than following a link,
  # changing permissions, truncating content, or failing an otherwise usable install.
  if [ -e "$profile" ] || [ -L "$profile" ]; then
    if [ ! -f "$profile" ] || [ -L "$profile" ] \
      || [ "$(stat_owner "$profile")" != "$(id -u)" ] \
      || [ ! -w "$profile" ] || [ $(( 0$(stat_mode "$profile") & 022 )) -ne 0 ]; then
      printf 'Shell profile not changed: %s; add this line yourself:\n  %s\n' "$profile" "$SOURCE_LINE" >&2
      return
    fi
    grep -Fxq "$SOURCE_LINE" "$profile" && return
  fi
  if printf '\n# cosyncing commands\n%s\n' "$SOURCE_LINE" >> "$profile"; then
    printf 'Shell commands registered in %s\n' "$profile"
  else
    printf 'Shell profile not changed: %s; add this line yourself:\n  %s\n' "$profile" "$SOURCE_LINE" >&2
  fi
}

[ "$(id -u)" -ne 0 ] || fail 'refusing a root install; run this as the target user'

for command in curl openssl base64 uname stat mktemp awk sed tar; do
  command -v "$command" >/dev/null 2>&1 || fail "required command is missing: $command"
done

# Linux ships sha256sum; macOS ships `shasum -a 256`. Both print "<hex>  <path>".
if command -v sha256sum >/dev/null 2>&1; then
  sha256_of() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  fail 'required command is missing: sha256sum (or shasum)'
fi

# The application bundle is one universal JavaScript file, so nothing here selects a machine-code artifact.
# The host is still resolved, because it decides which hosts this installer supports at all and which Bun
# build a bootstrap would fetch.
OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS/$ARCH" in
  Linux/x86_64|Linux/amd64) TARGET='linux-x64' ;;
  Linux/aarch64|Linux/arm64) TARGET='linux-arm64' ;;
  Darwin/arm64) TARGET='darwin-arm64' ;;
  Darwin/x86_64) fail 'only Apple Silicon macOS is supported; Intel Macs are out of scope' ;;
  MINGW*/*|MSYS*/*|CYGWIN*/*) fail 'this shell installer supports Linux and macOS only; on Windows x64, run install.ps1 from PowerShell instead' ;;
  *) fail "unsupported host: $OS/$ARCH (Linux x64/arm64 or Apple Silicon macOS is required)" ;;
esac

# GNU stat uses -c; BSD/macOS stat uses -f. Probe once rather than branching on uname at each call site.
if stat -c '%u' . >/dev/null 2>&1; then
  stat_owner() { stat -c '%u' "$1"; }
  stat_mode() { stat -c '%a' "$1"; }
else
  stat_owner() { stat -f '%u' "$1"; }
  stat_mode() { stat -f '%Lp' "$1"; }
fi

[ -n "${HOME:-}" ] || fail 'HOME is required'
STATE_HOME="${COSYNCING_HOME:-$HOME/.cosyncing}"
case "$STATE_HOME" in
  /*) ;;
  *) fail 'COSYNCING_HOME must be absolute when set' ;;
esac
# Built with printf rather than $'\n', which is a bashism: this script is run as `sh`, and on Debian and
# Ubuntu that is dash.
LINE_FEED='
'
CARRIAGE_RETURN="$(printf '\r')"
case "$STATE_HOME" in
  *"$LINE_FEED"*|*"$CARRIAGE_RETURN"*) fail 'state path contains a line break' ;;
  *:*) fail 'state path contains a colon and cannot be registered on PATH' ;;
esac

INSTALL_DIR="$STATE_HOME/bin"
APPLICATION="$INSTALL_DIR/cosyncing"
ALIAS="$INSTALL_DIR/cosy"
# A packaged broker resolves its web client as `<directory of the application>/cosyncing-web-<version>`, so
# the sidecar has exactly one correct destination and the installer must not invent another.
WEB_ROOT="$INSTALL_DIR/cosyncing-web-$VERSION"
RECEIPT="$STATE_HOME/bootstrap-receipt"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cosyncing-install.XXXXXXXX")"
STAGED_APPLICATION=''
STAGED_RECEIPT=''
STAGED_SHELL_ENV=''
# Set when this run took over an npm install, so the tail can offer to remove the package it came from.
ADOPTED_NPM_INSTALL=''
STAGED_WEB=''
RETIRED_WEB=''
# Assigned by the all-in-one client section below, declared here because `cleanup` reads them and `set -u`
# is on from the first line.
CLIENT_ROOT=''
CLIENT_RUNNING=''
# Set on macOS when the placed client declares the App Sandbox, which moves the home it reads.
CLIENT_CONTAINER=''
STAGED_CLIENT=''
RETIRED_CLIENT=''
STAGED_CLIENT_RECEIPT=''
CLIENT_PLACED=''
CLIENT_RECEIPT_COMMITTED=''
STAGED_DESKTOP=''
STAGED_PAIRING=''
STAGED_RUNTIME=''
cleanup() {
  rm -rf "$WORK"
  [ -z "$STAGED_RUNTIME" ] || rm -rf "$STAGED_RUNTIME"
  [ -z "$STAGED_APPLICATION" ] || rm -f "$STAGED_APPLICATION"
  [ -z "$STAGED_RECEIPT" ] || rm -f "$STAGED_RECEIPT"
  [ -z "$STAGED_SHELL_ENV" ] || rm -f "$STAGED_SHELL_ENV"
  [ -z "$STAGED_WEB" ] || rm -rf "$STAGED_WEB"
  [ -z "$STAGED_CLIENT" ] || rm -rf "$STAGED_CLIENT"
  [ -z "$STAGED_CLIENT_RECEIPT" ] || rm -f "$STAGED_CLIENT_RECEIPT"
  [ -z "$STAGED_DESKTOP" ] || rm -f "$STAGED_DESKTOP"
  [ -z "$STAGED_PAIRING" ] || rm -f "$STAGED_PAIRING"
  # A retired web root is the operator's previous client, held only for the instant between two renames.
  # On any failure it is put BACK, never discarded — losing it would leave a host with no web client at all.
  if [ -n "$RETIRED_WEB" ] && [ -d "$RETIRED_WEB" ]; then
    if [ -e "$WEB_ROOT" ] || [ -L "$WEB_ROOT" ]; then
      rm -rf "$RETIRED_WEB"
    else
      mv "$RETIRED_WEB" "$WEB_ROOT" 2>/dev/null || true
    fi
  fi
  # The same rule for the desktop client the all-in-one places: a retired install goes back unless its
  # replacement is already in position.
  if [ -n "$RETIRED_CLIENT" ] && [ -n "$CLIENT_ROOT" ] && [ -d "$RETIRED_CLIENT" ]; then
    if [ -n "$CLIENT_RECEIPT_COMMITTED" ]; then
      rm -rf "$RETIRED_CLIENT"
    else
      [ -z "$CLIENT_PLACED" ] || rm -rf "$CLIENT_ROOT"
      mv "$RETIRED_CLIENT" "$CLIENT_ROOT" 2>/dev/null || true
    fi
  elif [ -n "$CLIENT_PLACED" ] && [ -z "$CLIENT_RECEIPT_COMMITTED" ]; then
    rm -rf "$CLIENT_ROOT"
  fi
}
trap cleanup EXIT HUP INT TERM

download() {
  curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location \
    --output "$2" "$BASE_URL/$1"
}

# The per-artifact digest table is baked into THIS script at assembly time, alongside the release key. It
# is an artifact pin anchored in the TLS-delivered installer, not an independent trust root: a party who
# can replace this script can replace the digest with it. The script arrives over TLS exactly like every
# other SHA-pinned curl installer, the pinned digest is checked before anything is installed, and every
# later upgrade is Ed25519-verified by the broker itself regardless of what this bootstrap could check.
ARTIFACT_SHA256=''
ARTIFACT_SIZE=''
lookup_artifact() {
  row="$(printf '%s\n' "$ARTIFACT_TABLE" | awk -v n="$1" '$1 == n { if (seen++) exit 2; print }')" \
    || fail 'embedded artifact table contains duplicate rows'
  [ -n "$row" ] || fail "this installer carries no artifact named $1"
  ARTIFACT_SHA256="$(printf '%s\n' "$row" | awk '{print $2}')"
  ARTIFACT_SIZE="$(printf '%s\n' "$row" | awk '{print $3}')"
  [ "${#ARTIFACT_SHA256}" -eq 64 ] || fail "embedded checksum for $1 is malformed"
  case "$ARTIFACT_SHA256" in *[!0-9a-f]*) fail "embedded checksum for $1 is malformed" ;; esac
  case "$ARTIFACT_SIZE" in ''|*[!0-9]*) fail "embedded size for $1 is malformed" ;; esac
}

lookup_artifact "$APP_ASSET"
APP_EXPECTED="$ARTIFACT_SHA256"
APP_EXPECTED_SIZE="$ARTIFACT_SIZE"
lookup_artifact "$WEB_ASSET"
WEB_EXPECTED="$ARTIFACT_SHA256"
WEB_EXPECTED_SIZE="$ARTIFACT_SIZE"

printf '%s' "$PUBLIC_KEY_B64" | base64 --decode > "$WORK/release-key.pem" \
  || fail 'embedded release key is invalid'
printf '%s' "$P256_PUBLIC_KEY_B64" | base64 --decode > "$WORK/release-key-p256.pem" \
  || fail 'embedded P-256 release key is invalid'

# The digest the signed manifest states FOR THIS ASSET.
#
# Scanning for the digest anywhere in the manifest would be a weaker claim than it looks: it would pass for a
# manifest that named this asset in one object and carried the digest in another. The scan starts at the
# object whose `name` is this asset and stops at the next `name`, so the two are read from one object or not
# at all. A manifest whose shape changed would find nothing and fail closed rather than pass loosely.
#
# A second object naming the same asset is refused rather than resolved by taking the first, matching how the
# checksum list treats a repeated row. Neither is reachable without the signing key; a rule that silently
# picked one of two answers would still be the wrong rule to have written down.
manifest_digest_for() {
  awk -v want="\"name\": \"$1\"" '
    index($0, want) { named++; inside = 1; next }
    inside && index($0, "\"name\": \"") { inside = 0 }
    inside && !found && (at = index($0, "\"sha256\": \"")) { digest = substr($0, at + 11, 64); found = 1 }
    END { if (named > 1) exit 2; if (found) print digest }
  ' "$WORK/release-manifest.json"
}

# The two statements about ONE artifact that hold for everything this installer places: the signed checksum
# list, and the digest baked into this script. Both bind the NAME to the digest, so agreement is about this
# artifact rather than about a digest appearing somewhere. Run in the current shell, never a substitution,
# so a `fail` here stops the install instead of returning an empty string to a caller.
assert_checksum_pin() {
  signed="$(awk -v asset="$1" '$2 == asset { if (seen++) exit 2; print $1 }' "$WORK/SHA256SUMS")" \
    || fail 'checksum list contains duplicate artifact rows'
  [ "${#signed}" -eq 64 ] || fail "artifact checksum is missing or malformed: $1"
  [ "$signed" = "$2" ] \
    || fail "signed checksum list disagrees with the digest embedded in this installer for $1"
}

# The broker's own artifacts add a THIRD statement: the signed manifest, which names them because a running
# broker upgrades ITSELF to them. A desktop client is not a broker upgrade and the manifest deliberately
# does not name one, so the client path calls `assert_checksum_pin` directly and this wrapper is what the
# broker artifacts use.
assert_signed_artifact() {
  assert_checksum_pin "$1" "$2"
  stated="$(manifest_digest_for "$1")" \
    || fail "signed manifest names $1 more than once"
  [ -n "$stated" ] || fail "signed manifest does not name $1"
  [ "$stated" = "$2" ] \
    || fail "signed manifest and checksum list disagree about $1"
}

# Signature verification is REQUIRED wherever the local openssl can do it, and the release is signed twice
# over the same bytes so that "can do it" covers every supported host.
#
# Stock macOS ships LibreSSL, which cannot load an Ed25519 SPKI key at all — no flag changes that. It has no
# trouble with ECDSA P-256, so a Mac verifies the P-256 signature instead of falling back to bytes delivered
# by TLS alone. Probe the capability, never the platform: a Mac with real OpenSSL on PATH takes the Ed25519
# branch, and a Linux box somehow lacking it takes the same P-256 branch a Mac does.
#
# Signature FAILURE is always fatal, in either branch. Only genuine inability to verify — neither algorithm
# loadable — degrades, and it says so.
#
# Loading the key is not enough: OpenSSL 1.1 loads it but has no `pkeyutl -rawin` to verify with, and an
# installer that took that branch refused a good release. It verifies P-256 as well.
SIGNATURE_ALGORITHM=''
PKEYUTL_OPTIONS="$(openssl pkeyutl -help 2>&1)" || :
if [ "${PKEYUTL_OPTIONS#*-rawin}" != "$PKEYUTL_OPTIONS" ] \
  && openssl pkey -pubin -in "$WORK/release-key.pem" -noout >/dev/null 2>&1; then
  SIGNATURE_ALGORITHM='ed25519'
elif openssl pkey -pubin -in "$WORK/release-key-p256.pem" -noout >/dev/null 2>&1; then
  SIGNATURE_ALGORITHM='p256'
fi

SIGNATURE_STATE='skipped (this openssl can verify neither Ed25519 nor ECDSA P-256)'
if [ -n "$SIGNATURE_ALGORITHM" ]; then
  download 'release-manifest.json' "$WORK/release-manifest.json"
  download 'SHA256SUMS' "$WORK/SHA256SUMS"

  if [ "$SIGNATURE_ALGORITHM" = ed25519 ]; then
    download 'release-manifest.json.sig' "$WORK/release-manifest.json.sig"
    download 'SHA256SUMS.sig' "$WORK/SHA256SUMS.sig"
    openssl pkeyutl -verify -pubin -inkey "$WORK/release-key.pem" -rawin \
      -in "$WORK/release-manifest.json" -sigfile "$WORK/release-manifest.json.sig" >/dev/null 2>&1 \
      || fail 'release manifest signature verification failed'
    openssl pkeyutl -verify -pubin -inkey "$WORK/release-key.pem" -rawin \
      -in "$WORK/SHA256SUMS" -sigfile "$WORK/SHA256SUMS.sig" >/dev/null 2>&1 \
      || fail 'checksum-list signature verification failed'
    SIGNATURE_STATE='verified (Ed25519 over the signed release manifest and checksum list)'
  else
    # `dgst -verify` rather than `pkeyutl`: it is the spelling LibreSSL has always had, and the DER sibling
    # is published precisely because openssl cannot read the raw r||s form the Windows consumer needs.
    download 'release-manifest.json.p256.der.sig' "$WORK/release-manifest.json.p256.der.sig"
    download 'SHA256SUMS.p256.der.sig' "$WORK/SHA256SUMS.p256.der.sig"
    openssl dgst -sha256 -verify "$WORK/release-key-p256.pem" \
      -signature "$WORK/release-manifest.json.p256.der.sig" "$WORK/release-manifest.json" >/dev/null 2>&1 \
      || fail 'release manifest signature verification failed'
    openssl dgst -sha256 -verify "$WORK/release-key-p256.pem" \
      -signature "$WORK/SHA256SUMS.p256.der.sig" "$WORK/SHA256SUMS" >/dev/null 2>&1 \
      || fail 'checksum-list signature verification failed'
    SIGNATURE_STATE='verified (ECDSA P-256 over the signed release manifest and checksum list)'
  fi

  grep -Fq "\"version\": \"$VERSION\"" "$WORK/release-manifest.json" \
    || fail 'signed manifest version does not match this pinned installer'
  # One key id covers both signatures, because the Ed25519 and P-256 keys are one release identity rather
  # than two independent trust anchors: a release is signed by the pair, and this installer carries the pair.
  # So the P-256 path verifies with the P-256 key and still asserts the manifest's single identity — they
  # cannot be rotated apart without also changing this id. See docs/release/broker-release-signing.md.
  grep -Fq "\"keyId\": \"$KEY_ID\"" "$WORK/release-manifest.json" \
    || fail 'signed manifest key id does not match this pinned installer'

  # The signed chain and the baked-in table must name the same bytes, or one of the two was tampered with.
  assert_signed_artifact "$APP_ASSET" "$APP_EXPECTED"
  assert_signed_artifact "$WEB_ASSET" "$WEB_EXPECTED"
fi

fetch_verified() {
  download "$1" "$4"
  actual_size="$(wc -c < "$4" | tr -d ' ')"
  [ "$actual_size" = "$3" ] || fail "$1 size does not match this installer"
  [ "$(sha256_of "$4")" = "$2" ] || fail "$1 checksum verification failed"
}

fetch_verified "$APP_ASSET" "$APP_EXPECTED" "$APP_EXPECTED_SIZE" "$WORK/$APP_ASSET"
fetch_verified "$WEB_ASSET" "$WEB_EXPECTED" "$WEB_EXPECTED_SIZE" "$WORK/$WEB_ASSET"

ensure_owned_directory() {
  path="$1"
  if [ -e "$path" ] || [ -L "$path" ]; then
    [ -d "$path" ] && [ ! -L "$path" ] || fail "unsafe directory: $path"
    [ "$(stat_owner "$path")" = "$(id -u)" ] || fail "directory is not owned by the current user: $path"
    mode="$(stat_mode "$path")"
    # POSIX arithmetic; the leading 0 forces octal in $(( )) without bash's 8#nn syntax.
    [ $(( 0$mode & 077 )) -eq 0 ] || fail "directory is accessible to another user: $path"
  else
    mkdir "$path" || fail "could not create directory: $path"
  fi
}

# The bundle carries no interpreter, so a Bun that can run it is a hard prerequisite rather than a nicety.
# COSYNCING_BUN_BIN is honoured first because it is the same override the broker itself reads.
bun_version_of() {
  "$1" --revision 2>/dev/null | sed -n '1s/^\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*$/\1/p'
}
# bun_at_least <path> <version>: the Bun at <path> answers --revision with <version> or newer.
bun_at_least() {
  reported="$(bun_version_of "$1")"
  [ -n "$reported" ] || return 1
  printf '%s\n%s\n' "$2" "$reported" | sort -t. -k1,1n -k2,2n -k3,3n | head -n 1 | grep -Fxq "$2"
}
bun_meets_floor() { bun_at_least "$1" "$MINIMUM_BUN"; }
# The runtime this installer places, and the one `cosy update` places when a later release raises the floor:
# one versioned directory per Bun inside the state home. A newer runtime is installed NEXT TO the one a
# running service executes rather than over it -- replacing an in-use Bun is impossible on Windows and
# leaves nothing to roll back to anywhere -- and the broker's own updater writes exactly this layout.
RUNTIME_ROOT="$STATE_HOME/runtime"
OWNED_BUN="$RUNTIME_ROOT/bun-$PINNED_BUN/bun"
# Bun's own installer puts its prefix at $BUN_INSTALL, defaulting to ~/.bun. Earlier installers placed the
# pinned Bun there; it is still READ, so an install made by one of them keeps a Bun that meets the floor,
# but nothing is written there any more: that prefix belongs to Bun, and may be the operator's own Bun.
BUN_PREFIX="${BUN_INSTALL:-$HOME/.bun}"
case "$BUN_PREFIX" in
  /*) ;;
  *) fail 'BUN_INSTALL must be absolute when set' ;;
esac

# Which Bun this install runs under. An operator's explicit COSYNCING_BUN_BIN needs only the floor: it is
# their choice, and `cosy update` never replaces it. Any other Bun found on the host is reused only at the
# pinned version or newer; below it, the pinned Bun is placed in the versioned layout beside it, so a new
# install or a re-run never settles on a Bun this release would not have chosen. Told not to install one
# (COSYNCING_SKIP_BUN_INSTALL=1), a Bun that meets the floor is still enough.
resolve_bun() {
  if [ -n "${COSYNCING_BUN_BIN:-}" ] && [ -x "$COSYNCING_BUN_BIN" ] && bun_meets_floor "$COSYNCING_BUN_BIN"; then
    BUN_BIN="$COSYNCING_BUN_BIN"
    return 0
  fi
  for candidate in "$OWNED_BUN" "$(command -v bun 2>/dev/null || true)" "$BUN_PREFIX/bin/bun"; do
    [ -n "$candidate" ] || continue
    [ -x "$candidate" ] || continue
    if bun_at_least "$candidate" "$PINNED_BUN"; then
      BUN_BIN="$candidate"
      return 0
    fi
  done
  [ "${COSYNCING_SKIP_BUN_INSTALL:-}" = 1 ] || return 1
  for candidate in "$(command -v bun 2>/dev/null || true)" "$BUN_PREFIX/bin/bun"; do
    [ -n "$candidate" ] || continue
    [ -x "$candidate" ] || continue
    if bun_meets_floor "$candidate"; then
      BUN_BIN="$candidate"
      return 0
    fi
  done
  return 1
}

# Bun's archives are zips. `unzip` is the usual tool and bsdtar reads zip too, which is what macOS installs
# as `tar`. Probed lazily rather than required up front: a host that already has a new-enough Bun never
# needs to unpack one, and must not be turned away for missing a tool this install will not use.
if command -v unzip >/dev/null 2>&1; then
  unpack_zip() { unzip -q -o "$1" -d "$2"; }
elif command -v bsdtar >/dev/null 2>&1; then
  unpack_zip() { bsdtar -xf "$1" -C "$2"; }
elif tar --version 2>/dev/null | grep -q bsdtar; then
  unpack_zip() { tar -xf "$1" -C "$2"; }
else
  unpack_zip() { fail 'installing Bun needs unzip (or bsdtar); install one and rerun this installer'; }
fi

# The Bun builds this installer may place on this host, most likely first.
#
# One host target is not one binary: glibc and musl need different builds, and a pre-AVX2 x64 needs the
# baseline one. The rows are reordered on what can be detected cheaply, but detection never decides — the
# extracted binary has to answer `--revision` at or above the floor before it is installed, so a wrong
# guess costs one download and moves to the next pinned build.
bun_candidates() {
  rows="$(printf '%s\n' "$BUN_TABLE" | awk -v host="$1" '$1 == host { print $2, $3 }')"
  [ -n "$rows" ] || fail "this installer carries no pinned Bun build for $1"
  if [ -e /lib/ld-musl-x86_64.so.1 ] || [ -e /lib/ld-musl-aarch64.so.1 ]; then
    rows="$(printf '%s\n' "$rows" | awk '/-musl/')
$(printf '%s\n' "$rows" | awk '!/-musl/')"
  fi
  if [ "$OS" = Linux ] && [ -r /proc/cpuinfo ] && ! grep -qw avx2 /proc/cpuinfo; then
    rows="$(printf '%s\n' "$rows" | awk '/-baseline/')
$(printf '%s\n' "$rows" | awk '!/-baseline/')"
  fi
  printf '%s\n' "$rows" | awk 'NF'
}

# Bun is DOWNLOADED, never bundled. A Bun inside this release would put a JavaScriptCore build back into
# the artifact set — the one thing this distribution exists to avoid — and would make every cosyncing
# release responsible for shipping a runtime it does not build.
#
# Downloaded is not the same as unverified. Every cosyncing artifact above is checked against a digest baked
# into this script; the runtime that EXECUTES those artifacts is held to exactly the same rule. Bun's own
# `bun.sh/install` script is deliberately not in this path: piping an unpinned third-party script to a shell
# would make the one component nothing here checks the one component that runs everything else. The archives
# come straight from Bun's tagged release and their checksums are Bun's own published ones.
install_bun() {
  [ "${COSYNCING_SKIP_BUN_INSTALL:-}" != 1 ] || fail \
    "Bun $MINIMUM_BUN or newer is required to run cosyncing and COSYNCING_SKIP_BUN_INSTALL=1 forbids installing it; install it from https://bun.sh and rerun this installer"
  printf 'No Bun %s or newer was found. Installing the pinned Bun %s.\n' \
    "$PINNED_BUN" "$PINNED_BUN"
  bun_candidates "$TARGET" > "$WORK/bun-candidates"
  while read -r bun_asset bun_digest; do
    [ -n "$bun_asset" ] || continue
    curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location \
      --output "$WORK/$bun_asset" "$BUN_RELEASE_BASE/bun-v$PINNED_BUN/$bun_asset" \
      || fail "could not download $bun_asset from $BUN_RELEASE_BASE"
    # A mismatch is fatal, never "try the next one": these are the bytes Bun published for this tag, so
    # different bytes mean the download was substituted, not that this build is wrong for this host.
    [ "$(sha256_of "$WORK/$bun_asset")" = "$bun_digest" ] \
      || fail "$bun_asset does not match the checksum embedded in this installer"
    rm -rf "$WORK/bun-unpack"
    mkdir "$WORK/bun-unpack"
    unpack_zip "$WORK/$bun_asset" "$WORK/bun-unpack" || fail "$bun_asset could not be extracted"
    # Bun packs one directory named after the asset, holding the binary.
    unpacked="$WORK/bun-unpack/${bun_asset%.zip}/bun"
    [ -f "$unpacked" ] || fail "$bun_asset did not contain a bun binary"
    chmod 700 "$unpacked"
    if bun_at_least "$unpacked" "$PINNED_BUN"; then
      # Staged beside its destination and renamed into place, so the versioned directory either holds a
      # complete, probed runtime or does not exist. A directory already there that did not answer the
      # probe above is debris from an interrupted install, not a runtime anything executes.
      ensure_owned_directory "$STATE_HOME"
      ensure_owned_directory "$RUNTIME_ROOT"
      STAGED_RUNTIME="$(mktemp -d "$RUNTIME_ROOT/.bun-$PINNED_BUN.staging.XXXXXXXX")" \
        || fail "could not stage Bun in $RUNTIME_ROOT"
      chmod 700 "$STAGED_RUNTIME"
      mv "$unpacked" "$STAGED_RUNTIME/bun" || fail "could not stage Bun in $RUNTIME_ROOT"
      if [ -e "$RUNTIME_ROOT/bun-$PINNED_BUN" ] || [ -L "$RUNTIME_ROOT/bun-$PINNED_BUN" ]; then
        [ -d "$RUNTIME_ROOT/bun-$PINNED_BUN" ] && [ ! -L "$RUNTIME_ROOT/bun-$PINNED_BUN" ] \
          && [ "$(stat_owner "$RUNTIME_ROOT/bun-$PINNED_BUN")" = "$(id -u)" ] \
          || fail "unsafe runtime directory: $RUNTIME_ROOT/bun-$PINNED_BUN"
        rm -rf "$RUNTIME_ROOT/bun-$PINNED_BUN"
      fi
      mv "$STAGED_RUNTIME" "$RUNTIME_ROOT/bun-$PINNED_BUN" || fail "could not install Bun into $RUNTIME_ROOT"
      STAGED_RUNTIME=''
      return 0
    fi
    printf '  %s does not run on this host; trying the next pinned build\n' "$bun_asset"
  done < "$WORK/bun-candidates"
  fail "no pinned Bun $PINNED_BUN build runs on this host ($TARGET); install Bun from https://bun.sh and rerun this installer"
}

BUN_BIN=''
BUN_STATE=''
if resolve_bun; then
  BUN_STATE="already installed ($(bun_version_of "$BUN_BIN") at $BUN_BIN)"
else
  install_bun
  # Re-probe rather than trusting the installer's exit status: it reports success for an install this script
  # would still refuse, and a Bun below the floor must never reach the receipt.
  resolve_bun || fail \
    "the pinned Bun $PINNED_BUN is still not runnable after installing it into $RUNTIME_ROOT; install it from https://bun.sh and rerun this installer"
  BUN_STATE="installed by this script ($(bun_version_of "$BUN_BIN") at $BUN_BIN)"
fi
case "$BUN_BIN" in
  /*) ;;
  *) BUN_BIN="$(pwd)/$BUN_BIN" ;;
esac
case "$BUN_BIN" in
  *"$LINE_FEED"*|*"$CARRIAGE_RETURN"*) fail 'Bun path contains a line break' ;;
esac

# Run the verified bundle through the resolved Bun and make it identify itself, exactly as the compiled
# artifact used to be asked directly. A bundle cannot be exec'd on its own here: its shebang would resolve
# `bun` through PATH, which may name a different runtime from the one this install is about to record.
VERSION_JSON="$("$BUN_BIN" "$WORK/$APP_ASSET" version --json)" \
  || fail 'verified application did not run its offline version check'
printf '%s\n' "$VERSION_JSON" | grep -Fq "\"version\": \"$VERSION\"" \
  || fail 'verified application reports the wrong version'
printf '%s\n' "$VERSION_JSON" | grep -Fq "\"target\": \"universal\"" \
  || fail 'verified application reports the wrong target'
printf '%s\n' "$VERSION_JSON" | grep -Fq '"packaged": true' \
  || fail 'verified application is not a packaged build'
# The kind is checked exactly. `packaged` is true for the npm build too, and an npm-owned bundle installed
# here would tell the operator to run `npm update` on files npm never placed.
printf '%s\n' "$VERSION_JSON" | grep -Fq '"distribution": "bootstrap-js"' \
  || fail 'verified application is not the installer-owned distribution'

# Takes over the copy `cosyncing setup` made from the npm package, after asking.
#
# Consent comes from the terminal and nowhere else. Every environment variable these installers read makes
# them MORE restrictive, never less, and an unattended run must not take over another package manager's
# install on an operator's behalf — so there is deliberately no variable that answers this question.
#
# On agreement this returns and the ordinary placement below runs: one file is replaced and one receipt is
# written. Nothing reads or writes anything else under the state home, so settings, credentials, paired
# devices, drafts and sessions survive untouched, and the service keeps running the same path it already
# names. That is why this can be offered at all.
adopt_npm_application() {
  EXISTING_JSON="$("$BUN_BIN" "$APPLICATION" version --json 2>/dev/null)" || EXISTING_JSON=''
  printf '%s\n' "$EXISTING_JSON" | grep -Fq '"product": "cosyncing"' \
    && printf '%s\n' "$EXISTING_JSON" | grep -Fq '"packaged": true' \
    && printf '%s\n' "$EXISTING_JSON" | grep -Fq '"distribution": "bun-js"' \
    || fail 'existing application has no safe bootstrap ownership receipt'
  EXISTING_VERSION="$(printf '%s\n' "$EXISTING_JSON" | sed -n 's/^ *"version": "\([^"]*\)".*/\1/p' | head -1)"
  [ -n "$EXISTING_VERSION" ] || EXISTING_VERSION='an unknown version'

  printf '\ncosyncing %s is installed at\n  %s\n' "$EXISTING_VERSION" "$APPLICATION"
  printf 'from the npm package, by `cosyncing setup`. This installer did not place it.\n\n'
  printf 'Taking it over replaces that one file and records ownership of it. Everything else in\n'
  printf '  %s\n' "$STATE_HOME"
  printf 'is left exactly as it is — settings, credentials, paired devices, drafts and sessions —\n'
  printf 'and the service keeps running the same path.\n\n'

  if [ ! -r /dev/tty ] || ! ( : < /dev/tty ) 2>/dev/null; then
    printf 'cosyncing install: replacing an npm install needs your answer and no terminal is attached.\n' >&2
    printf 'Rerun this installer from a terminal to confirm migration; the existing installation is unchanged.\n' >&2
    exit 1
  fi

  printf 'Replace it with cosyncing %s? [y/N] ' "$VERSION"
  REPLY=''
  read -r REPLY < /dev/tty || REPLY=''
  case "$REPLY" in
    y|Y|yes|YES|Yes) ;;
    *) fail 'left the npm install in place; nothing was changed' ;;
  esac
  ADOPTED_NPM_INSTALL=1
}

# A bootstrap-js self-upgrade updates the setup transaction's binary receipt. Releases predating the
# bootstrap-receipt synchronization fix could leave this installer's narrower receipt naming the previous
# application bytes. Accept that historical state only when the owner-only setup receipt independently
# proves the exact current file; every other mismatch remains a hard refusal.
#
# An interrupted `cosy update` leaves the same mismatch, with the file at one of the two builds it verified
# and named in its journal. Accept those as well, for the application the setup receipt already claims:
# reinstalling is how that machine is repaired.
setup_receipt_owns_application() {
  install_state="$STATE_HOME/install-state.json"
  [ -f "$install_state" ] && [ ! -L "$install_state" ] || return 1
  [ "$(stat_owner "$install_state")" = "$(id -u)" ] || return 1
  mode="$(stat_mode "$install_state")"
  [ $(( 0$mode & 077 )) -eq 0 ] || return 1
  actual_sha="$(sha256_of "$APPLICATION")" || return 1
  update_journal="$STATE_HOME/upgrade-journal.json"
  if [ -f "$update_journal" ] && [ ! -L "$update_journal" ] \
      && [ "$(stat_owner "$update_journal")" = "$(id -u)" ]; then
    mode="$(stat_mode "$update_journal")"
    [ $(( 0$mode & 077 )) -eq 0 ] || update_journal=''
  else
    update_journal=''
  fi
  "$BUN_BIN" -e '
    import { readFileSync } from "node:fs";
    import { resolve } from "node:path";
    const [statePath, application, actualSha, journalPath] = Bun.argv.slice(1);
    const updatePlaced = () => {
      if (!journalPath) return false;
      const journal = JSON.parse(readFileSync(journalPath, "utf8"));
      return journal.schemaVersion === 1 && journal.product === "cosyncing"
        && resolve(journal.targetPath) === resolve(application)
        && [journal.previousSha256, journal.expectedSha256].includes(actualSha);
    };
    try {
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      const records = Array.isArray(state.resources)
        ? state.resources.filter((item) => item?.id === "broker-binary") : [];
      const record = records[0];
      const owned = state.schemaVersion === 1 && state.product === "cosyncing"
        && state.setup?.status === "committed" && records.length === 1
        && record?.kind === "binary" && resolve(record.target) === resolve(application)
        && ["package-hash", "receipt"].includes(record.ownership?.proof)
        && /^[0-9a-f]{64}$/.test(record.ownership?.installedSha256 ?? "")
        && (record.ownership.installedSha256 === actualSha || updatePlaced());
      process.exit(owned ? 0 : 1);
    } catch { process.exit(1); }
  ' "$install_state" "$APPLICATION" "$actual_sha" "$update_journal" >/dev/null 2>&1
}

ensure_owned_directory "$STATE_HOME"
ensure_owned_directory "$INSTALL_DIR"

if [ -e "$APPLICATION" ] || [ -L "$APPLICATION" ]; then
  [ -f "$APPLICATION" ] && [ ! -L "$APPLICATION" ] || fail 'existing cosyncing application is not a safe regular file'
  [ "$(stat_owner "$APPLICATION")" = "$(id -u)" ] || fail 'existing cosyncing application is not owned by this user'
  # A missing receipt is the ORDINARY state of an npm install, not evidence of tampering: the npm package
  # is an acquisition artifact, and `cosyncing setup` copies its bundle to exactly this path and writes no
  # receipt. Refusing every unreceipted application therefore refused the entire installed base — npm is
  # the only other channel this product ships through — and did it before the desktop-client step, so
  # neither half was updated. Ask the file what it is instead, and take it over only if it answers as a
  # packaged npm-distribution cosyncing. Running it is not a new exposure: it is a user-owned file in the
  # user's own home that this installer is about to overwrite, executed as that same user.
  if [ ! -f "$RECEIPT" ] || [ -L "$RECEIPT" ]; then
    # No receipt to check against, by design on the npm path: this either wins consent to take the install
    # over, or exits. There is deliberately no third outcome where an unreceipted application is replaced.
    adopt_npm_application
  else
    [ "$(stat_owner "$RECEIPT")" = "$(id -u)" ] || fail 'existing bootstrap receipt is not owned by this user'
    # Receipt 1 recorded a compiled per-host executable. This installer places a JavaScript bundle a Bun
    # runtime executes, so overwriting one with the other would leave a service unit that can never start.
    grep -Fxq 'schemaVersion=1' "$RECEIPT" \
      && fail 'this path holds a compiled cosyncing install; remove it and its service before installing the JavaScript build'
    grep -Fxq 'schemaVersion=2' "$RECEIPT" || fail 'existing bootstrap receipt is invalid'
    grep -Fxq 'product=cosyncing' "$RECEIPT" || fail 'existing bootstrap receipt is for another product'
    grep -Fxq "application=$APPLICATION" "$RECEIPT" || fail 'existing bootstrap receipt names another application'
    PRIOR="$(sed -n 's/^sha256=//p' "$RECEIPT")"
    [ "${#PRIOR}" -eq 64 ] || fail 'existing bootstrap receipt checksum is invalid'
    if [ "$(sha256_of "$APPLICATION")" != "$PRIOR" ]; then
      setup_receipt_owns_application \
        || fail 'existing application differs from its bootstrap ownership receipt'
    fi
  fi
fi

if [ -e "$ALIAS" ] || [ -L "$ALIAS" ]; then
  [ -L "$ALIAS" ] && [ "$(readlink "$ALIAS")" = 'cosyncing' ] \
    || fail 'refusing to replace an unowned cosy path'
fi

if [ -e "$WEB_ROOT" ] || [ -L "$WEB_ROOT" ]; then
  [ -d "$WEB_ROOT" ] && [ ! -L "$WEB_ROOT" ] || fail "unsafe web client path: $WEB_ROOT"
  [ "$(stat_owner "$WEB_ROOT")" = "$(id -u)" ] || fail "web client directory is not owned by the current user: $WEB_ROOT"
fi

# The sidecar archive holds a single `app/` tree. Extract it into the install directory rather than a temp
# filesystem so the final move is a rename, not a cross-device copy that could half-complete.
STAGED_WEB="$(mktemp -d "$INSTALL_DIR/.cosyncing-web.staging.XXXXXXXX")"
tar -xzf "$WORK/$WEB_ASSET" -C "$STAGED_WEB" || fail 'web client archive could not be extracted'
[ -f "$STAGED_WEB/app/index.html" ] || fail 'web client archive does not contain a web build'
chmod 700 "$STAGED_WEB/app"

STAGED_APPLICATION="$(mktemp "$INSTALL_DIR/.cosyncing.install.XXXXXXXX")"
STAGED_RECEIPT="$(mktemp "$STATE_HOME/.bootstrap-receipt.XXXXXXXX")"
cp "$WORK/$APP_ASSET" "$STAGED_APPLICATION"
chmod 755 "$STAGED_APPLICATION"
{
  printf 'schemaVersion=2\n'
  printf 'product=cosyncing\n'
  printf 'version=%s\n' "$VERSION"
  printf 'target=universal\n'
  printf 'distribution=bootstrap-js\n'
  printf 'host=%s\n' "$TARGET"
  printf 'application=%s\n' "$APPLICATION"
  printf 'webRoot=%s\n' "$WEB_ROOT"
  printf 'runtime=%s\n' "$BUN_BIN"
  printf 'sha256=%s\n' "$APP_EXPECTED"
} > "$STAGED_RECEIPT"
chmod 600 "$STAGED_RECEIPT"
mv "$STAGED_APPLICATION" "$APPLICATION"
STAGED_APPLICATION=''
mv "$STAGED_RECEIPT" "$RECEIPT"
STAGED_RECEIPT=''
if [ -d "$WEB_ROOT" ]; then
  RETIRED_WEB="$(mktemp -d "$INSTALL_DIR/.cosyncing-web.retired.XXXXXXXX")"
  rmdir "$RETIRED_WEB"
  mv "$WEB_ROOT" "$RETIRED_WEB" || fail 'could not retire the previous web client'
fi
mv "$STAGED_WEB/app" "$WEB_ROOT" || fail 'could not install the web client'
rmdir "$STAGED_WEB" 2>/dev/null || rm -rf "$STAGED_WEB"
STAGED_WEB=''
if [ -n "$RETIRED_WEB" ]; then
  rm -rf "$RETIRED_WEB"
  RETIRED_WEB=''
fi
[ -L "$ALIAS" ] || ln -s 'cosyncing' "$ALIAS"
register_shell_commands

installer_message "Installed cosyncing $VERSION at $APPLICATION" "已安装 cosyncing ${VERSION}：$APPLICATION"
installer_message "Web client: $WEB_ROOT" "网页客户端：$WEB_ROOT"
printf 'Bun runtime: %s\n' "$BUN_STATE"
printf 'Artifact digests: matched the sha256 values embedded in this installer.\n'
printf 'Release signature: %s\n' "$SIGNATURE_STATE"

case "$SIGNATURE_STATE" in
  skipped*)
    printf 'This installer was itself delivered over TLS and carries the expected digests; the broker\n'
    printf 'still verifies every future upgrade with its own built-in Ed25519 check.\n' ;;
esac

if [ "$INSTALL_MODE" != all ]; then
  # Named, not removed. This installer does not run setup, so the service is still the previous broker
  # and still serving out of one of these; setup is what moves it to the new root.
  for SUPERSEDED in "$INSTALL_DIR"/cosyncing-web-*; do
    [ -d "$SUPERSEDED" ] && [ ! -L "$SUPERSEDED" ] && [ "$SUPERSEDED" != "$WEB_ROOT" ] || continue
    printf 'A previous web client is still at %s. setup moves the service to the new one,\nafter which that directory can be removed.\n' "$SUPERSEDED"
  done
  printf 'Run setup with the absolute command (no shell restart needed):\n'
  print_setup_command
  exit 0
fi

# ---------------------------------------------------------------------------------------------------
# The all-in-one tail: the desktop client, setup, and the pairing handoff.
#
# Everything above is what `install-server.sh` also does, and it has already finished. Nothing below undoes
# it. A host this release publishes no client for, and a headless one, are reported and skipped — those are
# supported outcomes, not failures. Everything else here is fatal, including any disagreement about the
# client's bytes: this run exits non-zero with a correctly installed broker and a printed next command,
# which is the honest report of what happened.
# ---------------------------------------------------------------------------------------------------

# The client's macOS build is named for the platform Apple ships, not for the kernel `uname` reports, and
# no Linux arm64 client is built at all.
case "$TARGET" in
  linux-x64) CLIENT_HOST='linux-x64' ;;
  darwin-arm64) CLIENT_HOST='macos-arm64' ;;
  *) CLIENT_HOST='' ;;
esac

CLIENT_ASSET=''
CLIENT_SHA256=''
CLIENT_SIZE=''
lookup_client() {
  row="$(printf '%s\n' "$CLIENT_TABLE" | awk -v h="$1" '$1 == h { if (seen++) exit 2; print }')" \
    || fail 'embedded client table contains duplicate rows'
  [ -n "$row" ] || return 1
  CLIENT_ASSET="$(printf '%s\n' "$row" | awk '{print $2}')"
  CLIENT_SHA256="$(printf '%s\n' "$row" | awk '{print $3}')"
  CLIENT_SIZE="$(printf '%s\n' "$row" | awk '{print $4}')"
  [ "${#CLIENT_SHA256}" -eq 64 ] || fail "embedded checksum for $CLIENT_ASSET is malformed"
  case "$CLIENT_SHA256" in *[!0-9a-f]*) fail "embedded checksum for $CLIENT_ASSET is malformed" ;; esac
  case "$CLIENT_SIZE" in ''|*[!0-9]*) fail "embedded size for $CLIENT_ASSET is malformed" ;; esac
}

CLIENT_SKIP=''
if [ -z "$CLIENT_HOST" ] || ! lookup_client "$CLIENT_HOST"; then
  CLIENT_SKIP="this release publishes no desktop client for $TARGET"
elif [ "$OS" = Linux ] && [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then
  # A desktop client on a machine with no display server is a package nothing can start. The broker is the
  # part that belongs on a headless host, and it is already installed; say so rather than placing a GUI.
  CLIENT_SKIP='this host has no display server (DISPLAY and WAYLAND_DISPLAY are both unset)'
fi

if [ -n "$CLIENT_SKIP" ]; then
  printf 'Desktop client: skipped — %s.\n' "$CLIENT_SKIP"
else
  # Verified by exactly the rule the broker's own artifacts are verified by, minus the manifest — which
  # names broker upgrades and deliberately does not name a client. See `assert_signed_artifact`.
  if [ -n "$SIGNATURE_ALGORITHM" ]; then
    assert_checksum_pin "$CLIENT_ASSET" "$CLIENT_SHA256"
  fi
  fetch_verified "$CLIENT_ASSET" "$CLIENT_SHA256" "$CLIENT_SIZE" "$WORK/$CLIENT_ASSET"

  if [ "$OS" = Darwin ]; then
    command -v ditto >/dev/null 2>&1 || fail 'required command is missing: ditto'
    # ~/Applications, never /Applications: the whole install is per-user and unelevated, and Finder treats
    # a per-user Applications folder as a first-class location. Created 755 because it is a place the
    # user's own Finder and Launchpad read, not owner-only state.
    CLIENT_PARENT="$HOME/Applications"
    ( umask 022; mkdir -p "$CLIENT_PARENT" ) || fail "could not create $CLIENT_PARENT"
    CLIENT_ROOT="$CLIENT_PARENT/Cosyncing.app"
    # Staged beside the destination so the final move is a rename on one volume.
    STAGED_CLIENT="$(mktemp -d "$CLIENT_PARENT/.cosyncing-client.staging.XXXXXXXX")"
    ditto -x -k "$WORK/$CLIENT_ASSET" "$STAGED_CLIENT" \
      || fail 'desktop client archive could not be extracted'
    [ -d "$STAGED_CLIENT/Cosyncing.app" ] \
      || fail 'desktop client archive does not contain Cosyncing.app'
    EXTRACTED_CLIENT="$STAGED_CLIENT/Cosyncing.app"
    CLIENT_LAUNCH="$CLIENT_ROOT"
  else
    CLIENT_PARENT="$STATE_HOME"
    CLIENT_ROOT="$STATE_HOME/client"
    STAGED_CLIENT="$(mktemp -d "$STATE_HOME/.cosyncing-client.staging.XXXXXXXX")"
    tar -xzf "$WORK/$CLIENT_ASSET" -C "$STAGED_CLIENT" \
      || fail 'desktop client archive could not be extracted'
    # The archive holds one top-level directory whose name carries the release version, so the tree is
    # found rather than named: a version-shaped path written down here would be a second place to keep in
    # step with the client release.
    set -- "$STAGED_CLIENT"/*
    [ "$#" -eq 1 ] && [ -d "$1" ] \
      || fail 'desktop client archive does not contain a single application directory'
    EXTRACTED_CLIENT="$1"
    [ -x "$EXTRACTED_CLIENT/cosyncing" ] \
      || fail 'desktop client archive contains no cosyncing executable'
    CLIENT_LAUNCH="$CLIENT_ROOT/cosyncing"
  fi

  # An app that is already open keeps running the bytes it started with. macOS `open -a` ACTIVATES a
  # running application rather than restarting it, and a second copy of the Linux binary is a second
  # window, not an upgrade. Replacing the tree below is still right — the next start gets the new version —
  # but the handoff and the launch line must not pretend the update took effect in the window on screen.
  if command -v pgrep >/dev/null 2>&1 && pgrep -f "$CLIENT_LAUNCH" >/dev/null 2>&1; then
    CLIENT_RUNNING=1
  fi

  if [ -e "$CLIENT_ROOT" ] || [ -L "$CLIENT_ROOT" ]; then
    [ -d "$CLIENT_ROOT" ] && [ ! -L "$CLIENT_ROOT" ] \
      || fail "unsafe desktop client path: $CLIENT_ROOT"
    [ "$(stat_owner "$CLIENT_ROOT")" = "$(id -u)" ] \
      || fail "desktop client directory is not owned by the current user: $CLIENT_ROOT"
    RETIRED_CLIENT="$(mktemp -d "$CLIENT_PARENT/.cosyncing-client.retired.XXXXXXXX")"
    rmdir "$RETIRED_CLIENT"
    mv "$CLIENT_ROOT" "$RETIRED_CLIENT" || fail 'could not retire the previous desktop client'
  fi
  mv "$EXTRACTED_CLIENT" "$CLIENT_ROOT" || fail 'could not install the desktop client'
  CLIENT_PLACED=1
  rmdir "$STAGED_CLIENT" 2>/dev/null || rm -rf "$STAGED_CLIENT"
  STAGED_CLIENT=''
  # This separate receipt records only a client this installer actually placed. Broker-only installs
  # leave it alone. Preserve framework links and executable bits while protecting the placed tree.
  CLIENT_RECEIPT="$STATE_HOME/client-receipt"
  if [ -e "$CLIENT_RECEIPT" ] || [ -L "$CLIENT_RECEIPT" ]; then
    [ -f "$CLIENT_RECEIPT" ] && [ ! -L "$CLIENT_RECEIPT" ] \
      && [ "$(stat_owner "$CLIENT_RECEIPT")" = "$(id -u)" ] \
      || fail 'existing desktop client receipt is unsafe'
  fi
  find "$CLIENT_ROOT" -type d -exec chmod go-rwx {} + \
    || fail 'could not protect desktop client directories'
  find "$CLIENT_ROOT" -type f -exec chmod go-rwx {} + \
    || fail 'could not protect desktop client files'
  if [ "$OS" = Darwin ]; then
    CLIENT_EXECUTABLE="$CLIENT_ROOT/Contents/MacOS/Cosyncing"
  else
    CLIENT_EXECUTABLE="$CLIENT_ROOT/cosyncing"
  fi
  STAGED_CLIENT_RECEIPT="$(mktemp "$STATE_HOME/.client-receipt.XXXXXXXX")"
  {
    printf 'schemaVersion=1\nproduct=cosyncing\nhost=%s\npath=%s\n' "$CLIENT_HOST" "$CLIENT_ROOT"
    printf 'version=%s\nsha256=%s\nexecutableSha256=%s\n' \
      "$VERSION" "$CLIENT_SHA256" "$(sha256_of "$CLIENT_EXECUTABLE")"
  } > "$STAGED_CLIENT_RECEIPT"
  chmod 600 "$STAGED_CLIENT_RECEIPT"
  mv "$STAGED_CLIENT_RECEIPT" "$CLIENT_RECEIPT" || fail 'could not commit desktop client receipt'
  STAGED_CLIENT_RECEIPT=''
  CLIENT_RECEIPT_COMMITTED=1
  if [ -n "$RETIRED_CLIENT" ]; then
    rm -rf "$RETIRED_CLIENT"
    RETIRED_CLIENT=''
  fi

  if [ "$OS" = Linux ]; then
    # A launcher entry, so the client is startable from the desktop rather than only by absolute path.
    # 755/644 rather than the script's owner-only umask: the desktop environment reads these.
    DESKTOP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
    ( umask 022; mkdir -p "$DESKTOP_DIR" ) || fail "could not create $DESKTOP_DIR"
    DESKTOP_ENTRY="$DESKTOP_DIR/cosyncing.desktop"
    STAGED_DESKTOP="$(mktemp "$DESKTOP_DIR/.cosyncing.desktop.XXXXXXXX")"
    {
      printf '[Desktop Entry]\n'
      printf 'Type=Application\n'
      printf 'Name=cosyncing\n'
      printf 'Comment=Drive your coding agents from anywhere\n'
      # The desktop menu starts the client with its own environment, not this script's, so a relocated
      # home has to travel in the launcher or the client reads ~/.cosyncing and finds no handoff. The
      # default home needs no such argument, and leaving it off keeps the common entry as it was.
      if [ "$STATE_HOME" = "$HOME/.cosyncing" ]; then
        printf 'Exec=%s\n' "$CLIENT_LAUNCH"
      else
        printf 'Exec=env COSYNCING_HOME=%s %s\n' "$STATE_HOME" "$CLIENT_LAUNCH"
      fi
      printf 'Terminal=false\n'
      printf 'Categories=Development;Network;\n'
    } > "$STAGED_DESKTOP"
    chmod 644 "$STAGED_DESKTOP"
    mv "$STAGED_DESKTOP" "$DESKTOP_ENTRY"
    STAGED_DESKTOP=''
    printf 'Desktop client: %s (launcher entry: %s)\n' "$CLIENT_ROOT" "$DESKTOP_ENTRY"
  else
    printf 'Desktop client: %s\n' "$CLIENT_ROOT"
    # A sandboxed macOS application does not have the home this script has. The kernel rewrites $HOME to
    # its container, so the offer written below into the broker's state home is a file the client is
    # denied — it is not that the client looks in the wrong place, it is that `~` means something else
    # inside the cage. Verified on a real Mac: two identical copies, one in the state home and one in the
    # container, and only the container copy was ever read.
    #
    # So the offer goes where the client's OWN home resolves to. The bundle identifier is read from the
    # application just placed rather than written down here, and the entitlement is read from its
    # signature, so an unsandboxed build of the same client keeps the ordinary path with no second rule to
    # maintain. Both commands ship with macOS.
    if BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' \
        "$CLIENT_ROOT/Contents/Info.plist" 2>/dev/null)" && [ -n "$BUNDLE_ID" ] \
      && codesign -d --entitlements - --xml "$CLIENT_ROOT" 2>/dev/null \
        | grep -A1 'com\.apple\.security\.app-sandbox' | grep -q '<true/>'
    then
      CLIENT_CONTAINER="$HOME/Library/Containers/$BUNDLE_ID/Data"
    fi
  fi
fi

# `setup` shows the whole plan and asks before it changes anything, and that consent is the point of the
# command. Under `curl … | sh` this script's stdin IS the pipe, so setup would read the rest of the script
# as answers — or see EOF and decline. Reading from the terminal restores the question. A run with no
# terminal at all (CI, a container, a remote command) prints the command and stops rather than taking the
# operator's consent as given: --yes and --accept-managed-runtime-ownership are never passed here.
#
# The open is probed inside a SUBSHELL. `:` is a POSIX special built-in, and a redirection error on a
# special built-in makes the shell itself exit: dash does, with status 2 and no message, so `… || ! :
# < /dev/tty` killed this script instead of taking the branch. In a subshell that exit is contained and
# becomes an ordinary non-zero status. `2>/dev/null` wraps the subshell so the open failure is quiet on
# the one path built to stop quietly.
#
# WHICH terminal descriptor matters, and only on macOS. A reopened `/dev/tty` there delivers nothing to a
# reader that has put the terminal in raw mode — `isTTY` is true, the mode change succeeds, and no keypress
# ever arrives. setup is exactly that reader, so `setup < /dev/tty` drew its first question and could never
# be answered: a macOS operator got a wizard frozen at the language prompt, and had to interrupt it and run
# setup by hand. Reproduced from three independent pseudo-terminals (an sshd pty, `expect`, a bare
# `pty.fork`), and only on macOS; Linux takes input either way.
#
# The descriptors this script INHERITED are unaffected, and `curl … | sh` only ever replaces stdin: stdout
# and stderr still carry the operator's terminal. So setup takes its stdin from whichever of those is one,
# and `/dev/tty` stays as the last resort for the case where both were redirected — which is where it still
# works, because a shell reading a here-string is not in raw mode.
setup_with_terminal() { "$BUN_BIN" "$APPLICATION" setup; }

if [ ! -t 1 ] && [ ! -t 2 ] && { [ ! -r /dev/tty ] || ! ( : < /dev/tty ) 2>/dev/null; }; then
  printf '\nNo terminal is attached, so setup was not run. Finish with:\n'
  print_setup_command
  exit 0
fi

printf '\n'
installer_message 'Running setup. It shows its plan and asks before changing anything.' \
  '正在运行安装配置。它会显示计划，并在做出更改前征求确认。'
SETUP_STATUS=0
if [ -t 1 ]; then
  setup_with_terminal 0<&1 || SETUP_STATUS=$?
elif [ -t 2 ]; then
  setup_with_terminal 0<&2 || SETUP_STATUS=$?
else
  setup_with_terminal < /dev/tty || SETUP_STATUS=$?
fi
if [ "$SETUP_STATUS" -ne 0 ]; then
  printf 'cosyncing install: setup did not complete; the broker files are installed. Rerun:\n' >&2
  print_setup_command >&2
  exit 1
fi

# Setup succeeded with the replacement. Only now offer to remove the old acquisition package.
# A declined or failed setup must leave it available for recovery.
if [ -n "$ADOPTED_NPM_INSTALL" ]; then
  NPM_ROOT=''
  command -v npm >/dev/null 2>&1 && NPM_ROOT="$(npm root -g 2>/dev/null)" || NPM_ROOT=''
  if [ -n "$NPM_ROOT" ] && [ -d "$NPM_ROOT/cosyncing" ]; then
    printf '\nThe npm package it came from is still installed at %s/cosyncing.\n' "$NPM_ROOT"
    printf 'Its own `setup` would copy itself back over the install just made.\n'
    printf 'Remove it now? [y/N] '
    REPLY=''
    read -r REPLY < /dev/tty || REPLY=''
    case "$REPLY" in
      y|Y|yes|YES|Yes)
        if npm uninstall -g cosyncing >/dev/null 2>&1; then
          printf 'Removed the npm package.\n'
        else
          printf 'Could not remove the npm package; remove it by hand:\n  npm uninstall -g cosyncing\n' >&2
        fi ;;
      *) printf 'Left it in place. Remove it later with:\n  npm uninstall -g cosyncing\n' ;;
    esac
  fi
fi

# The web client is version-stamped, so an upgrade does not replace the previous root — it lands beside
# it and, until this existed, abandoned it: two 38 MB trees on a real Mac after one upgrade, referenced
# by nothing. Every sibling but the current one goes, so a host that has already leaked several is healed
# rather than merely stopped from leaking more. The install directory is one this installer owns
# outright — it refuses an unowned application, alias or web root above — so a `cosyncing-web-*` in it is
# either this release's or a superseded one.
#
# AFTER setup, never before. Until setup returns, one of these can still be the tree the running broker is
# serving; setup is what rewrites the service definition and restarts it against the new root. A failed
# setup exits above and leaves them all alone. A symlink is skipped rather than followed, and so is
# anything this user does not own.
for SUPERSEDED in "$INSTALL_DIR"/cosyncing-web-*; do
  [ -d "$SUPERSEDED" ] && [ ! -L "$SUPERSEDED" ] && [ "$SUPERSEDED" != "$WEB_ROOT" ] || continue
  [ "$(stat_owner "$SUPERSEDED")" = "$(id -u)" ] || continue
  if rm -rf "$SUPERSEDED"; then
    printf 'Removed the superseded web client: %s\n' "$SUPERSEDED"
  else
    printf 'Could not remove the superseded web client; remove it by hand:\n  %s\n' "$SUPERSEDED" >&2
  fi
done

# Stop an open desktop client before publishing a one-use offer. A client from
# this release watches the inbox while running; publishing first would let it
# claim the offer and then receive SIGTERM between acceptance and persistence.
# Never escalate to SIGKILL. If the process does not exit, leave it untouched
# from here onward and publish the offer for its watcher or a manual reopen.
if [ -z "$CLIENT_SKIP" ] && [ -n "$CLIENT_RUNNING" ]; then
  if command -v pkill >/dev/null 2>&1 \
    && pkill -TERM -f "$CLIENT_LAUNCH" >/dev/null 2>&1
  then
    CLIENT_STOP_WAIT=0
    while pgrep -f "$CLIENT_LAUNCH" >/dev/null 2>&1 \
      && [ "$CLIENT_STOP_WAIT" -lt 5 ]
    do
      sleep 1
      CLIENT_STOP_WAIT=$((CLIENT_STOP_WAIT + 1))
    done
    if ! pgrep -f "$CLIENT_LAUNCH" >/dev/null 2>&1; then
      CLIENT_RUNNING=''
      printf 'Desktop client: closed the previous version and will restart %s.\n' "$VERSION"
    fi
  fi
fi

# ---------------------------------------------------------------------------------------------------
# The pairing handoff.
#
# The client reads $COSYNCING_HOME/client-pairing.json at startup and watches for a new handoff while it
# remains open. It imports and deletes the offer, so an all-in-one install is already paired with the
# broker beside it instead of asking a user to retype a QR payload from one window into another. The
# offer is one-use and expires in five minutes, exactly as `pair` prints it, so a file left behind by a
# client that never started is a dead offer rather than a standing credential.
#
# Parsed with the Bun this install just resolved rather than with awk: it is already a hard dependency of
# the thing being installed, and a JSON reader assembled from line matching would be the least trustworthy
# part of an installer whose whole posture is exact agreement.
# ---------------------------------------------------------------------------------------------------

# Where the client will look, which is not always where the broker keeps its state. On a sandboxed macOS
# client that is the container; everywhere else it is the state home the installer and broker share.
if [ "$OS" = Darwin ] && [ -z "$CLIENT_SKIP" ]; then
  if [ -n "$CLIENT_CONTAINER" ]; then
    # The sandboxed app cannot spawn Bun outside its container. Install its narrow,
    # independent same-user helper through the already authenticated JS bundle.
    if ! "$BUN_BIN" "$APPLICATION" client-update install-helper >/dev/null; then
      printf 'Desktop updates: helper setup needs attention; Download remains available.\n' >&2
    fi
  else
    # An unsandboxed app spawns the helper itself and needs no bridge. Retire one an earlier sandboxed
    # install left behind; a bridge that changed since, or a running desktop update, keeps it.
    "$BUN_BIN" "$APPLICATION" client-update refresh-helper >/dev/null 2>&1 || :
  fi
fi
HANDOFF_HOME="$STATE_HOME"
if [ -n "$CLIENT_CONTAINER" ]; then
  HANDOFF_HOME="$CLIENT_CONTAINER/.cosyncing"
fi
PAIRING_FILE="$HANDOFF_HOME/client-pairing.json"
# How long to wait, after the client has been started, for the broker to report the offer redeemed.
HANDOFF_CONFIRM_SECONDS=20
HANDOFF_LOG="$STATE_HOME/logs/pairing-handoff.log"
PAIRING_ID=''
# One bounded line per handoff step, in the state home, so "what did the installer see" is still answerable
# after the terminal is closed. $WORK is deleted by the exit trap, which is precisely where a log meant to
# outlive the run must not go.
#
# Only the step name, the exit code, and the CLI's own detail code are recorded, and they are passed as
# arguments the caller has already reduced to those three things. The pairing QR is a one-use credential and
# the broker token is a credential, so no stdout capture is ever appended here.
handoff_log() {
  mkdir -p "${HANDOFF_LOG%/*}" 2>/dev/null || return 0
  chmod 700 "${HANDOFF_LOG%/*}" 2>/dev/null || true
  printf '%s step=%s exit=%s detail=%s\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf unknown)" "$1" "$2" "$3" \
    >> "$HANDOFF_LOG" 2>/dev/null || true
  chmod 600 "$HANDOFF_LOG" 2>/dev/null || true
  return 0
}
# The CLI states its own reason on stderr as "[error] <detail-code>: <message>". Take the code and nothing
# else, so a bounded reason outlives the run without carrying a URL, a query, a credential, or an offer.
handoff_error_detail() {
  "$BUN_BIN" -e '
    const text = await Bun.file(process.argv[1]).text();
    const line = text.split("\n").find((entry) => entry.startsWith("[error] ")) ?? "";
    const code = line.slice(8).split(":")[0].trim();
    console.log(/^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : "no-detail-code");
  ' "$1" 2>/dev/null || printf 'unreadable'
}
# The operator's one line about a handoff that did not happen. $2 is the detail CODE and not the sentence,
# because a line the operator greps has to carry the token the CLI actually printed while the sentence stays
# the thing they read. handoff_announce is for the steps already on the record, so nothing logs twice.
handoff_announce() {
  printf 'Pairing handoff: skipped — %s. Pair by hand with:\n  %s pair\n' "$1" "$APPLICATION"
}
handoff_failed() {
  handoff_announce "$1"
  handoff_log "${HANDOFF_STEP:-handoff}" 1 "$2"
}

# The state home always exists by here. A container may not: macOS creates one at the application's first
# launch, and on a first install that has not happened yet. Creating it ourselves is enough — verified on a
# real Mac, where containermanagerd ADOPTED the hand-made directory, wrote its own metadata into it, and
# the application launched and read the offer out of it. Owner-only, because that is what macOS makes it,
# and because `mkdir -p` would otherwise leave it at whatever umask this script inherited.
#
# Returns non-zero rather than failing the install: if a future macOS refuses to adopt a directory it did
# not create, this ends as every other handoff failure does — no offer written, pair by hand.
ensure_handoff_home() {
  [ -d "$HANDOFF_HOME" ] && return 0
  mkdir -p "$HANDOFF_HOME" 2>/dev/null || return 1
  [ -z "$CLIENT_CONTAINER" ] \
    || chmod 700 "$(dirname "$CLIENT_CONTAINER")" "$CLIENT_CONTAINER" 2>/dev/null \
    || true
  chmod 700 "$HANDOFF_HOME" 2>/dev/null || true
  return 0
}

# Is this broker answering as itself on its own loopback port? Sets LISTENER_URL, or HANDOFF_REASON.
#
# `status --readiness` is deliberately not the full `status --json`. The full report also reads the session
# roster, and on a broker whose 4s roster TTL has lapsed — which is nearly always — that read opens a
# whole-roster sweep, so the probe made the broker busier while asking it whether it was busy. It also
# sampled the endpoint exactly once, and one stall was one skipped handoff: measured on an installed broker
# with ~4,900 sessions, the health route takes 6-8s about once a minute during discovery, and the first
# sweep after a service start took 22.6s. Readiness waits, and asks nothing else.
broker_ready_for_handoff() {
  LISTENER_URL=''
  HANDOFF_REASON=''
  HANDOFF_STEP='readiness'
  if "$BUN_BIN" "$APPLICATION" status --json --readiness \
      > "$WORK/readiness.json" 2> "$WORK/readiness.err"
  then
    READINESS_EXIT=0
  else
    READINESS_EXIT=1
  fi
  # The CLI's own detail code, not an inference from an exit status. "Nothing answered" and "something else
  # answered" need different sentences, and only the first is worth waiting out again.
  HANDOFF_DETAIL="$("$BUN_BIN" -e '
    const report = JSON.parse(await Bun.file(process.argv[1]).text());
    console.log((report?.detailCodes ?? []).join(",") || (report?.ok === true ? "ready" : "not-ready"));
  ' "$WORK/readiness.json" 2>/dev/null || printf 'unreadable')"
  handoff_log readiness "$READINESS_EXIT" "$HANDOFF_DETAIL"
  LISTENER_URL="$("$BUN_BIN" -e '
    const report = JSON.parse(await Bun.file(process.argv[1]).text());
    const url = report?.listener?.url;
    if (report?.product !== "cosyncing" || report?.listener?.ready !== true || typeof url !== "string") process.exit(1);
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username || parsed.password) process.exit(1);
    console.log(url);
  ' "$WORK/readiness.json" 2>/dev/null || true)"
  [ -n "$LISTENER_URL" ] && return 0
  case ",$HANDOFF_DETAIL," in
    *,internal-endpoint-identity-mismatch,*)
      HANDOFF_REASON='the local endpoint answered as something other than this broker'
      ;;
    *,internal-endpoint-unauthenticated,*)
      # A cosyncing endpoint that answered WITHOUT authenticating this installation's token. Not the case
      # above -- that responder named a different product -- and not proof of local ownership either:
      # `machine` is withheld from every caller the responder will not authenticate, so another cosyncing
      # broker answers identically to a token it does not recognise, and one reached over a WSL port relay,
      # in a second container, or behind a second state home on a shared port looks exactly like this.
      # So the sentence belongs to the endpoint that answered, and the hint points at the listener rather
      # than at setup: rewriting this token repairs our own broker and nothing anybody else's.
      HANDOFF_PORT="$("$BUN_BIN" -e '
        const report = JSON.parse(await Bun.file(process.argv[1]).text());
        const port = report?.listener?.port;
        console.log(Number.isInteger(port) && port > 0 ? String(port) : "");
      ' "$WORK/readiness.json" 2>/dev/null || true)"
      # Named per host: the operator is being handed a command to run, and `ss` is not on macOS.
      if [ "$OS" = Darwin ]; then
        HANDOFF_PROBE='lsof -nP -iTCP -sTCP:LISTEN'
        [ -z "$HANDOFF_PORT" ] || HANDOFF_PROBE="lsof -nP -iTCP:$HANDOFF_PORT -sTCP:LISTEN"
      else
        HANDOFF_PROBE='ss -ltnp'
        [ -z "$HANDOFF_PORT" ] || HANDOFF_PROBE="ss -ltnp | grep :$HANDOFF_PORT"
      fi
      # The port when the report carried one, the configured port in words when it did not, so the sentence
      # reads the same either way. Built in pieces because the operator gets one line.
      HANDOFF_WHERE="on port $HANDOFF_PORT"
      [ -n "$HANDOFF_PORT" ] || HANDOFF_WHERE='on the configured port'
      HANDOFF_REASON="a cosyncing endpoint $HANDOFF_WHERE did not accept this installation's credential"
      HANDOFF_REASON="$HANDOFF_REASON (find out what owns it: $HANDOFF_PROBE)"
      ;;
    *)
      HANDOFF_REASON="the local listener did not report ready (detail: $HANDOFF_DETAIL)"
      ;;
  esac
  return 1
}

if [ -n "$CLIENT_SKIP" ]; then
  # No client on this host, so no offer is created. Writing one would burn a one-use pairing that expires
  # in five minutes and that nothing here can redeem, and leave it on disk looking like a credential.
  printf 'Pairing handoff: not needed, no desktop client was installed. Pair another device with:\n  %s pair\n' \
    "$APPLICATION"
elif ! ensure_handoff_home; then
  handoff_failed "the client's own home could not be created at $HANDOFF_HOME" 'handoff-home-unwritable'
elif ! broker_ready_for_handoff; then
  # The readiness step wrote its own line, with the CLI's detail code, before returning.
  handoff_announce "${HANDOFF_REASON:-the local listener did not report ready}"
else
  # stderr goes to a file in $WORK and is reduced to its detail code, never printed. The same command's
  # stdout carries the one-use QR, and this script is usually the tail of a pipe into a terminal.
  if "$BUN_BIN" "$APPLICATION" pair --json --broker-url "$LISTENER_URL" \
      > "$WORK/pairing.json" 2> "$WORK/pairing.err"
  then
    HANDOFF_STEP='offer'
    # The staging path is created before the reply is read and OUTSIDE the failure handling below, so this
    # is the one command in the step whose failure could still end the installer on the spot: under
    # `set -eu` a bare failed assignment exits with no handoff line and no reason, which is exactly the
    # record the step promises. Folding the failure into the variable keeps it inside the step that knows
    # the failure's name, and an empty path stops the publish attempt rather than handing an empty argument
    # to the writer, to chmod, or to mv.
    STAGED_PAIRING="$(mktemp "$HANDOFF_HOME/.client-pairing.XXXXXXXX" 2>/dev/null)" || STAGED_PAIRING=''
    # The whole reply is validated BEFORE any of it is written, and the step is logged only once the file has
    # landed. It used to answer for itself off the command's exit status alone: `exit=0 detail=created` went
    # on the record before the pairing id had been read and before the file existed, so a broker that answered
    # 200 with something unusable left a log line saying "created" above a handoff that never happened, and
    # then the acceptance step below skipped itself without saying anything at all.
    #
    # Success prints the pairing id and stages the file; failure prints the reason code and leaves nothing
    # behind. The id is never logged -- it names an offer that is live for five minutes -- and it is validated
    # here rather than trusted, because it is what the acceptance step asks the broker about.
    OFFER_REPLY="$("$BUN_BIN" -e '
      const [reply, staged] = process.argv.slice(1);
      const refuse = (code) => { console.log(code); process.exit(1); };
      // Asked to publish into nothing: a fault of this script rather than of the broker, so it is named
      // before the reply is even read. An offer nobody can write down is still no handoff.
      if (typeof staged !== "string" || staged.length === 0) refuse("offer-file-unwritable");
      let offer;
      try { offer = JSON.parse(await Bun.file(reply).text()); } catch { refuse("offer-reply-unreadable"); }
      const { pairingId, qr, brokerUrl, expiresAt } = offer ?? {};
      if (typeof pairingId !== "string" || !/^pair_[A-Za-z0-9_-]{20,32}$/.test(pairingId)) {
        refuse("offer-reply-invalid");
      }
      if (![qr, brokerUrl, expiresAt].every((value) => typeof value === "string" && value.length > 0)) {
        refuse("offer-reply-invalid");
      }
      if (!Number.isFinite(Date.parse(expiresAt))) refuse("offer-reply-invalid");
      try {
        const body = JSON.stringify({ schemaVersion: 1, qr, brokerUrl, expiresAt }, null, 2);
        await Bun.write(staged, `${body}\n`);
      } catch { refuse("offer-file-unwritable"); }
      console.log(pairingId);
    ' "$WORK/pairing.json" "$STAGED_PAIRING" 2>/dev/null)" \
      && OFFER_REPLY_EXIT=0 || OFFER_REPLY_EXIT=1
    if [ "$OFFER_REPLY_EXIT" -eq 0 ] && chmod 600 "$STAGED_PAIRING" && mv "$STAGED_PAIRING" "$PAIRING_FILE"
    then
      # Kept only now. This is what the confirmation step below asks the broker about, and asking is only
      # worth doing once there is an offer on disk that the client can read.
      PAIRING_ID="$OFFER_REPLY"
      STAGED_PAIRING=''
      handoff_log offer 0 created
      printf 'Pairing handoff: %s (one-use, expires in five minutes)\n' "$PAIRING_FILE"
    else
      # One outcome per step, and this is the only one the step writes. A pairing id that failed the shape
      # test, a reply that was not JSON at all, and a reply that could not be staged are three different
      # faults, and all three used to leave the installer with a handoff it did not have and nothing on the
      # record to say so.
      case "$OFFER_REPLY" in
        offer-*) OFFER_DETAIL="$OFFER_REPLY" ;;
        # The reply was usable and the staged file was not: there is nothing here for the client to read.
        *) OFFER_DETAIL='offer-file-unwritable' ;;
      esac
      [ -z "$STAGED_PAIRING" ] || rm -f "$STAGED_PAIRING"
      STAGED_PAIRING=''
      handoff_failed "the pairing offer could not be published (detail: $OFFER_DETAIL)" "$OFFER_DETAIL"
    fi
  else
    HANDOFF_STEP='offer'
    OFFER_DETAIL="$(handoff_error_detail "$WORK/pairing.err")"
    if [ "$OFFER_DETAIL" = 'pairing-create-unverified' ]; then
      # The POST may have reached the broker. Its answer was lost, so there is no offer file for this client,
      # but saying "no offer" and inviting another POST immediately would claim more than we know.
      printf 'Pairing handoff: unverified — the broker did not answer the offer request. No handoff file was written. An unused offer may exist; wait five minutes before creating another with:\n  %s pair\n' \
        "$APPLICATION"
      handoff_log offer 1 "$OFFER_DETAIL"
    else
      handoff_failed "the broker did not issue a pairing offer (detail: $OFFER_DETAIL)" "$OFFER_DETAIL"
    fi
  fi
fi

if [ -z "$CLIENT_SKIP" ]; then
  if [ -n "$CLIENT_RUNNING" ]; then
    printf 'Desktop client: could not close the previous version safely. Quit and reopen %s within five minutes to finish pairing and use %s.\n' \
      "$CLIENT_LAUNCH" "$VERSION"
  elif [ -n "$CLIENT_CONTAINER" ]; then
    # Deliberately WITHOUT --env. COSYNCING_HOME is the only thing this client reads that variable for,
    # and pointing a sandboxed process at an absolute path outside its container just makes the read fail:
    # it would look at the state home, be denied, and report no handoff. Left alone it resolves $HOME to
    # its container, which is exactly where the offer above was written.
    if open -a "$CLIENT_LAUNCH" >/dev/null 2>&1; then
      printf 'Launched %s\n' "$CLIENT_LAUNCH"
    else
      printf 'Could not launch %s; open it from Finder.\n' "$CLIENT_LAUNCH"
    fi
  elif [ "$OS" = Darwin ]; then
    # LaunchServices starts the app with its own environment and drops the caller's, so a relocated home
    # must be handed over explicitly or the client reads ~/.cosyncing and silently finds no handoff.
    # `--env` is not on every macOS this installer supports, hence the plain retry.
    if open --env "COSYNCING_HOME=$STATE_HOME" -a "$CLIENT_LAUNCH" >/dev/null 2>&1; then
      printf 'Launched %s\n' "$CLIENT_LAUNCH"
    elif open -a "$CLIENT_LAUNCH" >/dev/null 2>&1; then
      printf 'Launched %s (without COSYNCING_HOME: this open(1) has no --env)\n' "$CLIENT_LAUNCH"
    else
      printf 'Could not launch %s; open it from Finder.\n' "$CLIENT_LAUNCH"
    fi
  else
    # Detached from every pipe: this script is usually the tail of a `curl … | sh` pipeline, and a GUI
    # holding one open would leave the operator's terminal blocked behind a window they just opened.
    #
    # This reports what it did, not that it worked. There is no success to test for: the placement step
    # above already failed closed unless the executable is there, a GUI that dies after exec does so in
    # its own process well after this script has gone, and the previous `( … & ) && printf 'Launched'`
    # claimed success unconditionally, because a subshell that backgrounds a job exits 0 whatever the job
    # does. macOS keeps a real three-way answer below because `open` asks LaunchServices and gets one.
    "$CLIENT_LAUNCH" >/dev/null 2>&1 </dev/null &
    printf 'Started %s\nIf no window appears, start it from your applications menu.\n' "$CLIENT_LAUNCH"
  fi

  # Did it work? The offer file cannot answer that: the client erases the file BEFORE it asks for its
  # credential, so a vanished file is exactly as consistent with "the client never started" as with "the
  # client is paired". Ask the broker, which is the only witness, and keep the three answers separate:
  # accepted, still waiting, and could not verify. Collapsing the third into the first is how a one-use
  # offer gets burned and the operator gets told something that is not true.
  #
  # Skipped when the previous version could not be closed: nothing was launched, so waiting would only
  # delay the message that already tells the operator what to do.
  if [ -z "$CLIENT_RUNNING" ] && [ -n "$PAIRING_ID" ]; then
    HANDOFF_STEP='acceptance'
    if "$BUN_BIN" "$APPLICATION" pair --status "$PAIRING_ID" --json --timeout "$HANDOFF_CONFIRM_SECONDS" \
        > "$WORK/acceptance.json" 2> "$WORK/acceptance.err"
    then
      ACCEPTANCE_EXIT=0
    else
      ACCEPTANCE_EXIT=1
    fi
    ACCEPTANCE="$("$BUN_BIN" -e '
      const report = JSON.parse(await Bun.file(process.argv[1]).text());
      const state = report?.state;
      console.log(report?.ok !== true ? "unverifiable"
        : state === "accepted" && typeof report.peerId === "string" ? `accepted ${report.peerId}`
        : state === "pending" ? "pending"
        : state === "expired" ? "expired"
        : state === "not-found" ? "not-found"
        : "unverifiable");
    ' "$WORK/acceptance.json" 2>/dev/null || printf 'unverifiable')"
    handoff_log acceptance "$ACCEPTANCE_EXIT" "$ACCEPTANCE"
    case "$ACCEPTANCE" in
      accepted\ *)
        # What the broker witnessed, and no more than that. It records the peer when the client asks for its
        # credential; the client then has to store that credential and make itself use it, and both of those
        # happen after this answer, in a process this script cannot see. Saying "paired" here is how an
        # install comes to report success above a window that still says "Connect this device".
        printf 'Desktop client: the broker accepted peer %s. Check that it shows connected.\n' \
          "${ACCEPTANCE#accepted }"
        ;;
      pending)
        printf 'Desktop client: not paired yet. Open %s within five minutes; the offer is still waiting.\n' \
          "$CLIENT_LAUNCH"
        ;;
      expired)
        printf 'Desktop client: the pairing offer expired before anything accepted it. Pair by hand with:\n  %s pair\n' \
          "$APPLICATION"
        ;;
      not-found)
        printf 'Desktop client: the broker no longer holds that pairing offer. Pair by hand with:\n  %s pair\n' \
          "$APPLICATION"
        ;;
      *)
        printf 'Desktop client: pairing was issued, but acceptance could not be confirmed. Check with:\n  %s devices list\n' \
          "$APPLICATION"
        ;;
    esac
  fi
fi
