#!/bin/bash
# Planted rows for gpu-d1-lib.sh (r7): a stub cf behind the exact reviewed package files, never Cloudflare.
# Each case states what the stub returns and whether the script must refuse and whether it may apply.
# Includes the Z09 audit's three fail-open cases (unknown pending text, {"success":true} for foreign_key_check,
# "No bookmark is available").   bash tests/planted.sh [outdir]
set -uo pipefail
PK=$(cd "$(dirname "$0")/.." && pwd)
# (the copies run outside any checkout: the repository and the commit default to this one; r10: DEV has no fixed pin)
export GPU_D1_REPO=${GPU_D1_REPO:-$(git -C "$PK" rev-parse --path-format=absolute --git-common-dir)}
export GPU_D1_SHA=${GPU_D1_SHA:-$(git -C "$PK" rev-parse HEAD)}
OUT=${1:-$(mktemp -d "${TMPDIR:-/tmp}/gpu-d1-planted-XXXX")}
ID=11111111-2222-3333-4444-555555555555
ALL=$(cut -c67- "$PK/SUMS.dev" | sort | tr '\n' ' ' | sed 's/ $//')
# (r9: PROD stays at r8's pin, so its list is SUMS.prod's, which can be shorter than DEV's)
ALLP=$(cut -c67- "$PK/SUMS.prod" | sort | tr '\n' ' ' | sed 's/ $//')
# (the last two pinned files, and everything before them, for the partly-applied rows)
TAIL2=$(echo $ALL | tr ' ' '\n' | tail -2 | tr '\n' ' ' | sed 's/ $//')
HEADN=$(echo $ALL | tr ' ' '\n' | head -n -2 | tr '\n' ' ' | sed 's/ $//')
js_names() { local n=""; for f in $1; do n="$n{\"Name\":\"$f\"},"; done; echo "[${n%,}]"; }
rows_names() { local n=""; for f in $1; do n="$n{\"name\":\"$f\"},"; done; echo "[{\"results\":[${n%,}],\"success\":true,\"meta\":{}}]"; }
pass=0; fail=0
case_() { # name env mode expect(refuse|ok) mayapply(yes|no) ; stub settings in STUB_* vars
  local name=$1 env=$2 mode=$3 expect=$4 mayapply=$5 d="$OUT/$1"
  rm -rf "$d"; mkdir -p "$d/pk" "$d/cf/node_modules/cf" "$d/cf/node_modules/.bin"
  cp "$PK"/gpu-d1-lib.sh "$PK"/SUMS.* "$d/pk/"
  if [ -n "${STUB_KEEP_REQUIRE:-}" ]; then cp "$PK/gpu-d1-$env.sh" "$d/pk/gpu-d1-$env.sh"
  elif [ -n "${STUB_REQUIRE:-}" ]; then sed "s|^REQUIRE=.*|REQUIRE=\"$STUB_REQUIRE\"|" "$PK/gpu-d1-$env.sh" > "$d/pk/gpu-d1-$env.sh"
  else sed 's|^REQUIRE=.*|REQUIRE="0031_vast_providers.sql 0032_d1_patterns.sql"|' "$PK/gpu-d1-$env.sh" > "$d/pk/gpu-d1-$env.sh"; fi
  cp "$PK/cf-package.json" "$d/cf/package.json"; cp "$PK/cf-package-lock.json" "$d/cf/package-lock.json"
  echo '{"name":"cf","version":"1.0.0-beta.31"}' > "$d/cf/node_modules/cf/package.json"
  cat > "$d/cf/node_modules/.bin/cf" <<'STUB'
#!/bin/bash
echo "$*" >> "$STUB_DIR/actions"
applied() { [ -e "$STUB_DIR/applied" ]; }
case "$1 $2" in
  "d1 list") printf '%s' "$STUB_LIST";;
  "d1 migrations")
    if [ "$3" = apply ]; then : > "$STUB_DIR/applied"; echo "? About to apply ... Using fallback value in non-interactive context: yes" >&2
      if [ -n "${STUB_APPLY_OUT:-}" ]; then printf '%s' "$STUB_APPLY_OUT"
      else node -e 'const a=JSON.parse(process.argv[1]);console.log(JSON.stringify(a.map(x=>({name:x.Name,status:"\u2705"})),null,2))' "$STUB_PENDING"; fi
    elif applied; then printf '[]'; else printf '%s' "$STUB_PENDING"; fi;;
  "d1 time-travel") printf '%s' "$STUB_BM";;
  "d1 query")
    sql=${*: -1}
    case "$sql" in
      *"name = 'd1_migrations'"*) if applied || [ -n "$STUB_APPLIED" ]; then printf '[{"results":[{"n":1}],"success":true,"meta":{}}]'; else printf '[{"results":[{"n":0}],"success":true,"meta":{}}]'; fi;;
      *"FROM d1_migrations"*) if applied; then printf '%s' "$STUB_AFTER"; else printf '%s' "$STUB_APPLIED_ROWS"; fi;;
      *foreign_key_check*) printf '%s' "$STUB_FK";;
      *"''runpod'', ''vast''"*) printf '[{"results":[{"n":7}],"success":true,"meta":{}}]';;
      *"x''00''"*) printf '[{"results":[{"n":2}],"success":true,"meta":{}}]';;
      *) echo "unexpected query: $sql" >&2; exit 90;;
    esac;;
  *) echo "unexpected: $*" >&2; exit 90;;
esac
STUB
  chmod +x "$d/cf/node_modules/.bin/cf"
  local a=; [ "$mode" = apply ] && a=1
  STUB_DIR="$d" DB_ID=$ID CF_DIR="$d/cf" APPLY=$a GPU_D1_LOG_DIR="${STUB_LOGDIR:-}" bash "$d/pk/gpu-d1-$env.sh" > "$d/out.log" 2>&1; local rc=$?
  local applied=no; grep -qx "d1 migrations apply.*" "$d/actions" 2>/dev/null && applied=yes
  grep -q "^d1 migrations apply" "$d/actions" 2>/dev/null && applied=yes
  local ok=1
  [ "$expect" = refuse ] && [ $rc = 0 ] && ok=0
  [ "$expect" = ok ] && [ $rc != 0 ] && ok=0
  [ "$mayapply" = no ] && [ $applied = yes ] && ok=0
  local why; why=$(grep -E "^(FAILED|DONE|list only|nothing pending)" "$d/out.log" | tail -1)
  if [ $ok = 1 ]; then pass=$((pass+1)); printf 'PASS  %-34s rc=%s apply=%s  %s\n' "$name" $rc $applied "$why"
  else fail=$((fail+1)); printf 'FAIL  %-34s rc=%s apply=%s  %s\n' "$name" $rc $applied "$why"; fi
}
GOODLIST="[{\"uuid\":\"$ID\",\"name\":\"sbgpu-control\",\"version\":\"production\"}]"
GOODLISTP="[{\"uuid\":\"$ID\",\"name\":\"sbgpu-control-prod\",\"version\":\"production\"}]"
EMPTYFK='[{"results":[],"success":true,"meta":{}}]'
GOODBM='{"bookmark":"00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683"}'
base() { STUB_KEEP_REQUIRE=""; STUB_REQUIRE=""; STUB_LOGDIR=""; STUB_APPLY_OUT=""; STUB_LIST=$GOODLIST; STUB_PENDING=$(js_names "$ALL"); STUB_FK=$EMPTYFK; STUB_BM=$GOODBM; STUB_APPLIED=""; STUB_APPLIED_ROWS=""; STUB_AFTER=$(rows_names "$ALL"); }
export -f js_names rows_names
run() { export STUB_KEEP_REQUIRE STUB_LOGDIR STUB_APPLY_OUT STUB_LIST STUB_PENDING STUB_FK STUB_BM STUB_APPLIED STUB_APPLIED_ROWS STUB_AFTER; case_ "$@"; }

base; run control-dev-list-fresh dev list ok no
base; run control-dev-apply-fresh dev apply ok yes
base; STUB_LIST=$GOODLISTP; STUB_PENDING=$(js_names "$ALLP"); STUB_AFTER=$(rows_names "$ALLP"); run control-prod-apply-fresh prod apply ok yes
base; STUB_PENDING='wrangler output changed: no JSON array here'; run Z09-F1-pending-unknown-text dev apply refuse no
base; STUB_PENDING=''; run pending-empty-stdout dev apply refuse no
base; STUB_PENDING='{"result":[]}'; run pending-wrapped-object dev apply refuse no
base; STUB_PENDING='[{"name":"0001_ledger.sql"}]'; run pending-lowercase-name dev apply refuse no
base; STUB_FK='{"success":true}'; run Z09-F2-fk-unknown-wrapper dev apply refuse no
base; STUB_FK='[{"results":[{"table":"machine_heartbeats","rowid":1,"parent":"machines","fkid":0}],"success":true,"meta":{}}]'; run fk-has-orphan-row dev apply refuse no
base; STUB_FK='[{"results":[],"success":false,"meta":{}}]'; run fk-success-false dev apply refuse no
base; STUB_FK='[]'; run fk-no-statement-result dev apply refuse no
base; STUB_LIST=$GOODLISTP; STUB_BM='No bookmark is available for this database.'; run Z09-F3-prod-no-bookmark-text prod apply refuse no
base; STUB_LIST=$GOODLISTP; STUB_BM='{"bookmark":"restore-123"}'; run prod-bookmark-wrong-format prod apply refuse no
base; STUB_LIST=$GOODLISTP; STUB_BM='{"result":{"bookmark":"00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683"}}'; run prod-bookmark-wrapped prod apply refuse no
base; STUB_LIST='{"success":true}'; run list-unknown-shape dev list refuse no
base; STUB_LIST="[{\"uuid\":\"$ID\",\"name\":\"sbgpu-control-prod\"}]"; run list-wrong-name dev apply refuse no
base; STUB_PENDING=$(js_names "0005_teams.sql 0032_d1_patterns.sql"); STUB_APPLIED=x; STUB_APPLIED_ROWS='[{"results":[],"success":true,"meta":{}}]'; run pending-out-of-order dev apply refuse no
base; STUB_PENDING=$(js_names "$TAIL2"); STUB_APPLIED=x; STUB_APPLIED_ROWS=$(rows_names "0001_ledger.sql"); run applied-not-a-prefix dev apply refuse no
base; STUB_PENDING=$(js_names "$TAIL2"); STUB_APPLIED=x; STUB_APPLIED_ROWS=$(rows_names "$HEADN"); run control-partly-applied dev apply ok yes
# r9: one row holding every applied name joined by spaces is not 34 rows: refuse before apply
base; STUB_PENDING=$(js_names "$TAIL2"); STUB_APPLIED=x; STUB_APPLIED_ROWS="[{\"results\":[{\"name\":\"$HEADN\"}],\"success\":true,\"meta\":{}}]"; run applied-one-row-joined dev apply refuse no
base; STUB_PENDING='[]'; STUB_APPLIED=x; STUB_APPLIED_ROWS=$(rows_names "$ALL"); run control-nothing-pending dev apply ok no
base; STUB_PENDING='[]'; STUB_APPLIED=x; STUB_APPLIED_ROWS=$(rows_names "0001_ledger.sql"); run nothing-pending-but-applied-short dev apply refuse no
base; STUB_AFTER=$(rows_names "0001_ledger.sql"); run post-apply-readback-short dev apply refuse yes
base; STUB_APPLIED=x; STUB_APPLIED_ROWS=$(rows_names "9999_another_project.sql"); run fresh-but-d1_migrations-has-unknown dev apply refuse no
base; STUB_APPLIED=x; STUB_APPLIED_ROWS='{"success":true}'; run fresh-but-d1_migrations-unreadable dev apply refuse no
base; STUB_PENDING=$(js_names "$(echo $ALL | tr ' ' '\n' | sort -r | tr '\n' ' ')"); run Z09-H1-pending-reversed dev apply refuse no
base; STUB_PENDING=$(js_names "$ALL" | sed 's/"}/","unexpected":true}/'); run Z09-H2-pending-extra-key dev apply refuse no
base; STUB_LIST=$GOODLISTP; STUB_BM='{"bookmark":"00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683","unexpected":true}'; run Z09-H2-bookmark-extra-key prod apply refuse no
base; STUB_FK='[{"results":[],"success":true,"meta":{},"unexpected":true}]'; run query-result-extra-key dev apply refuse no
base; STUB_LIST="[{\"uuid\":\"$ID\",\"name\":\"sbgpu-control\",\"unexpected\":true}]"; run list-item-unknown-key dev list refuse no
base; STUB_PENDING=$(js_names "$TAIL2"); STUB_APPLIED=x; STUB_APPLIED_ROWS="$(rows_names "$HEADN" | sed 's/"}/","x":1}/')"; run applied-row-extra-column dev apply refuse no
base; STUB_LIST="[{\"uuid\":\"$ID\",\"name\":\"sbgpu-control\",\"created_at\":\"2026-12-01T00:00:00Z\",\"version\":\"production\",\"num_tables\":0,\"file_size\":0,\"jurisdiction\":null,\"read_replication\":{\"mode\":\"disabled\"}}]"; run control-list-documented-fields dev list ok no
# migrations apply's result (r6): the command has run, so these refuse with apply=yes and never report DONE
ok_rows() { node -e 'const a=JSON.parse(process.argv[1]);console.log(JSON.stringify(a.map(x=>({name:x.Name,status:"\u2705"}))))' "$1"; }
base; STUB_APPLY_OUT='Applied 28 migrations.'; run apply-out-not-json dev apply refuse yes
base; STUB_APPLY_OUT='[]'; run apply-out-empty-array dev apply refuse yes
base; STUB_APPLY_OUT=$(ok_rows "$STUB_PENDING" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).reverse())))'); run apply-out-reversed dev apply refuse yes
base; STUB_APPLY_OUT=$(ok_rows "$STUB_PENDING" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s);a[a.length-1].status="\u274c";console.log(JSON.stringify(a))})'); run apply-out-failed-row dev apply refuse yes
base; STUB_APPLY_OUT=$(ok_rows "$STUB_PENDING" | sed 's/"}/","extra":1}/'); run apply-out-extra-key dev apply refuse yes
base; STUB_APPLY_OUT=$(ok_rows "$STUB_PENDING" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).slice(1))))'); run apply-out-missing-row dev apply refuse yes
base; STUB_APPLY_OUT=$(ok_rows "$STUB_PENDING" | sed 's/"status":"[^"]*"/"status":"done"/'); run apply-out-status-text dev apply refuse yes
# r8: the real REQUIRE (by name) is met at the pin (#131's 0039 is in), and the list runs
base; STUB_KEEP_REQUIRE=1; run require-by-name-met dev list ok no
# r8: a REQUIRE name the pin doesn't have still refuses (as r7's row did before #131 merged)
base; STUB_REQUIRE="0031_vast_providers.sql *_not_at_this_pin.sql"; run require-by-name-not-ready dev list refuse no
# r7: GPU_D1_LOG_DIR puts the log there
base; STUB_LOGDIR="$OUT/logdir-case/logs"; run control-log-dir-from-env dev list ok no
[ -n "$(ls "$OUT/logdir-case/logs"/gpu-d1-dev-list-*.log 2>/dev/null)" ] && echo "PASS  log written to GPU_D1_LOG_DIR" || { echo "FAIL  no log in GPU_D1_LOG_DIR"; fail=$((fail+1)); }
echo "planted: $pass passed, $fail failed (out: $OUT)"; [ $fail = 0 ]
