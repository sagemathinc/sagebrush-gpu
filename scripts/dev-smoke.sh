#!/usr/bin/env bash
# The DEV deploy's smoke check (E2E-Dec12): one PASS/FAIL line per check, exit 0 only when every check passes.
# Run at the end of scripts/dev-deploy.sh, or alone:
#
#   scripts/dev-smoke.sh https://gpu-dev.sagebrush.space
#   scripts/dev-smoke.sh --public https://gpu-dev.sagebrush.space   # signed out, no credentials: the UI, API and sign-in checks only
#
# Checks: the app origin serves the UI; the API answers (a signed-out /v1/me is 401 JSON, not 500
# "misconfigured", so the Worker's config parsed); D1 is reachable and migrated; the DEV R2 bucket takes a
# probe object and gives it back; sign-in redirects to WorkOS with our client id.
#
# Secrets: none is printed. The WorkOS client id is read from its secret file and compared inside Python;
# the D1 and R2 checks go through wrangler with the deploy token dev-deploy.sh exports (CLOUDFLARE_API_TOKEN, never
# printed); run alone, they use whatever Cloudflare credentials wrangler finds. Environment:
#   WRANGLER     the wrangler command (default: npx wrangler)
#   WRANGLER_CONFIG  a wrangler config file, relative to packages/control (default: wrangler's own lookup);
#                dev-deploy.sh passes its generated one, which carries the real D1 database id
#   D1_NAME      the D1 database (default: sbgpu-control)
#   R2_BUCKET    the DEV bucket (required for the R2 check; the check FAILs if unset)
#   WORKOS_CLIENT_ID  the DEV WorkOS client id (public); when unset, read from WORKOS_FILE
#   WORKOS_FILE  the DEV WorkOS secret file (default: /run/secrets/cocalc/workos)
set -uo pipefail

public=0
if [[ "${1:-}" == "--public" ]]; then public=1; shift; fi
origin="${1:-}"
if [[ ! "$origin" =~ ^https://[a-z0-9.-]+$ ]]; then
  echo "usage: $0 [--public] https://<app host>" >&2
  exit 2
fi
here="$(cd "$(dirname "$0")/.." && pwd)"
wrangler="${WRANGLER:-npx wrangler}"
config=()
[[ -n "${WRANGLER_CONFIG:-}" ]] && config=(--config "$WRANGLER_CONFIG")
d1="${D1_NAME:-sbgpu-control}"
workos_file="${WORKOS_FILE:-/run/secrets/cocalc/workos}"
failed=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s: %s\n' "$1" "$2"; failed=1; }

# 1. The UI: the origin's root is the app's HTML, with HTTP 200 (-f: an error page with HTML in it doesn't count).
body="$(curl -q -fsS --max-time 20 "$origin/" 2>&1)" && [[ "$body" == *"<html"* || "$body" == *"<!doctype html"* || "$body" == *"<!DOCTYPE html"* ]] \
  && pass "ui: $origin/ serves the app" \
  || fail "ui" "$origin/ did not return the app's HTML"

# 2. The API: signed out, /v1/me is a 401 whose body is our JSON error, {"error": {"code": "unauthenticated", ...}}
# (a 500 means the Worker's config didn't parse; a JSON content type over another body doesn't count).
apibody="$(mktemp)"
read -r code ctype < <(curl -q -sS --max-time 20 -o "$apibody" -w '%{http_code} %{content_type}\n' "$origin/v1/me" 2>/dev/null || echo "000 -")
if [[ "$code" == "401" && "$ctype" == application/json* ]] \
   && python3 -I -c 'import json,sys; e=json.load(open(sys.argv[1]))["error"]; sys.exit(0 if e["code"] == "unauthenticated" and isinstance(e.get("message"), str) else 1)' "$apibody" 2>/dev/null; then
  pass "api: /v1/me is 401 JSON signed out"
else
  fail "api" "/v1/me answered $code ($ctype); expected 401 with our JSON error"
fi
rm -f "$apibody"

# 2b. The edge lets our non-browser callers through to control. Cloudflare refuses urllib's default
# "Python-urllib/x.y" with its own 403 (error code 1010) before control sees a request, and a container's agent
# that can't reach control never enrolls. Each caller's own User-Agent, as its code defines it, must get control's
# own JSON error: the agent's on POST /v1/agent/enroll (no token, an empty body: nothing can enroll) and
# alerts-watch's on GET /v1/staff/alerts (no token).
ua_of() { python3 -I -c 'import re,sys; t=open(sys.argv[1]).read(); m=re.search(sys.argv[2], t); print(m.group(1) if m else "")' "$@" 2>/dev/null; }
agent_version="$(ua_of "$here/packages/machine/agent/sbgpu-agent/sbgpu_agent/control.py" 'AGENT_VERSION = "([0-9A-Za-z.+-]+)"')"
[[ -n "$agent_version" ]] || agent_version="$(ua_of "$here/packages/machine/agent/sbgpu-agent/sbgpu_agent/main.py" 'AGENT_VERSION = "([0-9A-Za-z.+-]+)"')"
watch_ua="$(ua_of "$here/scripts/alerts-watch.py" 'USER_AGENT = "([0-9A-Za-z./+-]+)"')"
edge() {  # name, method, path, user agent, the status and error code control itself answers
  local b out rc code ctype
  b="$(mktemp)"
  if [[ -z "$4" || "$4" == */ ]]; then fail "$1" "no User-Agent (or no version) found in its code"; rm -f "$b"; return; fi
  if [[ "$2" == POST ]]; then
    out="$(curl -q -sS --max-time 20 -o "$b" -w '%{http_code} %{content_type}' -X POST -A "$4" -H 'content-type: application/json' -d '{}' "$origin$3" 2>/dev/null)"; rc=$?
  else
    out="$(curl -q -sS --max-time 20 -o "$b" -w '%{http_code} %{content_type}' -A "$4" "$origin$3" 2>/dev/null)"; rc=$?
  fi
  read -r code ctype <<<"${out:-000 -}"
  ctype="${ctype,,}"
  # (an edge refusal is named first, whatever shape it comes in: its words anywhere in the answer, error 1010 exactly)
  if grep -qiE '(error code:? |error )1010([^0-9]|$)' "$b" 2>/dev/null; then
    fail "$1" "$2 $3 as $4 was refused at the edge (Cloudflare 1010), before control"
  # (exactly control's own answer: its status and error code, JSON by its media type, the whole transfer read (curl 0))
  elif [[ $rc -eq 0 && "$code" == "$5" && ( "$ctype" == application/json || "$ctype" == "application/json;"* ) ]] \
     && python3 -I -c 'import json,sys; e=json.load(open(sys.argv[1]))["error"]; sys.exit(0 if e["code"] == sys.argv[2] else 1)' "$b" "$6" 2>/dev/null; then
    pass "$1: $2 $3 as $4 reaches control ($code $6)"
  else
    fail "$1" "$2 $3 as $4 answered $code ($ctype, curl $rc); expected control's own $5 $6"
  fi
  rm -f "$b"
}
edge "edge-agent" POST /v1/agent/enroll "sbgpu-agent/$agent_version" 403 forbidden
edge "edge-alerts-watch" GET /v1/staff/alerts "$watch_ua" 401 unauthenticated

# 3. D1: reachable, and migrated (the orgs table exists).
if [[ $public -eq 1 ]]; then
  echo "SKIP  d1 and r2 (--public: signed out, no credentials)"
else
d1out="$(cd "$here/packages/control" && $wrangler d1 execute "$d1" --remote --json ${config[@]+"${config[@]}"} \
  --command "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'orgs'" 2>&1)"
if [[ $? -eq 0 ]] && python3 -I -c 'import json,sys; r=json.loads(sys.stdin.read()); sys.exit(0 if r[0]["results"][0]["n"]==1 else 1)' <<<"$d1out" 2>/dev/null; then
  pass "d1: $d1 reachable and migrated"
else
  fail "d1" "$d1 not reachable, or its orgs table is missing"
fi

# 4. R2: a probe object goes in, comes back byte for byte, and is removed. With R2_SMOKE=read (a deploy token
# with R2 Read only, e.g. the saved DEV token), only the bucket is checked to be reachable, and the write check is
# reported as SKIP (not PASS): nothing is written.
if [[ -z "${R2_BUCKET:-}" ]]; then
  fail "r2" "R2_BUCKET is unset"
elif [[ "${R2_SMOKE:-}" == "read" ]]; then
  if (cd "$here/packages/control" && $wrangler r2 bucket info "$R2_BUCKET" ${config[@]+"${config[@]}"} >/dev/null 2>&1); then
    pass "r2: $R2_BUCKET reachable (bucket info)"
    echo "SKIP r2 write: put/get round trip not run (the saved DEV token has R2 Read only; it runs on the cf-login path)"
  else
    fail "r2" "$R2_BUCKET not reachable with the deploy token"
  fi
else
  probe="$(mktemp)"; back="$(mktemp)"
  key="smoke/$(date -u +%Y%m%dT%H%M%SZ)-$RANDOM"
  head -c 64 /dev/urandom >"$probe"
  if (cd "$here/packages/control" && $wrangler r2 object put "$R2_BUCKET/$key" --file "$probe" --remote ${config[@]+"${config[@]}"} >/dev/null 2>&1 \
      && $wrangler r2 object get "$R2_BUCKET/$key" --file "$back" --remote ${config[@]+"${config[@]}"} >/dev/null 2>&1) && cmp -s "$probe" "$back"; then
    pass "r2: $R2_BUCKET put/get round trip"
  else
    fail "r2" "$R2_BUCKET put/get did not round-trip"
  fi
  (cd "$here/packages/control" && $wrangler r2 object delete "$R2_BUCKET/$key" --remote ${config[@]+"${config[@]}"} >/dev/null 2>&1) || true
  rm -f "$probe" "$back"
fi
fi

# 5. Sign-in: /v1/auth/start redirects to WorkOS's authorize URL with our client id and our callback.
loc="$(curl -sS --max-time 20 -o /dev/null -w '%{http_code} %{redirect_url}' "$origin/v1/auth/start" 2>/dev/null || echo "000")"
if python3 -I - "$loc" "$origin" "$workos_file" "${WORKOS_CLIENT_ID:-}" <<'EOF'
import sys, urllib.parse
status, _, url = sys.argv[1].partition(" ")
origin, secret, client = sys.argv[2], sys.argv[3], sys.argv[4]
if not client:
    for line in open(secret):
        k, sep, v = line.partition("=")
        if sep and k.strip() == "WORKOS_CLIENT_ID":
            client = v.strip()
u = urllib.parse.urlsplit(url)
q = urllib.parse.parse_qs(u.query)
ok = (status in ("302", "303") and u.scheme == "https" and u.hostname == "api.workos.com" and u.path == "/user_management/authorize" and not u.username and u.port is None
      and client != "" and q.get("client_id") == [client]
      and q.get("redirect_uri") == [origin + "/v1/auth/callback"])
sys.exit(0 if ok else 1)
EOF
then
  pass "sign-in: /v1/auth/start redirects to WorkOS with our client id and callback"
else
  fail "sign-in" "/v1/auth/start did not redirect to WorkOS with our client id and $origin/v1/auth/callback"
fi

if [[ $failed -eq 0 ]]; then echo "SMOKE PASS"; else echo "SMOKE FAIL"; fi
exit $failed
