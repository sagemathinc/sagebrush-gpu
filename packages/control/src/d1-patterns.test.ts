// D1 refuses a LIKE or GLOB pattern over 50 bytes ("LIKE or GLOB pattern too complex"), at the statement that
// evaluates it. Before 0032 the area-key CHECKs on machines and area_restores were such patterns, so on D1 no
// machine could be stored with its area keys. Here: no pattern in the schema or in control's SQL is over the
// limit; the test harness has the limit, as D1 does; 0032's CHECKs accept exactly what the old ones did; and
// 0032 over a filled database keeps every row and object.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { newId } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { D1_MAX_PATTERN_BYTES, applyMigrationsFrom, sqliteDb } from "./testing/sqlite.ts";
import { T0, addMember, world } from "./testing/world.ts";

const SRC = dirname(fileURLToPath(import.meta.url));
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** Every LIKE or GLOB pattern written as a literal in `sql`. */
function patterns(sql: string): string[] {
  return [...sql.matchAll(/\b(?:GLOB|LIKE)\s+'((?:[^']|'')*)'/gi)].map((m) => m[1]!.replaceAll("''", "'"));
}

test("no LIKE or GLOB pattern in the schema is over D1's 50 bytes", () => {
  const db = sqliteDb();
  const long = (db.raw.prepare(`SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL`).all() as Array<{ name: string; sql: string }>)
    .flatMap((r) => patterns(r.sql).filter((p) => bytes(p) > D1_MAX_PATTERN_BYTES).map((p) => `${r.name}: ${bytes(p)} bytes`));
  assert.deepEqual(long, []);
});

test("no LIKE or GLOB pattern in control's SQL is over D1's 50 bytes", () => {
  const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  assert.ok(files.length > 10);
  const long = files.flatMap((f) => patterns(readFileSync(join(SRC, f), "utf8")).filter((p) => bytes(p) > D1_MAX_PATTERN_BYTES).map((p) => `${f}: ${bytes(p)} bytes`));
  assert.deepEqual(long, []);
});

test("the test harness has D1's pattern limit: 50 bytes evaluate, 51 fail as on D1", () => {
  const db = sqliteDb();
  assert.equal(Object.values(db.raw.prepare(`SELECT ? GLOB ? AS m`).get("a", "a".repeat(50))!)[0], 0);
  assert.throws(() => db.raw.prepare(`SELECT ? GLOB ? AS m`).get("a", "a".repeat(51)), /LIKE or GLOB pattern too complex/);
});

/** The text of column `col`'s definition in a CREATE TABLE: from its name to the comma (or close) at depth 0. */
function columnDef(createSql: string, col: string): string {
  const start = createSql.search(new RegExp(`(^|[\\s(,])${col} TEXT`));
  assert.ok(start >= 0, col);
  let i = createSql.indexOf(col, start);
  const from = i;
  let depth = 0;
  let quoted = false;
  for (; i < createSql.length; i++) {
    const c = createSql[i]!;
    if (c === "'") quoted = !quoted;
    else if (!quoted && c === "(") depth++;
    else if (!quoted && c === ")") {
      if (depth === 0) break;
      depth--;
    } else if (!quoted && c === "," && depth === 0) break;
  }
  return createSql.slice(from, i);
}

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const id20 = (seed: number) => Array.from({ length: 20 }, (_, i) => ALPHABET[(seed * 7 + i * 13) % 32]).join("");
/** Valid values and, for each, every one-character replacement from a set of near misses, plus each cut and extension. */
function candidates(valid: string[]): string[] {
  const swaps = ["i", "l", "o", "u", "A", "Z", "_", ":", "-", " ", "\u0000", "é", "中", "0", "z", "m", "t", "p"];
  const out = new Set<string>(valid);
  for (const v of valid) {
    for (let i = 0; i < v.length; i++) for (const c of swaps) out.add(v.slice(0, i) + c + v.slice(i + 1));
    for (let i = 0; i < v.length; i++) out.add(v.slice(0, i) + v.slice(i + 1));
    for (const c of ["0", "é", "\u0000"]) out.add(v + c), out.add(c + v);
    out.add(v.slice(0, -2) + "é");
  }
  return [...out];
}

test("0032's CHECKs accept exactly the values the old ones did (valid ids and their near misses)", () => {
  const before = sqliteDb({ before: "0032", longPatterns: true }).raw;
  const after = new DatabaseSync(":memory:"); // (the new CHECKs, without the limit, so both are compared alike)
  const now = sqliteDb().raw;
  const sqlOf = (db: DatabaseSync, t: string) => (db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(t) as { sql: string }).sql;
  const make = (src: DatabaseSync, into: DatabaseSync, t: string, cols: string[]) => into.exec(`CREATE TABLE p_${t} (${cols.map((c) => columnDef(sqlOf(src, t), c)).join(", ")})`);
  const oldDb = new DatabaseSync(":memory:");
  make(before, oldDb, "machines", ["member_area_key", "team_area_key"]);
  make(before, oldDb, "area_restores", ["area_key", "target_snapshot_id", "expected_head"]);
  make(now, after, "machines", ["member_area_key", "team_area_key"]);
  make(now, after, "area_restores", ["area_key", "target_snapshot_id", "expected_head"]);
  const accepts = (db: DatabaseSync, t: string, row: Record<string, string | null>) => {
    try {
      db.prepare(`INSERT INTO p_${t} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
      return true;
    } catch (e) {
      assert.match(String(e), /CHECK constraint failed|NOT NULL constraint failed/);
      return false;
    }
  };
  const members = [0, 1, 2].map((s) => `m:prj_${id20(s)}:mbr_${id20(s + 5)}`);
  const teams = [0, 1, 2].map((s) => `t:prj_${id20(s)}:team_${id20(s + 9)}`);
  const snaps = [0, 1, 2].map((s) => `snp_${id20(s + 3)}`);
  const cases: Array<[string, Record<string, string | null>]> = [
    ...candidates(members).map((k): [string, Record<string, string | null>] => ["machines", { member_area_key: k, team_area_key: null }]),
    ...candidates(teams).map((k): [string, Record<string, string | null>] => ["machines", { member_area_key: members[0]!, team_area_key: k }]),
    ...candidates(teams).map((k): [string, Record<string, string | null>] => ["machines", { member_area_key: null, team_area_key: k }]),
    ...candidates([...members, ...teams]).map((k): [string, Record<string, string | null>] => ["area_restores", { area_key: k, target_snapshot_id: snaps[0]!, expected_head: null }]),
    // (each snapshot column on its own, the other valid or null, so one column's check never hides the other's)
    ...candidates(snaps).map((k): [string, Record<string, string | null>] => ["area_restores", { area_key: members[0]!, target_snapshot_id: k, expected_head: null }]),
    ...candidates(snaps).map((k): [string, Record<string, string | null>] => ["area_restores", { area_key: members[0]!, target_snapshot_id: snaps[0]!, expected_head: k }]),
  ];
  let accepted = 0;
  const differ: string[] = [];
  for (const [t, row] of cases) {
    const a = accepts(oldDb, t, row);
    const b = accepts(after, t, row);
    if (a !== b) differ.push(`${t} ${JSON.stringify(row)}: old ${a}, new ${b}`);
    if (a) accepted++;
  }
  assert.deepEqual(differ, []);
  assert.ok(cases.length > 3000 && accepted >= 9 && accepted < cases.length / 4, `${cases.length} cases, ${accepted} accepted`);
});

// 0032's rewrites, restated: [the old GLOB term, the new term] for each column it changes
const A20 = "[0-9a-hjkmnp-tv-z]".repeat(20);
const segment = (c: string, at: number) => `substr(${c}, ${at}, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'`;
const noNul = (c: string) => `instr(CAST(${c} AS BLOB), x'00') = 0`;
const memberTerm = (c: string): [string, string] => [`${c} GLOB 'm:prj_${A20}:mbr_${A20}'`, `${noNul(c)} AND substr(${c}, 1, 6) = 'm:prj_' AND ${segment(c, 7)} AND substr(${c}, 27, 5) = ':mbr_' AND ${segment(c, 32)}`];
const teamTerm = (c: string): [string, string] => [`${c} GLOB 't:prj_${A20}:team_${A20}'`, `${noNul(c)} AND substr(${c}, 1, 6) = 't:prj_' AND ${segment(c, 7)} AND substr(${c}, 27, 6) = ':team_' AND ${segment(c, 33)}`];
const snapshotTerm = (c: string): [string, string] => [`${c} GLOB 'snp_${A20}'`, `${noNul(c)} AND substr(${c}, 1, 4) = 'snp_' AND ${segment(c, 5)}`];
const OLD_TERMS: Array<[string, string]> = [memberTerm("member_area_key"), teamTerm("team_area_key"), memberTerm("area_key"), teamTerm("area_key"), snapshotTerm("target_snapshot_id"), snapshotTerm("expected_head")];

test("0032 over a filled database: every row and object kept, foreign keys hold, and a live machine with its area keys is stored", async () => {
  const w = await world({ before: "0032", longPatterns: true });
  const raw = w.db.raw;
  const memberId = await addMember(w, "m@example.com", "member", { allocation: 1_000_000 });
  const allocationId = (raw.prepare(`SELECT id FROM allocations WHERE holder_id = ?`).get(memberId) as { id: string }).id;
  const live = (id: string, key = `m:${w.projectId}:${memberId}`) =>
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
      key, id, w.projectId, allocationId, memberId, T0,
    );
  await w.db.batch([live(newId("machine"))]);
  raw.prepare(`INSERT INTO area_restores (op_id, area_key, actor_member_id, target_snapshot_id, jti, state, lease_ms, created_ms) VALUES (?, ?, ?, ?, ?, 'claimed', 120000, ?)`)
    .run("o".repeat(22), `m:${w.projectId}:${newId("member")}`, memberId, newId("snapshot"), "j".repeat(22), T0);
  const counted = ["machines", "area_restores"];
  const rows = () => Object.fromEntries(counted.map((t) => [t, raw.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
  const schema = () => raw.prepare(`SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all();
  const sqlOf = () => new Map((raw.prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`).all() as Array<{ type: string; name: string; sql: string | null }>).map((r) => [`${r.type}:${r.name}`, r.sql]));
  const beforeSql = sqlOf();
  const beforeRows = rows();
  const beforeSchema = schema();
  for (const t of counted) assert.equal((beforeRows[t] as unknown[]).length, 1, t);

  applyMigrationsFrom(raw, "0032", "0033");

  assert.deepEqual(rows(), beforeRows, "every row carried, column for column");
  assert.deepEqual(schema(), beforeSchema, "every table, index and trigger kept, by name");
  // and by its SQL: only the two rebuilt tables differ, and each is its old SQL once the rewritten CHECK
  // terms are mapped back to the old GLOBs (so nothing else in a table, index or trigger changed)
  const afterSql = sqlOf();
  const changed = [...beforeSql.keys()].filter((k) => beforeSql.get(k) !== afterSql.get(k)).sort();
  assert.deepEqual(changed, ["table:area_restores", "table:machines"]);
  for (const k of changed) assert.equal(OLD_TERMS.reduce((t, [oldTerm, newTerm]) => t.replaceAll(newTerm, oldTerm), afterSql.get(k)!), beforeSql.get(k), k);
  assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);
  // with D1's limit back on, a live machine with its area keys is stored, and a bad key is still refused
  raw.limits.likePatternLength = D1_MAX_PATTERN_BYTES;
  await w.db.batch([live(newId("machine"))]);
  const bad = `m:${w.projectId}:${memberId}`.slice(0, -1) + "\u0000";
  await assert.rejects(w.db.batch([live(newId("machine"), bad)]), /CHECK constraint failed/);
});
