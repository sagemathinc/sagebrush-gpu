// The D1 runtime contract for 0034 and the machine reads: on the repo's pinned local D1 (Miniflare),
// a machine admitted by the real admission is listed and read through the real routes (their
// ledger sums on D1), and a stop record takes its row once, refuses what its CHECKs refuse, and is
// never changed: the texts the rows match reach the caller from D1 as from the sqlite harness.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newId, type Offer } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like, type Db } from "./db.ts";
import { admitStart } from "./start.ts";
import { T0, addMember, call, signIn, world, type World } from "./testing/world.ts";

let mf: StartedWorker;
let db: Db;
let w: World;

before(async () => {
  mf = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  db = d1Db((await mf.mf.getD1Database("DB")) as unknown as D1Like);
  // (a test world for its app, helpers and clock, its database D1; its org and project seeded there as world() seeds them)
  w = await world();
  w.db = db as World["db"];
  w.deps.db = db;
  const budget = 1_000_000_000;
  await db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Org', 'resold', 3000, ?, ?)`, w.orgId, T0, budget),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Proj', ?, ?, ?, ?)`, w.projectId, w.orgId, T0, T0 + 86_400_000, budget, T0),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms) VALUES (?, ?, 'credit', ?, 'seed', ?)`, newId("creditEvent"), w.orgId, budget, T0),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, project_id, created_ms) VALUES (?, ?, 'to_project', ?, ?, ?)`, newId("creditEvent"), w.orgId, budget, w.projectId, T0),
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

test("on D1: an admitted machine is listed and read through the routes, and its stop record holds 0034's rules", async () => {
  await addMember(w, "a@example.com", "member", { allocation: 50_000_000 });
  const cookie = await signIn(w, "a@example.com");
  const userId = (await db.all<{ id: string }>(`SELECT id FROM users WHERE email = 'a@example.com'`))[0]!.id;
  const offer: Offer = { provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: 1_000_000, stock: "high", observedAt: new Date(T0).toISOString() };
  const a = await admitStart(db, T0, { userId, projectId: w.projectId, payer: "member", gpuType: "L4", gpuCount: 1, listed: { offer, listedAtMs: T0 } });
  assert.ok(a.ok, JSON.stringify(a));
  const list = await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie });
  assert.equal(list.res.status, 200, JSON.stringify(list.json));
  assert.deepEqual((list.json.items as { id: string }[]).map((m) => m.id), [a.machineId]);
  const one = await call(w, "GET", `/v1/machines/${a.machineId}`, { cookie });
  assert.equal(one.res.status, 200, JSON.stringify(one.json));
  assert.deepEqual(one.json.spent, { providerCost: 0, margin: 0, total: 0 });

  const ins = (staff: number, skip: number) => db.batch([stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, ?, ?, ?)`, a.machineId, staff, skip, T0)]);
  assert.match(await failure(ins(0, 1)), /CHECK constraint failed/, "a skipped save needs staff");
  assert.match(await failure(ins(2, 0)), /CHECK constraint failed/);
  await ins(0, 0);
  assert.match(await failure(ins(1, 0)), /UNIQUE|PRIMARY/, "once per incarnation");
  assert.match(await failure(db.batch([stmt(`UPDATE machine_stops SET by_staff = 1 WHERE machine_id = ?`, a.machineId)])), /a stop request is never changed/);
});
