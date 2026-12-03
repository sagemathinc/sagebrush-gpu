// The final save's progress and hold (0043) on the repo's pinned local D1 (Miniflare): the heartbeat's progress
// upsert (a SELECT with joins and ON CONFLICT ... WHERE, multi-argument MIN and MAX) and the deadline job's hold,
// with every migration applied.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newId } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like, type Db } from "./db.ts";
import { SAVE_HOLD_MS, runSaveDeadlines } from "./commands.ts";
import { openAccrual } from "./ledger.ts";
import { saveProgressStmt } from "./heartbeat.ts";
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

/** A machine saving after a stop at T0 (its estimate 0: the base deadline is the 10-minute reserve), its stop-after-save open. */
async function saving() {
  const mbr = await addMember(w, `${newId("user").slice(4, 12)}@example.com`, "member", { allocation: 0 });
  const alloc = (await db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [mbr]))[0]!.id;
  const id = newId("machine");
  await db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms, save_estimate_seconds)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'L4', 1, 'X', 'saving', 1, ?, 0)`,
      `m:${w.projectId}:${mbr}`, id, w.projectId, alloc, mbr, T0,
    ),
    stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, 0, 0, ?)`, id, T0),
    stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, 1, 'stop-after-save', ?)`, newId("command"), id, T0),
  ]);
  return id;
}
const progress = async (id: string) => (await db.all<{ b: number; m: number }>(`SELECT bytes_done AS b, moved_ms AS m FROM save_progress WHERE machine_id = ?`, [id])).map((r) => [r.b, r.m]);

test("on D1: the progress upsert moves only on a megabyte more within a minute of its baseline, on control's clock, and never after the effective deadline", async () => {
  const id = await saving();
  await db.batch([saveProgressStmt(id, 1, 2_000_000, T0 + 100_000)]);
  assert.deepEqual(await progress(id), [[2_000_000, T0 + 100_000]]);
  await db.batch([saveProgressStmt(id, 1, 2_500_000, T0 + 130_000)]);
  assert.deepEqual(await progress(id), [[2_000_000, T0 + 100_000]], "under a megabyte more, within the minute");
  await db.batch([saveProgressStmt(id, 1, 2_900_000, T0 + 200_000)]);
  assert.deepEqual(await progress(id), [[2_900_000, T0 + 100_000]], "a minute on without a megabyte: a new baseline, not moved");
  await db.batch([saveProgressStmt(id, 1, 3_000_000, T0 + 230_000)]);
  assert.deepEqual(await progress(id), [[2_900_000, T0 + 100_000]], "old bytes never count: a megabyte over the new baseline is needed (Codex 4 on #222)");
  await db.batch([saveProgressStmt(id, 1, 3_950_000, T0 + 560_000)]);
  assert.deepEqual(await progress(id), [[3_950_000, T0 + 100_000]], "a megabyte arriving after the minute resets the baseline without moving");
  await db.batch([saveProgressStmt(id, 1, 5_000_000, T0 + 590_000)]);
  assert.deepEqual(await progress(id), [[5_000_000, T0 + 590_000]], "a megabyte within the minute: moved");
  await db.batch([saveProgressStmt(id, 1, 9_000_000, T0 + 650_000)]);
  assert.deepEqual(await progress(id), [[5_000_000, T0 + 590_000]], "after the deadline (590 s + 60 s): not written");
  assert.equal(await runSaveDeadlines(db, T0 + 649_999), 0);
  assert.equal(await runSaveDeadlines(db, T0 + 650_000), 1, "a first save: held");
});

test("on D1: a first save past its deadline is held once, then ended at the day's end (its allocation covering the day)", async () => {
  const id = await saving();
  await db.batch([
    stmt(`UPDATE projects SET budget = 100000000 WHERE id = ?`, w.projectId),
    stmt(`UPDATE allocations SET amount = 100000000 WHERE id = (SELECT allocation_id FROM machines WHERE id = ?)`, id),
    ...openAccrual(id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }),
  ]);
  assert.equal(await runSaveDeadlines(db, T0 + 600_000), 1);
  assert.deepEqual((await db.all<{ u: number }>(`SELECT until_ms AS u FROM save_holds WHERE machine_id = ?`, [id])).map((r) => r.u), [T0 + 600_000 + SAVE_HOLD_MS]);
  // (counted by its own command: the other test's machine, on a spent allocation, is held only the hour)
  const cmd = async () => (await db.all<{ o: string | null }>(`SELECT outcome AS o FROM machine_commands WHERE machine_id = ? AND op = 'stop-after-save'`, [id]))[0]!.o;
  await runSaveDeadlines(db, T0 + 600_000 + SAVE_HOLD_MS - 1);
  assert.equal(await cmd(), null, "held through its day");
  await runSaveDeadlines(db, T0 + 600_000 + SAVE_HOLD_MS);
  // (its stop-after-save closed as failed by the deadline: the end, as any deadline ends; this fixture has no launch to mark)
  assert.deepEqual((await db.all<{ o: string; e: string }>(`SELECT outcome AS o, error AS e FROM machine_commands WHERE machine_id = ? AND op = 'stop-after-save'`, [id])).map((r) => [r.o, r.e]), [["failed", "deadline"]]);
});
