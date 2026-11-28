// Kept rows can't be replaced through SQLite's row identity (0033, from the Codex P2 on #125), on node:sqlite:
// - the rule (testing/kept-rows.ts): every kept table of the migrated schema is guarded, and the rule itself flags
//   a kept table without its guards (so a new kept table without them fails here);
// - the guards at work, on real rows: a REPLACE naming a kept row's rowid is refused and the row is unchanged; a row
//   at rowid -1 (which every auto insert would then meet) can't be made; an ordinary insert still works.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { newId } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { sqliteDb } from "./testing/sqlite.ts";
import { keptRowProblems, keptTables, type Column, type SchemaRow } from "./testing/kept-rows.ts";
import { T0, addMember, world } from "./testing/world.ts";

const schemaOf = (raw: DatabaseSync) => raw.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master`).all() as unknown as SchemaRow[];
const columnsOf = (raw: DatabaseSync) => (t: string) => raw.prepare(`PRAGMA table_info(${t})`).all() as unknown as Column[];

test("every kept table refuses an insert naming a kept row's identity (the rule, over the whole schema)", () => {
  const db = sqliteDb();
  const kept = keptTables(schemaOf(db.raw));
  for (const t of ["allocations", "area_restores", "credential_check_quota", "credential_events", "credit_events", "launch_rates", "ledger_entries", "machine_accruals", "members", "stripe_customers", "stripe_events", "teams"])
    assert.ok(kept.includes(t), `${t} is a kept table`);
  assert.deepEqual(keptRowProblems(schemaOf(db.raw), columnsOf(db.raw)), []);
});

test("the rule flags a kept table without its guards, by kind", () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE a (k TEXT PRIMARY KEY);
    CREATE TRIGGER a_kept BEFORE DELETE ON a BEGIN SELECT RAISE(ABORT, 'kept'); END;
    CREATE TABLE b (k TEXT PRIMARY KEY);
    CREATE TRIGGER b_kept BEFORE DELETE ON b BEGIN SELECT RAISE(ABORT, 'kept'); END;
    CREATE TRIGGER b_rowid_kept BEFORE INSERT ON b WHEN EXISTS (SELECT 1 FROM b WHERE rowid = NEW.rowid) BEGIN SELECT RAISE(ABORT, 'x'); END;
    CREATE TABLE c (seq INTEGER PRIMARY KEY);
    CREATE TRIGGER c_kept BEFORE DELETE ON c BEGIN SELECT RAISE(ABORT, 'kept'); END;
    CREATE TABLE d (k TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TRIGGER d_kept BEFORE DELETE ON d BEGIN SELECT RAISE(ABORT, 'kept'); END;
    CREATE TABLE e (k TEXT PRIMARY KEY);
    CREATE TRIGGER e_kept BEFORE DELETE ON e BEGIN SELECT RAISE(ABORT, 'kept'); END;
    CREATE TRIGGER e_rowid_kept BEFORE INSERT ON e WHEN EXISTS (SELECT 1 FROM e WHERE rowid = NEW.rowid) BEGIN SELECT 1; END;
    CREATE TRIGGER e_rowid_positive AFTER INSERT ON e WHEN NEW.rowid <= 0 BEGIN SELECT RAISE(ABORT, 'x'); END;
    CREATE TABLE f (k TEXT PRIMARY KEY);
    CREATE TRIGGER f_gone BEFORE DELETE ON f WHEN OLD.k = 'x' BEGIN SELECT 1; END;
  `);
  assert.deepEqual(keptRowProblems(schemaOf(raw), columnsOf(raw)), [
    "a: no BEFORE INSERT guard on its rowid",
    "a: no AFTER INSERT guard keeping its rowid positive",
    "b: no AFTER INSERT guard keeping its rowid positive",
    "c: no BEFORE INSERT guard on its key seq",
    "e: no BEFORE INSERT guard on its rowid",
  ]);
});

test("the guards at work: a kept row's rowid can't be reused, no row sits at -1, and ordinary inserts still work", async () => {
  const w = await world();
  const raw = w.db.raw;
  const member = await addMember(w, "kept@example.com");
  const team = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms) VALUES (?, ?, 'credit', 5, 'PO 1', ?)`, newId("creditEvent"), w.orgId, T0),
  ]);
  for (const t of ["members", "allocations", "teams", "credit_events"]) {
    const cols = (raw.prepare(`PRAGMA table_info(${t})`).all() as unknown as Column[]).map((c) => c.name).join(", ");
    const before = raw.prepare(`SELECT rowid, * FROM ${t} ORDER BY rowid`).all();
    assert.ok(before.length > 0, `${t} has a row`);
    // the same row again, under its own rowid: REPLACE would delete and re-insert it, firing no delete trigger
    for (const form of ["INSERT OR REPLACE INTO", "REPLACE INTO"])
      assert.throws(() => raw.exec(`${form} ${t} (rowid, ${cols}) SELECT rowid, ${cols} FROM ${t} ORDER BY rowid LIMIT 1`), new RegExp(`a kept row is never replaced \\(${t}\\)`), `${t} ${form}`);
    assert.deepEqual(raw.prepare(`SELECT rowid, * FROM ${t} ORDER BY rowid`).all(), before, `${t} unchanged`);
  }
  // credential_events' rowid is its key: an insert naming a kept id is refused, and an auto id still works
  const ce = (id: number | null) => raw.prepare(`INSERT INTO credential_events (id, org_id, provider, credential_id, credential_version, kind, fingerprint, status, actor, at_ms) VALUES (?, ?, 'runpod', 'crd_${"a".repeat(20)}', 1, 'check', '${"0".repeat(16)}', 'ok', NULL, ?)`).run(id, w.orgId, T0);
  ce(null);
  const kept = (raw.prepare(`SELECT id FROM credential_events`).get() as { id: number }).id;
  assert.throws(() => raw.prepare(`INSERT OR REPLACE INTO credential_events (id, org_id, provider, credential_id, credential_version, kind, fingerprint, status, actor, at_ms) SELECT id, org_id, provider, credential_id, credential_version, kind, fingerprint, 'error', actor, at_ms FROM credential_events WHERE id = ?`).run(kept), /a kept row is never replaced \(credential_events\)/);
  assert.equal((raw.prepare(`SELECT status FROM credential_events WHERE id = ?`).get(kept) as { status: string }).status, "ok");
  ce(kept + 1);
  ce(null);
  assert.equal((raw.prepare(`SELECT count(*) AS n FROM credential_events`).get() as { n: number }).n, 3);
  // a row at rowid -1 can't be made (else every auto insert, which sees NEW.rowid as -1, would meet it)
  assert.throws(() => raw.prepare(`INSERT INTO members (rowid, id, project_id, email, role, status, created_ms) VALUES (-1, ?, ?, 'neg@example.com', 'member', 'invited', ?)`).run(newId("member"), w.projectId, T0), /a row's rowid is positive \(members\)/);
  assert.throws(() => raw.prepare(`INSERT INTO teams (rowid, id, project_id, name, created_ms) VALUES (0, ?, ?, 'Z', ?)`).run(newId("team"), w.projectId, T0), /a row's rowid is positive \(teams\)/);
  // ordinary inserts (SQLite choosing the rowid) still work
  await addMember(w, "later@example.com");
  assert.equal((raw.prepare(`SELECT count(*) AS n FROM members WHERE id <> ?`).get(member) as { n: number }).n, 1);
});
