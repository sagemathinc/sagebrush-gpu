#!/bin/bash
# sagebrush-gpu control: deploy the Worker to DEV (sbgpu-control). Run by .github/workflows/dev-deploy.yml, in its
# protected "dev" environment (William's approval per run); the reviewed manual script (gpu-deploy r4) with the commit
# to deploy taken from DEPLOY_SHA (the workflow's own commit, which must be on main) and an optional LOG_DIR.
# Default is list mode: read-only checks, then a dry-run bundle. APPLY=1 deploys.
#   DEPLOY_SHA=<40 hex> DB_ID=<uuid> WR_DIR=<dir> bash deploy-control.sh                         # list (read-only)
#   DEPLOY_SHA=<40 hex> DB_ID=<uuid> WR_DIR=<dir> APPLY=1 bash deploy-control.sh                 # deploy
#   ... FIRST_DEPLOY=1 SECRETS_FILE=<json> ...
#     (the first deploy, or a rotation: a JSON object of Worker secrets, mode 600; values are never printed)
# It never applies a migration (gpu-d1-dev.sh does) and never touches PROD. Every step fails closed.
set -euo pipefail
umask 077

# The commit of sagemathinc/sagebrush-gpu to deploy: the workflow's own (github.sha), checked to be on main below.
SHA=${DEPLOY_SHA:-}
REPO=https://github.com/sagemathinc/sagebrush-gpu.git
WORKER=sbgpu-control
DB_NAME=sbgpu-control
ORIGIN=https://gpu-dev.sagebrush.space
WRANGLER_VERSION=4.116.0
PNPM_VERSION=11.9.0
# The sha256 of wrangler-package.json and wrangler-package-lock.json (wrangler and pnpm; checked in WR_DIR as installed).
PKG_SUM=6ddbca37cb95722947673d7f9e154cbf26c3ebd4ec5c7d8f8210dd10fc6fb14e
LOCK_SUM=fcdabbb8aed2155ba4ba89379a2a8236d86bba9d1afec18d1421bd36024ea3f9
# Worker secrets: SECRETS_FILE may set only these, and after the deploy the Worker must have all of them.
SECRETS=(AGENT_SIGNING_JWK CREDENTIAL_FINGERPRINT_KEY CREDENTIAL_KEKS RUNPOD_API_KEY STRIPE_API_KEY STRIPE_WEBHOOK_SECRETS)

die() { echo "REFUSED: $*" >&2; exit 1; }
# (a deployment status answer: exactly one version, at 100%, with a uuid version_id; prints the id, else exits 1)
ONE_VERSION='const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const v = Array.isArray(d?.versions) && d.versions.length === 1 ? d.versions[0] : null; if (!v || v.percentage !== 100 || typeof v.version_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v.version_id)) process.exit(1); console.log(v.version_id);'

# (every read of SECRETS_FILE goes through this: a parse error prints a fixed line, never anything from the file)
READ_SECRETS='const readSecrets = (p) => { try { const o = JSON.parse(require("fs").readFileSync(p, "utf8")); if (o !== null && typeof o === "object" && !Array.isArray(o)) return o; } catch {} console.error("SECRETS_FILE is not a valid JSON object"); process.exit(1); };'
# (wrangler always with the config step 3 checked, never another file at that SHA)
wr() { "$WR" "$@" --config wrangler.json; }
step() { echo "== $*"; }
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] && [ "$SHA" != 0000000000000000000000000000000000000000 ] || die "SHA is not pinned: DEPLOY_SHA must be a full commit id"

HERE=$(cd "$(dirname "$0")" && pwd)
LOGS=${LOG_DIR:-$HERE/logs}
mkdir -p "$LOGS"
LOG="$LOGS/deploy-dev-$(date -u +%Y%m%dT%H%M%SZ)-$$.log"
exec > >(tee "$LOG") 2>&1
trap 'chmod a-w "$LOG" 2>/dev/null || true' EXIT
export WRANGLER_SEND_METRICS=false NO_COLOR=1 CI=1

step "1. inputs"
[[ "${DB_ID:-}" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die "DB_ID must be a lowercase uuid"
[ "$DB_ID" != 00000000-0000-0000-0000-000000000000 ] || die "DB_ID is the template's zeros"
[ -n "${WR_DIR:-}" ] && [ -d "$WR_DIR" ] || die "WR_DIR must be the directory wrangler was installed in (README)"
WR_DIR=$(cd "$WR_DIR" && pwd)
[ "$(sha256sum < "$WR_DIR/package.json" | cut -d' ' -f1)" = "$PKG_SUM" ] || die "WR_DIR/package.json isn't the pinned one"
[ "$(sha256sum < "$WR_DIR/package-lock.json" | cut -d' ' -f1)" = "$LOCK_SUM" ] || die "WR_DIR/package-lock.json isn't the pinned one"
WR="$WR_DIR/node_modules/.bin/wrangler"
[ -x "$WR" ] || die "wrangler isn't installed in WR_DIR (npm ci --ignore-scripts)"
[ "$("$WR" --version | tr -d '[:space:]')" = "$WRANGLER_VERSION" ] || die "wrangler isn't $WRANGLER_VERSION"
PNPM="$WR_DIR/node_modules/.bin/pnpm"
[ -x "$PNPM" ] && [ "$("$PNPM" --version | tr -d '[:space:]')" = "$PNPM_VERSION" ] || die "pnpm isn't $PNPM_VERSION from WR_DIR"
if [ -n "${SECRETS_FILE:-}" ]; then
  [ -f "$SECRETS_FILE" ] || die "SECRETS_FILE isn't a file"
  SECRETS_FILE=$(realpath -- "$SECRETS_FILE")
  [ "$(stat -c %a "$SECRETS_FILE")" = 600 ] || die "SECRETS_FILE must be mode 600"
  # (names only: every key one of SECRETS, every value a string of 16 or more characters (each real secret is
  # longer; the floor keeps the log check below meaningful); Stripe's key a restricted TEST key. Messages name keys, never values.)
  node -e "$READ_SECRETS"'
    const o = readSecrets(process.argv[1]), ok = new Set(process.argv.slice(2));
    const fail = (m) => { console.error(m); process.exit(1); };
    for (const [k, v] of Object.entries(o)) {
      // (by position and length only: a value pasted where a name belongs must not reach the log; SEC N1 on r2)
      if (!ok.has(k)) fail(`an unknown secret name (entry ${Object.keys(o).indexOf(k) + 1}, ${k.length} characters)`);
      if (typeof v !== "string" || v.length < 16) fail(k + ": not a string of 16 or more characters");
    }
    if ("STRIPE_API_KEY" in o && !o.STRIPE_API_KEY.startsWith("rk_test_")) fail("STRIPE_API_KEY: not a restricted TEST key");
    console.log("secrets file: " + Object.keys(o).sort().join(" "));
  ' "$SECRETS_FILE" "${SECRETS[@]}" || die "SECRETS_FILE refused"
fi

step "2. the source at $SHA"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/gpu-deploy.XXXXXX")
trap 'rm -rf "$WORK"; chmod a-w "$LOG" 2>/dev/null || true' EXIT
git clone -q --no-checkout "$REPO" "$WORK/src"
cd "$WORK/src"
git -c advice.detachedHead=false checkout -q "$SHA"
[ "$(git rev-parse HEAD)" = "$SHA" ] || die "checkout isn't $SHA"
git merge-base --is-ancestor "$SHA" origin/main || die "$SHA isn't on main"
C=packages/control
MIG=$(cd "$C/migrations" && ls -1 -- *.sql | LC_ALL=C sort)
echo "migrations at $SHA: $(echo "$MIG" | wc -l), last $(echo "$MIG" | tail -1)"

step "3. the DEV config at $SHA"
MACHINE_DOMAIN=$(node -e '
  const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")), [, , worker, db, id, origin] = process.argv;
  const fail = (m) => { console.error(m); process.exit(1); };
  if (c.name !== worker) fail(`name is ${c.name}`);
  // (no custom build: wrangler deploy runs build.command with the Cloudflare token in its environment; SEC C1 on r2)
  if (c.build !== undefined || (c.env && Object.values(c.env).some((e) => e && e.build !== undefined))) fail("wrangler.json has a build command");
  const d = c.d1_databases ?? [];
  if (d.length !== 1 || d[0].binding !== "DB" || d[0].database_name !== db || d[0].database_id !== id) fail("the DB binding is not this database");
  const v = c.vars ?? {};
  if (v.APP_ORIGIN !== origin) fail("APP_ORIGIN is not " + origin);
  const host = new URL(origin).host;
  // (exactly the one DEV route, and nothing else the deploy would publish: TESTS H5 on r2)
  const r = c.routes;
  if (!Array.isArray(r) || r.length !== 1 || JSON.stringify(r[0]) !== JSON.stringify({ pattern: host, custom_domain: true })) fail(`routes must be exactly the custom domain ${host}`);
  // (workers.dev and preview URLs off, explicitly: unset does not prove them off for an existing Worker, and preview
  // URLs give every version a public URL; Codex H6 on r3)
  if (c.route !== undefined || c.workers_dev !== false || c.preview_urls !== false) fail("no other route: workers_dev and preview_urls must be false");
  if (typeof v.MACHINE_DOMAIN !== "string" || /(^|\.)example\.com$/.test(v.MACHINE_DOMAIN)) fail("MACHINE_DOMAIN is a placeholder");
  // (the shape of a WorkOS client id, not the zeroed placeholder, and the issuer and JWKS URLs of that same client: Codex H4 on r2)
  const wid = v.WORKOS_CLIENT_ID;
  if (typeof wid !== "string" || !/^client_[0-9A-Z]{26}$/.test(wid) || /^client_0+$/.test(wid)) fail("WORKOS_CLIENT_ID is not a WorkOS client id");
  if (v.WORKOS_ISSUER !== `https://api.workos.com/user_management/${wid}` || v.WORKOS_JWKS_URL !== `https://api.workos.com/sso/jwks/${wid}`) fail("the WorkOS issuer and JWKS URLs are not of that client");
  if (v.SBGPU_CONTAINER_LAUNCH !== undefined && v.SBGPU_CONTAINER_LAUNCH !== "off") fail("DEV container launch is not off");
  process.stdout.write(v.MACHINE_DOMAIN);
' "$C/wrangler.json" "$WORKER" "$DB_NAME" "$DB_ID" "$ORIGIN") || die "wrangler.json at $SHA isn't a DEV config for $DB_ID"
echo "config ok; MACHINE_DOMAIN $MACHINE_DOMAIN"

cd "$C"
step "4. the database's identity"
wr d1 list --json > "$WORK/d1.json" || die "d1 list failed"
node -e '
  const l = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")), [, , id, name] = process.argv;
  if (!Array.isArray(l)) process.exit(1);
  const m = l.filter((d) => (d.uuid ?? d.id) === id);
  if (m.length !== 1 || (m[0].name ?? m[0].database_name) !== name) process.exit(1);
  if (l.filter((d) => (d.name ?? d.database_name) === name).length !== 1) process.exit(1);
' "$WORK/d1.json" "$DB_ID" "$DB_NAME" || die "d1 list doesn't map $DB_ID to exactly $DB_NAME"
echo "$DB_ID is $DB_NAME"

step "5. DEV's migrations equal the list at $SHA (code never runs ahead of its schema)"
wr d1 execute "$DB_NAME" --remote --env="" --json --command "SELECT name FROM d1_migrations ORDER BY id" > "$WORK/applied.json" \
  || die "can't read d1_migrations (a fresh database: apply the migrations first, gpu-d1-dev.sh)"
APPLIED=$(node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (!Array.isArray(r) || r.length !== 1 || r[0].success !== true || !Array.isArray(r[0].results)) process.exit(1);
  console.log(r[0].results.map((x) => x.name).join("\n"));
' "$WORK/applied.json") || die "d1_migrations answer has an unexpected shape"
[ "$APPLIED" = "$MIG" ] || { diff <(echo "$APPLIED") <(echo "$MIG") || true; die "DEV's applied migrations aren't exactly the list at $SHA"; }
echo "applied = the $(echo "$MIG" | wc -l) files at $SHA"

step "6. the Worker as it is now"
PRIOR=none
if wr deployments status --env="" --json > "$WORK/prior.json" 2> "$WORK/prior.err"; then
  PRIOR=$(node -e "$ONE_VERSION" "$WORK/prior.json") || die "DEV isn't on exactly one version (a uuid) at 100%; settle it by hand first"
  wr secret list --env="" --format json > "$WORK/have.json" || die "secret list failed"
  node -e 'const l = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!Array.isArray(l)) process.exit(1); console.log(l.map((s) => s.name).sort().join("\n"))' "$WORK/have.json" > "$WORK/have.txt" || die "secret list has an unexpected shape"
  [ "${FIRST_DEPLOY:-}" != 1 ] || die "a Worker exists: FIRST_DEPLOY=1 is only for the first deploy"
# (no Worker yet only when the operator says so, FIRST_DEPLOY=1, and wrangler's answer has one of the two known lines
# exactly, as whole lines (a "✘ [ERROR] " prefix allowed); any other failure stops: Codex H3 on r2)
# (wrangler prints a lone newline on stdout and colours its stderr: whitespace-only stdout is no answer, and the
# colour codes are dropped before the whole-line match; TESTS H9 on r3, from the pinned CLI's real output)
elif [ "${FIRST_DEPLOY:-}" = 1 ] && [ -z "$(tr -d '[:space:]' < "$WORK/prior.json")" ] && node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((l) => l.trim().replace(/^✘ \[ERROR\] /, ""));
  const known = ["This Worker does not exist on your account. [code: 10007]", "The Worker sbgpu-control has no deployments."];
  process.exit(lines.some((l) => known.includes(l)) ? 0 : 1);
' "$WORK/prior.err"; then
  : > "$WORK/have.txt"
  echo "no Worker yet: this is the first deploy"
else
  cat "$WORK/prior.err"; die "can't read DEV's current deployment (for the first deploy, FIRST_DEPLOY=1)"
fi
echo "prior version: $PRIOR"
# (after the deploy the Worker has the union of what it has and what SECRETS_FILE adds: all of SECRETS, or refuse now)
{ cat "$WORK/have.txt"; [ -z "${SECRETS_FILE:-}" ] || node -e "$READ_SECRETS"'console.log(Object.keys(readSecrets(process.argv[1])).join("\n"))' "$SECRETS_FILE"; } | sort -u > "$WORK/will.txt"
for s in "${SECRETS[@]}"; do grep -qx "$s" "$WORK/will.txt" || die "the Worker would lack the secret $s (put it in SECRETS_FILE)"; done
echo "secrets: all ${#SECRETS[@]} present after the deploy"

step "7. build (with no credential: an empty environment and HOME) and dry-run bundle"
# (the build runs the lockfile's packages: it gets no Cloudflare token, no CF_/WRANGLER_ variable and no wrangler
# sign-in file, since env -i drops every variable and HOME is a fresh empty directory)
mkdir -m 700 "$WORK/home"
nocred() { env -i PATH="$PATH" HOME="$WORK/home" XDG_CONFIG_HOME="$WORK/home/.config" TMPDIR="$WORK" LANG=C.UTF-8 "$@"; }
(cd ../.. && nocred "$PNPM" install --frozen-lockfile --ignore-scripts --reporter=silent)
(cd ../ui && nocred MACHINE_DOMAIN="$MACHINE_DOMAIN" node build.mjs)
wr deploy --env="" --dry-run --outdir "$WORK/bundle"
if [ "${APPLY:-}" != 1 ]; then echo "list mode: every check passed; nothing deployed (APPLY=1 deploys)"; exit 0; fi

step "8. deploy $SHA to DEV"
# (this run's own message: the SHA and a fresh random run id, so a deploy of the same SHA by anyone else is never
# taken for ours; and the version wrangler reports creating, when it does: Codex H2 on r2)
RUN_ID=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
[[ "$RUN_ID" =~ ^[0-9a-f]{32}$ ]] || die "no run id"
MSG="control $SHA run $RUN_ID"
set +e
if [ -n "${SECRETS_FILE:-}" ]; then
  wr deploy --env="" --message "$MSG" --secrets-file "$SECRETS_FILE" > "$WORK/deploy.log" 2>&1
else
  wr deploy --env="" --message "$MSG" > "$WORK/deploy.log" 2>&1
fi
RC=$?
set -e
# (no secret value may appear in what is logged: raw, or JSON-escaped as a value with quotes or backslashes would be)
if [ -n "${SECRETS_FILE:-}" ]; then
  node -e "$READ_SECRETS"'
    const o = readSecrets(process.argv[1]), t = require("fs").readFileSync(process.argv[2], "utf8");
    for (const v of Object.values(o)) if (t.includes(v) || t.includes(JSON.stringify(v).slice(1, -1))) process.exit(1);
  ' "$SECRETS_FILE" "$WORK/deploy.log" || { echo "a secret value appeared in the deploy output: not logged"; RC=99; }
fi
CREATED=$(grep -oE '^Current Version ID: [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' "$WORK/deploy.log" | tail -1 | sed 's/^Current Version ID: //') || CREATED=
[ "$RC" = 99 ] || tail -25 "$WORK/deploy.log"
echo "wrangler deploy exited $RC"

step "9. read back and smoke (whatever deploy exited)"
OURS=none V=
if wr deployments status --env="" --json > "$WORK/after.json"; then
  V=$(node -e "$ONE_VERSION" "$WORK/after.json") || V=
  if [ -n "$V" ] && wr versions view "$V" --env="" --json > "$WORK/version.json" \
    && [ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).annotations?.["workers/message"] ?? "")' "$WORK/version.json")" = "$MSG" ] \
    && { [ -z "$CREATED" ] || [ "$CREATED" = "$V" ]; }; then
    OURS=$V
  fi
fi
echo "live version: ${V:-unknown}; ours: $OURS"
ok=1
[ "$RC" = 0 ] && [ "$OURS" != none ] || ok=0
if [ $ok = 1 ]; then
  sleep 10
  # (the final response's code from curl itself, and its headers from the last block curl wrote: through a proxy the
  # first block is the proxy's "200 Connection established", not the site's answer; TESTS H7 on r2)
  CODE=$(curl -sS -D "$WORK/root.headers" -o "$WORK/index.html" -w '%{http_code}' --max-time 20 "$ORIGIN/") || CODE=
  [ "$CODE" = 200 ] || { echo "GET / is not 200 (${CODE:-no answer})"; ok=0; }
  # (the last block that starts with a status line is the final response's header section; a block after it is
  # trailers, which never count as a response header: TESTS H8 on r3. Read whole into a variable first: no
  # early-exiting reader in a pipeline, which pipefail would turn into a failure)
  LAST=$(tr -d '\r' < "$WORK/root.headers" 2>/dev/null | awk 'BEGIN { RS = "" } /^HTTP\// { last = $0 } END { print last }') || LAST=
  grep -qi "^content-security-policy:" <<< "$LAST" || { echo "GET / has no CSP header"; ok=0; }
  ME=$(curl -sS --max-time 20 -w '\n%{http_code}' "$ORIGIN/v1/me") || ME=
  [ "$(echo "$ME" | tail -1)" = 401 ] && echo "$ME" | head -1 | grep -q '"unauthenticated"' || { echo "GET /v1/me is not 401 unauthenticated"; ok=0; }
fi
if [ $ok = 1 ]; then echo "DEPLOYED $SHA to DEV as $OURS; checks passed"; exit 0; fi

step "10. recover"
if [ "$OURS" != none ] && [ "$PRIOR" != none ]; then
  wr rollback "$PRIOR" --env="" --message "rollback: control $SHA failed its checks" -y
  wr deployments status --env="" --json > "$WORK/restored.json"
  [ "$(node -e "$ONE_VERSION" "$WORK/restored.json")" = "$PRIOR" ] \
    && die "the deploy failed its checks; DEV is restored to $PRIOR (verified)" \
    || die "the deploy failed its checks and the rollback to $PRIOR is NOT verified: look at DEV by hand"
fi
[ "$OURS" = none ] && die "the live version isn't this deploy's (or unknown): nothing rolled back; look at DEV by hand"
die "the first deploy failed its checks: there is no prior version to restore; DEV stays on $OURS until fixed"
