import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { PROVIDER_IDS, newId } from "@sbgpu/api";
import { accrueBefore0038 } from "./testing/accrue-before-0038.ts";
import { recordContainerId, recordContainerIntent } from "./container.ts";
import { stmt } from "./db.ts";
import { MIGRATIONS_DIR, applyMigrationsFrom, sqliteDb } from "./testing/sqlite.ts";
import { T0, addMember, world } from "./testing/world.ts";

// 0031: 'vast' is a provider control knows, wherever a provider is checked, and container mode
// only. Each table's CHECK is shown admitting it against the same row for a provider that is never
// one ('lambda'), with foreign keys off, so it's the provider CHECK that decides and nothing else.

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** One row per table that checks a provider, for provider `p`. */
function inserts(db: ReturnType<typeof sqliteDb>): Array<[string, (p: string) => void]> {
  let n = 0;
  const id = (prefix: string) => `${prefix}_${String(++n).padStart(20, "0")}`;
  return [
    ["machines", (p) => db.raw.prepare(`INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, created_ms)
       VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, 'prj_x', 'alc_x', 'mem_x', ?, 'L4', 1, 'machine-4242', 'starting', 0)`).run(id("mch"), p)],
    ["machine_accruals", (p) => db.raw.prepare(`INSERT INTO machine_accruals (machine_id, incarnation, provider, provider_cost_per_hour, margin_bps, start_ms) VALUES (?, 1, ?, 100, 0, 0)`).run(id("mch"), p)],
    ["availability_observations", (p) => db.raw.prepare(`INSERT INTO availability_observations (provider, gpu_type, gpu_count, data_center, country, observed_ms, source, outcome)
       VALUES (?, 'L4', 1, 'machine-4242', 'SE', 0, 'listing', 'unknown')`).run(p)],
    ["provider_credentials", (p) => db.raw.prepare(`INSERT INTO provider_credentials (id, org_id, provider, version, sealed, nonce, kek_version, fingerprint, status, last_checked_ms, set_by, set_ms)
       VALUES (?, 'org_v', ?, 1, ?, ?, 'k1', '0123456789abcdef', 'ok', 0, 'usr_x', 0)`).run(id("crd"), p, "A".repeat(24), "A".repeat(16))],
    ["credential_events", (p) => db.raw.prepare(`INSERT INTO credential_events (org_id, provider, credential_id, credential_version, kind, fingerprint, status, actor, at_ms)
       VALUES ('org_v', ?, 'crd_00000000000000000000', 1, 'set', '0123456789abcdef', NULL, 'usr_x', 0)`).run(p)],
    ["launches (container)", (p) => db.raw.prepare(`INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, outcome, next_ms, created_ms)
       VALUES (?, 1, 'container', ?, ?, 'ours', 'platform', 'creating', 0, 0)`).run(id("mch"), p, sha("a"))],
    ["sweep_attempts", (p) => db.raw.prepare(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES (?, ?, 1, 0)`).run(p, id("pod"))],
  ];
}

test("0031: every table that checks a provider admits 'vast', and still refuses a provider that isn't one", () => {
  assert.ok((PROVIDER_IDS as readonly string[]).includes("vast"));
  const db = sqliteDb();
  db.raw.exec("PRAGMA foreign_keys = OFF");
  // (a byok organization, so the credential row's own trigger passes and its provider CHECK decides)
  db.raw.prepare(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms) VALUES ('org_v', 'O', 'byok', 0, 0)`).run();
  for (const [table, insert] of inserts(db)) {
    insert("vast");
    assert.throws(() => insert("lambda"), /CHECK constraint failed/, table);
  }
});

test("0031: Vast is container mode only: a VM launch still refuses it", () => {
  const db = sqliteDb();
  db.raw.exec("PRAGMA foreign_keys = OFF");
  const vm = (p: string, m: string) =>
    db.raw.prepare(`INSERT INTO launches (machine_id, incarnation, mode, provider, nonce_sha256, boot_script_sha256, agent_sha256, account_kind, outcome, next_ms, created_ms)
       VALUES (?, 1, 'vm', ?, ?, ?, ?, 'platform', 'creating', 0, 0)`).run(m, p, sha("n"), sha("s"), sha("a"));
  vm("shadeform", "mch_00000000000000000001");
  assert.throws(() => vm("vast", "mch_00000000000000000002"), /CHECK constraint failed/);
});

test("0031: every provider CHECK in the schema lists 'vast' (except VM mode's), and the same tables as before check one", () => {
  const db = sqliteDb();
  const tables = db.raw.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%provider IN (%'").all() as Array<{ name: string; sql: string }>;
  assert.deepEqual(tables.map((t) => t.name).sort(), ["availability_observations", "machine_accruals", "machines", "launches", "provider_credentials", "credential_events", "sweep_attempts"].sort());
  for (const t of tables) {
    const lists = [...t.sql.matchAll(/provider IN \(([^)]*)\)/g)].map((m) => m[1]!);
    for (const l of lists) assert.equal(l.includes("'vast'"), !(t.name === "launches" && l.includes("'shadeform'")), `${t.name}: ${l}`);
  }
});

test("0031 over a filled database: every row, index and trigger is kept, foreign keys hold, and the triggers still fire", async () => {
  const w = await world({ before: "0031", longPatterns: true });
  const raw = w.db.raw;
  // fill the older schema through the app: a member's machine, its container launch (rate, token),
  // its id batch (the accrual), billed minutes (ledger entries), and rows in the other checked tables
  const memberId = await addMember(w, "m@example.com", "member", { allocation: 1_000_000 });
  const allocationId = (raw.prepare(`SELECT id FROM allocations WHERE holder_id = ?`).get(memberId) as { id: string }).id;
  const machineId = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
      `m:${w.projectId}:${memberId}`, machineId, w.projectId, allocationId, memberId, T0,
    ),
  ]);
  await recordContainerIntent(w.db, { machineId, incarnation: 1, agentSha256: sha("agent"), credentialKind: "ours", rate: { providerCostPerHour: 590_000, marginBps: 3000 }, createdMs: T0, tokenSha256: sha("token") });
  assert.equal(await recordContainerId(w.db, machineId, 1, "pod-1"), "recorded");
  await accrueBefore0038(w.db, T0 + 5 * 60_000);
  raw.prepare(`INSERT INTO availability_observations (provider, gpu_type, gpu_count, data_center, country, observed_ms, source, outcome) VALUES ('runpod', 'A40', 1, 'EU-SE-1', 'SE', ?, 'listing', 'unknown')`).run(T0);
  raw.prepare(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'pod-9', 2, ?)`).run(T0);
  const counted = ["machines", "machine_accruals", "launches", "launch_rates", "boot_tokens", "ledger_entries", "availability_observations", "sweep_attempts"];
  const rows = () => Object.fromEntries(counted.map((t) => [t, raw.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
  const schema = () => raw.prepare(`SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all();
  const sqlOf = () => new Map((raw.prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`).all() as Array<{ type: string; name: string; sql: string | null }>).map((r) => [`${r.type}:${r.name}`, r.sql]));
  const beforeSql = sqlOf();
  const before = rows();
  const beforeSchema = schema();
  for (const t of ["machines", "machine_accruals", "launches", "ledger_entries"]) assert.ok((before[t] as unknown[]).length > 0, `${t} has rows to carry`);

  raw.exec("PRAGMA foreign_keys = ON");
  applyMigrationsFrom(raw, "0031", "0032");

  assert.deepEqual(rows(), before, "every row carried, column for column");
  assert.deepEqual(schema(), beforeSchema, "every table, index and trigger kept, by name");
  // and by its SQL: every object's text is exactly as before, except the 7 tables whose provider CHECK admits
  // vast, and those differ only by ", 'vast'" and their comments (so no CHECK, NOT NULL, DEFAULT, STRICT,
  // UNIQUE, partial index or trigger body can be lost in the rebuild unseen)
  const afterSql = sqlOf();
  const changed = [...beforeSql.keys()].filter((k) => beforeSql.get(k) !== afterSql.get(k)).sort();
  assert.deepEqual(changed, ["table:availability_observations", "table:credential_events", "table:launches", "table:machine_accruals", "table:machines", "table:provider_credentials", "table:sweep_attempts"]);
  for (const k of changed) assert.equal(withoutComments(afterSql.get(k)!).replaceAll(", 'vast'", ""), withoutComments(beforeSql.get(k)!), k);
  assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);
  // the triggers still fire on the rebuilt tables: an accrual is never deleted; a launch's mode is fixed
  assert.throws(() => raw.prepare(`DELETE FROM machine_accruals WHERE machine_id = ?`).run(machineId), /accrual/i);
  assert.throws(() => raw.prepare(`UPDATE launches SET mode = 'vm' WHERE machine_id = ?`).run(machineId), /mode/i);
  // and a foreign key into a rebuilt table still refuses a row with no parent
  assert.throws(() => orphanHeartbeat(raw, "mch_00000000000000000099"), /FOREIGN KEY/);
});

/** SQL text with its `--` comments removed (outside quoted strings and identifiers), whitespace runs collapsed. */
function withoutComments(sql: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (quote !== null) {
      out += c;
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
      out += c;
    } else if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += "\n";
    } else out += c;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** A heartbeat for a machine id that may have no machine row (machine_heartbeats has no trigger, so only its foreign key decides). */
function orphanHeartbeat(raw: DatabaseSync, machineId: string): void {
  raw.prepare(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, dirty_bytes) VALUES (?, 1, 0, 0, 'idle', 0)`).run(machineId);
}

test("0031's foreign keys are checked at the end of its transaction, and a violation there undoes all of it", () => {
  // 0031 run as D1 runs it (one transaction), with a row added mid-way whose parent is missing: the
  // deferral holds to the commit, the commit refuses, and the rollback leaves every table as it was
  const db = sqliteDb({ before: "0031" });
  db.raw.exec("PRAGMA foreign_keys = ON");
  const before = db.raw.prepare(`SELECT name, sql FROM sqlite_master ORDER BY name`).all();
  const sql = readFileSync(join(MIGRATIONS_DIR, "0031_vast_providers.sql"), "utf8");
  const at = sql.indexOf("DROP TABLE machines;");
  assert.ok(at > 0);
  db.raw.exec("BEGIN");
  db.raw.exec(sql.slice(0, at));
  orphanHeartbeat(db.raw, "mch_00000000000000000098");
  db.raw.exec(sql.slice(at));
  assert.throws(() => db.raw.exec("COMMIT"), /FOREIGN KEY/);
  db.raw.exec("ROLLBACK");
  assert.deepEqual(db.raw.prepare(`SELECT name, sql FROM sqlite_master ORDER BY name`).all(), before);
  assert.equal(db.raw.prepare(`SELECT count(*) AS n FROM machine_heartbeats`).get()!.n, 0);
});
