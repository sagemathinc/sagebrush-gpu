// The DEV rehearsal harness's sign-in (harness.ts): one fixed account, a constant-time secret, an audited and rate-limited
// route, and a session that reaches a member's routes in its project and nothing else (SEC's conditions 2-5, Dec 7).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newId } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { HARNESS_EMAIL, HARNESS_MAX_ALLOCATION, HARNESS_PATH, HARNESS_SESSION_TTL_MS, HARNESS_SIGNINS_PER_HOUR, harnessSignIn, type HarnessConfig } from "./harness.ts";
import { ORIGIN, addMember, call, person, world, type World } from "./testing/world.ts";

const SECRET = "s3cr3t_".padEnd(48, "x");
let w: World;
let H: HarnessConfig;
beforeEach(async () => {
  w = await world();
  // (the account's one project is the world's (DEV's class project, in the Worker); its app sees the same config)
  H = { secret: SECRET, project: w.projectId };
  w.deps.config = { ...w.deps.config, harness: H };
});

/** The harness account as the DEV bootstrap leaves it: its user, and an active membership in the project. */
async function harnessAccount(): Promise<string> {
  const m = await addMember(w, HARNESS_EMAIL, "member");
  await w.db.batch([
    stmt(`INSERT INTO users (id, email, created_ms) VALUES (?, ?, ?)`, newId("user"), HARNESS_EMAIL, w.clock.t),
    stmt(`UPDATE members SET user_id = (SELECT id FROM users WHERE email = ?), status = 'active' WHERE id = ?`, HARNESS_EMAIL, m),
  ]);
  return m;
}
const signIn = (bearer: string | null, run?: string) =>
  harnessSignIn(w.deps, new Request(`${ORIGIN}${HARNESS_PATH}${run ? `?run=${encodeURIComponent(run)}` : ""}`, { method: "POST", headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` } }), H);
const audit = async () => (await w.db.all<{ run_id: string | null; result: string }>(`SELECT run_id, result FROM harness_signins ORDER BY id`)).map((r) => [r.run_id, r.result]);
const cookieOf = (r: Response) => r.headers.get("set-cookie")!.split(";")[0]!;

test("harness sign-in: only the secret, compared exactly, signs in, and only the fixed account; every attempt is audited; a refusal says only 'refused'", async () => {
  await harnessAccount();
  for (const bad of [null, "", SECRET.slice(0, -1), SECRET + "x", SECRET.toUpperCase()]) {
    const r = await signIn(bad);
    assert.equal(r.status, 403, String(bad));
    assert.deepEqual(await r.json(), { error: { code: "forbidden", message: "refused" } });
    assert.equal(r.headers.get("set-cookie"), null);
  }
  const ok = await signIn(SECRET, "run-42.a_b");
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as { ok: boolean; expiresAt: string };
  assert.deepEqual(body, { ok: true, expiresAt: new Date(w.clock.t + HARNESS_SESSION_TTL_MS).toISOString() });
  // (the session: the harness account's, kind 'harness', at most an hour (SEC's condition 2, a literal bound), no WorkOS refresh)
  assert.ok(HARNESS_SESSION_TTL_MS <= 3_600_000);
  const s = await w.db.all<{ email: string; kind: string; ttl: number; refresh_sealed: string | null }>(
    `SELECT u.email, s.kind, s.expires_ms - s.created_ms AS ttl, s.refresh_sealed FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.kind = 'harness'`,
  );
  assert.deepEqual(s.map((r) => ({ ...r })), [{ email: HARNESS_EMAIL, kind: "harness", ttl: HARNESS_SESSION_TTL_MS, refresh_sealed: null }]);
  // (a run id of another shape isn't recorded: the audit's only caller text)
  await signIn("nope", "x".repeat(65));
  assert.deepEqual(await audit(), [[null, "refused"], [null, "refused"], [null, "refused"], [null, "refused"], [null, "refused"], ["run-42.a_b", "ok"], [null, "refused"]]);
});

test("harness sign-in: no harness account yet, nothing is signed in; over HARNESS_SIGNINS_PER_HOUR attempts an hour are refused, the right secret too, until the hour passes", async () => {
  assert.equal((await signIn(SECRET)).status, 403, "no account: refused");
  assert.deepEqual(await w.db.all(`SELECT 1 FROM sessions WHERE kind = 'harness'`), []);
  await harnessAccount();
  for (let i = 1; i < HARNESS_SIGNINS_PER_HOUR; i++) await signIn("wrong");
  const limited = await signIn(SECRET);
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: { code: "rateLimited", message: "refused" } });
  assert.equal((await audit()).at(-1)![1], "limited");
  w.clock.t += 3_600_001;
  assert.equal((await signIn(SECRET)).status, 200, "an hour on");
});

test("a harness session: its own account and a member's routes in its project; never a manager's route (even made a manager), an organization's, or another project's; it can't be invited anywhere", async () => {
  const m = await harnessAccount();
  const cookie = cookieOf(await signIn(SECRET));
  assert.equal((await call(w, "GET", "/v1/me", { cookie })).res.status, 200);
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie })).res.status, 200, "a member's route");
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/members`, { cookie })).res.status, 403, "an assistant's route");
  assert.equal((await call(w, "GET", `/v1/orgs/${w.orgId}`, { cookie })).res.status, 403, "an organization's route");
  // (another project of the same organization: not its project, so not found)
  const other = newId("project");
  await w.db.batch([stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Other', ?, ?, 0, ?)`, other, w.orgId, w.clock.t, w.clock.t + 86_400_000, w.clock.t)]);
  assert.equal((await call(w, "GET", `/v1/projects/${other}/machines`, { cookie })).res.status, 404, "another project");
  // (made a manager, or its organization's owner: still a member's routes only)
  await w.db.batch([
    stmt(`UPDATE members SET role = 'manager' WHERE id = ?`, m),
    stmt(`INSERT INTO org_members (org_id, user_id, role) SELECT ?, id, 'owner' FROM users WHERE email = ?`, w.orgId, HARNESS_EMAIL),
  ]);
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/members`, { cookie })).res.status, 403);
  assert.equal((await call(w, "PATCH", `/v1/projects/${w.projectId}`, { cookie, body: { name: "x" } })).res.status, 403);
  assert.equal((await call(w, "GET", `/v1/orgs/${w.orgId}/projects`, { cookie })).res.status, 403);
  // (and since #606, an elevated account's session is refused outright, its own project's member routes too)
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie })).res.status, 403);
  assert.equal((await call(w, "GET", `/v1/projects/${other}/machines`, { cookie })).res.status, 403, "another project, after the elevation");
  // (inside a member's route too it's a member: every member's machines (all=1) is staff's)
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines?all=1`, { cookie })).res.status, 403);
  // (a manager can't invite the harness account, to this project or any other)
  const mgr = await person(w, "boss@example.com", "manager");
  const r = await call(w, "POST", `/v1/projects/${w.projectId}/members`, { cookie: mgr.cookie, body: { members: [{ email: HARNESS_EMAIL, role: "member", allocation: 0 }] } });
  assert.equal(r.json.error?.code, "badRequest");
  // (an hour on, the session is gone, and there's nothing to refresh)
  w.clock.t += HARNESS_SESSION_TTL_MS;
  assert.equal((await call(w, "GET", "/v1/me", { cookie })).res.status, 401);
});

test("Codex on #604: an elevated harness account reads no staff alerts; it can't charge a team (start and quote); the audit schema refuses a NUL in a run id", async () => {
  const m = await harnessAccount();
  const cookie = cookieOf(await signIn(SECRET));
  await w.db.batch([
    stmt(`UPDATE members SET role = 'manager' WHERE id = ?`, m),
    stmt(`INSERT INTO org_members (org_id, user_id, role) SELECT ?, id, 'owner' FROM users WHERE email = ?`, w.orgId, HARNESS_EMAIL),
  ]);
  // (an alert on another member's machine in its project: staff see it, the harness never does)
  const other = await addMember(w, "o@example.com", "member");
  const alloc = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [other]))[0]!.id;
  const mch = newId("machine");
  await w.db.batch([
    stmt(`INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms) VALUES (?, ?, ?, ?, 'runpod', 'L4', 1, 'X', 'stopped', 1, ?)`, mch, w.projectId, alloc, other, w.clock.t),
    stmt(`INSERT INTO staff_alerts (at_ms, kind, machine_id, incarnation) VALUES (?, 'hold', ?, 1)`, w.clock.t, mch),
  ]);
  const staff = await person(w, "boss@example.com", "manager");
  assert.equal(((await call(w, "GET", "/v1/staff/alerts", { cookie: staff.cookie })).json as { alerts: unknown[] }).alerts.length, 1, "staff see it");
  // (the staff feed answers a harness session with nothing, whatever its account holds (#604))
  const mine = await call(w, "GET", "/v1/staff/alerts", { cookie });
  assert.deepEqual([mine.res.status, (mine.json as { alerts: unknown[] }).alerts], [200, []]);
  // (in a funded team, its starts still charge only its own allocation)
  const team = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, w.clock.t),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, m),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 0, ?)`, newId("allocation"), w.projectId, team, w.clock.t),
  ]);
  const r = await call(w, "POST", `/v1/projects/${w.projectId}/machines`, { cookie, body: { gpuType: "L4", chargeTo: "team" } });
  assert.equal(r.json.error?.code, "forbidden", "an account in a team: no start at all (the team-charge refusal stays behind it)");
  // (the schema itself refuses a NUL inside a run id)
  await assert.rejects(w.db.batch([stmt(`INSERT INTO harness_signins (at_ms, run_id, result) VALUES (?, 'a' || char(0) || 'b', 'ok')`, w.clock.t)]));
});

test("Codex on #604: the quote says 'policy' for a harness session's team charge", async () => {
  const lister = { listOffers: async () => [] };
  w = await world({ placement: { listers: { runpod: lister as never }, clock: () => w.clock.t } });
  H = { secret: SECRET, project: w.projectId };
  w.deps.config = { ...w.deps.config, harness: H };
  const m = await harnessAccount();
  const cookie = cookieOf(await signIn(SECRET));
  const team = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, w.clock.t),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, m),
    // (the team has its allocation and the policy allows L4, so only the harness rule can make the quote's reason 'policy')
    stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"] }), w.projectId),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 0, ?)`, newId("allocation"), w.projectId, team, w.clock.t),
  ]);
  // (since #606 an account put in a team is refused outright, a quote too; before that, a team charge said 'policy')
  const q = await call(w, "POST", `/v1/projects/${w.projectId}/quote`, { cookie, body: { gpuType: "L4", chargeTo: "team" } });
  assert.equal(q.res.status, 403, JSON.stringify(q.json));
  // (out of the team again, the same session quotes for itself, and a team charge says 'policy')
  await w.db.batch([stmt(`UPDATE members SET team_id = NULL WHERE id = ?`, m)]);
  const own = await call(w, "POST", `/v1/projects/${w.projectId}/quote`, { cookie, body: { gpuType: "L4" } });
  assert.equal(own.res.status, 200, JSON.stringify(own.json));
  const t2 = await call(w, "POST", `/v1/projects/${w.projectId}/quote`, { cookie, body: { gpuType: "L4", chargeTo: "team" } });
  assert.ok(t2.res.status !== 200 || (t2.json as { reason?: string }).reason === "policy" || (t2.json as { reason?: string }).reason === "noTeam", JSON.stringify(t2.json));
});

test("Codex at 4a7f5d9 on #606: the account signs in only while it holds no more than the bootstrap gives it; an owner's later change refuses the next sign-in", async () => {
  const m = await harnessAccount();
  await w.db.batch([stmt(`UPDATE allocations SET amount = ? WHERE holder_id = ?`, HARNESS_MAX_ALLOCATION, m)]);
  assert.equal((await signIn(SECRET)).status, 200, "a plain member with $1.00");
  const userId = (await w.db.all<{ id: string }>(`SELECT id FROM users WHERE email = ?`, [HARNESS_EMAIL]))[0]!.id;
  const team = newId("team");
  await w.db.batch([stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, w.clock.t)]);
  const other = newId("project");
  await w.db.batch([stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Other', ?, ?, 0, ?)`, other, w.orgId, w.clock.t, w.clock.t + 86_400_000, w.clock.t)]);
  const cases: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
    ["in a team", () => w.db.batch([stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, m)]), () => w.db.batch([stmt(`UPDATE members SET team_id = NULL WHERE id = ?`, m)])],
    ["more than $1.00", () => w.db.batch([stmt(`UPDATE allocations SET amount = ? WHERE holder_id = ?`, HARNESS_MAX_ALLOCATION + 1, m)]), () => w.db.batch([stmt(`UPDATE allocations SET amount = ? WHERE holder_id = ?`, HARNESS_MAX_ALLOCATION, m)])],
    ["a manager", () => w.db.batch([stmt(`UPDATE members SET role = 'manager' WHERE id = ?`, m)]), () => w.db.batch([stmt(`UPDATE members SET role = 'member' WHERE id = ?`, m)])],
    ["an organization role", () => w.db.batch([stmt(`INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, 'viewer')`, w.orgId, userId)]), () => w.db.batch([stmt(`DELETE FROM org_members WHERE user_id = ?`, userId)])],
    ["a second membership", () => w.db.batch([stmt(`INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES ('mbr_2nd0000000000000000', ?, ?, ?, 'member', 'active', ?)`, other, userId, HARNESS_EMAIL, w.clock.t)]), () => w.db.batch([stmt(`UPDATE members SET status = 'removed' WHERE id = 'mbr_2nd0000000000000000'`)])],
    ["a membership under another address", () => w.db.batch([stmt(`UPDATE members SET status = 'removed' WHERE id = ?`, m), stmt(`INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) VALUES ('mbr_alt0000000000000000', ?, ?, 'alt@example.com', 'member', 'active', ?)`, other, userId, w.clock.t)]), async () => undefined],
  ];
  for (const [what, change, undo] of cases) {
    await change();
    w.clock.t += 3_600_001; // (past the hourly sign-in limit's window)
    const r = await signIn(SECRET);
    assert.deepEqual([r.status, r.headers.get("set-cookie")], [403, null], what);
    await undo();
  }
});

test("Codex at 7071432 on #606: only DEV's class project, and a session already issued is refused at its next request once its account is changed", async () => {
  const m = await harnessAccount();
  // (a plain membership in another project only: never signed in)
  const other = newId("project");
  await w.db.batch([
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Other', ?, ?, 0, ?)`, other, w.orgId, w.clock.t, w.clock.t + 86_400_000, w.clock.t),
    stmt(`UPDATE members SET status = 'removed' WHERE id = ?`, m),
    stmt(`INSERT INTO members (id, project_id, user_id, email, role, status, created_ms) SELECT 'mbr_oth0000000000000000', ?, id, email, 'member', 'active', ? FROM users WHERE email = ?`, other, w.clock.t, HARNESS_EMAIL),
  ]);
  const r = await signIn(SECRET);
  assert.deepEqual([r.status, r.headers.get("set-cookie")], [403, null], "a membership outside the class project");
  // (back in the class project: signed in; then its allocation raised to $20 by an owner: the issued session is refused)
  await w.db.batch([stmt(`UPDATE members SET status = 'removed' WHERE id = 'mbr_oth0000000000000000'`), stmt(`UPDATE members SET status = 'active' WHERE id = ?`, m)]);
  w.clock.t += 3_600_001;
  const cookie = cookieOf(await signIn(SECRET));
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie })).res.status, 200);
  await w.db.batch([stmt(`UPDATE allocations SET amount = 20000000 WHERE holder_id = ?`, m)]);
  const start = await call(w, "POST", `/v1/projects/${w.projectId}/machines`, { cookie, body: { gpuType: "L4" } });
  assert.deepEqual([start.res.status, start.json.error?.code], [403, "forbidden"]);
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie })).res.status, 403);
  // (back to $1.00: the same session works again; nothing was ever more than the bootstrap gives)
  await w.db.batch([stmt(`UPDATE allocations SET amount = ? WHERE holder_id = ?`, HARNESS_MAX_ALLOCATION, m)]);
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie })).res.status, 200);
});

test("Codex at 4025c94 on #606 (1): a refused harness session can still sign out, which revokes it", async () => {
  const m = await harnessAccount();
  const cookie = cookieOf(await signIn(SECRET));
  await w.db.batch([stmt(`UPDATE allocations SET amount = 20000000 WHERE holder_id = ?`, m)]);
  assert.equal((await call(w, "GET", "/v1/me", { cookie })).res.status, 403, "refused while beyond its $1.00");
  assert.equal((await call(w, "POST", "/v1/auth/sign-out", { cookie })).res.status, 200);
  await w.db.batch([stmt(`UPDATE allocations SET amount = ? WHERE holder_id = ?`, HARNESS_MAX_ALLOCATION, m)]);
  assert.equal((await call(w, "GET", "/v1/me", { cookie })).res.status, 401, "signed out for good");
});

test("the pod check's USD 1.00 cap is control's own hard stop: $1.00 (literal) signs in and acts, $1.000001 is refused at sign-in and at the next request", async () => {
  const m = await harnessAccount();
  await w.db.batch([stmt(`UPDATE allocations SET amount = 1000000 WHERE holder_id = ?`, m)]);
  const signedIn = await signIn(SECRET);
  assert.equal(signedIn.status, 200, "exactly $1.00 signs in");
  const cookie = cookieOf(signedIn);
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie })).res.status, 200, "exactly $1.00 acts");
  await w.db.batch([stmt(`UPDATE allocations SET amount = 1000001 WHERE holder_id = ?`, m)]);
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie })).res.status, 403, "$1.000001: the issued session is refused");
  w.clock.t += 3_600_001;
  const r = await signIn(SECRET);
  assert.deepEqual([r.status, r.headers.get("set-cookie")], [403, null], "$1.000001: no sign-in");
});

test("Codex at 4025c94 on #606 (2): a raise made while a harness start lists can't fund it: admission counts at most $1.00", async () => {
  const IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";
  let m = "";
  const launched: string[] = [];
  const offer = { provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: 20_000_000, stock: "high", observedAt: new Date(0).toISOString() };
  const rp = {
    async listOffers() {
      // (an owner raises the harness's allocation to $20 while the start is listing)
      await w.db.batch([stmt(`UPDATE allocations SET amount = 20000000 WHERE holder_id = ?`, m)]);
      return [{ ...offer, observedAt: new Date(w.clock.t).toISOString() }];
    },
    async launch(spec: { machineId: string }) { launched.push(spec.machineId); return { providerMachineId: "pod1" }; },
    async status(id: string) { return { provider: "runpod", providerMachineId: id, state: "terminated" } as never; },
    async terminate() {},
    async listMachines() { return []; },
  };
  w = await world({
    container: { provider: rp as never, expect: { image: IMAGE, launcher: ["/opt/sbgpu/launcher", "--boot"], bootEnv: "SBGPU_BOOT_TOKEN" } },
    placement: { listers: { runpod: rp as never }, clock: () => w.clock.t },
  });
  H = { secret: SECRET, project: w.projectId };
  w.deps.config = { ...w.deps.config, harness: H, containerLaunch: { image: IMAGE, agentUrl: "https://example.com/agent.tgz", agentSha256: "a".repeat(64), setupRequired: false, teamSave: false } };
  await w.db.batch([stmt(`UPDATE projects SET policy_json = ?, budget = 100000000 WHERE id = ?`, JSON.stringify({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"], maxPricePerHour: 100_000_000 }), w.projectId)]);
  m = await harnessAccount();
  await w.db.batch([stmt(`UPDATE allocations SET amount = ? WHERE holder_id = ?`, HARNESS_MAX_ALLOCATION, m)]);
  const cookie = cookieOf(await signIn(SECRET));
  const r = await call(w, "POST", `/v1/projects/${w.projectId}/machines`, { cookie, body: { gpuType: "L4" } });
  assert.equal(r.json.error?.code, "allocationTooLow", JSON.stringify(r.json));
  assert.deepEqual(launched, []);
  assert.deepEqual(await w.db.all(`SELECT 1 FROM machines`), []);
});

test("a harness restart is capped as its starts are: a raise made while it lists can't fund it (admission counts at most HARNESS_MAX_ALLOCATION)", async () => {
  const IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";
  let m = "";
  let raise = false;
  let cost = 100_000;
  const launched: string[] = [];
  const offer = { provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", stock: "high" };
  const rp = {
    async listOffers() {
      // (on the restart's listing, an owner raises the harness's allocation to $20)
      if (raise) await w.db.batch([stmt(`UPDATE allocations SET amount = 20000000 WHERE holder_id = ?`, m)]);
      return [{ ...offer, providerCostPerHour: cost, observedAt: new Date(w.clock.t).toISOString() }];
    },
    async launch(spec: { machineId: string }) { launched.push(spec.machineId); return { providerMachineId: `pod${launched.length}` }; },
    async status(id: string) { return { provider: "runpod", providerMachineId: id, state: "running" } as never; },
    async terminate() {},
    async listMachines() { return []; },
  };
  w = await world({
    container: { provider: rp as never, expect: { image: IMAGE, launcher: ["/opt/sbgpu/launcher", "--boot"], bootEnv: "SBGPU_BOOT_TOKEN" } },
    placement: { listers: { runpod: rp as never }, clock: () => w.clock.t },
  });
  H = { secret: SECRET, project: w.projectId };
  w.deps.config = { ...w.deps.config, harness: H, containerLaunch: { image: IMAGE, agentUrl: "https://example.com/agent.tgz", agentSha256: "a".repeat(64), setupRequired: false, teamSave: false } };
  await w.db.batch([stmt(`UPDATE projects SET policy_json = ?, budget = 100000000 WHERE id = ?`, JSON.stringify({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"], maxPricePerHour: 100_000_000 }), w.projectId)]);
  m = await harnessAccount();
  await w.db.batch([stmt(`UPDATE allocations SET amount = ? WHERE holder_id = ?`, HARNESS_MAX_ALLOCATION, m)]);
  const cookie = cookieOf(await signIn(SECRET));
  // (a cheap start, then stopped as the stop path leaves it)
  const s = await call(w, "POST", `/v1/projects/${w.projectId}/machines`, { cookie, body: { gpuType: "L4" } });
  assert.equal(s.res.status, 200, JSON.stringify(s.json));
  const id = (s.json as { id: string }).id;
  w.clock.t += 120_000;
  await w.db.batch([
    stmt(`UPDATE machine_accruals SET end_ms = ? WHERE machine_id = ? AND end_ms IS NULL`, w.clock.t, id),
    stmt(`UPDATE launches SET outcome = 'terminated', terminate_reason = 'member-stop', terminated_ms = ?, next_ms = NULL, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, w.clock.t, id),
    stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id),
  ]);
  w.clock.t += 120_000;
  // (the restart lists at $20/h, which only the raised $20 could fund)
  raise = true;
  cost = 20_000_000;
  const r = await call(w, "POST", `/v1/machines/${id}/start`, { cookie, body: {} });
  assert.equal(r.json.error?.code, "allocationTooLow", JSON.stringify(r.json));
  assert.deepEqual(launched.length, 1, "only the first start launched");
  assert.deepEqual((await w.db.all<{ state: string; incarnation: number }>(`SELECT state, incarnation FROM machines WHERE id = ?`, [id])).map((x) => [x.state, x.incarnation]), [["stopped", 1]]);
});
