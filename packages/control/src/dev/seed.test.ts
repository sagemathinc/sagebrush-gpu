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
import { addOrgCredit } from "../projects.ts";
import { sqliteDb } from "../testing/sqlite.ts";
import { stmt } from "../db.ts";
import { closeAccrual, openAccrual } from "../ledger.ts";
import { DEMO, DEMO_POLICY, seedDemo } from "./seed.ts";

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
  const perAlloc = await db.all<{ id: string; holder_kind: string; holder_id: string; amount: number }>(`SELECT id, holder_kind, holder_id, amount FROM allocations WHERE project_id = ? ORDER BY id`, [DEMO.projectId]);
  assert.deepEqual(perAlloc.map((r) => ({ ...r })), [
    { id: "alc_00000000000000000001", holder_kind: "member", holder_id: DEMO.members.owner, amount: 0 }, { id: "alc_00000000000000000002", holder_kind: "member", holder_id: DEMO.members.assistant, amount: 0 },
    { id: DEMO.allocations.student1, holder_kind: "member", holder_id: DEMO.members.student1, amount: 100_000_000 }, { id: DEMO.allocations.student2, holder_kind: "member", holder_id: DEMO.members.student2, amount: 100_000_000 },
    { id: DEMO.allocations.student3, holder_kind: "member", holder_id: DEMO.members.student3, amount: 100_000_000 },
    { id: DEMO.allocations.team, holder_kind: "team", holder_id: DEMO.teamId, amount: 300_000_000 },
  ]);
  // (the fixed ids and sign-in emails, as literals: the README's flows name them, and a sign-in links by email)
  assert.deepEqual([DEMO.orgId, DEMO.projectId, DEMO.teamId], ["org_00000000000000000001", "prj_00000000000000000001", "team_00000000000000000001"]);
  assert.deepEqual((await db.all<{ id: string; email: string }>(`SELECT id, email FROM users ORDER BY id`)).map((r) => ({ ...r })), [
    { id: "usr_00000000000000000001", email: "owner@demo.test" }, { id: "usr_00000000000000000002", email: "ta@demo.test" },
    { id: "usr_00000000000000000003", email: "student1@demo.test" }, { id: "usr_00000000000000000004", email: "student2@demo.test" },
    { id: "usr_00000000000000000005", email: "student3@demo.test" },
  ]);
  // (who's where: the owner owns the org; two students in the team; the roles)
  assert.deepEqual((await db.all<{ user_id: string; role: string }>(`SELECT user_id, role FROM org_members WHERE org_id = ?`, [DEMO.orgId])).map((r) => ({ ...r })), [{ user_id: DEMO.users.owner.id, role: "owner" }]);
  assert.deepEqual((await db.all<{ id: string; user_id: string; role: string; status: string; team_id: string | null }>(`SELECT id, user_id, role, status, team_id FROM members WHERE project_id = ? ORDER BY id`, [DEMO.projectId])).map((r) => ({ ...r })), [
    { id: DEMO.members.owner, user_id: DEMO.users.owner.id, role: "owner", status: "active", team_id: null },
    { id: DEMO.members.assistant, user_id: DEMO.users.assistant.id, role: "assistant", status: "active", team_id: null },
    { id: DEMO.members.student1, user_id: DEMO.users.student1.id, role: "member", status: "active", team_id: null },
    { id: DEMO.members.student2, user_id: DEMO.users.student2.id, role: "member", status: "active", team_id: DEMO.teamId },
    { id: DEMO.members.student3, user_id: DEMO.users.student3.id, role: "member", status: "active", team_id: DEMO.teamId },
  ]);
  assert.deepEqual(await one(`SELECT margin_bps, billing_mode FROM orgs WHERE id = ?`, [DEMO.orgId]), { margin_bps: 3000, billing_mode: "resold" });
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
  const ms = await db.all<{ id: string; state: string; billed_through_ms: number; member_id: string; allocation_id: string }>(`SELECT id, state, billed_through_ms, member_id, allocation_id FROM machines ORDER BY id`);
  assert.deepEqual(ms.map((r) => ({ ...r })), [
    { id: DEMO.machines.running, state: "running", billed_through_ms: at, member_id: DEMO.members.student1, allocation_id: DEMO.allocations.student1 },
    { id: DEMO.machines.yesterday, state: "stopped", billed_through_ms: Date.UTC(2027, 0, 31, 12), member_id: DEMO.members.student2, allocation_id: DEMO.allocations.team },
  ]);
  // (the refund is an adjustment; the credit history is the deposit, then the project's funding)
  assert.deepEqual((await db.all<{ kind: string; total: number }>(`SELECT kind, total FROM ledger_entries WHERE allocation_id = ?`, [DEMO.allocations.student3])).map((r) => ({ ...r })), [{ kind: "adjustment", total: -5_000_000 }]);
  assert.deepEqual((await db.all<{ kind: string; amount: number; project_id: string | null }>(`SELECT kind, amount, project_id FROM credit_events WHERE org_id = ? ORDER BY rowid`, [DEMO.orgId])).map((r) => ({ ...r })), [
    { kind: "credit", amount: 5_000_000_000, project_id: null },
    { kind: "to_project", amount: 2_000_000_000, project_id: DEMO.projectId },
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
  // (a new start's rate is the org's 30%, as the ledger will bill it)
  assert.deepEqual(start.ok && start.rate, { providerCostPerHour: DEMO.rate.providerCostPerHour, marginBps: 3000 });
  // (the seed's credit reference is stored normalized, so an operator's credit with it is a replay)
  await addOrgCredit(db, DEMO.orgId, 5_000_000_000, " demo  seed", now);
  assert.deepEqual({ ...(await db.all<{ total_credit: number; unassigned_credit: number }>(`SELECT total_credit, unassigned_credit FROM orgs WHERE id = ?`, [DEMO.orgId]))[0]! }, { total_credit: 5_000_000_000, unassigned_credit: 3_000_000_000 });
  assert.deepEqual((await db.all<{ reference: string }>(`SELECT reference FROM credit_events WHERE org_id = ? AND kind = 'credit'`, [DEMO.orgId])).map((r) => r.reference), ["DEMO SEED"]);
  // Codex HOLD 2 (r7): a demo seeded before its policy existed (the default '{}') gets DEMO_POLICY on
  // the next run; a policy changed since is left as it is
  const policyNow = async () => (await db.all<{ policy_json: string }>(`SELECT policy_json FROM projects WHERE id = ?`, [DEMO.projectId]))[0]!.policy_json;
  await db.batch([stmt(`UPDATE projects SET policy_json = '{}' WHERE id = ?`, DEMO.projectId)]);
  assert.equal(await seedDemo(db, NOW), false);
  assert.deepEqual(JSON.parse(await policyNow()), DEMO_POLICY);
  const changed = JSON.stringify({ allowedGpuTypes: ["A40"], allowedProviders: ["runpod"] });
  await db.batch([stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, changed, DEMO.projectId)]);
  assert.equal(await seedDemo(db, NOW), false);
  assert.equal(await policyNow(), changed);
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

test("the demo seed: a repeat after an idle stretch (the machine stopped, then resumed a day later) bills the resumed minutes in one call", async () => {
  const db = sqliteDb();
  await seedDemo(db, NOW);
  // (the running machine stops now and resumes a day later; the repeat comes a minute after that)
  await db.batch([...closeAccrual(DEMO.machines.running, 1, now), stmt(`UPDATE machines SET incarnation = 2 WHERE id = ?`, DEMO.machines.running),
    ...openAccrual(DEMO.machines.running, { incarnation: 2, provider: "runpod", providerCostPerHour: DEMO.rate.providerCostPerHour, marginBps: DEMO.rate.marginBps, startMs: now + 1440 * MIN })]);
  assert.equal(await seedDemo(db, now + 1441 * MIN), false);
  const billed = await db.all<{ n: number; through: number }>(`SELECT (SELECT COUNT(*) FROM ledger_entries WHERE machine_id = ?) AS n, (SELECT billed_through_ms FROM machines WHERE id = ?) AS through`, [DEMO.machines.running, DEMO.machines.running]);
  assert.deepEqual({ ...billed[0] }, { n: 96, through: now + 1441 * MIN });
});

for (const days of [3699, 3700]) test(`the demo seed: a repeat after ${days} idle days ${days === 3699 ? "completes on the bound's last moving run, then its settling run" : "is past the bound: it throws, and a rerun continues it"}`, async () => {
  const db = sqliteDb();
  await seedDemo(db, NOW);
  const idle = days * 1440 * MIN;
  await db.batch([
    stmt(`UPDATE projects SET ends_ms = ? WHERE id = ?`, now + idle + 1440 * MIN, DEMO.projectId),
    ...closeAccrual(DEMO.machines.running, 1, now), stmt(`UPDATE machines SET incarnation = 2 WHERE id = ?`, DEMO.machines.running),
    ...openAccrual(DEMO.machines.running, { incarnation: 2, provider: "runpod", providerCostPerHour: DEMO.rate.providerCostPerHour, marginBps: DEMO.rate.marginBps, startMs: now + idle }),
  ]);
  if (days === 3700) await assert.rejects(seedDemo(db, now + idle + MIN), /didn't catch up/);
  else assert.equal(await seedDemo(db, now + idle + MIN), false);
  const through = (await db.all<{ t: number }>(`SELECT billed_through_ms AS t FROM machines WHERE id = ?`, [DEMO.machines.running]))[0]!.t;
  // (past the bound the billing may be caught up yet unconfirmed: the seed throws all the same, and a rerun continues it)
  assert.equal(through, now + idle + MIN);
  if (days === 3700) assert.equal(await seedDemo(db, now + idle + MIN), false, "a rerun continues it");
});

test("the demo seed: an idle stretch crossed by another project's machine (same database) is billed through too", async () => {
  const db = sqliteDb();
  await seedDemo(db, NOW);
  // (a second project and machine, stopped now and resumed a day later; the demo's own machine stops now)
  const other = "prj_00000000000000000009";
  const [mbr, alc, mch] = ["mbr_00000000000000000009", "alc_00000000000000000009", "mch_00000000000000000009"];
  await db.batch([
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Other', ?, ?, 0, ?)`, other, DEMO.orgId, now - MIN, now + 3 * 1440 * MIN, now - MIN),
    stmt(`INSERT INTO members (id, project_id, email, role, status, created_ms) VALUES (?, ?, 'o@demo.test', 'member', 'invited', ?)`, mbr, other, now - MIN),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'member', ?, 0, ?)`, alc, other, mbr, now - MIN),
    stmt(`INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms, member_area_key)
          VALUES (?, ?, ?, ?, 'runpod', 'L4', 1, 'EU-SE-1', 'running', 1, ?, ?)`, mch, other, alc, mbr, now - MIN, `m:${other}:${mbr}`),
    ...openAccrual(mch, { incarnation: 1, provider: "runpod", providerCostPerHour: DEMO.rate.providerCostPerHour, marginBps: DEMO.rate.marginBps, startMs: now - MIN }),
    ...closeAccrual(DEMO.machines.running, 1, now),
  ]);
  await seedDemo(db, now);
  await db.batch([...closeAccrual(mch, 1, now), stmt(`UPDATE machines SET incarnation = 2 WHERE id = ?`, mch),
    ...openAccrual(mch, { incarnation: 2, provider: "runpod", providerCostPerHour: DEMO.rate.providerCostPerHour, marginBps: DEMO.rate.marginBps, startMs: now + 1440 * MIN })]);
  assert.equal(await seedDemo(db, now + 1441 * MIN), false);
  const through = (await db.all<{ t: number }>(`SELECT billed_through_ms AS t FROM machines WHERE id = ?`, [mch]))[0]!.t;
  assert.equal(through, now + 1441 * MIN);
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
