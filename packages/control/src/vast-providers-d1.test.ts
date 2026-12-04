// 0031 over a filled database on the repo's pinned local D1 (Miniflare), as D1 applies a migration: the files
// before it, one batch each, then the tables filled through the app (a machine, its container launch, accrual and
// ledger entries, a provider credential and its event, an availability observation, a sweep attempt), then 0031 in
// one batch. Every row is carried column for column, every object is kept, and the foreign keys hold.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@sbgpu/api";
import { splitSql, startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like } from "./db.ts";
import { accrueBefore0038 } from "./testing/accrue-before-0038.ts";
import { recordContainerId, recordContainerIntent } from "./container.ts";
import { MIGRATIONS_DIR, migrationFiles } from "./testing/sqlite.ts";

const T0 = 1_800_000_000_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type D1 = D1Like & { prepare(sql: string): unknown; batch(s: unknown[]): Promise<unknown> };
let w: StartedWorker;
let d1: D1;

/** One migration file as D1 applies it: its statements in one batch (one transaction). */
async function apply(file: string): Promise<void> {
  const statements = splitSql(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  await d1.batch(statements.map((s) => d1.prepare(s)));
}

before(async () => {
  w = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  d1 = (await w.mf.getD1Database("DB")) as unknown as D1;
  for (const f of migrationFiles()) if (f < "0031") await apply(f);
});
after(async () => w?.dispose());

test("on D1: 0031 over a filled database carries every row and object, and its foreign keys hold", async () => {
  const db = d1Db(d1);
  const orgId = newId("org");
  const projectId = newId("project");
  const memberId = newId("member");
  const allocationId = newId("allocation");
  const machineId = newId("machine");
  // (stopped, with no area keys: on D1 a machine's area-key CHECK, a GLOB pattern over 700 bytes,
  // can't be evaluated, since D1 allows at most 50, so no live machine can be inserted here yet)
  await db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Org', 'resold', 3000, ?, 1000000)`, orgId, T0),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Proj', ?, ?, 1000000, ?)`, projectId, orgId, T0 - 1, T0 + 86_400_000 * 30, T0),
    stmt(`INSERT INTO members (id, project_id, email, role, status, created_ms) VALUES (?, ?, 'm@example.com', 'member', 'invited', ?)`, memberId, projectId, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'member', ?, 1000000, ?)`, allocationId, projectId, memberId, T0),
    stmt(
      `INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES (?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'stopped', 1, ?)`,
      machineId, projectId, allocationId, memberId, T0,
    ),
  ]);
  await recordContainerIntent(db, { machineId, incarnation: 1, agentSha256: sha("agent"), credentialKind: "ours", rate: { providerCostPerHour: 590_000, marginBps: 3000 }, createdMs: T0, tokenSha256: sha("token") });
  assert.equal(await recordContainerId(db, machineId, 1, "pod-1"), "recorded");
  await accrueBefore0038(db, T0 + 5 * 60_000);
  const credentialId = newId("credential");
  const byokOrgId = newId("org");
  await db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Byok', 'byok', 0, ?, 0)`, byokOrgId, T0),
    stmt(`INSERT INTO users (id, email, name, created_ms) VALUES ('usr_x', 'x@example.com', NULL, ?)`, T0),
    stmt(
      `INSERT INTO provider_credentials (id, org_id, provider, version, sealed, nonce, kek_version, fingerprint, status, last_checked_ms, set_by, set_ms)
       VALUES (?, ?, 'runpod', 1, ?, ?, 'k1', '0123456789abcdef', 'ok', ?, 'usr_x', ?)`,
      credentialId, byokOrgId, "A".repeat(24), "A".repeat(16), T0, T0,
    ),
    stmt(
      `INSERT INTO credential_events (org_id, provider, credential_id, credential_version, kind, fingerprint, status, actor, at_ms)
       VALUES (?, 'runpod', ?, 1, 'set', '0123456789abcdef', NULL, 'usr_x', ?)`,
      byokOrgId, credentialId, T0,
    ),
    stmt(`INSERT INTO availability_observations (provider, gpu_type, gpu_count, data_center, country, observed_ms, source, outcome) VALUES ('runpod', 'A40', 1, 'EU-SE-1', 'SE', ?, 'listing', 'unknown')`, T0),
    stmt(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'pod-9', 2, ?)`, T0),
  ]);

  const counted = ["machines", "machine_accruals", "launches", "launch_rates", "boot_tokens", "ledger_entries", "provider_credentials", "credential_events", "availability_observations", "sweep_attempts"];
  const rows = async () => Object.fromEntries(await Promise.all(counted.map(async (t) => [t, await db.all(`SELECT * FROM ${t} ORDER BY rowid`, [])] as const)));
  const schema = () => db.all(`SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name`, []);
  const beforeRows = await rows();
  const beforeSchema = await schema();
  for (const t of counted) assert.ok(beforeRows[t]!.length > 0, `${t} has rows to carry`);

  await apply("0031_vast_providers.sql");

  assert.deepEqual(await rows(), beforeRows, "every row carried, column for column");
  assert.deepEqual(await schema(), beforeSchema, "every table, index and trigger kept, by name");
  assert.deepEqual(await db.all(`PRAGMA foreign_key_check`, []), []);
  // and the rebuilt tables admit vast
  await db.batch([stmt(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('vast', 'v-1', 1, ?)`, T0)]);
});
