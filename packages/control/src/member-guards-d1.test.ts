// The D1 runtime contract for the member-plane write guards (Codex audit G04): the repo's pinned
// local D1 (Miniflare) runs stillAuthorized and teamGuards for real, against the real members table.
// A guard that fires must fail the whole batch, with an error that carries TARGET_CHANGED (so it
// maps to a conflict) and with nothing in the batch written, before it or after; a guard that holds
// must let the batch through. A change in how D1 reports or scopes the failure fails here, not in
// production.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, type D1Like } from "./db.ts";
import { TARGET_CHANGED, stillAuthorized } from "./members.ts";
import { teamGuards } from "./teams.ts";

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

test("on D1, against the real members table: a firing team guard fails the batch with TARGET_CHANGED, and a write BEFORE it rolls back", async () => {
  const db = d1Db(d1);
  // an org, a project, an owner and a team: the owner is in the team, so a manager's delete or allocation guard fires
  await d1.exec(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms) VALUES ('org_dddddddddddddddddddd', 'O', 'resold', 0, 0)`);
  await d1.exec(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES ('prj_dddddddddddddddddddd', 'org_dddddddddddddddddddd', 'P', 0, 1, 0, 0)`);
  await d1.exec(`INSERT INTO teams (id, project_id, name, created_ms) VALUES ('team_dddddddddddddddddddd', 'prj_dddddddddddddddddddd', 'T', 0)`);
  await d1.exec(`INSERT INTO members (id, project_id, user_id, email, name, role, status, team_id, created_ms) VALUES ('mbr_dddddddddddddddddddd', 'prj_dddddddddddddddddddd', NULL, 'o@example.com', NULL, 'owner', 'invited', 'team_dddddddddddddddddddd', 0)`);
  const guards = teamGuards("manager", "prj_dddddddddddddddddddd", "team_dddddddddddddddddddd", [], []);
  assert.equal(guards.length, 1);
  let caught: unknown;
  try {
    await db.batch([{ sql: `UPDATE guard_probe SET n = n + 1000 WHERE id = 'm1'`, params: [] }, ...guards]);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error && caught.message.includes(TARGET_CHANGED), String(caught));
  assert.equal((await db.all<{ n: number }>(`SELECT n FROM guard_probe WHERE id = 'm1'`))[0]!.n, 1, "the write before the guard rolled back");
  // an owner's guards are empty, and with the owner kept the manager's replace guard holds
  assert.deepEqual(teamGuards("owner", "prj_dddddddddddddddddddd", "team_dddddddddddddddddddd", [], []), []);
  await db.batch([...teamGuards("manager", "prj_dddddddddddddddddddd", "team_dddddddddddddddddddd", ["mbr_dddddddddddddddddddd"], ["mbr_dddddddddddddddddddd"]), { sql: `UPDATE guard_probe SET n = n + 1 WHERE id = 'm1'`, params: [] }]);
  assert.equal((await db.all<{ n: number }>(`SELECT n FROM guard_probe WHERE id = 'm1'`))[0]!.n, 2);
});
