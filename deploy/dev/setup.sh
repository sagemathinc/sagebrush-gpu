#!/bin/bash
# One-time setup of control's DEV deploys, run by William on his own machine (signed in to wrangler and gh).
# Dry run by default: every read runs, every change is only printed ("would: ..."). APPLY=1 makes the changes.
# Safe to re-run: what exists is kept (the D1 database, the environment, every secret already set), never replaced.
#
#   bash deploy/dev/setup.sh              # dry run: preflight, reads, and the list of what APPLY=1 would do
#   APPLY=1 bash deploy/dev/setup.sh      # do it; prompts for the values we can't know
#
# What it sets up, for .github/workflows/dev-deploy.yml:
#   - the D1 database sbgpu-control (created only if missing), and its id;
#   - GitHub environment "dev" on sagemathinc/sagebrush-gpu: William as required reviewer, main only;
#   - environment variables: CLOUDFLARE_ACCOUNT_ID, D1_ID, MACHINE_DOMAIN, WORKOS_CLIENT_ID, AGENT_SIGNING_KID,
#     AGENT_PUBLIC_KEYS (all public);
#   - environment secrets: CLOUDFLARE_API_TOKEN (pasted, from the dashboard template it prints), and the Worker's
#     six secrets (AGENT_SIGNING_JWK and the two credential keys generated here; the RunPod key and the Stripe
#     TEST keys pasted). A secret is read with the terminal's echo off and goes straight to `gh secret set` on
#     stdin: never echoed, never in argv, never written to disk (the agent key's file is removed at once).
# It ends by printing the one command that starts the first DEV deploy (which waits for William's approval).
set -euo pipefail
umask 077

REPO=sagemathinc/sagebrush-gpu
ENVIRONMENT=dev
DB_NAME=sbgpu-control
REVIEWER=${REVIEWER:-williamstein}
HERE=$(cd "$(dirname "$0")" && pwd)
APPLY=${APPLY:-}
# (prompts read the terminal; the tests give them a file instead)
TTY=${SETUP_TTY:-/dev/tty}
# (opened once, when the first prompt needs it, so a dry run with every value given needs no terminal)
tty_open() { if [ -z "${TTY_OPEN:-}" ]; then exec 3<"$TTY"; TTY_OPEN=1; fi; }

say() { echo "$*"; }
die() { echo "STOPPED: $*" >&2; exit 1; }
would() { if [ "$APPLY" = 1 ]; then say "doing: $1"; else say "would: $1"; fi; }
# (run a change only with APPLY=1; the description is printed either way)
act() { local d=$1; shift; would "$d"; if [ "$APPLY" = 1 ]; then "$@"; fi; }
# (prompt for a public value, or take it from the environment)
ask() { local name=$1 prompt=$2 v=${!1:-}; if [ -z "$v" ]; then tty_open; read -r -u 3 -p "$prompt: " v; fi; printf '%s' "$v"; }

say "== preflight"
for t in wrangler gh node openssl curl; do command -v "$t" >/dev/null || die "$t is not installed"; done
gh auth status >/dev/null 2>&1 || die "gh is not signed in (gh auth login)"
[ "$(gh repo view "$REPO" --json viewerPermission -q .viewerPermission 2>/dev/null)" = ADMIN ] || die "gh is not an admin of $REPO"
WHO=$(wrangler whoami 2>&1) || die "wrangler is not signed in (wrangler login)"
CLOUDFLARE_ACCOUNT_ID=$(ask CLOUDFLARE_ACCOUNT_ID "Cloudflare account id for DEV")
[[ "$CLOUDFLARE_ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]] || die "a Cloudflare account id is 32 hex characters"
grep -q "$CLOUDFLARE_ACCOUNT_ID" <<< "$WHO" || die "wrangler's sign-in has no access to account $CLOUDFLARE_ACCOUNT_ID"
export CLOUDFLARE_ACCOUNT_ID
REVIEWER_ID=$(gh api "users/$REVIEWER" -q .id) || die "no GitHub user $REVIEWER"
say "ok: gh admin of $REPO; wrangler signed in to $CLOUDFLARE_ACCOUNT_ID; reviewer $REVIEWER ($REVIEWER_ID)"

say "== D1: $DB_NAME"
d1id() { wrangler d1 list --json | node -e '
  const l = JSON.parse(require("fs").readFileSync(0, "utf8")), m = l.filter((d) => (d.name ?? d.database_name) === process.argv[1]);
  if (m.length > 1) { console.error("more than one database named " + process.argv[1]); process.exit(2); }
  if (m.length === 1) console.log(m[0].uuid ?? m[0].id);' "$DB_NAME"; }
D1_ID=$(d1id) || die "d1 list failed"
if [ -z "$D1_ID" ]; then
  act "wrangler d1 create $DB_NAME" wrangler d1 create "$DB_NAME"
  [ "$APPLY" = 1 ] && { D1_ID=$(d1id) || die "d1 list failed"; }
fi
if [ -n "$D1_ID" ]; then
  [[ "$D1_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die "unexpected D1 id"
  say "D1_ID=$D1_ID"
fi

say "== GitHub environment $ENVIRONMENT on $REPO"
if gh api "repos/$REPO/environments/$ENVIRONMENT" >/dev/null 2>&1; then
  say "ok: environment $ENVIRONMENT exists (kept as it is; check its reviewer and branch policy in Settings > Environments)"
else
  act "create environment $ENVIRONMENT: required reviewer $REVIEWER, deployments from main only" \
    sh -c "printf '%s' '{\"reviewers\":[{\"type\":\"User\",\"id\":$REVIEWER_ID}],\"deployment_branch_policy\":{\"protected_branches\":false,\"custom_branch_policies\":true}}' \
      | gh api -X PUT 'repos/$REPO/environments/$ENVIRONMENT' --input - >/dev/null \
      && gh api -X POST 'repos/$REPO/environments/$ENVIRONMENT/deployment-branch-policies' -f name=main -f type=branch >/dev/null"
fi
have_secret() { gh secret list --repo "$REPO" --env "$ENVIRONMENT" --json name -q '.[].name' 2>/dev/null | grep -qx "$1"; }
have_var() { gh variable list --repo "$REPO" --env "$ENVIRONMENT" --json name -q '.[].name' 2>/dev/null | grep -qx "$1"; }
set_var() { if have_var "$1"; then say "ok: variable $1 is set (kept)"; else act "set variable $1=$2" gh variable set "$1" --repo "$REPO" --env "$ENVIRONMENT" --body "$2"; fi; }
# (a secret from stdin, never argv: the value stays inside this pipe)
put_secret() { gh secret set "$1" --repo "$REPO" --env "$ENVIRONMENT" >/dev/null; }
# (read a secret with echo off, check its shape, and send it to the environment; nothing is printed)
paste_secret() {
  local name=$1 prompt=$2 pattern=$3 v
  if have_secret "$name"; then say "ok: secret $name is set (kept)"; return; fi
  would "set secret $name (pasted; not shown)"
  [ "$APPLY" = 1 ] || return 0
  tty_open; read -r -s -u 3 -p "$prompt (input hidden): " v; echo
  [[ "$v" =~ $pattern ]] || { v=; die "$name doesn't look right; nothing set"; }
  printf '%s' "$v" | put_secret "$name"; v=
}
gen_secret() {
  local name=$1 kind=$2
  if have_secret "$name"; then say "ok: secret $name is set (kept; generating it again would orphan what it sealed)"; return; fi
  would "set secret $name (generated here; not shown)"
  [ "$APPLY" = 1 ] || return 0
  case $kind in
    kek) printf 'k1:%s' "$(openssl rand -base64 32)" | put_secret "$name" ;;
    key32) printf '%s' "$(openssl rand -base64 32)" | put_secret "$name" ;;
  esac
}

say "== the deploy token"
if have_secret CLOUDFLARE_API_TOKEN; then
  say "ok: secret CLOUDFLARE_API_TOKEN is set (kept)"
else
  say "Create it at https://dash.cloudflare.com/profile/api-tokens > Create Token > Custom token, with:"
  say "  - Account > Workers Scripts > Edit       (account $CLOUDFLARE_ACCOUNT_ID)"
  say "  - Account > D1 > Edit                    (the same account; Cloudflare can't narrow it to one database:"
  say "    until PROD has its own account, this token can reach PROD's D1 too; see the README)"
  say "  - Zone > Workers Routes > Edit           (zone sagebrush.space: the gpu-dev custom domain)"
  say "  - Account Resources: include only account $CLOUDFLARE_ACCOUNT_ID; no IP filter; a TTL if you like"
  say "  - TTL: short; rotate it after each deploy, or at least after the first (SEC's C3)"
  paste_secret CLOUDFLARE_API_TOKEN "Paste the token" '^[A-Za-z0-9_-]{40,}$'
  [ "$APPLY" != 1 ] || have_secret CLOUDFLARE_API_TOKEN || die "the token was not set"
fi

say "== public values (environment variables; they also go in wrangler.json's DEV config, by PR)"
set_var CLOUDFLARE_ACCOUNT_ID "$CLOUDFLARE_ACCOUNT_ID"
[ -n "$D1_ID" ] && set_var D1_ID "$D1_ID"
have_var MACHINE_DOMAIN || MACHINE_DOMAIN=$(ask MACHINE_DOMAIN "DEV machine domain (machines are <name>.<domain>)")
[ -z "${MACHINE_DOMAIN:-}" ] || { [[ "$MACHINE_DOMAIN" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] && ! [[ "$MACHINE_DOMAIN" =~ (^|\.)example\.com$ ]] || die "not a real domain"; set_var MACHINE_DOMAIN "$MACHINE_DOMAIN"; }
have_var WORKOS_CLIENT_ID || WORKOS_CLIENT_ID=$(ask WORKOS_CLIENT_ID "DEV WorkOS client id (client_...)")
[ -z "${WORKOS_CLIENT_ID:-}" ] || { [[ "$WORKOS_CLIENT_ID" =~ ^client_[0-9A-Z]{26}$ ]] || die "not a WorkOS client id"; set_var WORKOS_CLIENT_ID "$WORKOS_CLIENT_ID"; }

say "== the Worker's secrets"
if have_secret AGENT_SIGNING_JWK; then
  say "ok: secret AGENT_SIGNING_JWK is set (kept)"
else
  would "make the agent-signing key pair (agent-keygen.mjs): the private JWK to secret AGENT_SIGNING_JWK, its kid and public key to variables"
  if [ "$APPLY" = 1 ]; then
    T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
    node "$HERE/agent-keygen.mjs" "$T/k.json" > "$T/out.txt"
    node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).AGENT_SIGNING_JWK)' "$T/k.json" | put_secret AGENT_SIGNING_JWK
    rm -f "$T/k.json"
    set_var AGENT_SIGNING_KID "$(sed -n 's/^AGENT_SIGNING_KID=//p' "$T/out.txt")"
    set_var AGENT_PUBLIC_KEYS "$(sed -n 's/^AGENT_PUBLIC_KEYS=//p' "$T/out.txt")"
    rm -rf "$T"
  fi
fi
gen_secret CREDENTIAL_KEKS kek
gen_secret CREDENTIAL_FINGERPRINT_KEY key32
paste_secret RUNPOD_API_KEY "RunPod API key for DEV" '^[A-Za-z0-9_-]{16,}$'
paste_secret STRIPE_API_KEY "Stripe restricted TEST key (rk_test_...)" '^rk_test_[A-Za-z0-9]{16,}$'
paste_secret STRIPE_WEBHOOK_SECRETS "Stripe TEST webhook signing secret (whsec_...)" '^whsec_[A-Za-z0-9]{16,}$'

say "== next"
if [ "$APPLY" != 1 ]; then say "Dry run: nothing changed. Run again with APPLY=1 to do the above."; exit 0; fi
say "1. The wrangler.json DEV PR takes the public values above; the agents open it from the environment's variables."
say "2. After it merges, start the first DEV deploy (it waits for your approval in the environment):"
say "     gh workflow run dev-deploy.yml --repo $REPO --ref main -f first_deploy=true -f apply=true"
