#!/usr/bin/env bash
# The alerts-reader token (GET /v1/staff/alerts; the coordinator's ruling on #276, Dec 4 2026), made and placed in one
# step, so nobody assembles, prints or pastes it:
#   scripts/alerts-reader-token.sh dev|prod OUTFILE [--rotate]
# - a random token (32 bytes, base64url) is made in memory;
# - its sha256 only is set as the control Worker's secret ALERTS_READER_SHA256 (wrangler secret put, read from stdin);
# - the token is written to OUTFILE, mode 0600, created atomically, never inside a git work tree, never over a
#   symlink, and never over an existing file unless --rotate (rotation: run it again; the old token stops working).
# The token never reaches argv, stdout, stderr or any log. Only the watcher process reads OUTFILE.
# Run by William in his session (DEV now; PROD in the first-deploy packet), with wrangler signed in to that account.
# If writing the file fails after the secret was set, just run it again (with --rotate if a file was left): the
# secret then matches the new token.
set -euo pipefail
set +x  # (never traced: a trace would print the token; Codex 2 on #285)
set +a  # (never auto-exported: under bash -a every assignment below would reach the children; Codex r2 1 on #285)
umask 077
# (never inherited or exported: an exported TOKEN from the caller would reach every child; Codex 2 on #285)
unset -v TOKEN HASH
declare +x TOKEN HASH
die() { echo "alerts-reader-token: $*" >&2; exit 1; }

[ "$#" -ge 2 ] && [ "$#" -le 3 ] || die "usage: $0 dev|prod OUTFILE [--rotate]"
ENV_NAME=${1:-}; OUT=${2:-}; ROTATE=${3:-}
case "$ENV_NAME" in dev|prod) ;; *) die "usage: $0 dev|prod OUTFILE [--rotate]" ;; esac
[ -n "$OUT" ] || die "usage: $0 dev|prod OUTFILE [--rotate]"
[ -z "$ROTATE" ] || [ "$ROTATE" = "--rotate" ] || die "the third argument, if any, is --rotate"
case "$OUT" in /*) ;; *) die "OUTFILE must be an absolute path" ;; esac
DIR=$(dirname -- "$OUT")
[ -d "$DIR" ] || die "OUTFILE's directory doesn't exist: $DIR"
[ ! -L "$DIR" ] || die "OUTFILE's directory is a symlink: refused"
[ ! -L "$OUT" ] || die "OUTFILE is a symlink: refused"
[ ! -d "$OUT" ] || die "OUTFILE is a directory: refused"
[ ! -e "$OUT" ] || [ "$ROTATE" = "--rotate" ] || die "OUTFILE exists: pass --rotate to replace it (the old token then stops working)"
command -v git >/dev/null || die "git is needed (to refuse a path inside a work tree)"
if git -C "$DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then die "OUTFILE is inside a git work tree: refused (a token must never be committed)"; fi
# (the directory must not let others read or list it)
PERM=$(stat -c %a -- "$DIR")
[ $((8#$PERM & 8#077)) -eq 0 ] || die "OUTFILE's directory is readable by others (mode $PERM): use a 0700 directory"

HERE=$(cd -- "$(dirname -- "$0")" && pwd)
CONTROL="$HERE/../packages/control"
WRANGLER=${WRANGLER_BIN:-wrangler}
ENV_ARGS=()
[ "$ENV_NAME" = prod ] && ENV_ARGS=(--env prod)

# The token and its hash, in memory only (the token is never an argument to any command).
TOKEN=$(python3 -I -c 'import base64, secrets; print(base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode())')
[ "${#TOKEN}" -eq 43 ] || die "making the token"
HASH=$(printf '%s' "$TOKEN" | python3 -I -c 'import hashlib, sys; print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())')

# The token file is made (in a temporary name beside OUTFILE) before the secret changes, so an unwritable directory
# fails here, with the old token still working (Codex 3 on #285).
TMPF=$(mktemp -- "$DIR/.alerts-reader.XXXXXX") || die "can't write in $DIR; nothing changed"
trap 'rm -f -- "$TMPF"' EXIT
printf '%s\n' "$TOKEN" > "$TMPF" || die "can't write in $DIR; nothing changed"
chmod 600 -- "$TMPF"

printf '%s' "$HASH" | (cd "$CONTROL" && "$WRANGLER" secret put ALERTS_READER_SHA256 --config wrangler.json "${ENV_ARGS[@]}") >/dev/null \
  || die "setting the Worker secret ALERTS_READER_SHA256 ($ENV_NAME); no token file written, the old token still works"

# Installed: replacing the old token with --rotate; without it, never over a file that appeared since the checks
# (ln refuses an existing name). -T: OUTFILE itself, never a name inside it, should it have become a directory since
# the checks (Codex r2 2 on #285).
if [ "$ROTATE" = "--rotate" ]; then
  mv -fT -- "$TMPF" "$OUT" 2>/dev/null || die "OUTFILE can't be replaced (did it become a directory?); the secret is already new: fix it and run again with --rotate"
else
  ln -T -- "$TMPF" "$OUT" 2>/dev/null || die "OUTFILE appeared meanwhile; the secret is already new: run again with --rotate"
  rm -f -- "$TMPF"
fi
trap - EXIT
unset TOKEN HASH
echo "alerts-reader-token: set ALERTS_READER_SHA256 for $ENV_NAME and wrote the token to $OUT (mode 0600)"
