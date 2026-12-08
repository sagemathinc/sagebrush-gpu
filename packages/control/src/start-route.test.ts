// The start route (start-route.ts): placement, admission and the container launch, through the app
// with a fake RunPod (offers and creates) and no network. Each outcome's answer: a starting machine
// (created, or a create whose outcome is unknown), noCapacity (no offer, or the provider refusing
// that offer), an admission refusal with its code (nothing written), and the request's shape.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { newId, type Machine } from "@sbgpu/api";
import { ProviderError, nameFields, type LaunchSpec, type Offer, type OfferQuery, type ProviderMachineStatus } from "@sbgpu/providers";
import { stmt } from "./db.ts";
import { runContainerWatchdog, type ContainerEnv, type ContainerProvider } from "./container.ts";
import { failStaleStarts } from "./start.ts";
import { clearListings } from "./placement.ts";
import { START_FALL_THROUGH_MS, START_MAX_CREATES } from "./start-route.ts";
import { LAUNCH_CALL_DEADLINE_MS } from "./container.ts";
import { credentialFingerprint, credentialKeys, sealCredential } from "./credential-seal.ts";
import { ORIGIN, T0, call, person, world, type World } from "./testing/world.ts";

const IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";
const LAUNCHER = ["/opt/sbgpu/launcher", "--boot"];
const COST = 440_000;

class FakeRunPod implements ContainerProvider {
  offers: Offer[] = [];
  listFails = false;
  mode: "ok" | "next-offer" | "unknown" | "refused" = "ok";
  specs: LaunchSpec[] = [];
  queries: OfferQuery[] = [];
  /** Data centers whose creates are refused for want of room (NEXT_OFFER), whatever `mode` says. */
  full = new Set<string>();
  /** Called at each create, before its answer. */
  onLaunch: ((spec: LaunchSpec) => void | Promise<void>) | null = null;
  n = 0;
  async listOffers(q: OfferQuery): Promise<Offer[]> {
    this.queries.push(q);
    if (this.listFails) throw new Error("down");
    return this.offers;
  }
  async launch(spec: LaunchSpec): Promise<{ providerMachineId: string }> {
    this.specs.push(spec);
    await this.onLaunch?.(spec);
    if (this.full.has(spec.dataCenter)) throw new ProviderError("runpod", "no_capacity", "no instances available");
    if (this.mode === "next-offer") throw new ProviderError("runpod", "no_capacity", "no instances available");
    if (this.mode === "refused") throw new ProviderError("runpod", "invalid_request", "refused");
    if (this.mode === "unknown") throw new TypeError("a lost reply");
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
const start = (cookie: string, body: unknown) => call(w, "POST", `/v1/projects/${w.projectId}/machines`, { cookie, body });
const machines = async () => (await w.db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM machines`))[0]!.n;

test("start: the best offer admitted and launched; the answer is the starting machine at the offer's rate", async () => {
  rp.offers = [offer({ providerCostPerHour: COST + 1, dataCenter: "US-TX-3", country: "US" }), offer()];
  clearListings();
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  const m = r.json as unknown as Machine;
  assert.deepEqual([m.state, m.memberId, m.gpuType, m.gpuCount, m.provider], ["starting", s.memberId, "L4", 1, "runpod"]);
  // (at the offer's rate and the org's 30% margin: 440,000 + 132,000)
  assert.deepEqual(m.pricePerHour, { providerCost: COST, margin: 132_000, total: 572_000 });
  assert.equal(rp.specs.length, 1);
  assert.deepEqual([rp.specs[0]!.dataCenter, rp.specs[0]!.maxProviderCostPerHour, rp.specs[0]!.image, rp.specs[0]!.diskGb], ["EU-SE-1", COST, IMAGE, 20], "the cheapest offer, its cost the launch's cap");
  const launch = (await w.db.all<{ outcome: string; provider_machine_id: string }>(`SELECT outcome, provider_machine_id FROM launches WHERE machine_id = ?`, [m.id]))[0];
  assert.deepEqual({ ...launch }, { outcome: "creating", provider_machine_id: "pod1" });
  assert.equal((await w.db.all<{ s: number }>(`SELECT setup_required AS s FROM launches WHERE machine_id = ?`, [m.id]))[0]!.s, 0, "a release without the install report");
});

test("start: a release that saves the team folder (SBGPU_TEAM_SAVE=on) fixes that on the launch (0050)", async () => {
  w.deps.config = { ...w.deps.config, containerLaunch: { ...w.deps.config.containerLaunch!, teamSave: true } };
  rp.offers = [offer()];
  clearListings();
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  const m = r.json as unknown as Machine;
  assert.equal((await w.db.all<{ s: number }>(`SELECT team_save AS s FROM launches WHERE machine_id = ?`, [m.id]))[0]!.s, 1);
});

test("start: a release whose agent reports its install (SBGPU_SETUP_REQUIRED=on) fixes that on the launch (0049)", async () => {
  w.deps.config = { ...w.deps.config, containerLaunch: { ...w.deps.config.containerLaunch!, setupRequired: true } };
  rp.offers = [offer()];
  clearListings();
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  const m = r.json as unknown as Machine;
  assert.equal((await w.db.all<{ s: number }>(`SELECT setup_required AS s FROM launches WHERE machine_id = ?`, [m.id]))[0]!.s, 1);
});

test("start: two GPUs charged to the team: listed for two, launched on the two-GPU offer, on the team's allocation", async () => {
  rp.offers = [offer({ gpuCount: 2, providerCostPerHour: 2 * COST })];
  clearListings();
  const s = await student(0);
  const mate = await student(0);
  const team = newId("team");
  const alloc = newId("allocation");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, 'T', ?)`, team, w.projectId, T0),
    // (two members: the team's cap is a GPU a member)
    stmt(`UPDATE members SET team_id = ? WHERE id IN (?, ?)`, team, s.memberId, mate.memberId),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'team', ?, ?, ?)`, alloc, w.projectId, team, 50_000_000, T0),
  ]);
  const r = await start(s.cookie, { gpuType: "L4", gpuCount: 2, chargeTo: "team" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.equal((r.json as unknown as Machine).gpuCount, 2);
  assert.deepEqual(rp.queries, [{ gpuCount: 2 }]);
  assert.deepEqual(rp.specs.map((x) => x.gpuCount), [2]);
  assert.deepEqual((await w.db.all<{ allocation_id: string }>(`SELECT allocation_id FROM machines`)).map((x) => x.allocation_id), [alloc]);
});

test("start: no offer (none listed, or the provider unreachable) is noCapacity, naming what couldn't be reached; nothing written", async () => {
  const s = await student();
  rp.offers = [];
  clearListings();
  const none = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([none.res.status, none.json.error?.code], [503, "noCapacity"]);
  rp.listFails = true;
  clearListings();
  const down = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([down.res.status, down.json.error?.code], [503, "noCapacity"]);
  assert.match((down.json.error as { message: string }).message, /runpod/);
  assert.equal(await machines(), 0);
});

test("start: an admission refusal answers its code with nothing launched (the member's cap, the quote, no team)", async () => {
  const s = await student();
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 200);
  const again = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([again.res.status, again.json.error?.code], [429, "concurrencyCap"]);
  const t = await student();
  const quote = await start(t.cookie, { gpuType: "L4", maxPricePerHour: 1 });
  assert.deepEqual([quote.res.status, quote.json.error?.code], [422, "priceCap"]);
  const team = await start(t.cookie, { gpuType: "L4", chargeTo: "team" });
  assert.deepEqual([team.res.status, team.json.error?.code], [404, "notFound"], "no team to charge");
  assert.equal(rp.specs.length, 1, "only the first start launched");
});

test("start: the provider refusing that offer (it made nothing) is noCapacity, retryable; a lost create answers the starting machine", async () => {
  const s = await student();
  rp.mode = "next-offer";
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([r.res.status, r.json.error?.code], [503, "noCapacity"]);
  const t = await student();
  rp.mode = "unknown";
  const u = await start(t.cookie, { gpuType: "L4" });
  assert.equal(u.res.status, 200);
  assert.equal((u.json as unknown as Machine).state, "starting", "the watchdog owns an unknown create");
});

// ================================================================ falling through to the next offer

const at = (dataCenter: string, cost = COST) => offer({ dataCenter, providerCostPerHour: cost, country: dataCenter.slice(0, 2) });
const states = async () => (await w.db.all<{ state: string }>(`SELECT state FROM machines ORDER BY created_ms, rowid`)).map((x) => x.state);

test("start falls through: a refused offer (nothing made) is followed by the next data center's, admitted afresh; the first that launches is the answer", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1), at("US-TX-3", COST + 2), at("US-CA-2", COST + 3)];
  rp.full = new Set(["EU-RO-1", "EU-SE-1"]);
  // (at each create: every earlier attempt is already ended (its machine failed, no accrual left open), and only this
  // one is starting, so no allocation is held twice)
  const seen: Array<{ dc: string; states: string[]; open: number }> = [];
  rp.onLaunch = async (spec) => {
    const open = (await w.db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM machine_accruals WHERE end_ms IS NULL`))[0]!.n;
    seen.push({ dc: spec.dataCenter, states: await states(), open });
  };
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  const m = r.json as unknown as Machine;
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1", "EU-SE-1", "US-TX-3"]);
  assert.deepEqual(seen, [
    { dc: "EU-RO-1", states: ["starting"], open: 0 },
    { dc: "EU-SE-1", states: ["failed", "starting"], open: 0 },
    { dc: "US-TX-3", states: ["failed", "failed", "starting"], open: 0 },
  ]);
  // (the machine answered is the third admission's, at its own offer's rate and data center)
  assert.deepEqual([m.state, m.dataCenter, m.pricePerHour.providerCost], ["starting", "US-TX-3", COST + 2]);
  assert.deepEqual(rp.specs.map((x) => x.maxProviderCostPerHour), [COST, COST + 1, COST + 2], "each create capped at its own offer's cost");
  assert.equal(new Set(rp.specs.map((x) => x.machineId)).size, 3, "each a machine of its own");
  assert.deepEqual(w.alerts.filter((l) => l.startsWith("start:")), [], "no alert when one launched");
});

test("start falls through at most 3 creates; all refused is noCapacity, the listings dropped, and an alert naming each refused offer", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1), at("US-TX-3", COST + 2), at("US-CA-2", COST + 3)];
  rp.full = new Set(["EU-RO-1", "EU-SE-1", "US-TX-3", "US-CA-2"]);
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([r.res.status, r.json.error?.code], [503, "noCapacity"], JSON.stringify(r.json));
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1", "EU-SE-1", "US-TX-3"]);
  assert.deepEqual(await states(), ["failed", "failed", "failed"]);
  assert.deepEqual(w.alerts.filter((l) => l.startsWith("start:")), [
    "start: L4 x1 refused by the provider at 3 offer(s): runpod/EU-RO-1/L4, runpod/EU-SE-1/L4, runpod/US-TX-3/L4",
  ]);
  // (the listings were dropped: the retry lists afresh)
  const before = rp.queries.length;
  rp.full = new Set();
  const t = await student();
  assert.equal((await start(t.cookie, { gpuType: "L4" })).res.status, 200);
  assert.equal(rp.queries.length, before + 1, "listed again");
});

test("start falls through only within its window: no create begins START_FALL_THROUGH_MS after the first", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1), at("US-TX-3", COST + 2)];
  rp.full = new Set(["EU-RO-1", "EU-SE-1", "US-TX-3"]);
  // (the first create's refusal takes the whole window)
  rp.onLaunch = () => {
    if (rp.specs.length === 1) w.clock.t += START_FALL_THROUGH_MS;
  };
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([r.res.status, r.json.error?.code], [503, "noCapacity"]);
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1"]);
  assert.deepEqual(w.alerts.filter((l) => l.startsWith("start:")), ["start: L4 x1 refused by the provider at 1 offer(s): runpod/EU-RO-1/L4"]);
  // (just inside it, the next one is tried; then the window has passed)
  rp.specs = [];
  clearListings();
  rp.onLaunch = () => {
    w.clock.t += rp.specs.length === 1 ? START_FALL_THROUGH_MS - 1 : 1;
  };
  const t = await student();
  await start(t.cookie, { gpuType: "L4" });
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1", "EU-SE-1"]);
});

test("start falls through within its bounds as stated: 3 creates, 20 s from the first create; time before that create doesn't count", async () => {
  assert.deepEqual([START_MAX_CREATES, START_FALL_THROUGH_MS], [3, 20_000]);
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1), at("US-TX-3", COST + 2)];
  rp.full = new Set(["EU-RO-1"]);
  // (the first admission takes 25 s: the window starts at the first create, so the next place is tried)
  const batch = w.db.batch.bind(w.db);
  let slowed = false;
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (!slowed && stmts.some((x) => /INSERT INTO machines/.test(x.sql))) {
      slowed = true;
      w.clock.t += 25_000;
    }
    return batch(stmts);
  }) as typeof w.db.batch;
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  w.db.batch = batch;
  assert.ok(slowed);
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1", "EU-SE-1"]);
});

test("start falls through, no create begins once the window has passed: a slow second admission ends that start uncreated (Codex final round on #766, 1)", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1), at("US-TX-3", COST + 2)];
  rp.full = new Set(["EU-RO-1"]);
  // (the first create refuses at 19,999 ms; the second admission then takes 2 ms)
  rp.onLaunch = () => {
    if (rp.specs.length === 1) w.clock.t += START_FALL_THROUGH_MS - 1;
  };
  const batch = w.db.batch.bind(w.db);
  let admissions = 0;
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (stmts.some((x) => /INSERT INTO machines/.test(x.sql)) && ++admissions === 2) w.clock.t += 2;
    return batch(stmts);
  }) as typeof w.db.batch;
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  w.db.batch = batch;
  assert.deepEqual([r.res.status, r.json.error?.code], [503, "noCapacity"], JSON.stringify(r.json));
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1"], "one create");
  assert.deepEqual(await states(), ["failed", "failed"], "the second admitted, then ended uncreated");
  assert.deepEqual((await w.db.all<{ outcome: string }>(`SELECT outcome FROM launches ORDER BY created_ms, rowid`)).map((x) => x.outcome), ["terminated", "terminated"], "both launches ended");
  assert.equal((await w.db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM machine_accruals WHERE end_ms IS NULL`))[0]!.n, 0);
  assert.deepEqual(w.alerts.filter((l) => l.startsWith("start:")), ["start: L4 x1 refused by the provider at 1 offer(s): runpod/EU-RO-1/L4 (then out of time)"]);
});

test("start falls through with the window from the first create itself: a slow first launch-intent write doesn't consume it (Codex final round on #766, 2)", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1)];
  rp.full = new Set(["EU-RO-1"]);
  const batch = w.db.batch.bind(w.db);
  let slowed = false;
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (!slowed && stmts.some((x) => /INSERT INTO launches/.test(x.sql))) {
      slowed = true;
      w.clock.t += START_FALL_THROUGH_MS + 1;
    }
    return batch(stmts);
  }) as typeof w.db.batch;
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  w.db.batch = batch;
  assert.ok(slowed);
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1", "EU-SE-1"]);
});

/**
 * Runs `f` once, at the moment the next create's provider call is queued (withDeadline arms its LAUNCH_CALL_DEADLINE_MS
 * timer in the same step, after queueing the callback): any clock read before that moment sees the clock as it was,
 * any read inside the provider's callback sees it after `f`.
 */
function atCreateQueued(f: () => void, which = 1) {
  const real = globalThis.setTimeout;
  let seen = 0;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    if (ms === LAUNCH_CALL_DEADLINE_MS && ++seen === which) f();
    return real(fn, ms, ...rest);
  }) as typeof setTimeout;
  return () => void (globalThis.setTimeout = real);
}

test("start falls through and never sends a create the window has closed on by the time it is sent: the cutoff is read in the provider call's own callback (Codex on #766, narrow check 1)", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1)];
  rp.full = new Set(["EU-RO-1"]);
  // (the first create refuses at 19,999 ms; the clock reaches 20,000 ms as the second create is queued)
  rp.onLaunch = () => {
    if (rp.specs.length === 1) w.clock.t += START_FALL_THROUGH_MS - 1;
  };
  let first = 0;
  const restore = atCreateQueued(() => {
    if (first === 0) first = w.clock.t;
  }, 1);
  const restore2 = atCreateQueued(() => void (w.clock.t = first + START_FALL_THROUGH_MS), 2);
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  restore2();
  restore();
  assert.deepEqual([r.res.status, r.json.error?.code], [503, "noCapacity"], JSON.stringify(r.json));
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1"], "one create");
  assert.equal((await w.db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM machine_accruals WHERE end_ms IS NULL`))[0]!.n, 0);
});

test("start falls through with the window from the first create's own moment: time passing as that create is queued doesn't consume it (Codex on #766, narrow check 2)", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1)];
  rp.full = new Set(["EU-RO-1"]);
  const restore = atCreateQueued(() => void (w.clock.t += START_FALL_THROUGH_MS + 1), 1);
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  restore();
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1", "EU-SE-1"]);
});

test("start falls through and drops the listings at each refusal: after it starts elsewhere, the next quote lists afresh and never ranks the sold-out place", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1)];
  rp.full = new Set(["EU-RO-1"]);
  const s = await student();
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 200);
  const before = rp.queries.length;
  rp.offers = [at("EU-SE-1", COST + 1)];
  const t = await student();
  const q = await call(w, "POST", `/v1/projects/${w.projectId}/quote`, { cookie: t.cookie, body: { gpuType: "L4" } });
  assert.equal(q.res.status, 200, JSON.stringify(q.json));
  assert.equal(rp.queries.length, before + 1, "listed afresh");
  assert.deepEqual((q.json as { offers: Array<{ dataCenter: string }> }).offers.map((o) => o.dataCenter), ["EU-SE-1"]);
});

test("start falls through with each offer admitted on its own: a next offer past the member's price is refused as priceCap, and nothing more is created", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST * 2), at("US-TX-3", COST * 2)];
  rp.full = new Set(["EU-RO-1"]);
  const s = await student();
  // (572,000 a hour at the org's 30% fits; the next offer's 1,144,000 doesn't)
  const r = await start(s.cookie, { gpuType: "L4", maxPricePerHour: 600_000 });
  assert.deepEqual([r.res.status, r.json.error?.code], [422, "priceCap"], JSON.stringify(r.json));
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1"]);
  assert.deepEqual(await states(), ["failed"], "the refused offer's machine failed; the priced-out one never written");
});

test("start doesn't fall through past a launch that isn't a clean refusal: a lost create answers its starting machine", async () => {
  rp.offers = [at("EU-RO-1"), at("EU-SE-1", COST + 1)];
  rp.mode = "unknown";
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.equal(r.res.status, 200);
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1"]);
  rp.mode = "refused";
  const t = await student();
  const u = await start(t.cookie, { gpuType: "L4" });
  assert.deepEqual(rp.specs.map((x) => x.dataCenter), ["EU-RO-1", "EU-RO-1"], "a refusal other than no room: no fall-through");
  assert.notEqual(u.res.status, 503);
});

test("start: the request's shape; and not configured here is unavailable", async () => {
  const s = await student();
  for (const body of [{}, { gpuType: "nope" }, { gpuType: "L4", gpuCount: 0 }, { gpuType: "L4", gpuCount: 9 }, { gpuType: "L4", gpuCount: 1.5 }, { gpuType: "L4", chargeTo: "org" }, { gpuType: "L4", gpuCount: null }, { gpuType: "L4", chargeTo: null }, { gpuType: "L4", maxPricePerHour: null }, { gpuType: "L4", maxPricePerHour: -1 }, { gpuType: "L4", extra: 1 }]) {
    const r = await start(s.cookie, body);
    assert.deepEqual([r.res.status, r.json.error?.code], [400, "badRequest"], JSON.stringify(body));
  }
  const placement = w.deps.placement;
  w.deps.placement = null;
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([r.res.status, r.json.error?.code], [503, "unavailable"]);
  w.deps.placement = placement;
  w.deps.config = { ...w.deps.config, installation: null };
  const n = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([n.res.status, n.json.error?.code], [503, "unavailable"], "no installation");
  assert.equal(await machines(), 0);
});

test("start: offers are listed at the project's own margin (its override, else the org's): one the override prices past the policy's ceiling isn't offered", async () => {
  const s = await student();
  // (440,000 at the org's 30% is 572,000, under a 600,000 ceiling; at a 50% override it's 660,000, over it)
  await w.db.batch([stmt(`UPDATE projects SET policy_json = ?, margin_bps_override = 5000 WHERE id = ?`, JSON.stringify({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"], maxPricePerHour: 600_000 }), w.projectId)]);
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([r.res.status, r.json.error?.code], [503, "noCapacity"], JSON.stringify(r.json));
  assert.equal(await machines(), 0);
  await w.db.batch([stmt(`UPDATE projects SET margin_bps_override = NULL WHERE id = ?`, w.projectId)]);
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 200, "at the org's margin it fits");
});

test("start with container launch off (DEV's kill switch): unavailable before any provider call, no offer listed, nothing created or written", async () => {
  const s = await student();
  // (as the Worker wires it off: no launch config, so no container deps and no placement lister)
  w.deps.config = { ...w.deps.config, containerLaunch: null };
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([r.res.status, r.json.error?.code], [503, "unavailable"]);
  w.deps.container = null;
  w.deps.placement = null;
  const o = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([o.res.status, o.json.error?.code], [503, "unavailable"]);
  assert.deepEqual([rp.queries.length, rp.specs.length, await machines()], [0, 0, 0], "no list, no create, no row");
});

test("the watchdog and stale-start cleanup never create: a lost create and a pod that never connects are found, ended and failed, the provider's create called only by the starts themselves", async () => {
  const cenv = (): ContainerEnv => ({
    installation: "test", db: w.db, clock: () => w.clock.t, provider: rp,
    expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: "SBGPU_BOOT_TOKEN" }, randomBytes: (n) => new Uint8Array(n), elapsedMs: () => 0,
  });
  rp.mode = "unknown";
  assert.equal((await start((await student()).cookie, { gpuType: "L4" })).res.status, 200, "a lost create");
  rp.mode = "ok";
  assert.equal((await start((await student()).cookie, { gpuType: "L4" })).res.status, 200, "created, never connects");
  assert.equal(rp.specs.length, 2);
  // two hours of watchdog and stale-start runs, every minute, past every deadline
  for (let i = 0; i < 120; i++) {
    w.clock.t += 60_000;
    await runContainerWatchdog(cenv());
    await failStaleStarts(w.db, w.clock.t);
  }
  assert.equal(rp.specs.length, 2, "no create beyond the starts' own");
  const states = await w.db.all<{ state: string }>(`SELECT state FROM machines ORDER BY id`);
  assert.deepEqual(states.map((m) => m.state), ["failed", "failed"], "both ended by cleanup, neither relaunched");
});

test("start, byok: an organization on its own key starts on that key (opened for the call), at margin 0, pinned on the launch; our provider never creates", async () => {
  const kek = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64");
  const fpk = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => 200 - i)).toString("base64");
  const org = new FakeRunPod();
  const opened: string[] = [];
  w = await world({
    byok: true,
    credentialSecrets: { keks: `k1:${kek}`, fingerprintKey: fpk },
    container: { provider: rp, expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: "SBGPU_BOOT_TOKEN" }, orgProvider: (k) => (opened.push(k), org) },
    placement: { listers: { runpod: rp }, clock: () => w.clock.t },
  });
  w.deps.config = { ...w.deps.config, containerLaunch: { image: IMAGE, agentUrl: "https://example.com/agent.tgz", agentSha256: createHash("sha256").update("agent").digest("hex"), setupRequired: false, teamSave: false } };
  await w.db.batch([stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"] }), w.projectId)]);
  // (the organization's key, sealed for real, as a replacement (version 2) of the world's placeholder)
  const KEY = "rpa_ORGKEY0123456789abcdefghijklmnop";
  const keys = (await credentialKeys(`k1:${kek}`, fpk))!;
  const sealed = await sealCredential(keys, { env: ORIGIN, orgId: w.orgId, provider: "runpod", credentialId: w.credential!.id, version: 2 }, KEY);
  await w.db.batch([stmt(`UPDATE provider_credentials SET version = 2, sealed = ?, nonce = ?, kek_version = ?, fingerprint = ? WHERE id = ?`, sealed.sealed, sealed.nonce, sealed.kekVersion, await credentialFingerprint(keys, KEY), w.credential!.id)]);
  const s = await student();
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  const m = r.json as unknown as Machine;
  assert.deepEqual([m.state, m.pricePerHour], ["starting", { providerCost: COST, margin: 0, total: COST }]);
  assert.deepEqual([org.specs.length, rp.specs.length], [1, 0], "created on the organization's key, never ours");
  assert.ok(opened.length > 0 && opened.every((k) => k === KEY));
  const l = (await w.db.all<Record<string, unknown>>(`SELECT credential_kind, account_kind, credential_id, credential_version, outcome FROM launches WHERE machine_id = ?`, [m.id]))[0];
  assert.deepEqual({ ...l }, { credential_kind: "org", account_kind: "org", credential_id: w.credential!.id, credential_version: 2, outcome: "creating" });
});
