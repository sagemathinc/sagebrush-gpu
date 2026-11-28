// The kept-row guards (0033) on the repo's pinned local D1 (Miniflare): the same rule over D1's own schema, and
// the guards at work there (a REPLACE naming a kept row's rowid refused and the row unchanged; no row at rowid -1;
// an ordinary insert, where NEW.rowid is -1 in the guard, still works).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newId } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like, type Db } from "./db.ts";
import { keptRowProblems, keptTables, type Column, type SchemaRow } from "./testing/kept-rows.ts";

const T = 1_800_000_000_000;
const ORG = `org_${"k".repeat(20)}`;
const PRJ = `prj_${"k".repeat(20)}`;
let mf: StartedWorker;
let db: Db;

before(async () => {
  mf = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  db = d1Db((await mf.mf.getD1Database("DB")) as unknown as D1Like);
  await db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Org', 'resold', 0, ?, 0)`, ORG, T),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'P', ?, ?, 0, ?)`, PRJ, ORG, T, T + 86_400_000, T),
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, newId("team"), PRJ, T),
  ]);
});
after(async () => mf?.dispose());

test("D1: every kept table is guarded (the rule over D1's own schema)", async () => {
  const schema = await db.all<SchemaRow>(`SELECT type, name, tbl_name, sql FROM sqlite_master`, []);
  const cols = new Map<string, Column[]>();
  for (const t of keptTables(schema)) cols.set(t, await db.all<Column>(`SELECT name, type, pk FROM pragma_table_info(?)`, [t]));
  assert.ok(keptTables(schema).includes("ledger_entries"));
  assert.deepEqual(keptRowProblems(schema, (t) => cols.get(t) ?? []), []);
});

test("D1: a kept row's rowid can't be reused, no row sits at -1, and an ordinary insert still works", async () => {
  const one = async (sql: string) => (await db.all<{ n: number }>(sql, []))[0]!.n;
  const before = await db.all(`SELECT rowid, * FROM teams ORDER BY rowid`, []);
  await assert.rejects(db.batch([stmt(`INSERT OR REPLACE INTO teams (rowid, id, project_id, name, created_ms) SELECT rowid, id, project_id, name, created_ms FROM teams ORDER BY rowid LIMIT 1`)]), /a kept row is never replaced \(teams\)/);
  assert.deepEqual(await db.all(`SELECT rowid, * FROM teams ORDER BY rowid`, []), before);
  await assert.rejects(db.batch([stmt(`INSERT INTO teams (rowid, id, project_id, name, created_ms) VALUES (-1, ?, ?, 'Z', ?)`, newId("team"), PRJ, T)]), /a row's rowid is positive \(teams\)/);
  await db.batch([stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'U', ?)`, newId("team"), PRJ, T)]);
  assert.equal(await one(`SELECT count(*) AS n FROM teams`), 2);
});
