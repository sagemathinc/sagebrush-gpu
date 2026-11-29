// The demo seed (dev/seed.ts), on node:sqlite and on the repo's pinned local D1 (Miniflare), as the
// local runner uses it: written once with its fixed ids, all or nothing, and an interrupted run
// completed by the next; the money adds up (the org's credit, the project's budget, the allocations);
// both machines billed to the minute by the ledger, yesterday's run on yesterday whatever the hour; and
// the real admission takes a start on it, so the local stack starts from a state control accepts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { entrySplit, idKind, minuteCharge, minuteStart, type Offer } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, type D1Like, type Db } from "../db.ts";
import { admitStart } from "../start.ts";
import { sqliteDb } from "../testing/sqlite.ts";
import { DEMO, seedDemo } from "./seed.ts";

const NOW = Date.UTC(2027, 1, 1, 9, 30, 15);
const now = minuteStart(NOW);
const MIN = 60_000;

/** The seeded state as of `at` (a minute boundary): money, ledger, machines, ids, and an admissible start. */
async function complete(db: Db, at: number) {
  const one = async <T>(sql: string, p: (string | number)[] = []) => ({ ...(await db.all<T>(sql, p))[0]! });
  assert.deepEqual(await one(`SELECT total_credit, unassigned_credit FROM orgs WHERE id = ?`, [DEMO.orgId]), { total_credit: 5_000_000_000, unassigned_credit: 3_000_000_000 });
  assert.deepEqual(await one(`SELECT budget, (SELECT SUM(amount) FROM allocations WHERE project_id = ?) AS allocated FROM projects WHERE id = ?`, [DEMO.projectId, DEMO.projectId]), { budget: 2_000_000_000, allocated: 600_000_000 });
  const minute = minuteCharge(DEMO.rate, 60);
  // (RunPod's L4 at $0.44 an hour, a minute at the org's 30%: 7,333 provider cost, 2,200 margin)
  assert.deepEqual(entrySplit(DEMO.rate.providerCostPerHour, 60, DEMO.rate.marginBps), { providerCost: 7_333, margin: 2_200, total: 9_533 });
  assert.equal(minute, 9_533);
  const perAlloc = await db.all<{ id: string; amount: number }>(`SELECT id, amount FROM allocations WHERE project_id = ? ORDER BY id`, [DEMO.projectId]);
  assert.deepEqual(perAlloc.map((r) => ({ ...r })), [
    { id: "alc_00000000000000000001", amount: 0 }, { id: "alc_00000000000000000002", amount: 0 },
    { id: DEMO.allocations.student1, amount: 100_000_000 }, { id: DEMO.allocations.student2, amount: 100_000_000 }, { id: DEMO.allocations.student3, amount: 100_000_000 },
    { id: DEMO.allocations.team, amount: 300_000_000 },
  ]);
  const margins = await db.all<{ m: number; n: number }>(`SELECT margin AS m, COUNT(*) AS n FROM ledger_entries WHERE kind = 'compute' GROUP BY margin`);
  assert.deepEqual(margins.map((r) => ({ ...r })), [{ m: 2_200, n: (at - now) / MIN + 95 + 120 }], "every billed minute carries the 30% margin");
  const running = 95 + (at - now) / MIN;
  const billed = await db.all<{ allocation_id: string; n: number; total: number }>(`SELECT allocation_id, COUNT(*) AS n, SUM(total) AS total FROM ledger_entries GROUP BY allocation_id ORDER BY allocation_id`);
  assert.deepEqual(billed.map((r) => ({ ...r })), [
    { allocation_id: DEMO.allocations.student1, n: running, total: running * minute },
    // (a $5 credit: a negative entry)
    { allocation_id: DEMO.allocations.student3, n: 1, total: -5_000_000 },
    { allocation_id: DEMO.allocations.team, n: 120, total: 120 * minute },
  ]);
  const ms = await db.all<{ id: string; state: string; billed_through_ms: number }>(`SELECT id, state, billed_through_ms FROM machines ORDER BY id`);
  assert.deepEqual(ms.map((r) => ({ ...r })), [
    { id: DEMO.machines.running, state: "running", billed_through_ms: at },
    { id: DEMO.machines.yesterday, state: "stopped", billed_through_ms: Date.UTC(2027, 0, 31, 12) },
  ]);
  const ids = [DEMO.orgId, DEMO.projectId, DEMO.teamId, ...Object.values(DEMO.users).map((u) => u.id), ...Object.values(DEMO.members), ...Object.values(DEMO.allocations), ...Object.values(DEMO.machines)];
  assert.deepEqual(ids.filter((x) => idKind(x) === null), [], "every fixed id is well formed");
}

async function check(db: Db) {
  assert.equal(await seedDemo(db, NOW), true);
  await complete(db, now);
  assert.equal(await seedDemo(db, NOW), false, "a second run writes nothing");
  await complete(db, now);
  const offer: Offer = { provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: DEMO.rate.providerCostPerHour, stock: "high", observedAt: new Date(now).toISOString() };
  const start = await admitStart(db, now, { userId: DEMO.users.student3.id, projectId: DEMO.projectId, payer: "team", gpuType: "L4", gpuCount: 1, listed: { offer, listedAtMs: now } });
  assert.equal(start.ok, true, JSON.stringify(start));
}

/** `db`, with its batch number `skip` (counting from 0) failing once. */
function failing(db: Db, skip: number): Db {
  let calls = 0;
  return { ...db, async batch(stmts) {
    if (calls++ === skip) throw new Error("interrupted");
    return db.batch(stmts);
  } };
}

test("the demo seed: interrupted while writing its rows, nothing is written, and the retry seeds it all", async () => {
  const db = sqliteDb();
  await assert.rejects(seedDemo(failing(db, 0), NOW), /interrupted/);
  assert.deepEqual((await db.all<{ n: number }>(`SELECT (SELECT COUNT(*) FROM orgs) + (SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM machines) AS n`)).map((r) => r.n), [0]);
  assert.equal(await seedDemo(db, NOW), true);
  await complete(db, now);
});

test("the demo seed: interrupted while billing, the retry bills the rest; a later run bills the running machine's new minutes", async () => {
  const db = sqliteDb();
  // (the rows' batch passes; the ledger's first machine batch fails, which accrueAll reports)
  await assert.rejects(seedDemo(failing(db, 1), NOW), /billing failed/);
  assert.equal(await seedDemo(db, NOW), false);
  await complete(db, now);
  assert.equal(await seedDemo(db, NOW + 3 * MIN), false);
  await complete(db, now + 3 * MIN);
});

test("the demo seed: a repeat a day and a minute later bills every minute since, in one call", async () => {
  const db = sqliteDb();
  await seedDemo(db, NOW);
  const later = now + 1441 * MIN;
  assert.equal(await seedDemo(db, later), false);
  await complete(db, later);
});

test("the demo seed: yesterday's two hours are yesterday's, whatever the time now (seeded at 23:30Z)", async () => {
  const db = sqliteDb();
  await seedDemo(db, Date.UTC(2027, 1, 1, 23, 30, 15));
  const days = await db.all<{ day: string; n: number }>(
    `SELECT strftime('%Y-%m-%d', period_start_ms / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM ledger_entries WHERE machine_id = ? GROUP BY day`, [DEMO.machines.yesterday]);
  assert.deepEqual(days.map((r) => ({ ...r })), [{ day: "2027-01-31", n: 120 }]);
});

test("the demo seed on node:sqlite", async () => {
  await check(sqliteDb());
});

let mf: StartedWorker | undefined;
after(async () => mf?.dispose());
test("the demo seed on D1", async () => {
  mf = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  await check(d1Db((await mf.mf.getD1Database("DB")) as unknown as D1Like));
});
