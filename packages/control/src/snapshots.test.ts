// The snapshots' list until saves exist (snapshots.ts): every area empty, with the project's retention
// figures; the area rules (the caller's own, or their current team's; notFound without a team); the
// request's shape; and the route's access. Mock-only.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, SNAPSHOT_REFUSALS, newId } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { T0, addMember, call, person, signIn, world, type World } from "./testing/world.ts";

let w: World;
beforeEach(async () => {
  w = await world();
});
const list = (cookie: string, query: string) => call(w, "GET", `/v1/projects/${w.projectId}/snapshots${query}`, { cookie });

test("snapshots: no saves yet, so the member's area is empty, with the project's retention figures (the defaults, then an override)", async () => {
  const a = await person(w, "a@example.com", "member");
  const r = await list(a.cookie, "?area=member");
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.json, { items: [], keepLast: DEFAULT_POLICY.snapshotKeepLast, namedMax: DEFAULT_POLICY.snapshotNamedMax });
  await w.db.batch([stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ snapshotKeepLast: 9, snapshotNamedMax: 3 }), w.projectId)]);
  assert.deepEqual((await list(a.cookie, "?area=member")).json, { items: [], keepLast: 9, namedMax: 3 });
});

test("snapshots: the team area is the caller's current team's: notFound with no team, empty with one", async () => {
  const a = await person(w, "a@example.com", "member");
  const none = await list(a.cookie, "?area=team");
  assert.equal(none.res.status, 404);
  assert.deepEqual(none.json.error, { code: "notFound", message: SNAPSHOT_REFUSALS.notFound.message });
  const team = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, a.memberId),
  ]);
  const r = await list(a.cookie, "?area=team");
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.json.items, []);
});

test("snapshots: the team area follows the caller's own membership, not another member's (one with a team, one without, one project)", async () => {
  const a = await person(w, "has-team@example.com", "member");
  const b = await person(w, "no-team@example.com", "member");
  const team = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, a.memberId),
  ]);
  const yes = await list(a.cookie, "?area=team");
  const no = await list(b.cookie, "?area=team");
  assert.deepEqual([yes.res.status, yes.json.items], [200, []]);
  assert.equal(no.res.status, 404);
  assert.deepEqual(no.json.error, { code: "notFound", message: SNAPSHOT_REFUSALS.notFound.message });
});

test("snapshots: the area must be member or team, in the contract's words; staff see only their own areas too", async () => {
  const a = await person(w, "a@example.com", "member");
  for (const q of ["", "?area=", "?area=all", "?area=MEMBER", "?area=member&area=team"]) {
    const r = await list(a.cookie, q);
    assert.equal(r.res.status, 400, q);
    assert.deepEqual(r.json.error, { code: "badRequest", message: SNAPSHOT_REFUSALS.badRequest.message }, q);
  }
  const boss = await person(w, "m@example.com", "manager");
  assert.equal((await list(boss.cookie, "?area=member")).res.status, 200);
  assert.equal((await list(boss.cookie, "?area=team")).res.status, 404, "a manager in no team has no team area");
});

test("snapshots: each project's own retention figures, for a caller in two projects", async () => {
  const a = await person(w, "a@example.com", "member");
  const other = newId("project");
  await w.db.batch([
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms, policy_json) VALUES (?, ?, 'Other', ?, ?, 0, ?, ?)`, other, w.orgId, T0, T0 + 86_400_000, T0, JSON.stringify({ snapshotKeepLast: 47, snapshotNamedMax: 19 })),
    stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ snapshotKeepLast: 3, snapshotNamedMax: 2 }), w.projectId),
  ]);
  await addMember(w, "a@example.com", "member", { projectId: other });
  await signIn(w, "a@example.com");
  const there = await call(w, "GET", `/v1/projects/${other}/snapshots?area=member`, { cookie: a.cookie });
  assert.deepEqual([there.res.status, there.json], [200, { items: [], keepLast: 47, namedMax: 19 }]);
  assert.deepEqual((await list(a.cookie, "?area=member")).json, { items: [], keepLast: 3, namedMax: 2 });
});

test("snapshots: the team area answers the project's retention figures too", async () => {
  const a = await person(w, "a@example.com", "member");
  const team = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, a.memberId),
    stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ snapshotKeepLast: 1, snapshotNamedMax: 0 }), w.projectId),
  ]);
  assert.deepEqual((await list(a.cookie, "?area=team")).json, { items: [], keepLast: 1, namedMax: 0 });
});

test("snapshots: an organization owner with no active membership in the project has no area (notFound, in the contract's words)", async () => {
  const o = await person(w, "owner@example.com", "member");
  const userId = (await w.db.all<{ id: string }>(`SELECT id FROM users WHERE email = 'owner@example.com'`))[0]!.id;
  await w.db.batch([
    stmt(`INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, 'owner')`, w.orgId, userId),
    stmt(`UPDATE members SET status = 'removed' WHERE id = ?`, o.memberId),
  ]);
  const r = await list(o.cookie, "?area=member");
  assert.equal(r.res.status, 404);
  assert.deepEqual(r.json.error, { code: "notFound", message: SNAPSHOT_REFUSALS.notFound.message });
});

test("snapshots: the route's access: signed out, or not a member of this project, is refused before the area is read", async () => {
  const out = await call(w, "GET", `/v1/projects/${w.projectId}/snapshots?area=member`);
  assert.equal(out.res.status, 401);
  const other = await world();
  const stranger = await person(other, "s@example.com", "member");
  // (a session from another world's database isn't one here)
  assert.notEqual((await list(stranger.cookie, "?area=member")).res.status, 200);
  const removed = await person(w, "r@example.com", "member");
  await w.db.batch([stmt(`UPDATE members SET status = 'removed' WHERE id = ?`, removed.memberId)]);
  assert.notEqual((await list(removed.cookie, "?area=member")).res.status, 200);
});
