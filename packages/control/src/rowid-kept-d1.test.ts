// The kept-row guards (0033) on the repo's pinned local D1 (Miniflare): the same rule over D1's own schema, and the
// guards at work there, money rows included (an insert meeting a kept row's rowid or unique key refused and the row
// unchanged; an UPDATE OR REPLACE moving a row onto another's rowid or key refused; no row at rowid -1; ordinary
// writes, where NEW.rowid is -1 in the guard, still work, the check quota's count among them).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newId } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like, type Db } from "./db.ts";
import { keptRowProblems, keptTables, type Column, type SchemaRow } from "./testing/kept-rows.ts";
import { reserveCheck } from "./credential-assurance.ts";

const T = 1_800_000_000_000;
const ORG = `org_${"k".repeat(20)}`;
const PRJ = `prj_${"k".repeat(20)}`;
const MEM = `mem_${"k".repeat(20)}`;
const ALLOC = `alc_${"k".repeat(20)}`;
const ENTRY = newId("ledgerEntry");
let mf: StartedWorker;
let db: Db;

before(async () => {
  mf = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  db = d1Db((await mf.mf.getD1Database("DB")) as unknown as D1Like);
  await db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Org', 'resold', 0, ?, 0)`, ORG, T),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'P', ?, ?, 0, ?)`, PRJ, ORG, T, T + 86_400_000, T),
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Blue', ?)`, newId("team"), PRJ, T),
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Red', ?)`, newId("team"), PRJ, T),
    stmt(`INSERT INTO members (id, project_id, email, role, status, created_ms) VALUES (?, ?, 'kept@example.com', 'member', 'invited', ?)`, MEM, PRJ, T),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'member', ?, 0, ?)`, ALLOC, PRJ, MEM, T),
    stmt(`INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, note, created_ms)
          VALUES (?, ?, ?, ?, 'adjustment', ?, 0, 0, -500, 0, -500, 'refund', ?)`, ENTRY, ORG, PRJ, ALLOC, T, T),
  ]);
});
after(async () => mf?.dispose());

const all = (sql: string, ...a: Array<string | number>) => db.all<Record<string, unknown>>(sql, a);

test("D1: every kept table has its guards (the rule over D1's own schema)", async () => {
  const schema = await db.all<SchemaRow>(`SELECT type, name, tbl_name, sql FROM sqlite_master`, []);
  const cols = new Map<string, Column[]>();
  const lists = new Map<string, { name: string; unique: number }[]>();
  const terms = new Map<string, string[]>();
  for (const t of keptTables(schema)) {
    cols.set(t, await db.all<Column>(`SELECT name, type, pk FROM pragma_table_info(?)`, [t]));
    const l = await db.all<{ name: string; unique: number }>(`SELECT name, "unique" FROM pragma_index_list(?)`, [t]);
    lists.set(t, l);
    for (const i of l) terms.set(i.name, (await db.all<{ name: string; key: number }>(`SELECT name, key FROM pragma_index_xinfo(?)`, [i.name])).filter((c) => c.key).map((c) => c.name));
  }
  assert.ok(keptTables(schema).includes("ledger_entries"));
  assert.deepEqual(keptRowProblems(schema, (t) => cols.get(t) ?? [], { list: (t) => lists.get(t) ?? [], terms: (i) => terms.get(i) ?? [] }), []);
});

test("D1: inserts and updates meeting a kept row are refused (money rows included), and the rows are unchanged", async () => {
  const cases: Array<[string, string, RegExp]> = [
    ["ledger_entries", `INSERT OR REPLACE INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, note, created_ms)
      VALUES ('${ENTRY}', '${ORG}', '${PRJ}', '${ALLOC}', 'adjustment', ${T}, 0, 0, 500, 0, 500, 'refund', ${T})`, /ledger_entries_id: id/],
    ["members", `INSERT OR REPLACE INTO members (id, project_id, email, role, status, created_ms) VALUES ('${newId("member")}', '${PRJ}', 'kept@example.com', 'owner', 'invited', ${T})`, /members_project_id_email/],
    ["teams", `INSERT OR REPLACE INTO teams (rowid, id, project_id, name, created_ms) SELECT rowid, id, project_id, name, created_ms FROM teams ORDER BY rowid LIMIT 1`, /a kept row is never replaced/],
    ["teams", `UPDATE OR REPLACE teams SET name = 'blue' WHERE name = 'Red'`, /teams_live_name/],
    ["teams", `UPDATE OR REPLACE teams SET rowid = (SELECT max(rowid) FROM teams) WHERE name = 'Blue'`, /a row's rowid never changes \(teams\)/],
  ];
  for (const [t, sql, re] of cases) {
    const before = await all(`SELECT rowid, * FROM ${t} ORDER BY rowid`);
    await assert.rejects(db.batch([stmt(sql)]), re, sql.slice(0, 60));
    assert.deepEqual(await all(`SELECT rowid, * FROM ${t} ORDER BY rowid`), before, `${t} unchanged`);
  }
  await assert.rejects(db.batch([stmt(`INSERT INTO teams (rowid, id, project_id, name, created_ms) VALUES (-1, ?, ?, 'Z', ?)`, newId("team"), PRJ, T)]), /a row's rowid is positive \(teams\)/);
  // (Codex P2 on #143: an integer key stays positive too; an auto insert after the refusal still works)
  const ce = (id: number | null) => stmt(`INSERT INTO credential_events (id, org_id, provider, credential_id, credential_version, kind, fingerprint, status, actor, at_ms) VALUES (?, ?, 'runpod', 'crd_${"a".repeat(20)}', 1, 'check', '${"0".repeat(16)}', 'ok', NULL, ?)`, id, ORG, T);
  await assert.rejects(db.batch([ce(-1)]), /a row's key is positive \(credential_events\)/);
  await db.batch([ce(null)]);
  assert.deepEqual((await all(`SELECT count(*) AS n, min(id) AS lo FROM credential_events`))[0], { n: 1, lo: 1 });
});

test("D1: ordinary writes still work: an insert, a rename, and the check quota counting", async () => {
  await db.batch([stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Green', ?)`, newId("team"), PRJ, T)]);
  await db.batch([stmt(`UPDATE teams SET name = 'Teal' WHERE name = 'Green'`)]);
  for (let i = 0; i < 3; i++) assert.equal(await reserveCheck(db, ORG, T), true);
  assert.equal((await all(`SELECT used FROM credential_check_quota WHERE org_id = ?`, ORG))[0]!["used"], 3);
  await assert.rejects(db.batch([stmt(`INSERT OR REPLACE INTO credential_check_quota (org_id, window_start_ms, used) VALUES (?, ?, 1)`, ORG, T - (T % 3_600_000))]), /credential_check_quota_org_id_window_start_ms/);
  assert.equal((await all(`SELECT used FROM credential_check_quota WHERE org_id = ?`, ORG))[0]!["used"], 3);
});
