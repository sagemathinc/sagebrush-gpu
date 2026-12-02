// The D1 runtime contract for 0037: on the repo's pinned local D1 (Miniflare), a command takes its row,
// the partial unique index refuses a second open one per op per incarnation and admits one once the
// first is closed, its triggers and CHECKs refuse what they must, and their texts reach the caller.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newId } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like, type Db } from "./db.ts";
import { T0, addMember, world, type World } from "./testing/world.ts";

let mf: StartedWorker;
let db: Db;
let w: World;

before(async () => {
  mf = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  db = d1Db((await mf.mf.getD1Database("DB")) as unknown as D1Like);
  w = await world();
  w.db = db as World["db"];
  w.deps.db = db;
  await db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Org', 'resold', 3000, ?, 0)`, w.orgId, T0),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Proj', ?, ?, 0, ?)`, w.projectId, w.orgId, T0, T0 + 86_400_000, T0),
  ]);
});
after(async () => mf?.dispose());

const failure = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return "(no failure)";
};

test("on D1: one open command per op per incarnation, closed once, never removed", async () => {
  const mbr = await addMember(w, "a@example.com", "member", { allocation: 0 });
  const alloc = (await db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [mbr]))[0]!.id;
  const mch = newId("machine");
  await db.batch([stmt(
    `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
     VALUES (?, ?, ?, ?, ?, 'runpod', 'L4', 1, 'X', 'stopped', 1, ?)`,
    `m:${w.projectId}:${mbr}`, mch, w.projectId, alloc, mbr, T0,
  )]);
  const open = (id = newId("command")) => db.batch([stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, 1, 'save', ?)`, id, mch, T0)]).then(() => id);
  const first = await open();
  assert.match(await failure(open()), /a kept row is never replaced \(machine_commands_open/);
  await db.batch([stmt(`UPDATE machine_commands SET delivered_ms = ? WHERE id = ?`, T0, first)]);
  assert.match(await failure(db.batch([stmt(`UPDATE machine_commands SET delivered_ms = ? WHERE id = ?`, T0 + 1, first)])), /delivered once and closed once/);
  assert.match(await failure(db.batch([stmt(`UPDATE machine_commands SET done_ms = ?, outcome = 'done' WHERE id = ?`, T0, first)])), /CHECK constraint failed/);
  await db.batch([stmt(`UPDATE machine_commands SET done_ms = ?, outcome = 'failed', error = 'restoring' WHERE id = ?`, T0, first)]);
  await open();
  assert.match(await failure(db.batch([stmt(`DELETE FROM machine_commands WHERE id = ?`, first)])), /a command is never removed/);
});
