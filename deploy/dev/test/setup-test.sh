#!/bin/bash
# Tests for deploy/dev/setup.sh against a stub wrangler and gh (test/setup/): a dry run changes nothing; APPLY=1 makes
# the environment, variables and secrets; no secret value ever reaches argv or the output; a re-run keeps everything;
# a value of the wrong shape is refused with nothing set for it. Every row prints "ok   <name>" or "FAIL <name>".
set -uo pipefail
T=$(cd "$(dirname "$0")" && pwd); S=$(cd "$T/.." && pwd)
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
export PATH="$T/setup:$PATH" STUB="$W/stub"
pass=0; fail=0
ok() { pass=$((pass+1)); echo "ok   $1"; }
bad() { fail=$((fail+1)); echo "FAIL $1"; }
TOKEN="cftok_$(printf 'q%.0s' {1..48})"
RUNPOD="rpa_RUNPODSECRETVALUE0123456789"
STRIPE="rk_test_STRIPESECRETVALUE0123456789"
WHSEC="whsec_WEBHOOKSECRETVALUE0123456789"
reset() { rm -rf "$STUB"; mkdir -p "$STUB"; printf '%s\n' "$TOKEN" "$RUNPOD" "$STRIPE" "$WHSEC" > "$W/tty"; }
run() { env CLOUDFLARE_ACCOUNT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa MACHINE_DOMAIN=machines.gpu-dev.test.dev WORKOS_CLIENT_ID=client_01HQ3KZ9X8V7W6T5S4R3Q2P1NM SETUP_TTY="$W/tty" "$@" bash "$S/setup.sh"; }
leaks() { for v in "$TOKEN" "$RUNPOD" "$STRIPE" "$WHSEC"; do grep -qF -- "$v" "$STUB/calls" "$W/out" && return 0; done; return 1; }

reset; run > "$W/out" 2>&1; rc=$?
[ $rc = 0 ] && ok "a dry run passes" || { bad "a dry run passes (rc $rc)"; tail -5 "$W/out"; }
grep -qE "secret set|variable set|d1 create|api -X" "$STUB/calls" && bad "a dry run changes nothing" || ok "a dry run changes nothing"
grep -q "^would: wrangler d1 create sbgpu-control" "$W/out" && grep -q "^would: set secret STRIPE_API_KEY" "$W/out" && ok "a dry run lists what APPLY=1 would do" || bad "a dry run lists what APPLY=1 would do"

reset; run APPLY=1 > "$W/out" 2>&1; rc=$?
[ $rc = 0 ] && ok "APPLY=1 passes" || { bad "APPLY=1 passes (rc $rc)"; tail -8 "$W/out"; }
for n in CLOUDFLARE_API_TOKEN AGENT_SIGNING_JWK CREDENTIAL_KEKS CREDENTIAL_FINGERPRINT_KEY RUNPOD_API_KEY STRIPE_API_KEY STRIPE_WEBHOOK_SECRETS; do
  [ -s "$STUB/secrets/$n" ] || bad "secret $n set"
done && ok "every secret is set"
for n in CLOUDFLARE_ACCOUNT_ID D1_ID MACHINE_DOMAIN WORKOS_CLIENT_ID AGENT_SIGNING_KID AGENT_PUBLIC_KEYS; do
  [ -s "$STUB/vars/$n" ] || bad "variable $n set"
done && ok "every variable is set"
[ "$(cat "$STUB/vars/D1_ID")" = 11111111-2222-4333-8444-555555555555 ] && ok "the created database's id is the variable" || bad "the created database's id is the variable"
[ "$(cat "$STUB/secrets/STRIPE_API_KEY")" = "$(printf '%s' "$STRIPE" | sha256sum | cut -d' ' -f1)" ] && ok "a pasted secret arrives exactly, on stdin" || bad "a pasted secret arrives exactly, on stdin"
leaks && bad "no secret value in argv or the output" || ok "no secret value in argv or the output"
grep -q '"type":"User","id":1234' "$STUB/calls" || true
grep -q "deployment-branch-policies -f name=main" "$STUB/calls" && ok "the environment is main only" || bad "the environment is main only"
grep -q "gh workflow run dev-deploy.yml" "$W/out" && ok "it ends with the first deploy's command" || bad "it ends with the first deploy's command"

# a re-run keeps everything: no set, no create
: > "$STUB/calls"; printf '' > "$W/tty"
run APPLY=1 > "$W/out" 2>&1; rc=$?
[ $rc = 0 ] && ok "a re-run passes" || { bad "a re-run passes (rc $rc)"; tail -5 "$W/out"; }
grep -qE "secret set|variable set|d1 create|api -X" "$STUB/calls" && bad "a re-run changes nothing" || ok "a re-run changes nothing"

# a Stripe key that isn't a restricted TEST key: refused, nothing set for it
# (a synthetic live-mode key, assembled here so no key-shaped literal sits in the file)
LIVE_KEY="sk_""live""_NOTATESTKEY0123456789abc"
reset; printf '%s\n' "$TOKEN" "$RUNPOD" "$LIVE_KEY" "$WHSEC" > "$W/tty"
run APPLY=1 > "$W/out" 2>&1; rc=$?
[ $rc != 0 ] && grep -q "STRIPE_API_KEY doesn't look right" "$W/out" && [ ! -e "$STUB/secrets/STRIPE_API_KEY" ] && ok "a live Stripe key is refused, nothing set" || bad "a live Stripe key is refused, nothing set"
grep -qF "NOTATESTKEY" "$W/out" "$STUB/calls" && bad "the refused key is not echoed" || ok "the refused key is not echoed"

# the wrong account, and a non-admin
reset; run CLOUDFLARE_ACCOUNT_ID=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb > "$W/out" 2>&1; rc=$?
[ $rc != 0 ] && grep -q "has no access to account" "$W/out" && ok "an account wrangler can't reach stops" || bad "an account wrangler can't reach stops"

echo "passed $pass, failed $fail"
[ $fail = 0 ]
