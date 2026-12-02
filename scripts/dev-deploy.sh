#!/usr/bin/env bash
# DEV deploy of sagebrush-gpu control at https://gpu-dev.sagebrush.space, from this checkout.
#
#   scripts/dev-deploy.sh --dry-run     # prints every step, does nothing (no network, no files)
#   scripts/dev-deploy.sh               # does it; safe to run again (each step skips what's already done)
#
# The one manual input is a Cloudflare API token (see docs/DEV-DEPLOY-RUNBOOK.md for its permissions). It is
# read without echo into this process's environment only: never an argument, a file in the repo, or a log.
#
# Steps, each failing closed:
#   0. preflight: tools, a clean checkout that contains the pinned migrations commit, the secret files present
#   1. Cloudflare: verify the token, pick the account
#   2. D1: create sbgpu-control if it's missing
#   3. migrations: the SEC-carried gpu-d1 r8 scripts (verified copy), list mode, then APPLY=1
#   4. build the UI assets
#   5. deploy the Worker with a generated config (the real database id, the DEV vars, the custom domain route)
#   6. Worker secrets: read from /run/secrets/cocalc or generated here; only the ones not set yet (never rotated)
#   7. smoke checks, PASS/FAIL each
#
# The Cloudflare token is in the environment only of the steps that need it (wrangler, the pinned cf, curl through
# a 0600 header file): the UI install and build (third-party npm code) run with it unset.
# Secrets: values are read from /run/secrets/cocalc or generated in memory, written only to one mode-0600 JSON
# file in a mode-0700 temp directory for `wrangler secret bulk`, and that directory is removed on exit. Nothing
# secret is printed; the script prints names only.
set -uo pipefail

DRY=0
case "${1:-}" in
  --dry-run) DRY=1 ;;
  "") ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac

DOMAIN=gpu-dev.sagebrush.space
ORIGIN="https://$DOMAIN"
DBNAME=sbgpu-control
INSTALLATION=gpudev                       # SBGPU_INSTALLATION: 4 to 8 of [a-z0-9]; names this deployment's pods
MACHINE_DOMAIN=machines-dev.sagebrush.space   # machine relay host (not routed yet: no machine runs in this deploy)
WRANGLER_VERSION=4.170.0
GPU_D1=/scratch/sagebrush-coord-share/gpu-d1/r8
GPU_D1_SUMS_SHA=0a2834b039d16154d39799edb6b6b0d3a18555eb34a23d73e42186efbd1a61d2   # SEC-carried (DEV only)
GPU_D1_PIN=fb8c5676b371fb302ddf3b5a5af9f94c3c84cb32
SECRETS=/run/secrets/cocalc
LOGS="$HOME/sagebrush-gpu-deploy-logs"

die() { echo "FAILED: $*" >&2; exit 1; }
step() { echo; echo "== $*"; }
# (in a dry run, every action is printed instead of done)
act() { if [ "$DRY" = 1 ]; then echo "  would run: $*"; else "$@"; fi; }

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || die "run this from inside the sagebrush-gpu checkout"
cd "$ROOT" || die "cd $ROOT"
CONTROL="$ROOT/packages/control"
GEN="$CONTROL/wrangler.dev-deploy.json"   # the generated config: beside the template so its relative paths resolve
TMP=""
cleanup() { [ -n "$TMP" ] && rm -rf "$TMP"; rm -f "$GEN"; }
trap cleanup EXIT
if [ "$DRY" = 0 ]; then
  TMP=$(mktemp -d) || die "mktemp"
  chmod 700 "$TMP"
fi
wrangler() { (cd "$CONTROL" && npx --yes "wrangler@$WRANGLER_VERSION" "$@"); }

# ---------------------------------------------------------------- 0. preflight
step "0. preflight"
for t in git node npx pnpm curl python3 sha256sum; do command -v "$t" >/dev/null || die "missing tool: $t"; done
if [ -n "$(git status --porcelain)" ]; then
  [ "$DRY" = 1 ] && echo "  note: the checkout has uncommitted changes (a real run refuses them)" || die "the checkout has uncommitted changes; deploy a clean commit"
fi
HEAD_SHA=$(git rev-parse HEAD)
git merge-base --is-ancestor "$GPU_D1_PIN" HEAD || die "HEAD $HEAD_SHA doesn't contain the pinned migrations commit ${GPU_D1_PIN:0:9}"
echo "  deploying commit $HEAD_SHA (contains the migrations pin ${GPU_D1_PIN:0:9})"
for f in workos runpod; do [ -r "$SECRETS/$f" ] || die "missing secret file $SECRETS/$f"; done
echo "  secret files present: $SECRETS/workos, $SECRETS/runpod (values not read yet)"

# ---------------------------------------------------------------- 1. Cloudflare token and account
step "1. Cloudflare token and account"
if [ "$DRY" = 1 ]; then
  echo "  would read CLOUDFLARE_API_TOKEN without echo (unless already set in env), verify it, and pick the account"
else
  if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
    read -rsp "  paste the Cloudflare API token (input hidden): " CLOUDFLARE_API_TOKEN; echo
  fi
  [ -n "$CLOUDFLARE_API_TOKEN" ] || die "no token"
  export CLOUDFLARE_API_TOKEN
  # (the header goes to curl from a 0600 file, never on the command line)
  AUTH="$TMP/auth"; umask 077; printf 'Authorization: Bearer %s\n' "$CLOUDFLARE_API_TOKEN" > "$AUTH"
  cfapi() { curl -fsS -H @"$AUTH" "https://api.cloudflare.com/client/v4$1"; }
  cfapi /user/tokens/verify | python3 -c 'import json,sys; r=json.load(sys.stdin); sys.exit(0 if r.get("success") and r["result"]["status"]=="active" else 1)' \
    || die "the token doesn't verify as active"
  echo "  token: active"
  if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
    CLOUDFLARE_ACCOUNT_ID=$(cfapi /accounts | python3 -c 'import json,sys; a=json.load(sys.stdin)["result"]; print(a[0]["id"] if len(a)==1 else "")') || die "listing accounts"
    [ -n "$CLOUDFLARE_ACCOUNT_ID" ] || die "the token sees zero or several accounts: set CLOUDFLARE_ACCOUNT_ID and run again"
  fi
  export CLOUDFLARE_ACCOUNT_ID
  rm -f "$AUTH"   # (the token stays only in this process's environment, for wrangler and cf)
  echo "  account: $CLOUDFLARE_ACCOUNT_ID"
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

# ---------------------------------------------------------------- 3. migrations (gpu-d1 r8, SEC-carried)
step "3. migrations with gpu-d1 r8 (verified copy; list, then apply)"
if [ "$DRY" = 1 ]; then
  echo "  would check $GPU_D1/SHA256SUMS is $GPU_D1_SUMS_SHA, copy the folder, sha256sum -c, install cf from its lockfile,"
  echo "  then run gpu-d1-dev.sh in list mode and with APPLY=1 (DB_ID, CF_DIR, GPU_D1_REPO=this checkout's git dir)"
else
  [ "$(sha256sum < "$GPU_D1/SHA256SUMS" | cut -c1-64)" = "$GPU_D1_SUMS_SHA" ] || die "gpu-d1 r8 SHA256SUMS isn't the carried one"
  cp -a "$GPU_D1" "$TMP/gpu-d1" && chmod -R u+w "$TMP/gpu-d1" || die "copy gpu-d1"
  (cd "$TMP/gpu-d1" && sha256sum -c --quiet SHA256SUMS) || die "gpu-d1 files don't match SHA256SUMS"
  mkdir -p "$TMP/cf" && cp "$TMP/gpu-d1/cf-package.json" "$TMP/cf/package.json" && cp "$TMP/gpu-d1/cf-package-lock.json" "$TMP/cf/package-lock.json" \
    && (cd "$TMP/cf" && npm ci --ignore-scripts --silent) || die "installing the pinned cf CLI"
  mkdir -p "$LOGS"
  GITDIR=$(git rev-parse --path-format=absolute --git-common-dir)
  export GPU_D1_REPO="$GITDIR" GPU_D1_LOG_DIR="$LOGS"
  DB_ID="$DB_ID" CF_DIR="$TMP/cf" bash "$TMP/gpu-d1/gpu-d1-dev.sh" </dev/null || die "migrations list (read-only) refused; see $LOGS"
  DB_ID="$DB_ID" CF_DIR="$TMP/cf" APPLY=1 bash "$TMP/gpu-d1/gpu-d1-dev.sh" </dev/null || die "migrations apply refused; see $LOGS"
fi

# ---------------------------------------------------------------- 4. UI assets
step "4. build the UI assets (packages/ui -> dist/web)"
# (third-party npm code runs here: the Cloudflare token and account are removed from its environment)
act env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID pnpm install --frozen-lockfile || die "pnpm install"
act env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID pnpm --dir packages/ui run build || die "UI build"
[ "$DRY" = 1 ] || [ -f packages/ui/dist/web/index.html ] || die "the UI build left no dist/web/index.html"

# ---------------------------------------------------------------- 5. config and deploy
step "5. deploy the Worker (generated config: database id, DEV vars, custom domain $DOMAIN)"
gen_config() {
  WORKOS_CLIENT_ID=$(python3 -I -c 'import sys
for l in open(sys.argv[1]):
    k,_,v=l.strip().partition("=")
    if k=="WORKOS_CLIENT_ID": print(v.strip())' "$SECRETS/workos") || return 1
  [[ "$WORKOS_CLIENT_ID" =~ ^client_[A-Za-z0-9]{1,100}$ ]] || { echo "WORKOS_CLIENT_ID in $SECRETS/workos isn't a client id" >&2; return 1; }
  # (the issuer and key set are the environment's DEFAULT app's, from our client's discovery document: never
  # derived from our client id, which differs when sagebrush-gpu is a second app of the environment)
  DISCOVERY=$(curl -fsS "https://api.workos.com/user_management/$WORKOS_CLIENT_ID/.well-known/openid-configuration") || { echo "WorkOS discovery document unreadable" >&2; return 1; }
  python3 -I - "$CONTROL/wrangler.json" "$GEN" "$DB_ID" "$ORIGIN" "$MACHINE_DOMAIN" "$INSTALLATION" "$WORKOS_CLIENT_ID" "$DOMAIN" "$DISCOVERY" "$R2_BUCKET" <<'EOF'
import json, re, sys
src, out, db_id, origin, machine_domain, installation, client_id, domain, discovery, r2_bucket = sys.argv[1:]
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
    "SBGPU_CONTAINER_LAUNCH": "off",   # (no machine image or agent release pinned yet: launches stay off)
    "WORKOS_CLIENT_ID": client_id,
    "WORKOS_ISSUER": issuer,
    "WORKOS_JWKS_URL": jwks,
}
if r2_bucket:
    # (bound for the storage data plane; control doesn't read it yet)
    c["r2_buckets"] = [{"binding": "STORAGE_BUCKET", "bucket_name": r2_bucket}]
c["routes"] = [{"pattern": domain, "custom_domain": True}]
c["workers_dev"] = False
json.dump(c, open(out, "w"), indent=2)
EOF
}
if [ "$DRY" = 1 ]; then
  echo "  would write $GEN from wrangler.json: database_id, vars (APP_ORIGIN=$ORIGIN, MACHINE_DOMAIN=$MACHINE_DOMAIN,"
  echo "  SBGPU_INSTALLATION=$INSTALLATION, SBGPU_CONTAINER_LAUNCH=off, WORKOS_CLIENT_ID from $SECRETS/workos, ISSUER/JWKS_URL from its discovery document),"
  echo "  R2: bind the existing DEV bucket (R2_BUCKET, else the one sagebrush-gpu-dev* bucket wrangler r2 bucket list shows) as STORAGE_BUCKET"
  echo "  route $DOMAIN (custom domain), then: wrangler deploy --config $(basename "$GEN") (wrangler@$WRANGLER_VERSION)"
else
  # the DEV bucket (an existing one, never created here): R2_BUCKET from env, else the one bucket named sagebrush-gpu-dev*
  if [ -z "${R2_BUCKET:-}" ]; then
    R2_BUCKET=$(wrangler r2 bucket list 2>/dev/null | python3 -c 'import re,sys; m=sorted(set(re.findall(r"\bsagebrush-gpu-dev[a-z0-9-]*", sys.stdin.read()))); print(m[0] if len(m)==1 else "")') || R2_BUCKET=""
  fi
  if [ -n "$R2_BUCKET" ]; then echo "  R2: binding the existing bucket $R2_BUCKET as STORAGE_BUCKET"; else echo "  R2: no single sagebrush-gpu-dev* bucket visible to this token: not bound (set R2_BUCKET to bind one)"; fi
  gen_config || die "generating the deploy config"
  if ! wrangler deploy --config "$(basename "$GEN")"; then
    echo "  If the error is about the custom domain or DNS (the token lacks Zone permissions, or a record named" >&2
    echo "  gpu-dev already exists): in Cloudflare -> sagebrush.space -> DNS, remove any existing gpu-dev record," >&2
    echo "  check the token has Zone / Workers Routes: Edit and Zone / DNS: Edit for sagebrush.space, and run again." >&2
    die "wrangler deploy"
  fi
fi

# ---------------------------------------------------------------- 6. secrets
R2_BUCKET=${R2_BUCKET:-}
step "6. Worker secrets (only those not set yet; existing ones are never rotated)"
NAMES="WORKOS_API_KEY STATE_KEY REFRESH_KEYS CREDENTIAL_KEKS CREDENTIAL_FINGERPRINT_KEY AGENT_SIGNING_JWK AGENT_SIGNING_KID AGENT_PUBLIC_KEYS RELAY_TOKEN_KEYS RUNPOD_API_KEY"
if [ "$DRY" = 1 ]; then
  echo "  would list the Worker's secret names, then set only the missing ones with wrangler secret bulk, from one 0600 file:"
  echo "    WORKOS_API_KEY ($SECRETS/workos), RUNPOD_API_KEY ($SECRETS/runpod),"
  echo "    STATE_KEY, REFRESH_KEYS, CREDENTIAL_KEKS, CREDENTIAL_FINGERPRINT_KEY, the agent signing key, kid and public keys,"
  echo "    and RELAY_TOKEN_KEYS (the same public keys) (generated here)"
  echo "  Stripe secrets: SKIPPED (not needed for the E2E: billing pages answer unavailable without them)"
else
  HAVE=$(wrangler secret list --config "$(basename "$GEN")" --format json | python3 -c 'import json,sys; print(" ".join(s["name"] for s in json.load(sys.stdin)))') \
    || die "listing the Worker's secret names"
  echo "  already set: ${HAVE:-none}"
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
  rm -f "$TMP/secrets.json"
  echo "  Stripe secrets: SKIPPED (not needed for the E2E: billing pages answer unavailable without them)"
fi

# ---------------------------------------------------------------- 7. smoke
step "7. smoke checks"
if [ "$DRY" = 1 ]; then
  [ -x "$ROOT/scripts/dev-smoke.sh" ] && echo "  would run scripts/dev-smoke.sh $ORIGIN (R2_BUCKET, D1_NAME=$DBNAME, the pinned wrangler); without it, the built-in checks:"
  echo "  would check: the app page (200 HTML), the API (/v1/me answers 401 JSON), D1 (d1_migrations has every pinned file),"
  echo "  WorkOS sign-in (/v1/auth/start redirects to WorkOS with this origin's callback); R2: SKIP (control has no R2 binding yet)"
  echo; echo "DRY RUN: nothing was done."
  exit 0
fi
if [ -x "$ROOT/scripts/dev-smoke.sh" ]; then
  # (a child, not exec: the EXIT trap must still remove the temp directory and the generated config)
  R2_BUCKET="$R2_BUCKET" D1_NAME="$DBNAME" WRANGLER="npx --yes wrangler@$WRANGLER_VERSION" "$ROOT/scripts/dev-smoke.sh" "$ORIGIN"; exit $?
fi
FAILS=0
check() { if "$2"; then echo "  PASS  $1"; else echo "  FAIL  $1"; FAILS=$((FAILS + 1)); fi; }
# (a new custom domain can take a minute or two for its certificate)
for i in $(seq 1 24); do curl -fsS -o /dev/null "$ORIGIN/" && break; sleep 10; done
app_page() { curl -fsS "$ORIGIN/" | grep -qi "<html"; }
api_401() { [ "$(curl -sS -o "$TMP/me" -w '%{http_code}' "$ORIGIN/v1/me")" = 401 ] && python3 -c 'import json,sys; json.load(open(sys.argv[1]))["error"]["code"]' "$TMP/me" >/dev/null; }
d1_ok() {
  local n
  n=$(wrangler d1 execute "$DBNAME" --remote --json --command "SELECT count(*) AS n FROM d1_migrations" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["results"][0]["n"])') || return 1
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
