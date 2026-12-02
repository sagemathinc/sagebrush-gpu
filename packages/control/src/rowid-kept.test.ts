// Kept rows can't be replaced through a conflict (0033: the Codex P2 on #125, SEC's H1 and H2 on #143), on node:sqlite:
// - the rule (testing/kept-rows.ts): every kept table of the migrated schema has its guards, and the rule itself
//   flags each kind of missing guard (so a new kept table, or a new unique key, without them fails here);
// - the guards at work, on real rows (money rows with their real values): an insert meeting a kept row's rowid or a
//   unique key (REPLACE, INSERT OR REPLACE) is refused and the row unchanged; an UPDATE OR REPLACE moving a row onto
//   another's rowid or key is refused and both rows unchanged; no row sits at rowid -1 or 0; ordinary writes work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { newId } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { sqliteDb } from "./testing/sqlite.ts";
import { keptRowProblems, keptTables, type Column, type IndexReader, type SchemaRow } from "./testing/kept-rows.ts";
import { T0, addMember, world } from "./testing/world.ts";
import { CHECKS_PER_HOUR, reserveCheck } from "./credential-assurance.ts";

const schemaOf = (raw: DatabaseSync) => raw.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master`).all() as unknown as SchemaRow[];
const columnsOf = (raw: DatabaseSync) => (t: string) => raw.prepare(`PRAGMA table_info(${t})`).all() as unknown as Column[];
const indexesOf = (raw: DatabaseSync): IndexReader => ({
  list: (t) => raw.prepare(`PRAGMA index_list(${t})`).all() as unknown as { name: string; unique: number }[],
  terms: (i) => (raw.prepare(`PRAGMA index_xinfo(${i})`).all() as unknown as { key: number; name: string }[]).filter((c) => c.key).map((c) => c.name),
});
const problems = (raw: DatabaseSync) => keptRowProblems(schemaOf(raw), columnsOf(raw), indexesOf(raw));

test("every kept table refuses each way a statement can meet a kept row (the rule, over the whole schema)", () => {
  const db = sqliteDb();
  const kept = keptTables(schemaOf(db.raw));
  for (const t of ["allocations", "area_restores", "credential_check_quota", "credential_events", "credit_events", "launch_rates", "ledger_entries", "machine_accruals", "members", "stripe_customers", "stripe_events", "teams"])
    assert.ok(kept.includes(t), `${t} is a kept table`);
  assert.deepEqual(problems(db.raw), []);
});

test("the rule flags each missing guard, by kind", () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE a (k TEXT PRIMARY KEY);
    CREATE TRIGGER a_kept BEFORE DELETE ON a BEGIN SELECT RAISE(ABORT, 'kept'); END;
    CREATE TRIGGER a_frozen BEFORE UPDATE ON a BEGIN SELECT RAISE(ABORT, 'frozen'); END;
    CREATE TABLE c (seq INTEGER PRIMARY KEY);
    CREATE TRIGGER c_kept BEFORE DELETE ON c BEGIN SELECT RAISE(ABORT, 'kept'); END;
    CREATE TABLE e (seq INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TRIGGER e_kept BEFORE DELETE ON e BEGIN SELECT RAISE(ABORT, 'kept'); END;
    CREATE TRIGGER e_frozen BEFORE UPDATE ON e BEGIN SELECT RAISE(ABORT, 'frozen'); END;
    CREATE TRIGGER e_seq_kept BEFORE INSERT ON e WHEN NEW.seq IS NOT NULL AND EXISTS (SELECT 1 FROM e WHERE seq = NEW.seq) BEGIN SELECT RAISE(ABORT, 'x'); END;
    CREATE TRIGGER c_frozen BEFORE UPDATE ON c BEGIN SELECT RAISE(ABORT, 'frozen'); END;
    CREATE TABLE d (k TEXT PRIMARY KEY, n TEXT, gone INTEGER) WITHOUT ROWID;
    CREATE UNIQUE INDEX d_live ON d (lower(n)) WHERE gone IS NULL;
    CREATE TRIGGER d_kept BEFORE DELETE ON d BEGIN SELECT RAISE(ABORT, 'kept'); END;
    CREATE TABLE f (k TEXT PRIMARY KEY);
    CREATE TRIGGER f_gone BEFORE DELETE ON f WHEN OLD.k = 'x' BEGIN SELECT 1; END;
  `);
  assert.deepEqual(problems(raw), [
    "a: no BEFORE INSERT guard on its rowid",
    "a: no AFTER INSERT guard keeping its rowid positive",
    "a: missing a_k_kept",
    "c: no BEFORE INSERT guard on its key seq",
    "c: no AFTER INSERT guard keeping its key seq positive",
    "d: missing d_k_kept",
    "d: missing d_k_moved",
    "d: missing d_live_kept",
    "d: missing d_live_moved",
    "d: missing d_key_fixed",
    "e: no AFTER INSERT guard keeping its key seq positive",
  ]);
  // a guard present but not the generated text (here: refusing nothing) is still missing
  raw.exec(`CREATE TRIGGER a_k_kept BEFORE INSERT ON a WHEN EXISTS (SELECT 1 FROM a WHERE k = NEW.k) BEGIN SELECT 1; END;`);
  assert.ok(problems(raw).includes("a: missing a_k_kept"));
});

test("H1: an insert meeting a kept row's unique key is refused, money rows included, and the row is unchanged", async () => {
  const w = await world();
  const raw = w.db.raw;
  const member = await addMember(w, "kept@example.com", "member", { allocation: 1_000 });
  const alloc = (raw.prepare(`SELECT id FROM allocations WHERE holder_id = ?`).get(member) as { id: string }).id;
  const team = newId("team");
  const credit = newId("creditEvent");
  const entry = newId("ledgerEntry");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Blue', ?)`, team, w.projectId, T0),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms) VALUES (?, ?, 'credit', 500, 'PO 1', ?)`, credit, w.orgId, T0),
    stmt(`INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, note, created_ms)
          VALUES (?, ?, ?, ?, 'adjustment', ?, 0, 0, -500, 0, -500, 'refund', ?)`, entry, w.orgId, w.projectId, alloc, T0, T0),
  ]);
  const snap = (t: string) => raw.prepare(`SELECT rowid, * FROM ${t} ORDER BY rowid`).all();
  const cases: Array<[string, string, RegExp]> = [
    ["ledger_entries", `INSERT OR REPLACE INTO ledger_entries (id, org_id, project_id, allocation_id, kind, period_start_ms, seconds, margin_bps, provider_cost, margin, total, note, created_ms)
      VALUES ('${entry}', '${w.orgId}', '${w.projectId}', '${alloc}', 'adjustment', ${T0}, 0, 0, 500, 0, 500, 'refund', ${T0})`, /a kept row is never replaced \(ledger_entries_id: id\)/],
    ["credit_events", `REPLACE INTO credit_events (id, org_id, kind, amount, reference, created_ms) VALUES ('${credit}', '${w.orgId}', 'credit', 5000, 'PO 1', ${T0})`, /credit_events_id: id|a credit reference is used once per organization/],
    ["members", `INSERT OR REPLACE INTO members (id, project_id, email, role, status, created_ms) VALUES ('${newId("member")}', '${w.projectId}', 'kept@example.com', 'owner', 'invited', ${T0})`, /members_project_id_email: project_id, email/],
    ["members", `INSERT OR REPLACE INTO members (id, project_id, email, role, status, created_ms) VALUES ('${member}', '${w.projectId}', 'other@example.com', 'owner', 'invited', ${T0})`, /members_id: id|members_project_id_email/],
    ["teams", `INSERT OR REPLACE INTO teams (id, project_id, name, created_ms) VALUES ('${newId("team")}', '${w.projectId}', 'BLUE', ${T0})`, /teams_live_name: project_id, lower\(name\)/],
    ["teams", `INSERT OR REPLACE INTO teams (id, project_id, name, created_ms) VALUES ('${team}', '${w.projectId}', 'Red', ${T0})`, /teams_id(_project_id)?: id/],
  ];
  for (const [t, sql, re] of cases) {
    const before = snap(t);
    assert.throws(() => raw.exec(sql), re, sql.slice(0, 60));
    assert.deepEqual(snap(t), before, `${t} unchanged`);
  }
  // the quota: a REPLACE can't reset an hour's count
  for (let i = 0; i < 3; i++) assert.equal(await reserveCheck(w.db, w.orgId, T0), true);
  assert.throws(() => raw.prepare(`INSERT OR REPLACE INTO credential_check_quota (org_id, window_start_ms, used) VALUES (?, ?, 1)`).run(w.orgId, T0 - (T0 % 3_600_000)), /credential_check_quota_org_id_window_start_ms: org_id, window_start_ms/);
  assert.equal((raw.prepare(`SELECT used FROM credential_check_quota WHERE org_id = ?`).get(w.orgId) as { used: number }).used, 3);
});

test("H2: an UPDATE OR REPLACE moving a row onto another's rowid or key is refused, and both rows are unchanged", async () => {
  const w = await world();
  const raw = w.db.raw;
  await addMember(w, "one@example.com");
  await addMember(w, "two@example.com");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Blue', ?)`, newId("team"), w.projectId, T0),
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Red', ?)`, newId("team"), w.projectId, T0),
    stmt(`INSERT INTO credential_check_quota (org_id, window_start_ms, used) VALUES (?, 0, 9)`, w.orgId),
    stmt(`INSERT INTO credential_check_quota (org_id, window_start_ms, used) VALUES (?, 3600000, 7)`, w.orgId),
  ]);
  const snap = (t: string) => raw.prepare(`SELECT rowid, * FROM ${t} ORDER BY rowid`).all();
  const cases: Array<[string, string, RegExp]> = [
    // (SEC's reproduction: o1's quota row moved onto o2's rowid, deleting it)
    ["credential_check_quota", `UPDATE OR REPLACE credential_check_quota SET rowid = (SELECT max(rowid) FROM credential_check_quota), used = used + 1 WHERE window_start_ms = 0`, /a row's rowid never changes \(credential_check_quota\)/],
    ["members", `UPDATE OR REPLACE members SET rowid = (SELECT max(rowid) FROM members) WHERE email = 'one@example.com'`, /a row's rowid never changes \(members\)/],
    ["teams", `UPDATE OR REPLACE teams SET name = 'blue' WHERE name = 'Red'`, /an update never meets another kept row \(teams_live_name: project_id, lower\(name\)\)/],
    ["teams", `UPDATE OR REPLACE teams SET rowid = rowid + 1 WHERE name = 'Blue'`, /a row's rowid never changes \(teams\)/],
    ["allocations", `UPDATE OR REPLACE allocations SET rowid = (SELECT max(rowid) FROM allocations) WHERE rowid = (SELECT min(rowid) FROM allocations)`, /a row's rowid never changes \(allocations\)/],
  ];
  for (const [t, sql, re] of cases) {
    const before = snap(t);
    assert.throws(() => raw.exec(sql), re, sql.slice(0, 60));
    assert.deepEqual(snap(t), before, `${t} unchanged`);
  }
});

test("no row sits at rowid -1 or 0, and ordinary writes still work (inserts, the quota's count, renames)", async () => {
  const w = await world();
  const raw = w.db.raw;
  assert.throws(() => raw.prepare(`INSERT INTO members (rowid, id, project_id, email, role, status, created_ms) VALUES (-1, ?, ?, 'neg@example.com', 'member', 'invited', ?)`).run(newId("member"), w.projectId, T0), /a row's rowid is positive \(members\)/);
  assert.throws(() => raw.prepare(`INSERT INTO teams (rowid, id, project_id, name, created_ms) VALUES (0, ?, ?, 'Z', ?)`).run(newId("team"), w.projectId, T0), /a row's rowid is positive \(teams\)/);
  // credential_events' rowid is its key: an insert naming a kept id is refused; an auto id, or a new one, works
  const ce = (id: number | null) => raw.prepare(`INSERT INTO credential_events (id, org_id, provider, credential_id, credential_version, kind, fingerprint, status, actor, at_ms) VALUES (?, ?, 'runpod', 'crd_${"a".repeat(20)}', 1, 'check', '${"0".repeat(16)}', 'ok', NULL, ?)`).run(id, w.orgId, T0);
  ce(null);
  const kept = (raw.prepare(`SELECT id FROM credential_events`).get() as { id: number }).id;
  assert.throws(() => raw.prepare(`INSERT OR REPLACE INTO credential_events (id, org_id, provider, credential_id, credential_version, kind, fingerprint, status, actor, at_ms) SELECT id, org_id, provider, credential_id, credential_version, kind, fingerprint, 'error', actor, at_ms FROM credential_events WHERE id = ?`).run(kept), /a kept row is never replaced \(credential_events\)/);
  assert.equal((raw.prepare(`SELECT status FROM credential_events WHERE id = ?`).get(kept) as { status: string }).status, "ok");
  ce(kept + 1);
  ce(null);
  assert.equal((raw.prepare(`SELECT count(*) AS n FROM credential_events`).get() as { n: number }).n, 3);
  // (Codex P2 on #143: an auto insert sees NEW.id as -1 in a BEFORE trigger, so no row may sit at a key <= 0)
  for (const id of [-1, 0]) assert.throws(() => ce(id), /a row's key is positive \(credential_events\)/, `credential event at ${id}`);
  assert.equal((raw.prepare(`SELECT count(*) AS n FROM credential_events WHERE id <= 0`).get() as { n: number }).n, 0);
  ce(null);
  assert.equal((raw.prepare(`SELECT count(*) AS n FROM credential_events`).get() as { n: number }).n, 4, "an auto insert after the refusals");
  // the quota still counts to its cap, hour by hour
  let granted = 0;
  for (let i = 0; i < 200; i++) granted += (await reserveCheck(w.db, w.orgId, T0)) ? 1 : 0;
  assert.equal(granted, CHECKS_PER_HOUR, "exactly the cap, then refused");
  assert.equal(await reserveCheck(w.db, w.orgId, T0 + 3_600_000), true, "a new hour");
  // ordinary inserts and a rename
  await addMember(w, "later@example.com");
  const t = newId("team");
  await w.db.batch([stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'Green', ?)`, t, w.projectId, T0)]);
  raw.prepare(`UPDATE teams SET name = 'Teal' WHERE id = ?`).run(t);
  assert.equal((raw.prepare(`SELECT name FROM teams WHERE id = ?`).get(t) as { name: string }).name, "Teal");
});
