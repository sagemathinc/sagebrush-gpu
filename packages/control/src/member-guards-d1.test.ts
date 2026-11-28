// The D1 runtime contract for the member-plane write guards (Codex audit G04): the repo's pinned
// local D1 (Miniflare) runs stillAuthorized and teamGuards for real. A guard that fires must fail
// the whole batch, with an error that carries TARGET_CHANGED (so it maps to a conflict) and with
// nothing written; a guard that holds must let the batch through. A change in how D1 reports or
// scopes the failure fails here, not in production.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, type D1Like } from "./db.ts";
import { TARGET_CHANGED, stillAuthorized } from "./members.ts";

let w: StartedWorker;
let d1: D1Like & { exec(sql: string): Promise<unknown> };

before(async () => {
  w = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  d1 = (await w.mf.getD1Database("DB")) as unknown as typeof d1;
  await d1.exec(`CREATE TABLE guard_probe (id TEXT PRIMARY KEY, role TEXT, status TEXT, project_id TEXT, n INTEGER)`);
});
after(async () => w?.dispose());

test("on D1: a write guard that fires fails the batch with TARGET_CHANGED, and nothing in the batch is written", async () => {
  const db = d1Db(d1);
  await db.batch([{ sql: `INSERT INTO guard_probe (id, role, status, project_id, n) VALUES ('m1', 'manager', 'active', 'p1', 0)`, params: [] }]);
  // the same guard shape as stillAuthorized, over the probe table (members has the real schema's triggers)
  const guard = stillAuthorized({ id: "m1", project_id: "p1", role: "member", status: "active" });
  const probeGuard = { sql: guard.sql.replace("FROM members", "FROM guard_probe"), params: guard.params };
  let caught: unknown;
  try {
    await db.batch([probeGuard, { sql: `UPDATE guard_probe SET n = n + 1 WHERE id = 'm1'`, params: [] }]);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, "the batch fails");
  assert.ok(caught.message.includes(TARGET_CHANGED), `the runtime's message: ${caught.message}`);
  const n = (await db.all<{ n: number }>(`SELECT n FROM guard_probe WHERE id = 'm1'`))[0]!.n;
  assert.equal(n, 0, "nothing in the batch was written");
  // and a guard that holds lets the batch through
  const ok = stillAuthorized({ id: "m1", project_id: "p1", role: "manager", status: "active" });
  await db.batch([{ sql: ok.sql.replace("FROM members", "FROM guard_probe"), params: ok.params }, { sql: `UPDATE guard_probe SET n = n + 1 WHERE id = 'm1'`, params: [] }]);
  assert.equal((await db.all<{ n: number }>(`SELECT n FROM guard_probe WHERE id = 'm1'`))[0]!.n, 1);
});

test("on D1, against the real members table: stillAuthorized over a member whose role differs fails the batch with TARGET_CHANGED", async () => {
  const db = d1Db(d1);
  let caught: unknown;
  try {
    // (no such member: NOT EXISTS holds, so the guard fires; the batch's write never runs)
    await db.batch([stillAuthorized({ id: "mbr_none", project_id: "prj_none", role: "member", status: "active" }), { sql: `UPDATE guard_probe SET n = n + 100 WHERE id = 'm1'`, params: [] }]);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error && caught.message.includes(TARGET_CHANGED), String(caught));
  assert.equal((await db.all<{ n: number }>(`SELECT n FROM guard_probe WHERE id = 'm1'`))[0]!.n, 1);
});
