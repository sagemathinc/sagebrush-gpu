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
import type { ContainerProvider } from "./container.ts";
import { T0, call, person, world, type World } from "./testing/world.ts";
import { START_CALLS_PER_ORG, START_CALLS_PER_USER, START_CALL_WINDOW_MS, pruneStartCalls } from "./start-route.ts";
import { PRUNE_BATCH, pruneStartCallRecords } from "./jobs.ts";

const IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";
const LAUNCHER = ["/opt/sbgpu/launcher", "--boot"];
const COST = 440_000;

class FakeRunPod implements ContainerProvider {
  offers: Offer[] = [];
  listFails = false;
  mode: "ok" | "next-offer" | "unknown" | "refused" = "ok";
  specs: LaunchSpec[] = [];
  queries: OfferQuery[] = [];
  n = 0;
  lists = 0;
  async listOffers(q: OfferQuery): Promise<Offer[]> {
    this.lists++;
    this.queries.push(q);
    if (this.listFails) throw new Error("down");
    return this.offers;
  }
  async launch(spec: LaunchSpec): Promise<{ providerMachineId: string }> {
    this.specs.push(spec);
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
  rp = new FakeRunPod();
  rp.offers = [offer()];
  w = await world({
    container: { provider: rp, expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: "SBGPU_BOOT_TOKEN" } },
    placement: { listers: { runpod: rp }, clock: () => w.clock.t },
  });
  w.deps.config = { ...w.deps.config, containerLaunch: { image: IMAGE, agentUrl: "https://example.com/agent.tgz", agentSha256: createHash("sha256").update("agent").digest("hex") } };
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
});

test("start: two GPUs charged to the team: listed for two, launched on the two-GPU offer, on the team's allocation", async () => {
  rp.offers = [offer({ gpuCount: 2, providerCostPerHour: 2 * COST })];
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
  const none = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([none.res.status, none.json.error?.code], [503, "noCapacity"]);
  rp.listFails = true;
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

test("start: bounded per user over the window (SEC C1): every call is recorded before the listing, and the one past the bound is rateLimited with no provider asked", async () => {
  const s1 = await student();
  rp.offers = [];
  for (let i = 0; i < START_CALLS_PER_USER; i++) assert.equal((await start(s1.cookie, { gpuType: "L4" })).json.error?.code, "noCapacity", String(i));
  assert.equal(rp.lists, START_CALLS_PER_USER);
  const r = await start(s1.cookie, { gpuType: "L4" });
  assert.deepEqual([r.res.status, r.json.error?.code], [429, "rateLimited"]);
  assert.equal(rp.lists, START_CALLS_PER_USER, "no listing for the refused call");
  // (another user of the same org has their own bound)
  const s2 = await student();
  assert.equal((await start(s2.cookie, { gpuType: "L4" })).json.error?.code, "noCapacity");
  // (the window passes: the first user's calls age out)
  w.clock.t = T0 + START_CALL_WINDOW_MS;
  assert.equal((await start(s1.cookie, { gpuType: "L4" })).json.error?.code, "noCapacity");
});

test("start: bounded per organization over the window, across its users", async () => {
  const s1 = await student();
  const org = (await w.db.all<{ org_id: string }>(`SELECT org_id FROM projects WHERE id = ?`, [w.projectId]))[0]!.org_id;
  const s2 = await student();
  const other = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s2.memberId]))[0]!.user_id;
  await w.db.batch(Array.from({ length: START_CALLS_PER_ORG - 1 }, (_, i) => stmt(`INSERT INTO start_calls (user_id, org_id, at_ms) VALUES (?, ?, ?)`, other, org, T0 - i)));
  rp.offers = [];
  assert.equal((await start(s1.cookie, { gpuType: "L4" })).json.error?.code, "noCapacity", "the org's last place");
  const lists = rp.lists;
  const r = await start(s1.cookie, { gpuType: "L4" });
  assert.deepEqual([r.res.status, r.json.error?.code, rp.lists], [429, "rateLimited", lists]);
});

test("start calls: the bounds are 10 a user and 120 an organization over 10 minutes (SEC C1)", () => {
  assert.deepEqual([START_CALLS_PER_USER, START_CALLS_PER_ORG, START_CALL_WINDOW_MS], [10, 120, 600_000]);
});

test("start: each organization's bound counts only its own calls, in the window; a user's bound counts theirs in every organization", async () => {
  const s1 = await student();
  const org = (await w.db.all<{ org_id: string }>(`SELECT org_id FROM projects WHERE id = ?`, [w.projectId]))[0]!.org_id;
  const user = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s1.memberId]))[0]!.user_id;
  const s2 = await student();
  const other = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s2.memberId]))[0]!.user_id;
  const elsewhere = "org_0000000000000000other";
  await w.db.batch([stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Other', 'resold', 3000, ?, 0)`, elsewhere, T0)]);
  rp.offers = [];
  const calls = (n: number, u: string, o: string, at: number) => w.db.batch(Array.from({ length: n }, () => stmt(`INSERT INTO start_calls (user_id, org_id, at_ms) VALUES (?, ?, ?)`, u, o, at)));
  // (another organization full, by a third user: this one's is untouched)
  const s3 = await student();
  const third = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s3.memberId]))[0]!.user_id;
  await calls(START_CALLS_PER_ORG, third, elsewhere, T0);
  assert.equal((await start(s1.cookie, { gpuType: "L4" })).json.error?.code, "noCapacity", "another organization's calls");
  // (this organization's full calls exactly a window old have expired)
  await calls(START_CALLS_PER_ORG, other, org, T0 - START_CALL_WINDOW_MS);
  assert.equal((await start(s2.cookie, { gpuType: "L4" })).json.error?.code, "noCapacity", "expired calls");
  // (a user's calls in another organization count toward their own bound here)
  await calls(START_CALLS_PER_USER - 1, user, elsewhere, T0);
  const lists = rp.lists;
  const r = await start(s1.cookie, { gpuType: "L4" });
  assert.deepEqual([r.res.status, r.json.error?.code, rp.lists], [429, "rateLimited", lists]);
});

test("start calls: the scheduled prune takes a batch of 500 a run, expired only", async () => {
  const s1 = await student();
  const org = (await w.db.all<{ org_id: string }>(`SELECT org_id FROM projects WHERE id = ?`, [w.projectId]))[0]!.org_id;
  const user = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s1.memberId]))[0]!.user_id;
  assert.equal(PRUNE_BATCH, 500);
  await w.db.batch([...Array.from({ length: 501 }, (_, i) => stmt(`INSERT INTO start_calls (user_id, org_id, at_ms) VALUES (?, ?, ?)`, user, org, T0 - i)), stmt(`INSERT INTO start_calls (user_id, org_id, at_ms) VALUES (?, ?, ?)`, user, org, T0 + START_CALL_WINDOW_MS)]);
  const now = T0 + START_CALL_WINDOW_MS;
  assert.equal(await pruneStartCallRecords.run({ db: w.db, now, vm: null, elapsedMs: () => 0 }), 500);
  assert.deepEqual((await w.db.all<{ at_ms: number }>(`SELECT at_ms FROM start_calls ORDER BY at_ms`)).map((r) => r.at_ms), [T0, now], "the newest expired one, and the current one");
});

test("start calls: pruned past the window, soonest first, at most a batch", async () => {
  const s1 = await student();
  const org = (await w.db.all<{ org_id: string }>(`SELECT org_id FROM projects WHERE id = ?`, [w.projectId]))[0]!.org_id;
  const user = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s1.memberId]))[0]!.user_id;
  await w.db.batch([T0 - 2, T0 - 1, T0, T0 + 1].map((at) => stmt(`INSERT INTO start_calls (user_id, org_id, at_ms) VALUES (?, ?, ?)`, user, org, at)));
  const now = T0 + START_CALL_WINDOW_MS;
  assert.equal(await pruneStartCalls(w.db, now, 2), 2);
  assert.deepEqual((await w.db.all<{ at_ms: number }>(`SELECT at_ms FROM start_calls ORDER BY at_ms`)).map((r) => r.at_ms), [T0, T0 + 1]);
  assert.equal(await pruneStartCalls(w.db, now, 10), 1, "the one at the window's edge goes; the one inside stays");
});
