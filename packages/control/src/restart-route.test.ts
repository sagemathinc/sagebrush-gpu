// Restarting a stopped machine (POST /v1/machines/:machineId/start, restartMachine; start.ts admitRestart): the same
// placement, admission and container launch as a start, for the machine's next incarnation. Through the app with a fake
// RunPod. SEC's R1-R8 and the coordinator's rulings (Dec 7 2026): owner only (staff 403); only from stopped; the
// machine's own allocation, a team's only while the member is still in it (policy); a race with a delete answers
// notFound; the pinned minute held at the dearer rate; stale-start timing from the restart (started_ms, 0053).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { newId, type Machine } from "@sbgpu/api";
import { ProviderError, nameFields, type LaunchSpec, type Offer, type OfferQuery, type ProviderMachineStatus } from "@sbgpu/providers";
import { stmt } from "./db.ts";
import type { ContainerProvider } from "./container.ts";
import { START_INTENT_GRACE_MS, admitRestart, failStaleStarts } from "./start.ts";
import { clearListings } from "./placement.ts";
import { planAccrual } from "./ledger.ts";
import { T0, call, code, person, world, type World } from "./testing/world.ts";

const IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";
const LAUNCHER = ["/opt/sbgpu/launcher", "--boot"];
const COST = 440_000;

class FakeRunPod implements ContainerProvider {
  offers: Offer[] = [];
  specs: LaunchSpec[] = [];
  queries: OfferQuery[] = [];
  /** Data centers whose creates are refused for want of room. */
  full = new Set<string>();
  n = 0;
  async listOffers(q: OfferQuery): Promise<Offer[]> {
    this.queries.push(q);
    return this.offers;
  }
  async launch(spec: LaunchSpec): Promise<{ providerMachineId: string }> {
    this.specs.push(spec);
    if (this.full.has(spec.dataCenter)) throw new ProviderError("runpod", "no_capacity", "no instances available");
    return { providerMachineId: `pod${++this.n}` };
  }
  async status(id: string): Promise<ProviderMachineStatus> {
    return { provider: "runpod", providerMachineId: id, ...nameFields("x"), state: "terminated" } as unknown as ProviderMachineStatus;
  }
  async terminate(): Promise<void> {}
  async listMachines(): Promise<ProviderMachineStatus[]> {
    return [];
  }
}
const offer = (o: Partial<Offer> = {}): Offer => ({
  provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: COST, stock: "high", observedAt: new Date(T0).toISOString(), ...o,
});

let w: World;
let rp: FakeRunPod;
beforeEach(async () => {
  clearListings();
  rp = new FakeRunPod();
  rp.offers = [offer()];
  w = await world({
    container: { provider: rp, expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: "SBGPU_BOOT_TOKEN" } },
    placement: { listers: { runpod: rp }, clock: () => w.clock.t },
  });
  w.deps.config = { ...w.deps.config, containerLaunch: { image: IMAGE, agentUrl: "https://example.com/agent.tgz", agentSha256: createHash("sha256").update("agent").digest("hex"), setupRequired: false, teamSave: false } };
  await w.db.batch([stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"] }), w.projectId)]);
});

async function student(allocation = 50_000_000) {
  const s = await person(w, `${Math.random().toString(36).slice(2, 8)}@example.com`, "member");
  await w.db.batch([stmt(`UPDATE allocations SET amount = ? WHERE holder_id = ?`, allocation, s.memberId)]);
  return s;
}
const start = (cookie: string, body: unknown = { gpuType: "L4" }) => call(w, "POST", `/v1/projects/${w.projectId}/machines`, { cookie, body });
const restart = (cookie: string, id: string, body: unknown = {}) => call(w, "POST", `/v1/machines/${id}/start`, { cookie, body });
const row = async (id: string) =>
  ({ ...(await w.db.all<{ state: string; incarnation: number; provider: string; data_center: string; admitted_cost_per_hour: number; started_ms: number; created_ms: number }>(
    `SELECT state, incarnation, provider, data_center, admitted_cost_per_hour, started_ms, created_ms FROM machines WHERE id = ?`, [id]))[0]! });

/** A started machine, then stopped as the stop path leaves it (at `stopAtMs`): its accrual closed, its launch terminated, the machine stopped. */
async function stopped(cookie: string, body?: unknown, stopAtMs?: number): Promise<string> {
  const r = await start(cookie, body);
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  const id = (r.json as unknown as Machine).id;
  if (stopAtMs !== undefined) w.clock.t = stopAtMs;
  await w.db.batch([
    stmt(`UPDATE machine_accruals SET end_ms = ? WHERE machine_id = ? AND end_ms IS NULL`, w.clock.t, id),
    stmt(`UPDATE launches SET outcome = 'terminated', terminate_reason = 'member-stop', terminated_ms = ?, next_ms = NULL, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, w.clock.t, id),
    stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id),
  ]);
  clearListings();
  return id;
}

test("restart: a stopped machine started again as incarnation 2 on a fresh offer, at that offer's rate and data center, launched as its own", async () => {
  const s = await student();
  const id = await stopped(s.cookie);
  w.clock.t += 3_600_000;
  rp.offers = [offer({ providerCostPerHour: COST + 10_000, dataCenter: "US-TX-3", country: "US", observedAt: new Date(w.clock.t).toISOString() })];
  const r = await restart(s.cookie, id);
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  const m = r.json as unknown as Machine;
  assert.deepEqual([m.id, m.state, m.gpuType, m.gpuCount], [id, "starting", "L4", 1]);
  const now = await row(id);
  assert.deepEqual([now.incarnation, now.data_center, now.admitted_cost_per_hour, now.started_ms], [2, "US-TX-3", COST + 10_000, w.clock.t]);
  assert.ok(now.created_ms < now.started_ms);
  // (its own launch, rate and boot token at incarnation 2; incarnation 1's stay as they were)
  const launches = await w.db.all<{ incarnation: number; outcome: string }>(`SELECT incarnation, outcome FROM launches WHERE machine_id = ? ORDER BY incarnation`, [id]);
  assert.deepEqual(launches.map((l) => ({ ...l })), [{ incarnation: 1, outcome: "terminated" }, { incarnation: 2, outcome: "creating" }]);
  const rates = await w.db.all<{ incarnation: number; c: number }>(`SELECT incarnation, provider_cost_per_hour AS c FROM launch_rates WHERE machine_id = ? ORDER BY incarnation`, [id]);
  assert.deepEqual(rates.map((x) => ({ ...x })), [{ incarnation: 1, c: COST }, { incarnation: 2, c: COST + 10_000 }]);
  assert.deepEqual([rp.specs.length, rp.specs[1]!.machineId, rp.specs[1]!.dataCenter, rp.specs[1]!.maxProviderCostPerHour], [2, id, "US-TX-3", COST + 10_000]);
  assert.equal((await w.db.all(`SELECT 1 FROM boot_tokens WHERE machine_id = ? AND incarnation = 2`, [id])).length, 1);
});

test("restart: a refused place doesn't fall through (the start's fall-through is for new machines): noCapacity, one create, the listings dropped", async () => {
  const s = await student();
  const id = await stopped(s.cookie);
  rp.offers = [offer({ dataCenter: "EU-RO-1", country: "RO" }), offer({ providerCostPerHour: COST + 1, dataCenter: "US-TX-3", country: "US" })];
  rp.full = new Set(["EU-RO-1"]);
  const r = await restart(s.cookie, id);
  assert.equal(code(r), "noCapacity");
  assert.deepEqual(rp.specs.slice(1).map((x) => x.dataCenter), ["EU-RO-1"]);
  const before = rp.queries.length;
  await call(w, "POST", `/v1/projects/${w.projectId}/quote`, { cookie: s.cookie, body: { gpuType: "L4" } });
  assert.equal(rp.queries.length, before + 1, "the next quote lists afresh: the shared listing was dropped");
});

test("restart: only the machine's own member; staff who can see it get 403, another member finds nothing; nothing written either way", async () => {
  const s = await student();
  const other = await student();
  const staff = await person(w, "boss@example.com", "manager");
  const id = await stopped(s.cookie);
  const before = await row(id);
  assert.deepEqual([(await restart(staff.cookie, id)).res.status, code(await restart(staff.cookie, id))], [403, "forbidden"]);
  assert.equal(code(await restart(other.cookie, id)), "notFound");
  assert.equal(code(await restart(s.cookie, newId("machine"))), "notFound");
  assert.deepEqual(await row(id), before);
  assert.equal(rp.specs.length, 1);
});

test("restart: a stopped machine whose last accrual is still open is refused (notStopped), with nothing listed or written", async () => {
  const s = await student();
  const r = await start(s.cookie);
  const id = (r.json as unknown as Machine).id;
  await w.db.batch([stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id)]);
  clearListings();
  assert.equal(code(await restart(s.cookie, id)), "invalidState");
  assert.deepEqual([(await row(id)).state, (await row(id)).incarnation], ["stopped", 1]);
  assert.equal(rp.specs.length, 1);
});

test("restart: only from stopped, refused before any provider is listed; a failed machine is never restarted; a deleted one is not found", async () => {
  const s = await student();
  const r = await start(s.cookie);
  const id = (r.json as unknown as Machine).id;
  for (const state of ["starting", "running", "saving", "stopping", "failed"]) {
    await w.db.batch([stmt(`UPDATE machines SET state = ? WHERE id = ?`, state, id)]);
    const queries = rp.queries.length;
    assert.equal(code(await restart(s.cookie, id)), "invalidState", state);
    assert.equal(rp.queries.length, queries, `${state}: nothing listed`);
    assert.equal((await row(id)).incarnation, 1);
  }
  await w.db.batch([stmt(`UPDATE machines SET state = 'deleted' WHERE id = ?`, id)]);
  assert.equal(code(await restart(s.cookie, id)), "notFound");
  // (the body is {}: anything in it is refused)
  const id2 = await stopped(s.cookie);
  assert.equal(code(await restart(s.cookie, id2, { gpuType: "H100" })), "badRequest");
  assert.equal((await row(id2)).state, "stopped");
});

test("restart: charged to the machine's own allocation; a team's only while the member is still in that team (policy), and its new team is never charged", async () => {
  const s = await student(0);
  const team = newId("team");
  const other = newId("team");
  const alloc = newId("allocation");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'A', ?), (?, ?, 'B', ?)`, team, w.projectId, T0, other, w.projectId, T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, s.memberId),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 50000000, ?)`, alloc, w.projectId, team, T0),
  ]);
  const id = await stopped(s.cookie, { gpuType: "L4", chargeTo: "team" });
  await w.db.batch([stmt(`UPDATE members SET team_id = ? WHERE id = ?`, other, s.memberId)]);
  assert.equal(code(await restart(s.cookie, id)), "policy");
  assert.equal((await row(id)).state, "stopped");
  // (back in the team: admitted, still on the team's allocation, its area key re-pinned to that team)
  await w.db.batch([stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, s.memberId)]);
  clearListings();
  assert.equal((await restart(s.cookie, id)).res.status, 200);
  const m = (await w.db.all<{ allocation_id: string; team_area_key: string }>(`SELECT allocation_id, team_area_key FROM machines WHERE id = ?`, [id]))[0]!;
  assert.deepEqual([m.allocation_id, m.team_area_key], [alloc, `t:${w.projectId}:${team}`]);
});

test("restart: the DEV harness session never restarts a machine on a team's allocation (since #606 an account in a team is refused outright; the route's team-charge refusal stays behind it)", async () => {
  const s = await student(0);
  const team = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'A', ?)`, team, w.projectId, T0),
    stmt(`UPDATE members SET team_id = ? WHERE id = ?`, team, s.memberId),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, 50000000, ?)`, newId("allocation"), w.projectId, team, T0),
  ]);
  const id = await stopped(s.cookie, { gpuType: "L4", chargeTo: "team" });
  await w.db.batch([stmt(`UPDATE sessions SET kind = 'harness' WHERE user_id = (SELECT user_id FROM members WHERE id = ?)`, s.memberId)]);
  assert.equal(code(await restart(s.cookie, id)), "forbidden");
  assert.equal((await row(id)).state, "stopped");
});

test("restart: a race lost to a delete answers notFound, to another restart invalidState; nothing written by the loser", async () => {
  const s = await student();
  const id = await stopped(s.cookie);
  const listed = { offer: offer(), listedAtMs: w.clock.t };
  const memberUser = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s.memberId]))[0]!.user_id;
  for (const [what, change, want] of [
    ["deleted", stmt(`UPDATE machines SET state = 'deleted' WHERE id = ?`, id), "noMachine"],
    ["restarted", stmt(`UPDATE machines SET state = 'starting', incarnation = incarnation + 1 WHERE id = ?`, id), "notStopped"],
  ] as const) {
    const real = w.db;
    let raced = false;
    const db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
      if (!raced && ss.some((x) => x.sql.includes("incarnation = incarnation + 1, provider"))) {
        raced = true;
        await real.batch([change]);
      }
      return real.batch(ss);
    } };
    const before = (await row(id)).incarnation;
    const a = await admitRestart(db, w.clock.t, { userId: memberUser, machineId: id, listed });
    assert.deepEqual([a.ok, !a.ok && a.why], [false, want], what);
    assert.equal((await row(id)).incarnation, what === "restarted" ? before + 1 : before, `${what}: only the winner's step`);
    await w.db.batch([stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id)]);
  }
});

test("restart: the pinned minute (its last incarnation ended in this UTC minute) is held at the dearer rate; a minute on, only the new rate", async () => {
  const old = 6_000_000; // (the first incarnation's rate: far dearer than the new offer's)
  const s = await student();
  await w.db.batch([stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"], maxPricePerHour: 100_000_000 }), w.projectId)]);
  rp.offers = [offer({ providerCostPerHour: old })];
  clearListings();
  // (incarnation 1 ran at the old rate and ended 10 s into a minute; that minute is billed at its first rate, the old one)
  const minute = Math.floor(w.clock.t / 60_000) * 60_000 + 60_000;
  const id = await stopped(s.cookie, undefined, minute + 10_000);
  w.clock.t = minute + 20_000;
  rp.offers = [offer()];
  // (an allocation with exactly enough for the new rate's start but not the old rate's extra for that minute)
  const listed = { offer: offer(), listedAtMs: w.clock.t };
  const userId = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s.memberId]))[0]!.user_id;
  const enough = async (amount: number) => {
    // (a dry admission at this allocation amount: the money read sees `amount`, and the write never happens)
    const real = w.db;
    const dry = {
      ...real,
      async all<T>(sql: string, params?: unknown[]): Promise<T[]> {
        const rows = await real.all<T>(sql, params as never);
        return sql.includes("SELECT 'alloc' AS kind") ? rows.map((r) => ((r as { kind: string }).kind === "alloc" ? { ...r, amount } : r)) : rows;
      },
      async batch(): Promise<never> {
        throw new Error("CHECK constraint failed: ok = 1");
      },
    };
    const a = await admitRestart(dry as never, w.clock.t, { userId, machineId: id, listed });
    return a.ok || a.why !== "allocationTooLow";
  };
  // (the least amount admitted without the pin: found by bisection on a minute later, where nothing is pinned)
  const at = w.clock.t;
  w.clock.t = minute + 60_000 + 1;
  let lo = 0, hi = 1_000_000_000;
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (await enough(mid)) hi = mid; else lo = mid; }
  const unpinned = hi;
  w.clock.t = at;
  // (in the pinned minute that amount isn't enough: the old rate's extra for it is held too)
  assert.equal(await enough(unpinned), false, "the pinned minute's extra is held");
  assert.equal(await enough(unpinned + 2 * Math.ceil(old / 60) + 10_000), true);
});

test("restart: stale-start cleanup times the new incarnation from its restart (started_ms), never from the machine's creation", async () => {
  const s = await student();
  const id = await stopped(s.cookie);
  w.clock.t += 10 * 3_600_000;
  // (admitted with no launch intent yet, as a crash between admission and intent leaves it)
  const userId = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s.memberId]))[0]!.user_id;
  const a = await admitRestart(w.db, w.clock.t, { userId, machineId: id, listed: { offer: offer(), listedAtMs: w.clock.t } });
  assert.ok(a.ok, JSON.stringify(a));
  assert.equal(await failStaleStarts(w.db, w.clock.t + START_INTENT_GRACE_MS - 1), 0, "within its grace, though created hours ago");
  assert.equal((await row(id)).state, "starting");
  assert.equal(await failStaleStarts(w.db, w.clock.t + START_INTENT_GRACE_MS), 1);
  assert.deepEqual([(await row(id)).state, (await row(id)).incarnation], ["failed", 2]);
});

test("restart: incarnation 1's launch reports are no longer this machine's: the old incarnation's pod reads leave incarnation 2 alone", async () => {
  const s = await student();
  const id = await stopped(s.cookie);
  assert.equal((await restart(s.cookie, id)).res.status, 200);
  // (incarnation 1's boot token is spent; a stale-start or watchdog pass at incarnation 1 finds nothing to move)
  const t1 = (await w.db.all<{ used: number | null; launch: string }>(`SELECT b.used_ms AS used, l.outcome AS launch FROM boot_tokens b JOIN launches l ON l.machine_id = b.machine_id AND l.incarnation = b.incarnation WHERE b.machine_id = ? AND b.incarnation = 1`, [id]))[0];
  assert.equal(t1?.launch, "terminated");
  await w.db.batch([stmt(`UPDATE machines SET state = 'failed' WHERE id = ? AND incarnation = 1 AND state = 'starting'`, id)]);
  assert.deepEqual([(await row(id)).state, (await row(id)).incarnation], ["starting", 2], "a write guarded on incarnation 1 changes nothing");
});

/**
 * A machine whose incarnation 1 ran at `rate1` and ended at `end1`, restarted and run as incarnation 2 at `rate2` over
 * [start2, end2], then stopped; at `at`, a third admission on the cheap offer. Answers whether an allocation amount is
 * enough (a dry admission: the money read sees it, nothing is written), the least amount enough a minute later, where
 * nothing is pinned, and the ledger's own plan for the minute.
 */
async function pinScenario(o: { rate1: number; end1: number; rate2: number; start2: number; end2: number; at: number; minute: number }) {
  const s = await student();
  await w.db.batch([stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"], maxPricePerHour: 100_000_000 }), w.projectId)]);
  rp.offers = [offer({ providerCostPerHour: o.rate1 })];
  clearListings();
  const id = await stopped(s.cookie, undefined, o.end1);
  w.clock.t = o.start2;
  rp.offers = [offer({ providerCostPerHour: o.rate2 })];
  assert.equal((await restart(s.cookie, id)).res.status, 200);
  w.clock.t = o.end2;
  await w.db.batch([
    stmt(`UPDATE machine_accruals SET end_ms = ? WHERE machine_id = ? AND end_ms IS NULL`, o.end2, id),
    stmt(`UPDATE launches SET outcome = 'terminated', terminate_reason = 'member-stop', terminated_ms = ?, next_ms = NULL, watchdog_version = watchdog_version + 1 WHERE machine_id = ? AND incarnation = 2`, o.end2, id),
    stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id),
  ]);
  assert.equal((await row(id)).incarnation, 2);
  w.clock.t = o.at;
  const listed = { offer: offer(), listedAtMs: w.clock.t };
  const userId = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s.memberId]))[0]!.user_id;
  const enough = async (amount: number) => {
    const real = w.db;
    const dry = {
      ...real,
      async all<T>(sql: string, params?: unknown[]): Promise<T[]> {
        const rows = await real.all<T>(sql, params as never);
        return sql.includes("SELECT 'alloc' AS kind") ? rows.map((r) => ((r as { kind: string }).kind === "alloc" ? { ...r, amount } : r)) : rows;
      },
      async batch(): Promise<never> {
        throw new Error("CHECK constraint failed: ok = 1");
      },
    };
    const a = await admitRestart(dry as never, w.clock.t, { userId, machineId: id, listed });
    return a.ok || a.why === "busy";
  };
  // (the least amount admitted without the pin: found by bisection on a minute later, where nothing is pinned)
  w.clock.t = o.minute + 60_000 + 1;
  let lo = 0, hi = 1_000_000_000;
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (await enough(mid)) hi = mid; else lo = mid; }
  w.clock.t = o.at;
  // (the ledger's own entry for the minute: its pinned rate, the first fragment's, or none)
  const ivs = await w.db.all<{ incarnation: number; provider: string; provider_cost_per_hour: number; margin_bps: number; start_ms: number; end_ms: number }>(`SELECT * FROM machine_accruals WHERE machine_id = ? ORDER BY start_ms, incarnation`, [id]);
  const planned = planAccrual({ id, orgId: w.orgId, projectId: w.projectId, allocationId: "probe", billedThroughMs: o.minute, intervals: ivs.map((iv) => ({ incarnation: iv.incarnation, provider: iv.provider as never, providerCostPerHour: iv.provider_cost_per_hour, marginBps: iv.margin_bps, startMs: iv.start_ms, endMs: iv.end_ms })) }, o.minute + 60_000);
  const entry = planned.entries.find((e) => e.periodStartMs === o.minute);
  return { enough, unpinned: hi, pinnedRate: entry?.providerCostPerHour ?? null };
}

const OLD = 6_000_000; // (a far dearer rate than the new offer's)
// (two minutes on from the world's clock, so each case's first incarnation starts and runs before it)
const pinMinute = () => Math.floor(w.clock.t / 60_000) * 60_000 + 120_000;
const pinExtra = 2 * Math.ceil(OLD / 60) + 10_000;

test("restart: two restarts in one minute keep its first fragment's rate pinned, as the ledger bills it (TESTS R1 on #668)", async () => {
  // (incarnation 1 at the dear rate ended 10 s into the minute, so the minute is pinned at it)
  const minute = pinMinute();
  const r = await pinScenario({ rate1: OLD, end1: minute + 10_000, rate2: offer().providerCostPerHour, start2: minute + 20_000, end2: minute + 25_000, at: minute + 25_000, minute });
  assert.equal(r.pinnedRate, OLD);
  assert.equal(await r.enough(r.unpinned), false, "the pinned minute's extra is held");
  assert.equal(await r.enough(r.unpinned + pinExtra), true);
});

test("restart: an interval ending exactly at the minute's start has no fragment in it and pins nothing; the minute's first fragment does (TESTS R1 on #668)", async () => {
  // (incarnation 1, cheap, ended exactly at the minute's start; incarnation 2 at the dear rate is the minute's first
  // fragment, so the minute is pinned at the dear rate, and that extra is held)
  const minute = pinMinute();
  const r = await pinScenario({ rate1: offer().providerCostPerHour, end1: minute, rate2: OLD, start2: minute + 20_000, end2: minute + 25_000, at: minute + 25_000, minute });
  assert.equal(r.pinnedRate, OLD);
  assert.equal(await r.enough(r.unpinned), false, "the dear fragment's extra is held, not the boundary interval's rate");
  assert.equal(await r.enough(r.unpinned + pinExtra), true);
});

test("restart: an interval of no length in the minute has no fragment and pins nothing (TESTS R1 on #668)", async () => {
  // (incarnation 1, cheap, ended before the minute; incarnation 2 at the dear rate stopped the moment it started)
  const minute = pinMinute();
  const r = await pinScenario({ rate1: offer().providerCostPerHour, end1: minute - 5_000, rate2: OLD, start2: minute + 20_000, end2: minute + 20_000, at: minute + 25_000, minute });
  assert.equal(r.pinnedRate, null);
  assert.equal(await r.enough(r.unpinned), true, "nothing extra held");
});
