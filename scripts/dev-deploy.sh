#!/usr/bin/env bash
# DEV deploy of sagebrush-gpu control at https://gpu-dev.sagebrush.space, from this checkout.
#
#   scripts/dev-deploy.sh --dry-run     # prints every step and deploys nothing; it only fetches main into a throwaway temp repository
#   scripts/dev-deploy.sh               # does it; safe to run again (each step skips what's already done)
#   scripts/dev-deploy.sh --owner EMAIL # also bootstraps the DEV test org with EMAIL as its owner (step 6c)
#   scripts/dev-deploy.sh --ci          # the GitHub workflow (.github/workflows/dev-deploy.yml): the saved DEV token from
#                                       # CLOUDFLARE_GPU_DEV_TOKEN only, no secret files; the Worker's secrets and the WorkOS
#                                       # redirect must already be set (checked, never written)
#   scripts/dev-deploy.sh --ci --prebuilt   # the same, with the UI already built (packages/ui/dist/web) by a job without
#                                       # the token, and node_modules installed with --ignore-scripts: no install or
#                                       # build code runs while the token is in any process's environment
#
# The Cloudflare token, in this order: CLOUDFLARE_API_TOKEN in the environment; else the saved DEV deploy token at
# /run/secrets/cocalc/cloudflare-gpu-dev (so an agent can deploy DEV without anyone signing in); else William's
# `cf auth login` session (OAuth, in a browser; `cf auth logout` after), from which step 1 mints a short-lived, minimally
# scoped token. Either way it's held in this process's environment only (never an argument, a log or a printed
# line). A minted one is deleted on exit; the saved one is left as it is. See scripts/DEV-DEPLOY-RUNBOOK.md.
#
# Steps, each failing closed:
#   0. preflight: tools, a clean checkout at a commit on origin/main (DEV deploys only reviewed code), the secret files present
#   1. Cloudflare: CLOUDFLARE_API_TOKEN, else the saved DEV token, else one minted from the cf session (else "run: cf auth login")
#   2. D1: create sbgpu-control if it's missing
#   3. migrations: the SEC-carried gpu-d1 r9 scripts (verified copy), list mode, then APPLY=1
#   4. build the UI assets
#   5. deploy the Worker with a generated config (the real database id, the DEV vars, the custom domain route)
#   6. Worker secrets: read from /run/secrets/cocalc or generated here; only the ones not set yet (never rotated; --ci: checked only)
#   6b. WorkOS: the DEV callback is an allowed redirect (added with the API if it isn't; --ci: checked only)
#   6c. with --owner EMAIL only: the DEV test org, its owner, a class project and its budget (operator SQL, idempotent)
#   7. smoke checks, PASS/FAIL each
#
# The Cloudflare token is in the environment only of the steps that need it (wrangler, the pinned cf, curl through
# a 0600 header file): the UI install and build (third-party npm code) run with it unset.
# Secrets: values are read from /run/secrets/cocalc or generated in memory, written only to one mode-0600 JSON
# file in a mode-0700 temp directory for `wrangler secret bulk`, and that directory is removed on exit. Nothing
# secret is printed; the script prints names only.
# (never traced: run as bash -x, a trace would print HARNESS_SECRET's value wherever it's expanded (Codex at 4a7f5d9))
{ set +x; } 2>/dev/null
set -uo pipefail
# (the DEV harness's sign-in secret, when the workflow passes it: a shell variable only from here on, never in any child's
# environment (installs, builds, wrangler, python); 6d checks it and puts it on stdin (SEC's H1 on #606))
export -n HARNESS_SECRET 2>/dev/null || true
# (a malformed one is refused here, before anything is deployed or written; never shown. The base64url alphabet is
# spelled out and matched in the C locale: a range like A-Z can take other letters in another locale, so a value of
# non-ASCII letters would reach the Worker, whose own check would then fail its config: DEV down)
harness_secret_ok() {
  local LC_ALL=C
  [[ "$HARNESS_SECRET" =~ ^[ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-]{43,128}$ ]]
}
# (what the harness address holds beyond step 6d's one membership: any organization role, or any active membership (by
# its address, or linked to its user under another), in a team, or under another address (the bootstrap, keyed by the
# address, would add a second)
# other than a member of the class project with at most $3.00. 0 on a fresh or ordinary account; the argument is the
# class project's fixed id. The ceiling is the earlier $3.00 cap, not today's $2.00: this runs before the bootstrap, and
# rows up to $3.00 are this step's own, from before the cap was lowered; the bootstrap below lowers them to $2.00)
harness_extra_sql() {
  echo "SELECT (SELECT COUNT(*) FROM org_members o JOIN users u ON u.id = o.user_id WHERE u.email = 'harness@dev.invalid')
    + (SELECT COUNT(*) FROM members m WHERE (m.email = 'harness@dev.invalid' OR m.user_id IN (SELECT id FROM users WHERE email = 'harness@dev.invalid')) AND m.status = 'active' AND (m.project_id <> '$1' OR m.role <> 'member' OR m.team_id IS NOT NULL OR m.email <> 'harness@dev.invalid'
         OR EXISTS (SELECT 1 FROM allocations a WHERE a.project_id = m.project_id AND a.holder_kind = 'member' AND a.holder_id = m.id AND a.amount > 3000000))) AS n"
}
if [ -n "${HARNESS_SECRET:-}" ] && ! harness_secret_ok; then
  echo "HARNESS_SECRET is malformed (43 to 128 base64url characters; not shown)" >&2; exit 1
fi

DRY=0
CI=0
PREBUILT=0
OWNER=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --ci) CI=1 ;;
    --prebuilt) PREBUILT=1 ;;
    # (a value is required, never another option; one --owner only; a newline is refused, not stripped)
    --owner) [[ $# -ge 2 && -n "$2" && "$2" != -* && "$2" != *$'\n'* && -z "$OWNER" ]] \
               || { echo "usage: $0 [--dry-run] [--ci [--prebuilt]] [--owner EMAIL] (--owner once, with an address)" >&2; exit 2; }
             OWNER="$2"; shift ;;
    *) echo "usage: $0 [--dry-run] [--ci [--prebuilt]] [--owner EMAIL]" >&2; exit 2 ;;
  esac
  shift
done
[ "$PREBUILT" = 0 ] || [ "$CI" = 1 ] || { echo "usage: --prebuilt is for --ci only" >&2; exit 2; }
# (the GitHub workflow passes the saved DEV token as CLOUDFLARE_GPU_DEV_TOKEN: it moves into an unexported shell variable
# at once, so no child process (the UI install and build included) ever has it in its environment)
SAVED_ENV_TOKEN=${CLOUDFLARE_GPU_DEV_TOKEN:-}
unset CLOUDFLARE_GPU_DEV_TOKEN
# (the owner's sign-in email: stored lower-cased, as users.email requires; a strict shape, so it can't carry SQL)
if [ -n "$OWNER" ]; then
  OWNER=$(printf '%s' "$OWNER" | tr '[:upper:]' '[:lower:]')
  [[ "$OWNER" =~ ^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$ && ${#OWNER} -le 254 ]] || { echo "--owner: not an email address: $OWNER" >&2; exit 2; }
  [ "$OWNER" != "harness@dev.invalid" ] || { echo "--owner: harness@dev.invalid is reserved for the rehearsal harness" >&2; exit 2; }
fi

DOMAIN=gpu-dev.sagebrush.space
ORIGIN="https://$DOMAIN"
DBNAME=sbgpu-control
DEV_R2_BUCKET=sagebrush-gpu-dev           # the DEV bucket (it exists; never created here); R2_BUCKET overrides it
INSTALLATION=gpudev                       # SBGPU_INSTALLATION: 4 to 8 of [a-z0-9]; names this deployment's pods
MACHINE_DOMAIN=machines-dev.sagebrush.space   # machine relay host (not routed yet: no machine runs in this deploy)
PAIR_AUD=https://dev.sagebrush.space      # PAIR_ATTESTATION_AUD: the DEV fleet service's origin, the pair attestations' verifier
KEYS_ORIGIN=https://keys-dev.sagebrush.space   # the DEV Sagebrush keys page's origin: the card links there to type a pairing code
WRANGLER_VERSION=4.170.0
# (GPU_D1: the SEC-carried gpu-d1 bundle, vendored as scripts/gpu-d1; r10: DEV checks the deployed main commit, no fixed pin)
GPU_D1_SUMS_SHA=ca299e35feb6b475cf401743845436532d0d8b47f44a77077acd8e29b923c40e   # SEC-carried (DEV only; r10: no fixed pin)
SECRETS="${DEV_SECRETS_DIR:-/run/secrets/cocalc}"   # (an override for tests only)
CF_TOKEN_FILE="${DEV_CF_TOKEN_FILE:-$SECRETS/cloudflare-gpu-dev}"   # the saved DEV deploy token (an override for tests only)
LOGS="$HOME/sagebrush-gpu-deploy-logs"
# the DEV test org's fixed ids (step 6c; Crockford base 32, as ids.ts requires)
DEV_ORG_ID=org_dev00000000000000001
DEV_PROJECT_ID=prj_dev00000000000000001
DEV_USER_ID=usr_dev00000000000000001
DEV_MEMBER_ID=mbr_dev00000000000000001
DEV_ALLOC_ID=alc_dev00000000000000001
# the DEV BYO org's (byok: its own RunPod key, set by its owner in the UI; billing mode is fixed once set, 0011)
DEV_BYO_ORG_ID=org_dev00000000000000002
DEV_BYO_PROJECT_ID=prj_dev00000000000000002
DEV_BYO_MEMBER_ID=mbr_dev00000000000000002
DEV_BYO_ALLOC_ID=alc_dev00000000000000002

die() { echo "FAILED: $*" >&2; exit 1; }
step() { echo; echo "== $*"; }
# (in a dry run, every action is printed instead of done)
act() { if [ "$DRY" = 1 ]; then echo "  would run: $*"; else "$@"; fi; }

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || die "run this from inside the sagebrush-gpu checkout"
# (GPU control signs in through Sagebrush's own WorkOS environment, per tier: a pair attestation names the member by WorkOS
# sub, which is per environment, so another client would name another environment's person. The pins are public client ids,
# read from the checkout only: nothing in the environment can name another file.)
same_workos_env() {
  local want
  want=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["dev"])' "$ROOT/scripts/workos-environments.json") || return 1
  [ "$1" = "$want" ]
}
cd "$ROOT" || die "cd $ROOT"
GPU_D1="$ROOT/scripts/gpu-d1"
CONTROL="$ROOT/packages/control"
GEN="$CONTROL/wrangler.dev-deploy.json"   # the generated config: beside the template so its relative paths resolve
TMP=""
TOKEN_ID=""
GEN_WRITTEN=0
PINS_FILE=$(mktemp) || { echo "dev-deploy: can't make a temporary file" >&2; exit 1; }
cleanup() { [ -n "$TMP" ] && rm -rf "$TMP"; rm -f "$PINS_FILE"; [ "$DRY" = 1 ] || [ "$GEN_WRITTEN" = 0 ] || rm -f "$GEN"; }   # (a dry run touches no files; step 1 extends it to delete the deploy token)
trap cleanup EXIT
# (so the EXIT trap, which deletes the deploy token, also runs on Ctrl-C, kill or a closed terminal)
trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
if [ "$DRY" = 0 ]; then
  TMP=$(mktemp -d) || die "mktemp"
  chmod 700 "$TMP"
fi
# wrangler holds the token, so it's pinned with its whole tree (scripts/wrangler: package.json and package-lock.json),
# installed with npm ci --ignore-scripts (no install code runs) in step 0, and run from there: never npx
WRANGLER_BIN=""
wrangler() { (cd "$CONTROL" && "$WRANGLER_BIN" "$@"); }

# ---------------------------------------------------------------- 0. preflight
step "0. preflight"
for t in git node npm pnpm curl python3 sha256sum; do command -v "$t" >/dev/null || die "missing tool: $t"; done
if [ -n "$(git status --porcelain)" ]; then
  [ "$DRY" = 1 ] && echo "  note: the checkout has uncommitted changes (a real run refuses them)" || die "the checkout has uncommitted changes; deploy a clean commit"
fi
HEAD_SHA=$(git rev-parse HEAD)
# (only reviewed code, and so only reviewed migrations, reaches DEV: HEAD_SHA must be a commit on main, freshly fetched;
# the migrations are then checked against SUMS.dev at this commit, with no separate pin to move)
# (main is fetched from the canonical repository into a fresh, throwaway bare repository with no git config at all
# (no system, global or GIT_CONFIG_* settings, so no url.insteadOf or remote can redirect it), and HEAD_SHA, saved
# above and the commit the migrations get, must be an ancestor of it there: a commit not on main isn't even in it)
# (every git call here runs under env -i with a fresh HOME: no GIT_* variable (config, template, SSL, object or
# namespace settings), no ~/.gitconfig and no init template reaches it; the fetch is bounded by a timeout)
on_main() {
  local g rc; g=$(mktemp -d) || return 2
  local cleangit=(env -i PATH="$PATH" HOME="$g" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git)
  if "${cleangit[@]}" init -q --bare --template= "$g/r" \
     && timeout 60 "${cleangit[@]}" -C "$g/r" fetch -q https://github.com/sagemathinc/sagebrush-gpu.git +refs/heads/main:refs/heads/main; then
    "${cleangit[@]}" -C "$g/r" cat-file -e "$HEAD_SHA^{commit}" 2>/dev/null \
      && "${cleangit[@]}" -C "$g/r" merge-base --is-ancestor "$HEAD_SHA" refs/heads/main; rc=$?
    [ "$rc" = 2 ] && rc=1   # (2 means "couldn't fetch" below; an ancestry error is just "not on main")
    # (the launch pins, read here, from this fresh repository's copy of the approved commit: never the working tree or
    # the local repository, whose replace objects, alternates or config could change what a blob reads as; Codex on #402)
    # (into a file, byte for byte: a shell variable would drop a NUL the checker must see; Codex's backlog on #402)
    if [ "$rc" = 0 ]; then "${cleangit[@]}" -C "$g/r" show "$HEAD_SHA:scripts/dev-launch.json" > "$PINS_FILE" || rc=2; fi
  else
    rc=2
  fi
  rm -rf "$g"; return $rc
}
# (the checkout must still be the approved commit, unchanged, when migrations run and when the Worker is built)
still_approved() {
  [ "$DRY" = 1 ] && return 0
  [ "$(git rev-parse HEAD)" = "$HEAD_SHA" ] && [ -z "$(git status --porcelain)" ] \
    || die "the checkout changed after the main check (HEAD isn't $HEAD_SHA, or it has edits): run again"
}
on_main; MAINRC=$?
if [ "$MAINRC" = 0 ]; then
  echo "  deploying commit $HEAD_SHA (on main)"
elif [ "$DRY" = 1 ]; then
  [ "$MAINRC" = 2 ] && echo "  note: couldn't fetch main from github.com/sagemathinc/sagebrush-gpu (a real run refuses)" \
    || echo "  note: HEAD $HEAD_SHA isn't on main (a real run refuses it)"
elif [ "$MAINRC" = 2 ]; then
  die "fetching main from github.com/sagemathinc/sagebrush-gpu"
else
  die "HEAD $HEAD_SHA isn't a commit on main: deploy DEV only from main"
fi
# (DEV's container-launch pins (scripts/dev-launch.json): off unless image, agent URL and agent sha256 are all set and
# valid; anything half-set stops here, before anything is touched. A real run has them from the main check's fresh
# repository; a dry run that couldn't fetch reads the local commit, replace objects off)
if [ "$MAINRC" != 0 ]; then
  git --no-replace-objects show "$HEAD_SHA:scripts/dev-launch.json" > "$PINS_FILE" || die "scripts/dev-launch.json isn't in $HEAD_SHA"
fi
LAUNCH_VARS=$(python3 -I "$ROOT/scripts/dev-launch.py" "$PINS_FILE") || die "scripts/dev-launch.json at $HEAD_SHA refused (see above)"
echo "  container launch: $(printf '%s' "$LAUNCH_VARS" | python3 -I -c 'import json,sys; v=json.load(sys.stdin); print(v["SBGPU_CONTAINER_LAUNCH"] + ("" if v["SBGPU_CONTAINER_LAUNCH"] == "off" else " (" + v["SBGPU_CONTAINER_IMAGE"] + ", setup " + v["SBGPU_SETUP_REQUIRED"] + ")"))')"
# (--prebuilt: the UI must be there before anything is applied, so a missing artifact stops the run here)
if [ "$PREBUILT" = 1 ] && [ ! -f packages/ui/dist/web/index.html ]; then
  [ "$DRY" = 1 ] && echo "  (dry run: no prebuilt UI here)" || die "--prebuilt: no packages/ui/dist/web/index.html"
fi
if [ "$CI" = 1 ]; then
  # (the workflow: the saved token only, and the public WorkOS client id; no secret files, nothing minted)
  [ -n "$SAVED_ENV_TOKEN" ] || die "--ci: CLOUDFLARE_GPU_DEV_TOKEN is unset (the dev environment's secret)"
  [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || die "--ci: CLOUDFLARE_API_TOKEN must be unset (only the saved DEV token is used)"
  [[ "${DEV_WORKOS_CLIENT_ID:-}" =~ ^client_[A-Za-z0-9]{1,100}$ ]] || die "--ci: DEV_WORKOS_CLIENT_ID isn't a WorkOS client id"
  same_workos_env "$DEV_WORKOS_CLIENT_ID" || die "--ci: DEV_WORKOS_CLIENT_ID isn't Sagebrush's DEV WorkOS client (scripts/workos-environments.json)"
  echo "  CI: the saved DEV token from CLOUDFLARE_GPU_DEV_TOKEN (value not shown), WorkOS client $DEV_WORKOS_CLIENT_ID"
else
  for f in workos runpod; do [ -r "$SECRETS/$f" ] || die "missing secret file $SECRETS/$f"; done
  echo "  secret files present: $SECRETS/workos, $SECRETS/runpod (values not read yet)"
fi

if [ "$DRY" = 1 ]; then
  echo "  would install wrangler $WRANGLER_VERSION from scripts/wrangler's lockfile (npm ci --ignore-scripts, in a temp directory)"
else
  mkdir -p "$TMP/wrangler" && cp "$ROOT/scripts/wrangler/package.json" "$ROOT/scripts/wrangler/package-lock.json" "$TMP/wrangler/" \
    && (cd "$TMP/wrangler" && env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npm ci --ignore-scripts --silent) || die "installing the pinned wrangler"
  WRANGLER_BIN="$TMP/wrangler/node_modules/.bin/wrangler"
  [ "$("$WRANGLER_BIN" --version 2>/dev/null | tail -n 1)" = "$WRANGLER_VERSION" ] || die "the pinned wrangler isn't $WRANGLER_VERSION"
  echo "  wrangler $WRANGLER_VERSION installed from the lockfile (no install scripts)"
fi

# ---------------------------------------------------------------- 1. Cloudflare session, account, deploy token
step "1. Cloudflare: the deploy token (the environment, the saved DEV token, or one minted from the cf session)"
# William signs in with `cf auth login` (OAuth, in his browser) before the run and `cf auth logout` after. wrangler
# and the SEC-pinned migration cf take an API token from the environment, so this step mints one from that session:
# exactly the permissions below, on this account and the sagebrush.space zone only, expiring in 90 minutes (a whole run takes about 30), held in
# this process's environment only, and deleted on exit (the expiry covers a run that dies before its trap).
# CLOUDFLARE_API_TOKEN already in the environment skips the minting (and is never deleted here).
TOKEN_NAME="sbgpu-dev-deploy-$(date -u +%Y%m%dT%H%M%SZ)"
TOKEN_ID=""
ZONE=sagebrush.space
# (API permission group name, scope) pairs; "Write" is the dashboard's "Edit"
PERMS='[["Workers Scripts Write","com.cloudflare.api.account"],["D1 Write","com.cloudflare.api.account"],
["Workers R2 Storage Write","com.cloudflare.api.account"],["Account Settings Read","com.cloudflare.api.account"],
["Workers Routes Write","com.cloudflare.api.account.zone"],["DNS Write","com.cloudflare.api.account.zone"],
["User Details Read","com.cloudflare.api.user"]]'
# (the session's own cf, never with a token in its environment, so it acts as the signed-in user)
cfs() { env -u CLOUDFLARE_API_TOKEN cf "$@" </dev/null 2>/dev/null; }
# (cf prints the API result as JSON on stdout; this takes the result whether or not it's wrapped)
result() { python3 -I -c 'import json,sys; r=json.load(sys.stdin); r=r["result"] if isinstance(r,dict) and "result" in r else r; print(json.dumps(r))'; }
revoke() {
  [ -n "$TOKEN_ID" ] || return 0
  # (the token id is cf's positional argument; cf's own error line is shown on failure: it never holds the value)
  local err
  if err=$(env -u CLOUDFLARE_API_TOKEN cf user tokens delete "$TOKEN_ID" --force </dev/null 2>&1 >/dev/null); then echo "  deploy token $TOKEN_NAME deleted"
  else
    # (a cf sign-in may be allowed to create tokens but not delete them: the token then just expires)
    echo "  deploy token $TOKEN_NAME: not deleted (cf: $(printf '%s' "$err" | grep -v '^\s*$' | tail -n 1 | cut -c1-200)); it expires by itself at ${EXPIRES:-its expiry}"
  fi
  TOKEN_ID=""
}
cleanup() {
  revoke; [ -n "$TMP" ] && rm -rf "$TMP"; [ "$DRY" = 1 ] || [ "$GEN_WRITTEN" = 0 ] || rm -f "$GEN"
  # (a pasted token has no id here and no expiry from the link: its owner deletes it)
  [ "${PASTED:-0}" = 1 ] && echo "  Done with the pasted token: delete $TOKEN_NAME in Cloudflare -> My Profile -> API Tokens."
  return 0
}
# (curl with the token in a header read from a process substitution: the value is never on a command line; -q
# first, so no curlrc can turn on verbose output and print the header; -f, so an HTTP error or a cut-off transfer fails)
cf_api() { curl -q -fsS --max-time 30 -H @<(printf 'Authorization: Bearer %s\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4$1"; }
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && { [ -n "$SAVED_ENV_TOKEN" ] || [ -s "$CF_TOKEN_FILE" ]; }; then SAVED=1; else SAVED=0; fi
# (where the saved token comes from, for messages: never its value)
if [ -n "$SAVED_ENV_TOKEN" ]; then SAVED_FROM="CLOUDFLARE_GPU_DEV_TOKEN"; else SAVED_FROM="$CF_TOKEN_FILE"; fi
if [ "$DRY" = 1 ] && [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "  would use CLOUDFLARE_API_TOKEN from the environment (value not shown); nothing minted or deleted"
elif [ "$DRY" = 1 ] && [ "$SAVED" = 1 ]; then
  echo "  would use the saved DEV deploy token from $SAVED_FROM (value not read in a dry run): verify it's active,"
  echo "  require an expiry within 400 days (refuse one with none or later), find its one account, and keep it in this"
  echo "  process's environment only; no cf sign-in, nothing minted or deleted"
elif [ "$SAVED" = 1 ]; then
  if [ -n "$SAVED_ENV_TOKEN" ]; then
    CLOUDFLARE_API_TOKEN=$(printf '%s' "$SAVED_ENV_TOKEN" | tr -d '\r\n')
  else
    CLOUDFLARE_API_TOKEN=$(tr -d '\r\n' < "$CF_TOKEN_FILE") || die "reading the saved DEV deploy token"
  fi
  SAVED_ENV_TOKEN=""
  [ -n "$CLOUDFLARE_API_TOKEN" ] || die "the saved DEV deploy token from $SAVED_FROM is empty"
  export CLOUDFLARE_API_TOKEN
  # (a saved token must be active AND expire within 400 days (SEC, #224; about a year, as a date picker sets it; 30 again when DEV and PROD accounts split, #225): a standing token that leaks has an end)
  VERIFY=$(cf_api /user/tokens/verify) || die "the saved DEV deploy token from $SAVED_FROM doesn't verify (Cloudflare refused it, or the request failed)"
  case "$(printf '%s' "$VERIFY" | python3 -I -c '
import datetime as d, json, sys
r = json.load(sys.stdin)
if not (r.get("success") is True and r["result"].get("status") == "active"): print("inactive"); raise SystemExit
e = r["result"].get("expires_on")
if not e: print("no-expiry"); raise SystemExit
left = d.datetime.fromisoformat(e.replace("Z", "+00:00")) - d.datetime.now(d.timezone.utc)
print("expired" if left <= d.timedelta(0) else "ok" if left <= d.timedelta(days=400) else "too-long")' 2>/dev/null)" in
    ok) ;;
    no-expiry) die "the saved DEV deploy token has no expiry: recreate it with an expiry of 400 days or less" ;;
    too-long) die "the saved DEV deploy token expires more than 400 days from now: recreate it with an expiry of 400 days or less" ;;
    *) die "the saved DEV deploy token from $SAVED_FROM doesn't verify as active (expired or revoked?)" ;;
  esac
  if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
    ACCOUNTS=$(cf_api /accounts) || die "listing the token's accounts"
    CLOUDFLARE_ACCOUNT_ID=$(printf '%s' "$ACCOUNTS" | python3 -I -c 'import json,sys; a=json.load(sys.stdin)["result"]; print(a[0]["id"] if len(a)==1 else "")') || die "listing the token's accounts"
    [ -n "$CLOUDFLARE_ACCOUNT_ID" ] || die "the saved token sees zero or several accounts: set CLOUDFLARE_ACCOUNT_ID and run again"
  fi
  export CLOUDFLARE_ACCOUNT_ID
  echo "  using the saved DEV deploy token ($SAVED_FROM, value not shown): active; account $CLOUDFLARE_ACCOUNT_ID"
elif [ "$DRY" = 1 ]; then
  echo "  would check cf auth whoami (else stop with: run: cf auth login), pick the one account and the $ZONE zone,"
  echo "  then mint $TOKEN_NAME with: $(python3 -I -c 'import json,sys; print(", ".join(n for n,_ in json.loads(sys.argv[1])))' "$PERMS"),"
  echo "  expiring in 90 minutes, kept in this process's environment only, deleted on exit if the sign-in allows it"
elif [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "  CLOUDFLARE_API_TOKEN is set in the environment: using it (value not shown), no token minted"
  export CLOUDFLARE_API_TOKEN
else
  command -v cf >/dev/null || die "no cf CLI on PATH: install it (npm i -g cf), then run: cf auth login"
  [ "$(cfs auth whoami | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("authenticated") is True)' 2>/dev/null)" = True ] \
    || die "not signed in to Cloudflare: run: cf auth login"
  if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
    CLOUDFLARE_ACCOUNT_ID=$(cfs accounts list | result | python3 -I -c 'import json,sys; a=json.load(sys.stdin); print(a[0]["id"] if len(a)==1 else "")') || die "listing accounts"
    [ -n "$CLOUDFLARE_ACCOUNT_ID" ] || die "the session sees zero or several accounts: set CLOUDFLARE_ACCOUNT_ID and run again"
  fi
  export CLOUDFLARE_ACCOUNT_ID
  echo "  signed in; account: $CLOUDFLARE_ACCOUNT_ID"
  ZONE_ID=$(cfs zones list --name "$ZONE" | result | python3 -I -c 'import json,sys; z=json.load(sys.stdin); print(z[0]["id"] if len(z)==1 else "")') || ZONE_ID=""
  [ -n "$ZONE_ID" ] || die "the session doesn't see the zone $ZONE"
  USER_ID=$(cfs user get | result | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["id"])') || die "reading the signed-in user"
  POLICIES=$(cfs user tokens permission-groups list | result | python3 -I -c '
import json, sys
groups, perms = json.load(sys.stdin), json.loads(sys.argv[1])
acct, zone, user = sys.argv[2:5]
res = {"com.cloudflare.api.account": {f"com.cloudflare.api.account.{acct}": "*"},
       "com.cloudflare.api.account.zone": {f"com.cloudflare.api.account.zone.{zone}": "*"},
       "com.cloudflare.api.user": {f"com.cloudflare.api.user.{user}": "*"}}
by = {}
for name, scope in perms:
    m = [g["id"] for g in groups if g.get("name") == name and scope in (g.get("scopes") or [])]
    if len(m) != 1: raise SystemExit(f"permission group {name} ({scope}): {len(m)} matches")
    by.setdefault(scope, []).append({"id": m[0]})
print(json.dumps([{"effect": "allow", "resources": res[s], "permission_groups": g} for s, g in by.items()]))
' "$PERMS" "$CLOUDFLARE_ACCOUNT_ID" "$ZONE_ID" "$USER_ID") || die "resolving the deploy token's permission groups"
  EXPIRES=$(python3 -I -c 'import datetime as d; print((d.datetime.now(d.timezone.utc)+d.timedelta(minutes=90)).strftime("%Y-%m-%dT%H:%M:%SZ"))')
  # (the token's value goes from cf's stdout through a pipe into this shell's memory: never a file, argument or log)
  CLOUDFLARE_API_TOKEN=""
  MINTED=$(cfs user tokens create --name "$TOKEN_NAME" --expires-on "$EXPIRES" --policies "$POLICIES") && \
    read -r TOKEN_ID CLOUDFLARE_API_TOKEN < <(printf '%s' "$MINTED" | result | python3 -I -c 'import json,re,sys
t=json.load(sys.stdin); i, v = t.get("id",""), t.get("value","")
ok = re.fullmatch(r"[0-9a-f]{32}", i) and re.fullmatch(r"[A-Za-z0-9_-]{20,200}", v)
print(i, v) if ok else print("", "")')
  MINTED=""
  if [ -z "$CLOUDFLARE_API_TOKEN" ]; then
    # (if a token was made but its reply didn't parse, find it by its unique name and delete it now)
    TOKEN_ID=$(cfs user tokens list | result | python3 -I -c 'import json,sys
m=[t.get("id","") for t in json.load(sys.stdin) if t.get("name")==sys.argv[1]]; print(m[0] if len(m)==1 else "")' "$TOKEN_NAME" 2>/dev/null) || TOKEN_ID=""
    revoke
    cfs user tokens list | result | python3 -I -c 'import json,sys
sys.exit(1 if any(t.get("name")==sys.argv[1] for t in json.load(sys.stdin)) else 0)' "$TOKEN_NAME" 2>/dev/null \
      || echo "  WARNING: a token named $TOKEN_NAME may remain: delete it in Cloudflare -> My Profile -> API Tokens (it expires by itself at $EXPIRES)" >&2
    # The session can't mint tokens (its OAuth grant lacks API token creation): one pre-filled link, then paste.
    LINK=$(python3 -I -c 'import json,sys,urllib.parse as u
keys=[{"key":"workers_scripts","type":"edit"},{"key":"d1","type":"edit"},{"key":"workers_r2","type":"edit"},
{"key":"account_settings","type":"read"},{"key":"workers_routes","type":"edit"},{"key":"dns","type":"edit"},{"key":"user_details","type":"read"}]
print("https://dash.cloudflare.com/profile/api-tokens?" + u.urlencode({"permissionGroupKeys": json.dumps(keys, separators=(",",":")),
  "name": sys.argv[1], "accountId": sys.argv[2], "zoneId": sys.argv[3]}))' "$TOKEN_NAME" "$CLOUDFLARE_ACCOUNT_ID" "$ZONE_ID")
    echo "  This Cloudflare sign-in can't create the deploy token itself. Open this link, click Continue to summary, then Create Token:"
    echo "  $LINK"
    read -rsp "  paste the token it shows (input hidden): " CLOUDFLARE_API_TOKEN; echo
    [ -n "$CLOUDFLARE_API_TOKEN" ] || die "no token"
    PASTED=1
  else
    echo "  deploy token $TOKEN_NAME minted (expires by itself at $EXPIRES; deleted on exit if the sign-in allows it)"
  fi
  export CLOUDFLARE_API_TOKEN
  # (a new token can take a few seconds to be accepted everywhere)
  for i in 1 2 3 4 5 6; do cf user tokens verify </dev/null >/dev/null 2>&1 && break; [ "$i" = 6 ] && die "the deploy token doesn't verify as active"; sleep 5; done
  echo "  deploy token: active"
fi

# ---------------------------------------------------------------- 2. D1
step "2. D1 database $DBNAME"
db_id() { wrangler d1 list --json | python3 -c 'import json,sys; m=[d["uuid"] for d in json.load(sys.stdin) if d.get("name")==sys.argv[1]]; print(m[0] if len(m)==1 else "")' "$DBNAME"; }
if [ "$DRY" = 1 ]; then
  echo "  would look up $DBNAME (wrangler d1 list) and create it if missing (wrangler d1 create $DBNAME)"
  DB_ID="<the database id>"
else
  DB_ID=$(db_id) || die "wrangler d1 list"
  if [ -z "$DB_ID" ]; then
    wrangler d1 create "$DBNAME" >/dev/null || die "wrangler d1 create $DBNAME"
    DB_ID=$(db_id) || die "wrangler d1 list"
    [ -n "$DB_ID" ] || die "$DBNAME isn't listed after create"
    echo "  created $DBNAME: $DB_ID"
  else
    echo "  exists: $DB_ID"
  fi
fi

# ---------------------------------------------------------------- 3. migrations (gpu-d1 r9, SEC-carried)
step "3. migrations with gpu-d1 r9 (verified copy; list, then apply)"
still_approved
if [ "$DRY" = 1 ]; then
  echo "  would check $GPU_D1/SHA256SUMS is $GPU_D1_SUMS_SHA, copy the folder, sha256sum -c, install cf from its lockfile,"
  echo "  then run gpu-d1-dev.sh in list mode and with APPLY=1 (DB_ID, CF_DIR, GPU_D1_REPO=this checkout's git dir, GPU_D1_SHA=$HEAD_SHA)"
else
  [ "$(sha256sum < "$GPU_D1/SHA256SUMS" | cut -c1-64)" = "$GPU_D1_SUMS_SHA" ] || die "gpu-d1 r9 SHA256SUMS isn't the carried one"
  cp -a "$GPU_D1" "$TMP/gpu-d1" && chmod -R u+w "$TMP/gpu-d1" || die "copy gpu-d1"
  (cd "$TMP/gpu-d1" && sha256sum -c --quiet SHA256SUMS) || die "gpu-d1 files don't match SHA256SUMS"
  mkdir -p "$TMP/cf" && cp "$TMP/gpu-d1/cf-package.json" "$TMP/cf/package.json" && cp "$TMP/gpu-d1/cf-package-lock.json" "$TMP/cf/package-lock.json" \
    && (cd "$TMP/cf" && env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID npm ci --ignore-scripts --silent) || die "installing the pinned cf CLI"
  mkdir -p "$LOGS"
  GITDIR=$(git rev-parse --path-format=absolute --git-common-dir)
  export GPU_D1_REPO="$GITDIR" GPU_D1_LOG_DIR="$LOGS"
  GPU_D1_SHA="$HEAD_SHA" DB_ID="$DB_ID" CF_DIR="$TMP/cf" bash "$TMP/gpu-d1/gpu-d1-dev.sh" </dev/null || die "migrations list (read-only) refused; see $LOGS"
  GPU_D1_SHA="$HEAD_SHA" DB_ID="$DB_ID" CF_DIR="$TMP/cf" APPLY=1 bash "$TMP/gpu-d1/gpu-d1-dev.sh" </dev/null || die "migrations apply refused; see $LOGS"
fi

# ---------------------------------------------------------------- 4. UI assets
step "4. build the UI assets (packages/ui -> dist/web)"
if [ "$PREBUILT" = 1 ]; then
  # (built by the workflow's build job, which has no token; this job installed with --ignore-scripts; checked in step 0)
  echo "  prebuilt: packages/ui/dist/web from the build job (no install or build code runs here)"
else
  # (third-party npm code runs here: the Cloudflare token and account are removed from its environment)
  act env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID pnpm install --frozen-lockfile || die "pnpm install"
  # (the UI's machine links use the same MACHINE_DOMAIN as the Worker's vars; its Sagebrush links, the DEV Sagebrush origin)
  act env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID MACHINE_DOMAIN="$MACHINE_DOMAIN" SAGEBRUSH_ORIGIN="$PAIR_AUD" SAGEBRUSH_KEYS_ORIGIN="$KEYS_ORIGIN" pnpm --dir packages/ui run build --require-links || die "UI build"
  [ "$DRY" = 1 ] || [ -f packages/ui/dist/web/index.html ] || die "the UI build left no dist/web/index.html"
fi

# ---------------------------------------------------------------- 5. config and deploy
step "5. deploy the Worker (generated config: database id, DEV vars, custom domain $DOMAIN)"
still_approved
gen_config() {
  if [ "$CI" = 1 ]; then
    WORKOS_CLIENT_ID=$DEV_WORKOS_CLIENT_ID   # (public: it's in every sign-in link; checked in the preflight)
  else
  WORKOS_CLIENT_ID=$(python3 -I -c 'import sys
for l in open(sys.argv[1]):
    k,_,v=l.strip().partition("=")
    if k=="WORKOS_CLIENT_ID": print(v.strip())' "$SECRETS/workos") || return 1
  fi
  [[ "$WORKOS_CLIENT_ID" =~ ^client_[A-Za-z0-9]{1,100}$ ]] || { echo "WORKOS_CLIENT_ID in $SECRETS/workos isn't a client id" >&2; return 1; }
  same_workos_env "$WORKOS_CLIENT_ID" || { echo "WORKOS_CLIENT_ID isn't Sagebrush's DEV WorkOS client (scripts/workos-environments.json): a pair attestation's sub would name another environment's person" >&2; return 1; }
  # (the issuer and key set are the environment's DEFAULT app's, from our client's discovery document: never
  # derived from our client id, which differs when sagebrush-gpu is a second app of the environment)
  DISCOVERY=$(curl -fsS "https://api.workos.com/user_management/$WORKOS_CLIENT_ID/.well-known/openid-configuration") || { echo "WorkOS discovery document unreadable" >&2; return 1; }
  python3 -I - "$CONTROL/wrangler.json" "$GEN" "$DB_ID" "$ORIGIN" "$MACHINE_DOMAIN" "$INSTALLATION" "$WORKOS_CLIENT_ID" "$DOMAIN" "$DISCOVERY" "$R2_BUCKET" "$LAUNCH_VARS" "$PAIR_AUD" <<'EOF' || return 1
import json, re, sys
src, out, db_id, origin, machine_domain, installation, client_id, domain, discovery, r2_bucket, launch_vars, pair_aud = sys.argv[1:]
disc = json.loads(discovery)
issuer, jwks = disc.get("issuer"), disc.get("jwks_uri")
assert isinstance(issuer, str) and re.fullmatch(r"https://api\.workos\.com/user_management/client_[A-Za-z0-9]{1,100}", issuer), "discovery: unexpected issuer"
assert isinstance(jwks, str) and re.fullmatch(r"https://api\.workos\.com/sso/jwks/client_[A-Za-z0-9]{1,100}", jwks), "discovery: unexpected jwks_uri"
c = json.load(open(src))
c.pop("env", None)                      # (DEV only: the template's prod section isn't deployed from here)
(d1,) = c["d1_databases"]
assert d1["database_name"] == "sbgpu-control"
d1["database_id"] = db_id
c["vars"] = {
    "APP_ORIGIN": origin,
    "MACHINE_DOMAIN": machine_domain,
    "SBGPU_INSTALLATION": installation,
    # (the DEV rehearsal harness's sign-in: on, but served only once HARNESS_SECRET is a Worker secret (step 6d); the
    # Worker refuses this flag anywhere but DEV's origin and installation)
    "SBGPU_HARNESS": "on",
    "WORKOS_CLIENT_ID": client_id,
    "WORKOS_ISSUER": issuer,
    "WORKOS_JWKS_URL": jwks,
    # (the fleet service's origin, which the pair attestations name as their aud: a public value, so a var)
    "PAIR_ATTESTATION_AUD": pair_aud,
}
# (the container-launch vars from scripts/dev-launch.json, checked in the preflight: off, or the pinned release)
launch = json.loads(launch_vars)
assert set(launch) <= {"SBGPU_CONTAINER_LAUNCH", "SBGPU_CONTAINER_IMAGE", "SBGPU_AGENT_URL", "SBGPU_AGENT_SHA256", "SBGPU_SETUP_REQUIRED"}, "launch vars: unexpected key"
c["vars"].update(launch)
if r2_bucket:
    # (bound for the storage data plane; control doesn't read it yet)
    c["r2_buckets"] = [{"binding": "STORAGE_BUCKET", "bucket_name": r2_bucket}]
c["routes"] = [{"pattern": domain, "custom_domain": True}]
c["workers_dev"] = False
json.dump(c, open(out, "w"), indent=2)
EOF
  GEN_WRITTEN=1   # (written: from here this run owns the generated config, and its cleanup removes it; a generator that
  # failed before writing leaves an existing one alone, Codex's backlog on #402)
}
if [ "$DRY" = 1 ]; then
  echo "  would write $GEN from wrangler.json: database_id, vars (APP_ORIGIN=$ORIGIN, MACHINE_DOMAIN=$MACHINE_DOMAIN,"
  echo "  SBGPU_INSTALLATION=$INSTALLATION, the container-launch vars from scripts/dev-launch.json, WORKOS_CLIENT_ID from $([ "$CI" = 1 ] && echo DEV_WORKOS_CLIENT_ID || echo "$SECRETS/workos"), ISSUER/JWKS_URL from its discovery document, PAIR_ATTESTATION_AUD=$PAIR_AUD),"
  echo "  R2: check the existing DEV bucket ${R2_BUCKET:-$DEV_R2_BUCKET} (wrangler r2 bucket info) and bind it as STORAGE_BUCKET"
  echo "  route $DOMAIN (custom domain), then: wrangler deploy --config $(basename "$GEN") (wrangler@$WRANGLER_VERSION)"
else
  # the DEV bucket: fixed (R2_BUCKET overrides it), never created here; it must exist and be readable with the deploy token
  R2_BUCKET=${R2_BUCKET:-$DEV_R2_BUCKET}
  if ! r2err=$(wrangler r2 bucket info "$R2_BUCKET" 2>&1 >/dev/null); then
    die "the R2 bucket $R2_BUCKET isn't readable with the deploy token (wrangler: $(printf '%s' "$r2err" | grep -v '^\s*$' | tail -n 1 | cut -c1-200))"
  fi
  echo "  R2: binding the existing bucket $R2_BUCKET as STORAGE_BUCKET"
  gen_config || die "generating the deploy config"
  if ! wrangler deploy --config "$(basename "$GEN")"; then
    echo "  If the error is about the custom domain or DNS (most often a DNS record named" >&2
    echo "  gpu-dev already exists): in Cloudflare -> sagebrush.space -> DNS, remove any existing gpu-dev record," >&2
    echo "  then run again (the deploy token has Zone / Workers Routes: Edit and Zone / DNS: Edit for sagebrush.space)." >&2
    die "wrangler deploy"
  fi
fi

# ---------------------------------------------------------------- 6. secrets
R2_BUCKET=${R2_BUCKET:-}
step "6. Worker secrets (only those not set yet; existing ones are never rotated)"
NAMES="WORKOS_API_KEY STATE_KEY REFRESH_KEYS CREDENTIAL_KEKS CREDENTIAL_FINGERPRINT_KEY AGENT_SIGNING_JWK AGENT_SIGNING_KID AGENT_PUBLIC_KEYS RELAY_TOKEN_KEYS RUNPOD_API_KEY"
# (the pair-attestation key, P1': its own, set by a deploy from the host; --ci reports it but doesn't require it, since
# without it the Worker signs no attestations and the hand-typed pairing flow still works)
PAIR_NAMES="PAIR_ATTESTATION_JWK PAIR_ATTESTATION_KID PAIR_ATTESTATION_PUBLIC_KEYS"
if [ "$DRY" = 1 ] && [ "$CI" = 1 ]; then
  echo "  would list the Worker's secret names and fail unless all are set: $NAMES (--ci writes none of them; HARNESS_SECRET is 6d's)"
  echo "  would report whether the pair-attestation key is set: $PAIR_NAMES"
elif [ "$DRY" = 1 ]; then
  echo "  would list the Worker's secret names, then set only the missing ones with wrangler secret bulk, from one 0600 file:"
  echo "    WORKOS_API_KEY ($SECRETS/workos), RUNPOD_API_KEY ($SECRETS/runpod),"
  echo "    STATE_KEY, REFRESH_KEYS, CREDENTIAL_KEKS, CREDENTIAL_FINGERPRINT_KEY, the agent signing key, kid and public keys,"
  echo "    and RELAY_TOKEN_KEYS (the same public keys) (generated here),"
  echo "    and the pair-attestation key, kid and public keys (a separate key, generated here; its public keys printed)"
  echo "  Stripe secrets: SKIPPED (not needed for the E2E: billing pages answer unavailable without them)"
else
  HAVE=$(wrangler secret list --config "$(basename "$GEN")" --format json | python3 -c 'import json,sys; print(" ".join(s["name"] for s in json.load(sys.stdin)))') \
    || die "listing the Worker's secret names"
  echo "  already set: ${HAVE:-none}"
  if [ "$CI" = 1 ]; then
    # (the workflow never writes secrets: they were set by a deploy from the host, and must all be there)
    MISSING=$(python3 -I -c 'import sys; have=set(sys.argv[1].split()); print(" ".join(n for n in sys.argv[2].split() if n not in have))' "$HAVE" "$NAMES")
    [ -z "$MISSING" ] || die "--ci: the Worker lacks secrets: $MISSING (run scripts/dev-deploy.sh once from the host, which sets them)"
    echo "  secrets: all $(echo $NAMES | wc -w) set; none written by --ci except HARNESS_SECRET (step 6d, when the workflow passes it)"
    PAIR_MISSING=$(python3 -I -c 'import sys; have=set(sys.argv[1].split()); print(" ".join(n for n in sys.argv[2].split() if n not in have))' "$HAVE" "$PAIR_NAMES")
    echo "  pair-attestation key: $([ -z "$PAIR_MISSING" ] && echo set || echo "NOT set (no attestations; the hand-typed flow): $PAIR_MISSING")"
  else
  umask 077
  python3 -I - "$TMP/secrets.json" "$SECRETS" "$HAVE" <<'EOF' || die "preparing secrets"
import base64, json, os, subprocess, sys, time
out, secrets_dir, have = sys.argv[1], sys.argv[2], set(sys.argv[3].split())
b64 = lambda n: base64.b64encode(os.urandom(n)).decode()
b64u = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()
def kv(path, key):
    for line in open(path):
        k, _, v = line.strip().partition("=")
        if k == key: return v.strip()
    raise SystemExit(f"{key} not found in {path}")
want = {}
want["WORKOS_API_KEY"] = lambda: kv(os.path.join(secrets_dir, "workos"), "WORKOS_API_KEY")
want["RUNPOD_API_KEY"] = lambda: open(os.path.join(secrets_dir, "runpod")).read().strip()
want["STATE_KEY"] = lambda: b64u(os.urandom(48))
want["REFRESH_KEYS"] = lambda: "v1:" + b64(32)
kek = b64(32); fp = b64(32)
while fp == kek: fp = b64(32)
want["CREDENTIAL_KEKS"] = lambda: "v1:" + kek
want["CREDENTIAL_FINGERPRINT_KEY"] = lambda: fp
# (the relay verifies the same tokens, so RELAY_TOKEN_KEYS is the same public key set: the four go together)
trio = {"AGENT_SIGNING_JWK", "AGENT_SIGNING_KID", "AGENT_PUBLIC_KEYS", "RELAY_TOKEN_KEYS"}
put = {}
if not (trio & have):
    # (an Ed25519 key from Node's crypto, over a pipe: never an argument or a file)
    gen = "const {generateKeyPairSync}=require('crypto');process.stdout.write(JSON.stringify(generateKeyPairSync('ed25519').privateKey.export({format:'jwk'})))"
    jwk = json.loads(subprocess.run(["node", "-e", gen], capture_output=True, text=True, check=True).stdout)
    assert jwk.get("kty") == "OKP" and jwk.get("crv") == "Ed25519" and jwk.get("d") and jwk.get("x")
    kid = "dev-" + time.strftime("%Y%m%d")
    put["AGENT_SIGNING_JWK"] = json.dumps({"kty": "OKP", "crv": "Ed25519", "d": jwk["d"], "x": jwk["x"]})
    put["AGENT_SIGNING_KID"] = kid
    put["AGENT_PUBLIC_KEYS"] = json.dumps({kid: {"kty": "OKP", "crv": "Ed25519", "x": jwk["x"]}})
    put["RELAY_TOKEN_KEYS"] = put["AGENT_PUBLIC_KEYS"]
elif not trio <= have:
    raise SystemExit("the agent signing secrets (with RELAY_TOKEN_KEYS) are partly set: set or delete all four together")
# (the pair-attestation key (P1'): a separate Ed25519 key under its own kid, never the agent key; the Worker refuses one
# that the agent's or the relay's pins hold. Only its public keys are printed, for the fleet service's pins)
ptrio = {"PAIR_ATTESTATION_JWK", "PAIR_ATTESTATION_KID", "PAIR_ATTESTATION_PUBLIC_KEYS"}
if not (ptrio & have):
    gen = "const {generateKeyPairSync}=require('crypto');process.stdout.write(JSON.stringify(generateKeyPairSync('ed25519').privateKey.export({format:'jwk'})))"
    pjwk = json.loads(subprocess.run(["node", "-e", gen], capture_output=True, text=True, check=True).stdout)
    assert pjwk.get("kty") == "OKP" and pjwk.get("crv") == "Ed25519" and pjwk.get("d") and pjwk.get("x")
    assert pjwk["x"] != json.loads(put.get("AGENT_SIGNING_JWK", "{}")).get("x"), "the pair key is the agent key"
    pkid = "dev-pair-" + time.strftime("%Y%m%d")
    assert pkid != put.get("AGENT_SIGNING_KID")
    pub = {pkid: {"kty": "OKP", "crv": "Ed25519", "x": pjwk["x"]}}
    put["PAIR_ATTESTATION_JWK"] = json.dumps({"kty": "OKP", "crv": "Ed25519", "d": pjwk["d"], "x": pjwk["x"]})
    put["PAIR_ATTESTATION_KID"] = pkid
    put["PAIR_ATTESTATION_PUBLIC_KEYS"] = json.dumps(pub)
    print("  pair-attestation public keys (for the fleet service's pins):", json.dumps(pub))
elif not ptrio <= have:
    raise SystemExit("the pair-attestation secrets are partly set: set or delete all three together")
# (the two credential keys belong together too: a fingerprint key without its KEKs can't seal)
pair = {"CREDENTIAL_KEKS", "CREDENTIAL_FINGERPRINT_KEY"}
if (pair & have) and not pair <= have:
    raise SystemExit("CREDENTIAL_KEKS and CREDENTIAL_FINGERPRINT_KEY are partly set: set or delete both together")
for name, make in want.items():
    if name not in have: put[name] = make()
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as f: json.dump(put, f)
print("  to set:", " ".join(sorted(put)) or "nothing")
EOF
  if [ "$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$TMP/secrets.json")" != 0 ]; then
    wrangler secret bulk "$TMP/secrets.json" --config "$(basename "$GEN")" >/dev/null || die "wrangler secret bulk"
  fi
  # (read back: every secret the Worker needs is set, by name; values are never read)
  NOW=$(wrangler secret list --config "$(basename "$GEN")" --format json | python3 -c 'import json,sys; print(" ".join(s["name"] for s in json.load(sys.stdin)))') \
    || die "listing the Worker's secret names after setting them"
  MISSING=$(python3 -I -c 'import sys; have=set(sys.argv[1].split()); print(" ".join(n for n in sys.argv[2].split() if n not in have))' "$NOW" "$NAMES $PAIR_NAMES")
  [ -z "$MISSING" ] || die "secrets still missing after wrangler secret bulk: $MISSING"
  echo "  secrets: all $(echo $NAMES $PAIR_NAMES | wc -w) set ($NAMES $PAIR_NAMES)"
  rm -f "$TMP/secrets.json"
  fi
  echo "  Stripe secrets: SKIPPED (not needed for the E2E: billing pages answer unavailable without them)"
fi

# ---------------------------------------------------------------- 6b. WorkOS DEV redirect
step "6b. WorkOS: $ORIGIN/v1/auth/callback is an allowed redirect of the DEV (staging) environment"
CALLBACK="$ORIGIN/v1/auth/callback"
# (WorkOS's authorize answers an unregistered redirect with a redirect to AuthKit's redirect-uri-invalid page)
redirect_ok() {
  local loc
  loc=$(curl -sS -o /dev/null -w '%{redirect_url}' "https://api.workos.com/user_management/authorize?$(python3 -I -c 'import sys,urllib.parse as u
print(u.urlencode({"client_id": sys.argv[1], "redirect_uri": sys.argv[2], "response_type": "code", "provider": "authkit", "state": "dev-deploy-probe"}))' "$WORKOS_CLIENT_ID" "$CALLBACK")") || return 2
  # (allowed: WorkOS sends the browser to its AuthKit host; not allowed: AuthKit's redirect-uri-invalid page; anything else
  # (no redirect, another host, plain http) is unknown and refuses)
  python3 -I -c 'import re, sys, urllib.parse as u
p = u.urlparse(sys.argv[1])
if p.scheme != "https" or not re.fullmatch(r"[a-z0-9-]+\.authkit\.app", p.hostname or "") or p.username or p.port: sys.exit(2)
sys.exit(1 if p.path.rstrip("/") == "/redirect-uri-invalid" else 0)' "$loc"
}
if [ "$DRY" = 1 ] && [ "$CI" = 1 ]; then
  echo "  would probe WorkOS's authorize with this callback, and fail if it's not allowed (--ci adds nothing)"
elif [ "$DRY" = 1 ]; then
  echo "  would probe WorkOS's authorize with this callback; if it's not allowed, add it with the API"
  echo "  (POST /user_management/redirect_uris, WORKOS_API_KEY from $SECRETS/workos through a 0600 header file), then probe again"
else
  redirect_ok; rc=$?
  if [ "$rc" = 0 ]; then
    echo "  allowed already"
  elif [ "$CI" = 1 ]; then
    die "--ci: WorkOS doesn't allow $CALLBACK (run scripts/dev-deploy.sh once from the host, which adds it)"
  else
    umask 077
    python3 -I -c 'import sys
for l in open(sys.argv[1]):
    k,_,v=l.strip().partition("=")
    if k=="WORKOS_API_KEY": print("Authorization: Bearer " + v.strip())' "$SECRETS/workos" > "$TMP/workos-auth" || die "reading WORKOS_API_KEY"
    code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H @"$TMP/workos-auth" -H 'Content-Type: application/json' \
      --data "{\"uri\": \"$CALLBACK\"}" https://api.workos.com/user_management/redirect_uris)
    rm -f "$TMP/workos-auth"
    echo "  WorkOS redirect_uris create: HTTP $code (201 added, 422 already there)"
    redirect_ok || { echo "  ACTION: WorkOS dashboard -> Staging -> Redirects -> add $CALLBACK, then run this script again" >&2; die "WorkOS doesn't allow $CALLBACK yet"; }
    echo "  allowed now"
  fi
fi

# ---------------------------------------------------------------- 6c. DEV test org (--owner only)
# Admission (control/src/auth.ts) lets in a user an operator created for a verified email. Creating orgs is an
# operator's job, outside the API (dev/seed.ts writes the same rows for the local demo). So this writes, in one
# idempotent D1 batch: the DEV test org (resold, on our provider) and the DEV BYO org (byok: launches only on its
# own RunPod key, which its owner sets in the UI), each with the owner's org ownership, a class project with a
# budget from the org's credit, the owner as the project's owner, and the owner's allocation; and the owner's user.
# Fixed ids; every row is INSERT ... WHERE NOT EXISTS, so a rerun changes nothing. The org's balances are set in
# the org's own INSERT (credit, less the project's budget), one statement, so no rerun can credit twice even if
# the file isn't applied atomically; the credit_events rows are the record of it. The email is the only input and is never stored in the repo. Money is integer micro-USD (DEV ledger only:
# this is not RunPod spend).
if [ -n "$OWNER" ]; then
  step "6c. DEV test org: $OWNER as its owner"
  if [ "$DRY" = 1 ]; then
    echo "  would write, once: org $DEV_ORG_ID (DEV test org, resold) and org $DEV_BYO_ORG_ID (DEV BYO org, byok), user + org owner $OWNER,"
    echo "  in each a project (DEV class) with \$60 org credit (\$20 of it unassigned), a \$40 budget, the owner as project owner with a \$20 allocation (wrangler d1 execute --file)"
  else
    # The fixed ids belong to one owner. Before writing anything, refuse an owner other than the one already there
    # (a typo'd first run, say): a rerun would otherwise fail part-way on a fixed id, after some rows were written.
    HELD=$(wrangler d1 execute "$DBNAME" --remote --json --config "$(basename "$GEN")" --command \
      "SELECT email FROM users WHERE id = '$DEV_USER_ID' UNION SELECT email FROM members WHERE id IN ('$DEV_MEMBER_ID', '$DEV_BYO_MEMBER_ID') UNION SELECT u.email FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id IN ('$DEV_ORG_ID', '$DEV_BYO_ORG_ID')" \
      | python3 -I -c 'import json,sys; print(" ".join(sorted({r["email"] for x in json.load(sys.stdin) for r in x["results"]})))') \
      || die "reading the DEV test org's current owner"
    if [ -n "$HELD" ] && [ "$HELD" != "$OWNER" ]; then
      die "the DEV test org is already set up for: $HELD. Run again with that --owner; changing the owner is an operator job (scripts/DEV-DEPLOY-RUNBOOK.md)"
    fi
    python3 -I - "$TMP/bootstrap.sql" "$OWNER" "$DEV_ORG_ID" "$DEV_PROJECT_ID" "$DEV_USER_ID" "$DEV_MEMBER_ID" "$DEV_ALLOC_ID" \
      "$(date -u +%s)000" "$DEV_BYO_ORG_ID" "$DEV_BYO_PROJECT_ID" "$DEV_BYO_MEMBER_ID" "$DEV_BYO_ALLOC_ID" <<'EOF' || die "writing the bootstrap SQL"
import re, sys
out, email, org, prj, usr, mbr, alc, now = sys.argv[1:9]
byo = sys.argv[9:13]
assert re.fullmatch(r"[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+", email) and len(email) <= 254
now = int(now); credit = 40_000_000; budget = 40_000_000; alloc = 20_000_000; extra = 20_000_000; ends = now + 60 * 86_400_000
q = lambda v: "'" + str(v).replace("'", "''") + "'"
e = q(email)
users = f"""
INSERT INTO users (id, email, name, created_ms)
  SELECT {q(usr)}, {e}, 'DEV owner', {now} WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = {e});
"""
def org_sql(org, name, mode, prj, mbr, alc):
  return f"""
INSERT INTO orgs (id, name, billing_mode, margin_bps, total_credit, unassigned_credit, created_ms)
  SELECT {q(org)}, {q(name)}, {q(mode)}, 0, {credit}, {credit - budget}, {now} WHERE NOT EXISTS (SELECT 1 FROM orgs WHERE id = {q(org)});
INSERT INTO org_members (org_id, user_id, role)
  SELECT {q(org)}, id, 'owner' FROM users WHERE email = {e}
    AND NOT EXISTS (SELECT 1 FROM org_members WHERE org_id = {q(org)} AND user_id = users.id);
INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms)
  SELECT 'cre_' || lower(hex(randomblob(10))), {q(org)}, 'credit', {credit}, 'DEV BOOTSTRAP', {now}
  WHERE NOT EXISTS (SELECT 1 FROM credit_events WHERE org_id = {q(org)} AND kind = 'credit' AND reference = 'DEV BOOTSTRAP');
INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms)
  SELECT {q(prj)}, {q(org)}, 'DEV class', {now}, {ends}, {budget}, {now} WHERE NOT EXISTS (SELECT 1 FROM projects WHERE id = {q(prj)});
INSERT INTO credit_events (id, org_id, kind, amount, project_id, created_ms)
  SELECT 'cre_' || lower(hex(randomblob(10))), {q(org)}, 'to_project', {budget}, {q(prj)}, {now}
  WHERE NOT EXISTS (SELECT 1 FROM credit_events WHERE org_id = {q(org)} AND kind = 'to_project' AND project_id = {q(prj)});
INSERT INTO members (id, project_id, user_id, email, name, role, status, team_id, created_ms)
  SELECT {q(mbr)}, {q(prj)}, id, {e}, 'DEV owner', 'owner', 'active', NULL, {now} FROM users WHERE email = {e}
    AND NOT EXISTS (SELECT 1 FROM members WHERE project_id = {q(prj)} AND email = {e});
INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms)
  SELECT {q(alc)}, {q(prj)}, 'member', m.id, {alloc}, {now} FROM members m WHERE m.project_id = {q(prj)} AND m.email = {e}
    AND NOT EXISTS (SELECT 1 FROM allocations WHERE project_id = {q(prj)} AND holder_kind = 'member' AND holder_id = m.id);
-- $20 more credit left unassigned, so the org page's "Add to budget" can be tried. Both statements are guarded by the
-- ledger itself (the org's total credit = the sum of its 'credit' events), so a fresh run, an earlier run, a rerun, a
-- partial apply, or an operator credit in between all end with the balance and the events agreeing:
-- first the event, only while the ledger agrees and no top-up exists; then the balance, only while it lags that event.
INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms)
  SELECT 'cre_' || lower(hex(randomblob(10))), {q(org)}, 'credit', {extra}, 'DEV BOOTSTRAP 2', {now}
  WHERE NOT EXISTS (SELECT 1 FROM credit_events WHERE org_id = {q(org)} AND kind = 'credit' AND reference = 'DEV BOOTSTRAP 2')
    AND (SELECT total_credit FROM orgs WHERE id = {q(org)}) = (SELECT coalesce(sum(amount), 0) FROM credit_events WHERE org_id = {q(org)} AND kind = 'credit');
UPDATE orgs SET total_credit = total_credit + {extra}, unassigned_credit = unassigned_credit + {extra}
  WHERE id = {q(org)}
    AND EXISTS (SELECT 1 FROM credit_events WHERE org_id = {q(org)} AND kind = 'credit' AND reference = 'DEV BOOTSTRAP 2')
    AND total_credit + {extra} = (SELECT sum(amount) FROM credit_events WHERE org_id = {q(org)} AND kind = 'credit');
"""
# (the resold org, then the byok one: a byok org runs at margin 0 and holds no key until its owner sets one)
sql = users + org_sql(org, "DEV test org", "resold", prj, mbr, alc) + org_sql(byo[0], "DEV BYO org", "byok", byo[1], byo[2], byo[3])
open(out, "w").write(sql)
EOF
    wrangler d1 execute "$DBNAME" --remote --config "$(basename "$GEN")" --file "$TMP/bootstrap.sql" >/dev/null \
      || die "the DEV test org bootstrap failed (every row is idempotent and the balances are set once: run again)"
    rm -f "$TMP/bootstrap.sql"
    echo "  bootstrap: org $DEV_ORG_ID (resold), project $DEV_PROJECT_ID; org $DEV_BYO_ORG_ID (byok), project $DEV_BYO_PROJECT_ID; owner $OWNER (sign in again on $ORIGIN)"
  fi
fi

# ---------------------------------------------------------------- 6d. the DEV rehearsal harness (HARNESS_SECRET set only)
# The harness's sign-in secret comes from the dev GitHub environment (main only), minted there once and never seen by
# anyone. Its shape is checked, then it is put as the Worker secret on stdin: never an argument, never echoed (SEC's
# E2). Then its one account, idempotently: the harness@dev.invalid user, an active member of the DEV class project, and
# its $2.00 allocation, which control's admission enforces like any member's. Without the secret nothing here runs, and
# the route stays off (scripts/DEV-DEPLOY-RUNBOOK.md: the kill switch).
if [ -n "${HARNESS_SECRET:-}" ]; then
  step "6d. the DEV rehearsal harness: its sign-in secret and its account"
  harness_secret_ok || die "HARNESS_SECRET is malformed (43 to 128 base64url characters; not shown)"
  if [ "$DRY" = 1 ]; then
    echo "  would check harness@dev.invalid holds nothing beyond its class membership (else refuse, not put), put HARNESS_SECRET (on stdin, not shown) and write, once: the harness@dev.invalid user, its membership in $DEV_PROJECT_ID, and its \$2.00 allocation (an earlier, larger one lowered, and an earlier smaller one raised when the budget has room, to it)"
  else
    # (before the route goes on: the address must hold nothing beyond what this step gives it. An account from before
    # --owner refused the address may own projects or an organization, with their allocations; the harness would reach
    # them all. That is refused here, and the secret isn't put, until it's cleaned up by hand (the runbook))
    HARNESS_EXTRA=$(wrangler d1 execute "$DBNAME" --remote --json --config "$(basename "$GEN")" --command "$(harness_extra_sql "$DEV_PROJECT_ID")" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["results"][0]["n"])') || die "reading the harness address's memberships"
    [ "$HARNESS_EXTRA" = 0 ] || die "harness@dev.invalid already holds $HARNESS_EXTRA membership(s) beyond a member of $DEV_PROJECT_ID with at most \$3.00 (an account from an earlier --owner bootstrap?): HARNESS_SECRET NOT put; clean it up by hand (scripts/DEV-DEPLOY-RUNBOOK.md, the harness section), then rerun"
    printf %s "$HARNESS_SECRET" | wrangler secret put HARNESS_SECRET --config "$(basename "$GEN")" >/dev/null || die "putting HARNESS_SECRET"
    # (its account needs the DEV class project, which --owner's bootstrap (6c) creates: without it, nothing, and said so)
    HAVE_PRJ=$(wrangler d1 execute "$DBNAME" --remote --json --config "$(basename "$GEN")" --command "SELECT COUNT(*) AS n FROM projects WHERE id = '$DEV_PROJECT_ID'" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["results"][0]["n"])') || die "reading the DEV class project"
    if [ "$HAVE_PRJ" != 1 ]; then
      echo "  harness: HARNESS_SECRET put (not shown); NO account: the DEV class project $DEV_PROJECT_ID doesn't exist yet (run once with --owner)"
    else
    python3 -I - "$TMP/harness.sql" "$DEV_PROJECT_ID" "$(date -u +%s)000" <<'EOF' || die "writing the harness account SQL"
import re, sys
out, prj, now = sys.argv[1], sys.argv[2], int(sys.argv[3])
assert re.fullmatch(r"prj_[0-9a-z]{20}", prj)
email = "harness@dev.invalid"; alloc = 2_000_000
q = lambda v: "'" + str(v).replace("'", "''") + "'"
open(out, "w").write(f"""
INSERT INTO users (id, email, name, created_ms)
  SELECT 'usr_' || lower(hex(randomblob(10))), {q(email)}, 'DEV rehearsal harness', {now} WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = {q(email)});
-- (an invitation for the address from before invites refused it: the harness never signs in through WorkOS, so
-- nothing else would link it. Its allocation is first capped at $2.00 (an invitation has spent nothing, so 0023's
-- triggers allow it), then it's linked as an active member with no team, as the insert below would make it.)
UPDATE allocations SET amount = {alloc}, updated_ms = {now} WHERE project_id = {q(prj)} AND holder_kind = 'member' AND amount > {alloc}
  AND holder_id IN (SELECT id FROM members WHERE project_id = {q(prj)} AND email = {q(email)} AND status = 'invited');
UPDATE members SET user_id = (SELECT id FROM users WHERE email = {q(email)}), role = 'member', status = 'active', team_id = NULL
  WHERE project_id = {q(prj)} AND email = {q(email)} AND status = 'invited';
-- (an earlier deploy gave the active member $3.00; above $2.00, HARNESS_ACCOUNT_OK refuses every harness request, so
-- it's lowered, and only the harness's active member in the class project. 0023's triggers may refuse it (more
-- encumbered or spent than $2.00): then this file fails and the deploy says so; never worked around.)
UPDATE allocations SET amount = {alloc}, updated_ms = {now} WHERE project_id = {q(prj)} AND holder_kind = 'member' AND amount > {alloc}
  AND holder_id IN (SELECT id FROM members WHERE project_id = {q(prj)} AND email = {q(email)} AND status = 'active');
-- (the cap was $1.00 until Dec 9: an active row below $2.00 is raised to it when the project's budget has room for the
-- difference, else left as it is; never above $2.00, and only the harness's active member in the class project. The
-- amount is the account's whole cap, not a refill: what it already spent still counts against it)
UPDATE allocations SET amount = {alloc}, updated_ms = {now} WHERE project_id = {q(prj)} AND holder_kind = 'member' AND amount < {alloc}
  AND holder_id IN (SELECT id FROM members WHERE project_id = {q(prj)} AND email = {q(email)} AND status = 'active')
  AND (SELECT COALESCE(SUM(amount), 0) FROM allocations WHERE project_id = {q(prj)}) - amount + {alloc} <= (SELECT budget FROM projects WHERE id = {q(prj)});
INSERT INTO members (id, project_id, user_id, email, name, role, status, team_id, created_ms)
  SELECT 'mbr_' || lower(hex(randomblob(10))), {q(prj)}, id, {q(email)}, 'DEV rehearsal harness', 'member', 'active', NULL, {now} FROM users
  WHERE email = {q(email)} AND EXISTS (SELECT 1 FROM projects WHERE id = {q(prj)})
    AND NOT EXISTS (SELECT 1 FROM members WHERE project_id = {q(prj)} AND email = {q(email)});
INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms)
  SELECT 'alc_' || lower(hex(randomblob(10))), {q(prj)}, 'member', m.id,
    -- (within the project's budget, or $0 when it's full: never an aborted deploy (0003's trigger), and always an
    -- allocation row, so the owner sees and can manage the member as any other)
    CASE WHEN (SELECT COALESCE(SUM(amount), 0) FROM allocations WHERE project_id = {q(prj)}) + {alloc} <= (SELECT budget FROM projects WHERE id = {q(prj)}) THEN {alloc} ELSE 0 END,
    {now} FROM members m WHERE m.project_id = {q(prj)} AND m.email = {q(email)} AND m.status = 'active'
    AND NOT EXISTS (SELECT 1 FROM allocations WHERE project_id = {q(prj)} AND holder_kind = 'member' AND holder_id = m.id);
""")
EOF
    wrangler d1 execute "$DBNAME" --remote --config "$(basename "$GEN")" --file "$TMP/harness.sql" >/dev/null || die "the harness account bootstrap failed (idempotent: rerun after a transient error; a \"committed:\" refusal means the harness allocation is encumbered or spent beyond \$2.00: stop its machines, then rerun)"
    rm -f "$TMP/harness.sql"
    # (said as it is: an owner may have removed the harness member, and a removal is kept, so then it has no class access)
    HAVE_MBR=$(wrangler d1 execute "$DBNAME" --remote --json --config "$(basename "$GEN")" --command "SELECT COUNT(*) AS n FROM members WHERE project_id = '$DEV_PROJECT_ID' AND email = 'harness@dev.invalid' AND status = 'active'" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["results"][0]["n"])') || die "reading the harness account's class membership"
    if [ "$HAVE_MBR" = 1 ]; then
      echo "  harness: HARNESS_SECRET put (not shown); account harness@dev.invalid, a member of $DEV_PROJECT_ID with \$2.00, or \$0 if the project's budget was full; an earlier invitation for the address linked, an earlier allocation lowered to \$2.00 at most, and an earlier smaller one raised to \$2.00 when the budget has room, else kept at its earlier amount (unchanged if already there)"
    else
      echo "  harness: HARNESS_SECRET put (not shown); NO class access: harness@dev.invalid's membership in $DEV_PROJECT_ID was removed (kept removed; restore it by hand, scripts/DEV-DEPLOY-RUNBOOK.md)"
    fi
    fi
  fi
fi

# ---------------------------------------------------------------- 7. smoke
step "7. smoke checks"
# (the saved DEV token has R2 Read only, so its smoke checks the bucket without writing; R2_SMOKE is set here, never inherited)
R2_SMOKE=$([ "$SAVED" = 1 ] && echo read || echo write)
if [ "$DRY" = 1 ]; then
  [ -x "$ROOT/scripts/dev-smoke.sh" ] && echo "  would run scripts/dev-smoke.sh $ORIGIN (R2_SMOKE=$R2_SMOKE, R2_BUCKET, D1_NAME=$DBNAME, the pinned wrangler); without it, the built-in checks:"
  echo "  would check: the app page (200 HTML), the API (/v1/me answers 401 JSON), D1 (d1_migrations has every pinned file),"
  echo "  WorkOS sign-in (/v1/auth/start redirects to WorkOS with this origin's callback); R2: SKIP (control has no R2 binding yet)"
  echo; echo "DRY RUN: nothing was deployed (only main was fetched, into a throwaway temp repository)."
  exit 0
fi
if [ -x "$ROOT/scripts/dev-smoke.sh" ]; then
  # (a child, not exec: the EXIT trap must still remove the temp directory and the generated config)
  # (the smoke runs wrangler in packages/control, whose wrangler.json is the template with an all-zero database
  # id: WRANGLER_CONFIG points its D1 and R2 calls at the generated config; set here, so an inherited value never counts)
  R2_BUCKET="$R2_BUCKET" R2_SMOKE="$R2_SMOKE" WORKOS_CLIENT_ID="$WORKOS_CLIENT_ID" D1_NAME="$DBNAME" WRANGLER="$WRANGLER_BIN" WRANGLER_CONFIG="$(basename "$GEN")" \
    "$ROOT/scripts/dev-smoke.sh" "$ORIGIN"; exit $?
fi
FAILS=0
check() { if "$2"; then echo "  PASS  $1"; else echo "  FAIL  $1"; FAILS=$((FAILS + 1)); fi; }
# (a new custom domain can take a minute or two for its certificate)
for i in $(seq 1 24); do curl -fsS -o /dev/null "$ORIGIN/" && break; sleep 10; done
app_page() { curl -fsS "$ORIGIN/" | grep -qi "<html"; }
api_401() { [ "$(curl -sS -o "$TMP/me" -w '%{http_code}' "$ORIGIN/v1/me")" = 401 ] && python3 -c 'import json,sys; json.load(open(sys.argv[1]))["error"]["code"]' "$TMP/me" >/dev/null; }
d1_ok() {
  local n
  n=$(wrangler d1 execute "$DBNAME" --remote --json --config "$(basename "$GEN")" --command "SELECT count(*) AS n FROM d1_migrations" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["results"][0]["n"])') || return 1
  [ "$n" = "$(wc -l < "$TMP/gpu-d1/SUMS.dev")" ]
}
workos_redirect() {
  local loc
  loc=$(curl -sS -o /dev/null -w '%{redirect_url}' "$ORIGIN/v1/auth/start") || return 1
  python3 -c 'import sys, urllib.parse as u
p = u.urlparse(sys.argv[1]); q = u.parse_qs(p.query)
ok = p.scheme == "https" and p.netloc == "api.workos.com" and p.path.startswith("/user_management/authorize") \
     and q.get("redirect_uri") == [sys.argv[2] + "/v1/auth/callback"] and q.get("client_id", [""])[0].startswith("client_")
sys.exit(0 if ok else 1)' "$loc" "$ORIGIN"
}
check "app page at $ORIGIN/" app_page
check "API reachable (/v1/me answers 401 JSON)" api_401
check "D1 reachable (d1_migrations has every pinned file)" d1_ok
check "WorkOS sign-in redirect (to WorkOS, with $ORIGIN/v1/auth/callback)" workos_redirect
echo "  SKIP  R2 (control has no R2 binding yet: the storage credentials route is mock-only until the save/restore parts land)"
echo
if [ "$FAILS" = 0 ]; then echo "DONE: DEV deployed at $ORIGIN ($HEAD_SHA); all smoke checks passed"; else echo "DONE WITH $FAILS FAILED CHECK(S): see above"; exit 1; fi
