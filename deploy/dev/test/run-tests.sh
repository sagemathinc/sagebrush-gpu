#!/bin/bash
# Tests for deploy-control.sh against a stub wrangler, a local repo and a local smoke server.
#   REAL_WR=<wrangler 4.116.0 from the lockfile> REAL_PNPM=<pnpm 11.9.0 from it> test/run-tests.sh [script]
# Every row prints "ok   <name>" or "FAIL <name>"; the last line is "passed N, failed M" (absent: a setup failure).
# The optional argument is the script under test (run-mutants.sh passes a mutated copy).
set -uo pipefail
T=$(cd "$(dirname "$0")" && pwd); S=$(cd "$T/.." && pwd); UNDER=${1:-$S/deploy-control.sh}
REAL_WR=${REAL_WR:?set REAL_WR to wrangler 4.116.0 from the lockfile (the dry-run bundle)}; export REAL_WR
REAL_PNPM=${REAL_PNPM:?set REAL_PNPM to pnpm 11.9.0 from the lockfile}
export FIXTURES="$T/fixtures"
ID=11111111-2222-4333-8444-555555555555
W=$(mktemp -d); cd "$W" || exit 1
# the local repo: main plus one commit with a DEV config, whose UI build fails (42) if it sees any credential
# (DEPLOY_TEST_REPO: a local bare clone to copy instead of fetching GitHub each run; run-mutants.py makes one)
git clone -q --bare "${DEPLOY_TEST_REPO:-https://github.com/sagemathinc/sagebrush-gpu.git}" repo.git || exit 1
git clone -q repo.git co && cd co || exit 1
node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.d1_databases[0].database_id = process.argv[1];
  c.routes = [{ pattern: "gpu-dev.sagebrush.space", custom_domain: true }]; c.workers_dev = false; c.preview_urls = false;
  c.vars.MACHINE_DOMAIN = "machines.test.invalid"; c.vars.WORKOS_CLIENT_ID = "client_01HQ3KZ9X8V7W6T5S4R3Q2P1NM"; c.vars.WORKOS_ISSUER = "https://api.workos.com/user_management/client_01HQ3KZ9X8V7W6T5S4R3Q2P1NM"; c.vars.WORKOS_JWKS_URL = "https://api.workos.com/sso/jwks/client_01HQ3KZ9X8V7W6T5S4R3Q2P1NM";
  fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");
  const b = "packages/ui/build.mjs";
  fs.writeFileSync(b, `if (Object.keys(process.env).some((k) => /^(CLOUDFLARE_|CF_|WRANGLER_)/.test(k)) || (await import("node:fs")).existsSync((await import("node:os")).homedir() + "/.cf-marker")) { console.error("BUILD SAW A CREDENTIAL"); process.exit(42); }\n` + fs.readFileSync(b, "utf8"));
' "$ID" || exit 1
git -c user.name=t -c user.email=t@t commit -qam "test: a DEV config" && git push -q origin HEAD:main || exit 1
GOOD=$(git rev-parse HEAD)
sed -i 's/machines.test.invalid/machines.example.com/' packages/control/wrangler.json
git -c user.name=t -c user.email=t@t commit -qam "test: a placeholder config" && git push -q origin HEAD:refs/heads/side || exit 1
PLACE=$(git rev-parse HEAD); git reset -q --hard "$GOOD"
MIG=$(ls packages/control/migrations/*.sql | xargs -n1 basename | LC_ALL=C sort)
cd "$W" || exit 1
# (the copy under test differs only in: the pinned SHA and repo, the smoke URL, no 10 s propagation wait, and one
# package store shared by the rows (outside the build's empty HOME, so the no-credential check is unchanged))
mkcopy() { sed -e "s|^SHA=.*|SHA=$1|" -e "s|^REPO=.*|REPO=$W/repo.git|" -e 's|"\$ORIGIN/|"$SMOKE/|g' -e 's|^  sleep 10$|  sleep 0|' \
  -e "s|--reporter=silent|--reporter=silent --store-dir $W/store|" "$UNDER" > "$W/deploy.sh"; }
# (the copies made writable: a frozen packet is read-only, and a row appends to the lockfile; Codex H5 on r2)
mkdir -p wr/node_modules/.bin && cp "$S/wrangler-package.json" wr/package.json && cp "$S/wrangler-package-lock.json" wr/package-lock.json && chmod u+w wr/package.json wr/package-lock.json \
  && cp "$T/stub-wrangler" wr/node_modules/.bin/wrangler && ln -s "$REAL_PNPM" wr/node_modules/.bin/pnpm || exit 1
# (the deploy runs with a HOME holding a sign-in marker, and credential variables set: the build must see neither)
mkdir -p fakehome && touch fakehome/.cf-marker && git config --file fakehome/.gitconfig user.name t
node "$T/server.mjs" "$W" & SRV=$!; trap 'kill $SRV; rm -rf "$W"' EXIT
for _ in $(seq 1 100); do [ -s "$W/smoke-port" ] && break; sleep 0.1; done
[ -s "$W/smoke-port" ] || { echo "the smoke server didn't start"; exit 1; }
export SMOKE=http://127.0.0.1:$(cat "$W/smoke-port")
SECRET_JSON='{"AGENT_SIGNING_JWK":"jwk-value-aaaaaaaaaa","CREDENTIAL_FINGERPRINT_KEY":"fp-value-bbbbbbbbbbbb","CREDENTIAL_KEKS":"{\"k1\":\"keks-value-cccccccc\"}","RUNPOD_API_KEY":"runpod-value-dddddddd","STRIPE_API_KEY":"rk_test_eeeeeeeeeeee","STRIPE_WEBHOOK_SECRETS":"whsec_ffffffffffffffff"}'
reset() {
  rm -rf stub && mkdir stub; export STUB=$W/stub
  printf '[{"uuid":"%s","name":"sbgpu-control"},{"uuid":"99999999-2222-4333-8444-555555555555","name":"sbgpu-control-prod"}]\n' "$ID" > stub/d1.json
  node -e 'console.log(JSON.stringify([{success:true,results:process.argv[1].split("\n").map((name)=>({name}))}]))' "$MIG" > stub/applied.json
  echo '[]' > stub/secrets.json; rm -f smoke-bad smoke-root-bad smoke-me-bad smoke-nocsp smoke-trailer-only smoke-trailer-extra
  printf '%s\n' "$SECRET_JSON" > sec.json; chmod 600 sec.json
  mkcopy "$GOOD"
}
pass=0; fail=0
ok() { pass=$((pass+1)); echo "ok   $1"; }
bad() { fail=$((fail+1)); echo "FAIL $1"; }
expect() { # name, want (0 or a REFUSED text), command...
  local name=$1 want=$2; shift 2
  out=$( "$@" 2>&1 ); rc=$?
  if { [ "$want" = 0 ] && [ $rc = 0 ]; } || { [ "$want" != 0 ] && [ $rc != 0 ] && grep -qF -- "$want" <<< "$out"; }; then ok "$name"
  else bad "$name (rc $rc)"; tail -14 <<< "$out"; fi
}
# (FIRST_DEPLOY=1 while no Worker is live, as an operator would pass it; a row can override it)
run() { env HOME="$W/fakehome" CLOUDFLARE_API_TOKEN=tok-marker CF_MARKER=1 WRANGLER_MARKER=1 DB_ID=$ID WR_DIR=$W/wr FIRST_DEPLOY="$([ -f stub/live ] || echo 1)" "$@" bash "$W/deploy.sh"; }
LIVE() { echo "$1" > stub/live; printf '[%s]\n' "$(printf '{"name":"%s"},' AGENT_SIGNING_JWK CREDENTIAL_FINGERPRINT_KEY CREDENTIAL_KEKS RUNPOD_API_KEY STRIPE_API_KEY STRIPE_WEBHOOK_SECRETS | sed 's/,$//')" > stub/secrets.json; }
nolog() { ! grep -rqF -- "$1" "$W/logs" && ! grep -qF -- "$1" <<< "$out"; }

reset; sed -i 's|^SHA=.*|SHA=0000000000000000000000000000000000000000|' deploy.sh
expect "unpinned SHA refuses" "SHA is not pinned" run
reset; expect "list mode, first deploy, full secrets file" 0 run SECRETS_FILE=sec.json
grep -q -- "^deploy --env= --dry-run" stub/calls && ! grep -qE "^deploy --env= --message" stub/calls && ok "list mode never deploys" || bad "list mode never deploys"
grep -v '^--version' stub/calls | grep -qv -- ' --config wrangler.json$' && bad "every wrangler call names wrangler.json" || ok "every wrangler call names wrangler.json"
reset; expect "first deploy needs every secret" "lack the secret AGENT_SIGNING_JWK" run
reset; expect "zero DB_ID refuses" "template's zeros" run DB_ID=00000000-0000-0000-0000-000000000000
reset; expect "DB_ID not in config refuses" "isn't a DEV config" run DB_ID=22222222-2222-4333-8444-555555555555
reset; mkcopy "$PLACE"; expect "commit not on main refuses" "isn't on main" run SECRETS_FILE=sec.json
reset; printf '[{"uuid":"%s","name":"sbgpu-control-prod"},{"uuid":"44444444-2222-4333-8444-555555555555","name":"sbgpu-control"}]\n' "$ID" > stub/d1.json; expect "id mapped to PROD refuses" "doesn't map" run SECRETS_FILE=sec.json
reset; printf '[{"uuid":"%s","name":"sbgpu-control"},{"uuid":"33333333-2222-4333-8444-555555555555","name":"sbgpu-control"}]\n' "$ID" > stub/d1.json; expect "a duplicated database name refuses" "doesn't map" run SECRETS_FILE=sec.json
reset; node -e 'const r=require(process.argv[1]);r[0].results.pop();console.log(JSON.stringify(r))' "$W/stub/applied.json" > stub/a2 && mv stub/a2 stub/applied.json
expect "a pending migration refuses" "aren't exactly the list" run SECRETS_FILE=sec.json
reset; node -e 'const r=require(process.argv[1]);r[0].results.push({name:"9999_extra.sql"});console.log(JSON.stringify(r))' "$W/stub/applied.json" > stub/a2 && mv stub/a2 stub/applied.json
expect "an unknown applied migration refuses" "aren't exactly the list" run SECRETS_FILE=sec.json
reset; chmod 644 sec.json; expect "secrets file mode 644 refuses" "mode 600" run SECRETS_FILE=sec.json
reset; node -e 'const o=require("./sec.json");o.EXTRA="x".repeat(20);console.log(JSON.stringify(o))' > s2 && mv s2 sec.json && chmod 600 sec.json; expect "unknown secret name refuses" "SECRETS_FILE refused" run SECRETS_FILE=sec.json
reset; node -e 'const o=require("./sec.json");o.RUNPOD_API_KEY="short-value";console.log(JSON.stringify(o))' > s2 && mv s2 sec.json && chmod 600 sec.json; expect "a short secret refuses" "SECRETS_FILE refused" run SECRETS_FILE=sec.json
reset; sed -i 's/rk_test_/sk_live_/' sec.json; expect "a non-TEST Stripe key refuses" "SECRETS_FILE refused" run SECRETS_FILE=sec.json
reset; sed -i 's/rk_test_/sk_test_/' sec.json; expect "an unrestricted Stripe key refuses" "SECRETS_FILE refused" run SECRETS_FILE=sec.json
reset; # (the marker starts the unquoted value: Node's JSON.parse error quotes the ~10 characters around it)
printf '{"STRIPE_API_KEY": MARKERSECRET1234567}\n' > sec.json; chmod 600 sec.json
expect "a malformed secrets file refuses" "SECRETS_FILE refused" run SECRETS_FILE=sec.json
nolog MARKERSEC && ok "a malformed secrets file leaks nothing" || bad "a malformed secrets file leaks nothing"
reset; echo "x" >> wr/package-lock.json; expect "a changed lockfile refuses" "isn't the pinned one" run SECRETS_FILE=sec.json; cp "$S/wrangler-package-lock.json" wr/package-lock.json
reset; expect "APPLY: first deploy deploys and checks" 0 run SECRETS_FILE=sec.json APPLY=1
grep -qE "^deploy --env= --message control $GOOD run [0-9a-f]{32} --secrets-file" stub/calls && ok "deployed with the pinned message and the secrets file" || bad "deployed with the pinned message and the secrets file"
grep -q "BUILD SAW A CREDENTIAL" <<< "$out" && bad "the build sees no credential" || ok "the build sees no credential"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; expect "APPLY: later deploy, secrets already set" 0 run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch smoke-bad; expect "APPLY: failed smoke rolls back to prior, verified" "restored to aaaaaaaa-0000-4000-8000-0000000000a1 (verified)" run APPLY=1
[ "$(cat stub/live)" = aaaaaaaa-0000-4000-8000-0000000000a1 ] && ok "live is aaaaaaaa-0000-4000-8000-0000000000a1 again" || bad "live is aaaaaaaa-0000-4000-8000-0000000000a1 again"
reset; touch smoke-bad; expect "APPLY: first deploy failing smoke has nothing to restore" "no prior version to restore" run SECRETS_FILE=sec.json APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch stub/deploy-fails; expect "APPLY: deploy error, live not ours: no rollback" "nothing rolled back" run APPLY=1
grep -q "^rollback" stub/calls && bad "no rollback of a version not ours" || ok "no rollback of a version not ours"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; printf '%s\n' '{"k1":"keks-value-cccccccc"}' > stub/deploy-echo; expect "APPLY: a raw secret in output is withheld and rolled back" "restored to aaaaaaaa-0000-4000-8000-0000000000a1" run SECRETS_FILE=sec.json APPLY=1
nolog keks-value-cccccccc && ok "a raw secret is in no log" || bad "a raw secret is in no log"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; printf '%s\n' '{\"k1\":\"keks-value-cccccccc\"}' > stub/deploy-echo; expect "APPLY: an escaped secret in output is withheld and rolled back" "restored to aaaaaaaa-0000-4000-8000-0000000000a1" run SECRETS_FILE=sec.json APPLY=1
nolog keks-value-cccccccc && ok "an escaped secret is in no log" || bad "an escaped secret is in no log"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; echo '{"versions":[{"version_id":"aaaaaaaa-0000-4000-8000-0000000000a1","percentage":50}]}' > stub/status-json
expect "a single version under 100% refuses" "settle it by hand first" run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch smoke-root-bad; expect "APPLY: GET / failing alone rolls back" "restored to aaaaaaaa-0000-4000-8000-0000000000a1 (verified)" run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch smoke-me-bad; expect "APPLY: GET /v1/me failing alone rolls back" "restored to aaaaaaaa-0000-4000-8000-0000000000a1 (verified)" run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch smoke-nocsp; expect "APPLY: GET / without CSP rolls back" "restored to aaaaaaaa-0000-4000-8000-0000000000a1 (verified)" run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; echo '{"versions":[{"version_id":"aaaaaaaa-0000-4000-8000-0000000000a1","percentage":100},{"version_id":"aaaaaaaa-0000-4000-8000-0000000000a2","percentage":0}]}' > stub/status-json
expect "a two-version status refuses" "settle it by hand first" run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch stub/split; expect "a split deployment refuses" "settle it by hand first" run APPLY=1
# (no Worker live, so FIRST_DEPLOY=1 is passed: the unknown answer must still refuse)
reset; echo "Unknown API failure: proxy route not found" > stub/status-err
expect "an unknown status error refuses" "can't read DEV's current deployment" run APPLY=1
grep -qE "^deploy --env= --message" stub/calls && bad "an unknown status error deploys nothing" || ok "an unknown status error deploys nothing"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; echo '{"versions":[{"percentage":100}]}' > stub/status-json
expect "a status without a version id refuses" "settle it by hand first" run APPLY=1
grep -qE "^deploy --env= --message" stub/calls && bad "a status without a version id deploys nothing" || ok "a status without a version id deploys nothing"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; echo '{"versions":[{"version_id":"undefined","percentage":100}]}' > stub/status-json
expect "a status with a non-uuid version id refuses" "settle it by hand first" run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; node -e 'const o=require("./sec.json");o.RUNPOD_API_KEY="S3cRet7";console.log(JSON.stringify(o))' > s2 && mv s2 sec.json && chmod 600 sec.json; echo "leaked S3cRet7" > stub/deploy-echo
expect "a 7-character secret refuses before any deploy" "SECRETS_FILE refused" run SECRETS_FILE=sec.json APPLY=1
nolog S3cRet7 && ok "a 7-character secret is in no log" || bad "a 7-character secret is in no log"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch stub/foreign; expect "a live version that isn't ours stops with no rollback" "nothing rolled back" run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch smoke-bad stub/rollback-noop; expect "an unverified rollback says so" "is NOT verified" run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; echo '{}' > stub/after-status; expect "a deploy whose status reads back empty stops with no rollback" "nothing rolled back" run APPLY=1
grep -q "^rollback" stub/calls || grep -q "^DEPLOYED" <<< "$out" && bad "an empty read-back neither succeeds nor rolls back" || ok "an empty read-back neither succeeds nor rolls back"
reset; ( cd "$W/co" && git checkout -q -B withbuild "$GOOD" && node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.build = { command: "echo BUILD-RAN" }; fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");' && git -c user.name=t -c user.email=t@t commit -qam "test: a build command" && git push -q origin HEAD:main ) || exit 1
BUILDSHA=$(git -C "$W/co" rev-parse HEAD); mkcopy "$BUILDSHA"; expect "a wrangler.json build command refuses" "isn't a DEV config" run SECRETS_FILE=sec.json
grep -q "^deploy" stub/calls && bad "a build command refuses before any wrangler deploy" || ok "a build command refuses before any wrangler deploy"
git -C "$W/co" push -q -f origin "$GOOD":main
reset; ( cd "$W/co" && git checkout -q -B prodroute "$GOOD" && node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.routes.push({ pattern: "gpu.sagebrush.space", custom_domain: true }); fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");' && git -c user.name=t -c user.email=t@t commit -qam "test: prodroute" && git push -q origin HEAD:main ) || exit 1
mkcopy "$(git -C "$W/co" rev-parse HEAD)"; expect "a PROD route beside DEV refuses" "isn't a DEV config" run SECRETS_FILE=sec.json APPLY=1
grep -q "^deploy" stub/calls && bad "a PROD route refuses before any wrangler deploy" || ok "a PROD route refuses before any wrangler deploy"
git -C "$W/co" push -q -f origin "$GOOD":main
reset; ( cd "$W/co" && git checkout -q -B routekey "$GOOD" && node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.route = "gpu.sagebrush.space/*"; fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");' && git -c user.name=t -c user.email=t@t commit -qam "test: routekey" && git push -q origin HEAD:main ) || exit 1
mkcopy "$(git -C "$W/co" rev-parse HEAD)"; expect "a route key refuses" "isn't a DEV config" run SECRETS_FILE=sec.json
git -C "$W/co" push -q -f origin "$GOOD":main
reset; ( cd "$W/co" && git checkout -q -B workersdev "$GOOD" && node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.workers_dev = true; fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");' && git -c user.name=t -c user.email=t@t commit -qam "test: workersdev" && git push -q origin HEAD:main ) || exit 1
mkcopy "$(git -C "$W/co" rev-parse HEAD)"; expect "a workers.dev URL refuses" "isn't a DEV config" run SECRETS_FILE=sec.json
git -C "$W/co" push -q -f origin "$GOOD":main
reset; node -e 'const o=require("./sec.json");o["sk_live_PASTEDVALUEXYZ1234567"]="x".repeat(20);console.log(JSON.stringify(o))' > s2 && mv s2 sec.json && chmod 600 sec.json
expect "a value pasted as a name refuses" "an unknown secret name (entry 7" run SECRETS_FILE=sec.json
nolog PASTEDVALUE && ok "a value pasted as a name leaks nothing" || bad "a value pasted as a name leaks nothing"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; mkdir -p "$W/pc" && cp "$T/proxy-curl" "$W/pc/curl"
expect "APPLY: a proxy's 200 before the site's 503 rolls back" "restored to aaaaaaaa-0000-4000-8000-0000000000a1 (verified)" run REAL_CURL="$(command -v curl)" PATH="$W/pc:$PATH" APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; mkdir -p "$W/pc" && cp "$T/proxy-curl" "$W/pc/curl"
expect "APPLY: a CSP only in the proxy's headers rolls back" "restored to aaaaaaaa-0000-4000-8000-0000000000a1 (verified)" run REAL_CURL="$(command -v curl)" PROXY_MODE=csp-on-proxy PATH="$W/pc:$PATH" APPLY=1
reset; expect "no Worker without FIRST_DEPLOY refuses" "for the first deploy, FIRST_DEPLOY=1" run FIRST_DEPLOY= SECRETS_FILE=sec.json APPLY=1
grep -qE "^deploy --env= --message" stub/calls && bad "no Worker without FIRST_DEPLOY deploys nothing" || ok "no Worker without FIRST_DEPLOY deploys nothing"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; expect "FIRST_DEPLOY with a live Worker refuses" "FIRST_DEPLOY=1 is only for the first deploy" run FIRST_DEPLOY=1 APPLY=1
reset; echo "Unknown API failure while reading status [code: 10007]" > stub/status-err; expect "a 10007 inside another message refuses" "can't read DEV's current deployment" run SECRETS_FILE=sec.json APPLY=1
grep -qE "^deploy --env= --message" stub/calls && bad "a 10007 inside another message deploys nothing" || ok "a 10007 inside another message deploys nothing"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch stub/concurrent stub/no-created; expect "APPLY: a concurrent deploy of the same SHA is not ours: no rollback" "nothing rolled back" run APPLY=1
grep -q "^rollback" stub/calls && bad "a concurrent same-SHA version is never rolled back" || ok "a concurrent same-SHA version is never rolled back"
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch stub/created-other; expect "APPLY: a live version other than the one wrangler created is not ours" "nothing rolled back" run APPLY=1
grep -qE "^deploy --env= --message control $GOOD run [0-9a-f]{32} " stub/calls && ok "the deploy message carries a fresh run id" || bad "the deploy message carries a fresh run id"
reset; ( cd "$W/co" && git checkout -q -B noworkos "$GOOD" && node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.vars.WORKOS_CLIENT_ID = ""; c.vars.WORKOS_ISSUER = "https://api.workos.com/user_management/"; c.vars.WORKOS_JWKS_URL = "https://api.workos.com/sso/jwks/"; fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");' && git -c user.name=t -c user.email=t@t commit -qam "test: noworkos" && git push -q origin HEAD:main ) || exit 1
mkcopy "$(git -C "$W/co" rev-parse HEAD)"; expect "an empty WorkOS client id refuses" "isn't a DEV config" run SECRETS_FILE=sec.json
git -C "$W/co" push -q -f origin "$GOOD":main
reset; ( cd "$W/co" && git checkout -q -B otherissuer "$GOOD" && node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.vars.WORKOS_ISSUER = "https://api.workos.com/user_management/client_01HQ3KZ9X8V7W6T5S4R3Q2P1NX"; fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");' && git -c user.name=t -c user.email=t@t commit -qam "test: otherissuer" && git push -q origin HEAD:main ) || exit 1
mkcopy "$(git -C "$W/co" rev-parse HEAD)"; expect "an issuer for another WorkOS client refuses" "isn't a DEV config" run SECRETS_FILE=sec.json
git -C "$W/co" push -q -f origin "$GOOD":main
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch smoke-trailer-only; expect "APPLY: a CSP only in a trailer rolls back" "restored to aaaaaaaa-0000-4000-8000-0000000000a1 (verified)" run APPLY=1
reset; LIVE aaaaaaaa-0000-4000-8000-0000000000a1; touch smoke-trailer-extra; expect "APPLY: a CSP header with an unrelated trailer deploys" 0 run APPLY=1
reset; ( cd "$W/co" && git checkout -q -B previewon "$GOOD" && node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  c.preview_urls = true; fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");' && git -c user.name=t -c user.email=t@t commit -qam "test: previewon" && git push -q origin HEAD:main ) || exit 1
mkcopy "$(git -C "$W/co" rev-parse HEAD)"; expect "preview URLs on refuses" "isn't a DEV config" run SECRETS_FILE=sec.json APPLY=1
grep -q "^deploy" stub/calls && bad "preview URLs on refuse before any wrangler deploy" || ok "preview URLs on refuse before any wrangler deploy"
git -C "$W/co" push -q -f origin "$GOOD":main
reset; ( cd "$W/co" && git checkout -q -B previewunset "$GOOD" && node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  delete c.preview_urls; fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");' && git -c user.name=t -c user.email=t@t commit -qam "test: previewunset" && git push -q origin HEAD:main ) || exit 1
mkcopy "$(git -C "$W/co" rev-parse HEAD)"; expect "preview URLs unset refuses" "isn't a DEV config" run SECRETS_FILE=sec.json
git -C "$W/co" push -q -f origin "$GOOD":main
reset; ( cd "$W/co" && git checkout -q -B workersdevunset "$GOOD" && node -e '
  const fs = require("fs"), p = "packages/control/wrangler.json", c = JSON.parse(fs.readFileSync(p, "utf8"));
  delete c.workers_dev; fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");' && git -c user.name=t -c user.email=t@t commit -qam "test: workersdevunset" && git push -q origin HEAD:main ) || exit 1
mkcopy "$(git -C "$W/co" rev-parse HEAD)"; expect "workers.dev unset refuses" "isn't a DEV config" run SECRETS_FILE=sec.json
git -C "$W/co" push -q -f origin "$GOOD":main
reset; touch stub/empty-deployments; expect "the real no-deployments answer is a first deploy" 0 run SECRETS_FILE=sec.json APPLY=1
reset; touch stub/stdout-junk; expect "a no-Worker answer with something on stdout refuses" "can't read DEV's current deployment" run SECRETS_FILE=sec.json APPLY=1
grep -qE "^deploy --env= --message" stub/calls && bad "a no-Worker answer with stdout deploys nothing" || ok "a no-Worker answer with stdout deploys nothing"
# (the commit to deploy from the environment, as the workflow passes it: DEPLOY_SHA, a full commit id on main)
mkcopy_env() { sed -e "s|^REPO=.*|REPO=$W/repo.git|" -e 's|"\$ORIGIN/|"$SMOKE/|g' -e 's|^  sleep 10$|  sleep 0|' \
  -e "s|--reporter=silent|--reporter=silent --store-dir $W/store|" "$UNDER" > "$W/deploy.sh"; }
reset; mkcopy_env; expect "DEPLOY_SHA unset refuses" "DEPLOY_SHA must be a full commit id" run SECRETS_FILE=sec.json
reset; mkcopy_env; expect "a short DEPLOY_SHA refuses" "DEPLOY_SHA must be a full commit id" run DEPLOY_SHA="${GOOD:0:12}" SECRETS_FILE=sec.json
reset; mkcopy_env; expect "DEPLOY_SHA of main's commit, list mode" 0 run DEPLOY_SHA="$GOOD" SECRETS_FILE=sec.json LOG_DIR="$W/ci-logs"
ls "$W/ci-logs"/deploy-dev-*.log >/dev/null 2>&1 && ok "LOG_DIR holds the log" || bad "LOG_DIR holds the log"
echo "passed $pass, failed $fail"
[ $fail = 0 ]
