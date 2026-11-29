// The demo seed (dev/seed.ts), on node:sqlite and on the repo's pinned local D1 (Miniflare), as the
// local runner uses it: written once with its fixed ids; the money adds up (the org's credit, the
// project's budget, the allocations); both machines billed to the minute by the ledger; and the real
// admission takes a start on it, so the local stack starts from a state control itself accepts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { idKind, minuteCharge, minuteStart, type Offer } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, type D1Like, type Db } from "../db.ts";
import { admitStart } from "../start.ts";
import { sqliteDb } from "../testing/sqlite.ts";
import { DEMO, seedDemo } from "./seed.ts";

const NOW = Date.UTC(2027, 1, 1, 9, 30, 15);
const now = minuteStart(NOW);
const MIN = 60_000;

async function check(db: Db) {
  assert.equal(await seedDemo(db, NOW), true);
  assert.equal(await seedDemo(db, NOW + MIN), false, "a second run writes nothing");
  const one = async <T>(sql: string, p: (string | number)[] = []) => ({ ...(await db.all<T>(sql, p))[0]! });
  assert.deepEqual(await one(`SELECT total_credit, unassigned_credit FROM orgs WHERE id = ?`, [DEMO.orgId]), { total_credit: 5_000_000_000, unassigned_credit: 3_000_000_000 });
  assert.deepEqual(await one(`SELECT budget, (SELECT SUM(amount) FROM allocations WHERE project_id = ?) AS allocated FROM projects WHERE id = ?`, [DEMO.projectId, DEMO.projectId]), { budget: 2_000_000_000, allocated: 600_000_000 });
  const minute = minuteCharge(DEMO.rate, 60);
  const billed = await db.all<{ allocation_id: string; n: number; total: number }>(`SELECT allocation_id, COUNT(*) AS n, SUM(total) AS total FROM ledger_entries GROUP BY allocation_id ORDER BY allocation_id`);
  assert.deepEqual(billed.map((r) => ({ ...r })), [
    { allocation_id: DEMO.allocations.student1, n: 95, total: 95 * minute },
    { allocation_id: DEMO.allocations.student3, n: 1, total: DEMO.money.adjustment },
    { allocation_id: DEMO.allocations.team, n: 120, total: 120 * minute },
  ]);
  const ms = await db.all<{ id: string; state: string; billed_through_ms: number }>(`SELECT id, state, billed_through_ms FROM machines ORDER BY id`);
  assert.deepEqual(ms.map((r) => ({ ...r })), [
    { id: DEMO.machines.running, state: "running", billed_through_ms: now },
    { id: DEMO.machines.yesterday, state: "stopped", billed_through_ms: now - 86_400_000 + 120 * MIN },
  ]);
  const ids = [DEMO.orgId, DEMO.projectId, DEMO.teamId, ...Object.values(DEMO.users).map((u) => u.id), ...Object.values(DEMO.members), ...Object.values(DEMO.allocations), ...Object.values(DEMO.machines)];
  assert.deepEqual(ids.filter((x) => idKind(x) === null), [], "every fixed id is well formed");
  const offer: Offer = { provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: DEMO.rate.providerCostPerHour, stock: "high", observedAt: new Date(now).toISOString() };
  const start = await admitStart(db, now, { userId: DEMO.users.student3.id, projectId: DEMO.projectId, payer: "team", gpuType: "L4", gpuCount: 1, listed: { offer, listedAtMs: now } });
  assert.equal(start.ok, true, JSON.stringify(start));
}

test("the demo seed on node:sqlite", async () => {
  await check(sqliteDb());
});

let mf: StartedWorker | undefined;
after(async () => mf?.dispose());
test("the demo seed on D1", async () => {
  mf = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  await check(d1Db((await mf.mf.getD1Database("DB")) as unknown as D1Like));
});
