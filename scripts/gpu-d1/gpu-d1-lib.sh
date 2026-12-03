# Shared by gpu-d1-dev.sh and gpu-d1-prod.sh (sourced; needs ENVNAME DBNAME REPO SHA REQUIRE die; CF is set here).
# r7 (from r6): runnable in CI: REPO and the log directory from env (GPU_D1_REPO, GPU_D1_LOG_DIR); REQUIRE by
# file-name pattern. cf authenticates from CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID in env (never argv or logs).
# r6 (from r5): migrations apply's result parsed exactly (the pending names, in order, each status \u2705); cf
# always runs with stdin from /dev/null (so its confirmation takes the non-interactive path, logged on stderr).
# r5 (from r4): pending compared in the order returned (never sorted); exact key sets in every shape.
# r4 (from r3): a fresh database's d1_migrations must be read successfully and be empty.
# r3: every Cloudflare CLI result is read from cf's structured output alone (stdout: the API result as JSON; all
# else goes to stderr, logged separately), the WHOLE of stdout must parse and match the documented shape, and
# anything else refuses. Nothing is inferred from text.
main() {
  : "${DB_ID:?set DB_ID to the $ENVNAME D1 database id}"
  [[ "$DB_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die "DB_ID is not a uuid"
  [ "$DB_ID" != 00000000-0000-0000-0000-000000000000 ] || die "DB_ID is the template placeholder"
  # the cf CLI: its whole dependency tree pinned by the reviewed lockfile, installed with npm ci --ignore-scripts
  : "${CF_DIR:?set CF_DIR to the directory where the pinned cf was installed (see README)}"
  [ "$(sha256sum < "$CF_DIR/package.json" | cut -c1-64)" = 2af31e999d2a48773c816f5f2691e08a6f08502e0ad29da870a9dfe6fcd43d69 ] || die "CF_DIR/package.json is not the reviewed one"
  [ "$(sha256sum < "$CF_DIR/package-lock.json" | cut -c1-64)" = 1797fa9b27d44352b9c332b5cbbb293ec6f0d38680ad5fa219946f0576054a77 ] || die "CF_DIR/package-lock.json is not the reviewed one"
  [ "$(node -p 'require(process.argv[1]).version' "$CF_DIR/node_modules/cf/package.json" 2>/dev/null)" = 1.0.0-beta.31 ] || die "cf 1.0.0-beta.31 isn't installed in CF_DIR"
  CF="$CF_DIR/node_modules/.bin/cf"; [ -x "$CF" ] || die "no cf binary in CF_DIR"
  local env_l; env_l=$(echo "$ENVNAME" | tr A-Z a-z)
  local SUMS="$HERE/SUMS.$env_l"
  local TS; TS=$(date -u +%Y%m%dT%H%M%SZ)
  MODE=list; [ "${APPLY:-}" = 1 ] && MODE=apply
  local LOGDIR="${GPU_D1_LOG_DIR:-$HERE/logs}"
  mkdir -p "$LOGDIR"; LOG="$LOGDIR/gpu-d1-$env_l-$MODE-$TS.log"; ERRLOG="$LOG.cf-stderr"
  exec > >(tee "$LOG") 2>&1
  echo "$ENVNAME gpu control D1 ($MODE) from sagebrush-gpu ${SHA:0:9} at $TS; database $DB_ID"
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] && echo "cf auth: CLOUDFLARE_API_TOKEN is set in env (value not shown)"

  # 1. the migration files, exported from the pinned commit, every one matching its pinned sum
  local MIG; MIG=$(mktemp -d "${TMPDIR:-/tmp}/gpu-d1-mig-XXXX")
  git --git-dir="$REPO" archive "$SHA" packages/control/migrations | tar -x -C "$MIG" || die "export at $SHA"
  D="$MIG/packages/control/migrations"
  rm -f "$D/PROD-CHECKLIST.md"
  (cd "$D" && sha256sum *.sql) > "$MIG/actual.sums"
  diff <(sort -k2 "$SUMS") <(sort -k2 "$MIG/actual.sums") || die "the files at $SHA don't match $SUMS"
  local f g hit
  for f in $REQUIRE; do
    hit=0; for g in "$D"/*.sql; do [[ "$(basename "$g")" == $f ]] && hit=$((hit + 1)); done
    [ $hit = 1 ] || die "not exactly one migration named $f at $SHA (not ready: re-pin SHA)"
  done
  ORDER=$(cd "$D" && ls *.sql | sort | tr '\n' ' ' | sed 's/ $//')
  echo "files: $(ls "$D" | wc -l), all matching $SUMS"
  local CFQ; CFQ=$(mktemp -d "${TMPDIR:-/tmp}/gpu-d1-cf-XXXX"); cd "$CFQ" || die "cd"
  [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || echo "note: CLOUDFLARE_ACCOUNT_ID unset; the cf CLI picks the account (a 403 means the wrong one)"

  # 2. the database id is the $ENVNAME database, by name: d1 list's result is an array of {uuid, name}
  local LIST; LIST=$(cfj d1 list) || die "d1 list"
  shape db_name "$DB_ID" <<<"$LIST" | grep -qx "$DBNAME" || die "database $DB_ID is not $DBNAME (or d1 list's output isn't the documented shape)"
  echo "database $DB_ID is $DBNAME"

  # 3. pending: the documented list (a JSON array of {Name}), exactly the rest of the pinned list after an
  #    exact prefix, which d1_migrations must show (a fresh database: none)
  local PEND; PEND=$(cfj d1 migrations list "$DB_ID" --dir "$D") || die "migrations list"
  local NAMES; NAMES=$(shape pending <<<"$PEND") || die "the pending list isn't the documented shape (a JSON array of {Name: NNNN_x.sql}); nothing applied"
  echo "pending: ${NAMES:-<none>}"
  if [ -z "$NAMES" ]; then
    [ "$(applied_names)" = "$ORDER" ] || die "nothing pending, but d1_migrations isn't exactly the pinned list"
    echo "nothing pending: the database has every file at ${SHA:0:9}"; finish; exit 0
  fi
  local ALL=($ORDER) P=($NAMES); local k=$(( ${#ALL[@]} - ${#P[@]} ))
  [ $k -ge 0 ] || die "more files pending than exist at $SHA"
  [ "${ALL[*]:$k}" = "${P[*]}" ] || die "pending is not exactly the last ${#P[@]} of the pinned list (out of order or unknown)"
  if [ $k -gt 0 ]; then
    [ "$(applied_names)" = "${ALL[*]:0:$k}" ] || die "d1_migrations is not exactly the first $k of the pinned list"
    echo "applied: the first $k files, in order"
  else
    # (a fresh database: d1_migrations must be absent or empty, read successfully; unknown names refuse)
    local A0; A0=$(applied_names) || die "can't read d1_migrations (nothing applied)"
    [ -z "$A0" ] || die "everything is pending, but d1_migrations already lists: $A0 (nothing applied)"
    echo "applied: none (a fresh database)"
  fi

  # 4. read-only: foreign_key_check must be a recognised, EMPTY result (an orphan row would fail a rebuild whole)
  fk_clean before || die "foreign_key_check is not a recognised empty result: nothing applied"
  [ "$MODE" = apply ] || { echo "list only: nothing applied"; finish; exit 0; }

  # 5. apply, then read-only post-checks
  if [ "$ENVNAME" = PROD ]; then
    # a restore point first: get-bookmark's result is {bookmark: "<D1 bookmark id>"}, matched exactly
    local BM; BM=$(cfj d1 time-travel get-bookmark "$DB_ID") || die "get-bookmark (nothing applied)"
    local BOOK; BOOK=$(shape bookmark <<<"$BM") || die "no bookmark in get-bookmark's documented shape (nothing applied)"
    echo "restore point (time-travel bookmark): $BOOK"
  fi
  local AP; AP=$(cfj d1 migrations apply "$DB_ID" --dir "$D"); local rc=$?; echo "apply_rc=$rc"; [ $rc = 0 ] || die "apply"
  # its result: exactly the pending names, in the same order and count, each {name, status: "\u2705"}
  local GOT; GOT=$(shape applied <<<"$AP") || die "migrations apply's result isn't the documented shape, or a file didn't succeed (the command ran: check the database)"
  [ "$GOT" = "${P[*]}" ] || die "migrations apply reports ($GOT), not exactly the pending files in order (the command ran: check the database)"
  echo "apply reported: every pending file, in order, succeeded"
  [ "$(applied_names)" = "$ORDER" ] || die "d1_migrations after apply is not exactly the pinned list"
  echo "applied now: every file at ${SHA:0:9}, in order"
  fk_clean after || die "foreign_key_check after apply is not a recognised empty result"
  one_value "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND sql LIKE '%''runpod'', ''vast''%'" 7 "0031: 7 tables admit vast"
  one_value "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('machines', 'area_restores') AND sql LIKE '%x''00''%'" 2 "0032: both tables have the D1-safe CHECKs"
  echo "DONE: $ENVNAME applied every file at ${SHA:0:9}"; finish
}
finish() { chmod 444 "$LOG" "$ERRLOG" 2>/dev/null; }

# cf with its structured result on stdout (captured) and everything else to the stderr log
cfj() { "$CF" "$@" </dev/null 2>>"$ERRLOG"; }

# shape KIND [ARG]: parse ALL of stdin as JSON and match the documented shape for KIND; print the extracted value;
# exit 3 on any other input
shape() {
  node -e '
    const [kind, arg] = process.argv.slice(1);
    const fail = () => process.exit(3);
    const txt = require("fs").readFileSync(0, "utf8");
    let j; try { j = JSON.parse(txt); } catch { fail(); }
    const obj = (o) => o !== null && typeof o === "object" && !Array.isArray(o);
    // exact key sets: every key present must be one the shape allows, and every required key must be present
    const keys = (o, required, allowed = required) => obj(o) && required.every((k) => k in o) && Object.keys(o).every((k) => allowed.includes(k));
    if (kind === "db_name") {
      // d1 list: the Cloudflare API database object; these documented fields only
      const DB = ["uuid", "name", "created_at", "version", "num_tables", "file_size", "jurisdiction", "read_replication"];
      if (!Array.isArray(j) || !j.every((d) => keys(d, ["uuid", "name"], DB) && typeof d.uuid === "string" && typeof d.name === "string")) fail();
      const hit = j.filter((d) => d.uuid === arg); if (hit.length !== 1) fail(); console.log(hit[0].name);
    } else if (kind === "pending") {
      // exactly {Name}, in the order returned (the caller compares that order with the pinned list; never sorted)
      if (!Array.isArray(j) || !j.every((x) => keys(x, ["Name"]) && typeof x.Name === "string" && /^[0-9]{4}_[a-z0-9_]+\.sql$/.test(x.Name))) fail();
      console.log(j.map((x) => x.Name).join(" "));
    } else if (kind === "rows") {
      // d1 query: exactly one statement result {results, success: true, meta}; meta is the API'"'"'s free-form
      // statistics object (not read); each row is printed, and the caller checks its exact columns
      if (!Array.isArray(j) || j.length !== 1 || !keys(j[0], ["results", "success"], ["results", "success", "meta"]) || j[0].success !== true || !Array.isArray(j[0].results) || !j[0].results.every(obj) || ("meta" in j[0] && !obj(j[0].meta))) fail();
      for (const r of j[0].results) console.log(JSON.stringify(r));
    } else if (kind === "applied") {
      // migrations apply (cf 1.0.0-beta.31): an array of exactly {name, status}, every status the success mark
      if (!Array.isArray(j) || j.length === 0 || !j.every((x) => keys(x, ["name", "status"]) && typeof x.name === "string" && /^[0-9]{4}_[a-z0-9_]+\.sql$/.test(x.name) && x.status === "\u2705")) fail();
      console.log(j.map((x) => x.name).join(" "));
    } else if (kind === "bookmark") {
      if (!keys(j, ["bookmark"]) || typeof j.bookmark !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/.test(j.bookmark)) fail();
      console.log(j.bookmark);
    } else fail();' "$@"
}
q_rows() { local out; out=$(cfj d1 query "$DB_ID" --sql "$1") || return 2; shape rows <<<"$out"; }
# the applied migrations from d1_migrations, in order (a fresh database has no such table: then none applied)
# (r9: each row is one migration file name, NNNN_x.sql, so a row holding several space-joined names refuses)
applied_names() {
  local t; t=$(q_rows "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'") || return 2
  [ "$t" = '{"n":1}' ] || { [ "$t" = '{"n":0}' ] && return 0; return 2; }
  local r; r=$(q_rows "SELECT name FROM d1_migrations ORDER BY id") || return 2
  node -e 'const l=require("fs").readFileSync(0,"utf8").trim().split("\n").filter(Boolean).map(x=>JSON.parse(x));if(!l.every(x=>Object.keys(x).length===1&&typeof x.name==="string"&&/^[0-9]{4}_[a-z0-9_]+\.sql$/.test(x.name)))process.exit(3);console.log(l.map(x=>x.name).join(" "))' <<<"$r"
}
fk_clean() { local r; r=$(q_rows "PRAGMA foreign_key_check") || return 2; echo "foreign_key_check ($1): ${r:-<empty>}"; [ -z "$r" ]; }
one_value() { local r; r=$(q_rows "$1") || die "query: $3"; echo "$3: $r"; [ "$r" = "{\"n\":$2}" ] || die "$3 (expected exactly one row with n = $2)"; }
