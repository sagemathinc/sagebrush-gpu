// The D1 runtime contract for the machine and restore-claim rows (0017's area-key CHECKs, and the fix
// that rewrites them for D1): on the repo's pinned local D1 (Miniflare), the real writers' rows pass
// every CHECK. D1 refuses some CHECKs the sqlite harness accepts (a LIKE or GLOB pattern over 50
// bytes), so these rows are proven where production runs:
// - admitStart's guarded insert of a live machine, as a member's start (member_area_key) and as a
//   team's (both keys);
// - the caps' condition in that insert (its subqueries over the live states and the team's members),
//   refusing a start past the default one machine per member;
// - a restore claim's insert (area_restores), as 0017 defines it, refused while the area has a live
//   machine and taken once it hasn't. (No production writer of restore claims exists yet: this is
//   0017's own claim statement, as its schema rows use it.)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newId, type Offer } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like, type Db } from "./db.ts";
import { admitStart, memberAreaKey, teamAreaKey, type StartRequest } from "./start.ts";
import { T0, addMember, signIn, world, type World } from "./testing/world.ts";

const ALLOW = JSON.stringify({ allowedGpuTypes: ["L4"], allowedProviders: ["runpod"] });
let mf: StartedWorker;
let db: Db;
let w: World;

before(async () => {
  mf = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  db = d1Db((await mf.mf.getD1Database("DB")) as unknown as D1Like);
  // (a test world for its helpers and clock, its database D1; its org and project seeded there as world() seeds them)
  w = await world();
  w.db = db as World["db"];
  w.deps.db = db;
  const budget = 1_000_000_000;
  await db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Org', 'resold', 3000, ?, ?)`, w.orgId, T0, budget),
    // (a policy that allows the offers these tests start: an empty list allows nothing)
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms, policy_json) VALUES (?, ?, 'Proj', ?, ?, ?, ?, ?)`, w.projectId, w.orgId, T0, T0 + 86_400_000, budget, T0, ALLOW),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms) VALUES (?, ?, 'credit', ?, 'seed', ?)`, newId("creditEvent"), w.orgId, budget, T0),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, project_id, created_ms) VALUES (?, ?, 'to_project', ?, ?, ?)`, newId("creditEvent"), w.orgId, budget, w.projectId, T0),
  ]);
});
after(async () => mf?.dispose());

const offer = (): Offer => ({ provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: 1_000_000, stock: "high", observedAt: new Date(T0).toISOString() });
const req = (userId: string, payer: "member" | "team"): StartRequest => ({ userId, projectId: w.projectId, payer, gpuType: "L4", gpuCount: 1, listed: { offer: offer(), listedAtMs: T0 } });

async function member(email: string, amount: number): Promise<{ memberId: string; userId: string }> {
  const memberId = await addMember(w, email, "member", { allocation: amount });
  await signIn(w, email);
  const userId = (await db.all<{ id: string }>(`SELECT id FROM users WHERE email = ?`, [email]))[0]!.id;
  return { memberId, userId };
}

let n = 0;
// (op ids and jtis: 22 base64url characters, as 0017 checks them)
const op = () => `op${String(++n).padStart(20, "0")}`;
const jti = () => `jt${String(++n).padStart(20, "0")}`;
const claim = (areaKey: string, memberId: string) =>
  db.batch([stmt(
    `INSERT INTO area_restores (op_id, area_key, actor_member_id, target_snapshot_id, jti, state, lease_ms, created_ms)
     SELECT ?, ?, ?, ?, ?, 'claimed', 120000, ?
     WHERE NOT EXISTS (SELECT 1 FROM machines WHERE state IN ('starting', 'running', 'saving', 'stopping')
       AND (member_area_key = ? OR team_area_key = ? OR (member_area_key IS NULL AND project_id = ?)))`,
    op(), areaKey, memberId, newId("snapshot"), jti(), T0, areaKey, areaKey, w.projectId,
  )]);
const claims = async (areaKey: string) => (await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM area_restores WHERE area_key = ?`, [areaKey]))[0]!.n;

test("on D1: admitStart's live machine insert passes every CHECK, a member's start (member area key) and a team's (both keys)", async () => {
  const a = await member("a@example.com", 50_000_000);
  const mine = await admitStart(db, T0, req(a.userId, "member"));
  assert.equal(mine.ok, true, JSON.stringify(mine));
  const team = newId("team");
  const b = await member("b@example.com", 0);
  await db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 50000000, ?)`, newId("allocation"), w.projectId, team, T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, b.memberId),
  ]);
  const theirs = await admitStart(db, T0, req(b.userId, "team"));
  assert.equal(theirs.ok, true, JSON.stringify(theirs));
  const rows = (await db.all<{ member_area_key: string; team_area_key: string | null }>(`SELECT member_area_key, team_area_key FROM machines ORDER BY created_ms, id`)).map((r) => ({ ...r }));
  assert.deepEqual(rows.sort((x, y) => (x.member_area_key < y.member_area_key ? -1 : 1)), [
    { member_area_key: memberAreaKey(w.projectId, a.memberId), team_area_key: null },
    { member_area_key: memberAreaKey(w.projectId, b.memberId), team_area_key: teamAreaKey(w.projectId, team) },
  ].sort((x, y) => (x.member_area_key < y.member_area_key ? -1 : 1)));
});

test("on D1: the insert's cap condition refuses a place taken between the cap read and the write (the default, one machine a member), nothing written", async () => {
  const e = await member("e@example.com", 50_000_000);
  const team = newId("team");
  await db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T2', ?)`, team, w.projectId, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 50000000, ?)`, newId("allocation"), w.projectId, team, T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, e.memberId),
    stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ maxGpusPerTeam: 1000, allowedGpuTypes: ["L4"], allowedProviders: ["runpod"] }), w.projectId),
  ]);
  // (the rival pays from the team's allocation, and the team has GPUs to spare: only the member's cap
  // stands between the two)
  let raced = false;
  const racing: Db = {
    ...db,
    async all<T>(sql: string, p?: unknown[]) {
      const out = await db.all<T>(sql, p as never);
      if (!raced && sql.includes("AS team_members")) {
        raced = true;
        assert.equal((await admitStart(db, T0, req(e.userId, "team"))).ok, true, "the rival");
      }
      return out;
    },
  };
  const a = await admitStart(racing, T0, req(e.userId, "member"));
  assert.ok(raced);
  assert.deepEqual(a.ok ? null : [a.code, a.why], ["concurrencyCap", "memberCap"]);
  assert.equal((await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM machines WHERE member_id = ?`, [e.memberId]))[0]!.n, 1);
  await db.batch([stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, ALLOW, w.projectId)]);
});

test("on D1: a restore claim's insert passes its CHECKs; refused while the area has a live machine, taken once it hasn't", async () => {
  const c = await member("c@example.com", 50_000_000);
  const key = memberAreaKey(w.projectId, c.memberId);
  await claim(key, c.memberId);
  assert.equal(await claims(key), 1, "no machine in the area: claimed");
  const d = await member("d@example.com", 50_000_000);
  assert.equal((await admitStart(db, T0, req(d.userId, "member"))).ok, true);
  const busy = memberAreaKey(w.projectId, d.memberId);
  await claim(busy, d.memberId);
  assert.equal(await claims(busy), 0, "a live machine in the area: not claimed");
});
