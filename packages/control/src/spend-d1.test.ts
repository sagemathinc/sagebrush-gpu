// The D1 runtime contract for the spend reads' query: on the repo's pinned local D1 (Miniflare), the
// meters restricted to requested allocations (one JSON parameter, read with json_each) return exactly
// those, every arm included (a team's who's-spending lines), and all of them with no restriction.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newId } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like, type Db } from "./db.ts";
import { meters } from "./spend.ts";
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

test("on D1: meters for requested allocations only (every arm), and for all of them unrestricted", async () => {
  const a = await addMember(w, "a@example.com", "member", { allocation: 0 });
  const b = await addMember(w, "b@example.com", "member", { allocation: 0 });
  const team = newId("team");
  const teamAlloc = newId("allocation");
  await db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 0, ?)`, teamAlloc, w.projectId, team, T0),
  ]);
  const allocOf = async (holder: string) => (await db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [holder]))[0]!.id;
  const [aa, ba] = [await allocOf(a), await allocOf(b)];
  const ids = async (only: string[] | null) => (await meters(db, w.projectId, T0, only)).map((m) => m.allocationId).sort();
  assert.deepEqual(await ids([aa]), [aa]);
  assert.deepEqual(await ids([aa, teamAlloc]), [aa, teamAlloc].sort());
  assert.deepEqual(await ids([]), []);
  assert.deepEqual(await ids(null), [aa, ba, teamAlloc].sort());
  const t = (await meters(db, w.projectId, T0, [teamAlloc]))[0]!;
  assert.deepEqual([t.members, t.other], [[], 0]);
});
