// The price list and the quote (prices.ts), through the app with a fake RunPod listing offers and no network: the
// prices a member sees, each refusal in the contract's order, the intent-first quote, an organization's paused key,
// and a quote that says yes only to a start admission accepts.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type PriceListItem, type Quote } from "@sbgpu/api";
import { type Offer, type OfferQuery } from "@sbgpu/providers";
import { stmt } from "./db.ts";
import { hourPrice } from "./prices.ts";
import { LISTING_TTL_MS, clearListings } from "./placement.ts";
import { T0, call, person, signIn, world, type World } from "./testing/world.ts";

const IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";
const COST = 440_000;

class FakeLister {
  offers: Offer[] = [];
  listFails = false;
  queries: OfferQuery[] = [];
  async listOffers(q: OfferQuery): Promise<Offer[]> {
    this.queries.push(q);
    if (this.listFails) throw new Error("down");
    return this.offers;
  }
  async launch(): Promise<{ providerMachineId: string }> {
    return { providerMachineId: `pod${Math.random()}` };
  }
  async status(): Promise<never> {
    throw new Error("unused");
  }
  async terminate(): Promise<void> {}
  async listMachines(): Promise<[]> {
    return [];
  }
}
const offer = (o: Partial<Offer> = {}): Offer => ({
  provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: COST, stock: "high", observedAt: new Date(T0).toISOString(), ...o,
});

let w: World;
let rp: FakeLister;
beforeEach(async () => {
  clearListings();
  rp = new FakeLister();
  rp.offers = [offer()];
  w = await world({
    container: { provider: rp as never, expect: { image: IMAGE, launcher: ["/opt/sbgpu/launcher", "--boot"], bootEnv: "SBGPU_BOOT_TOKEN" } },
    placement: { listers: { runpod: rp }, clock: () => w.clock.t },
  });
  w.deps.config = { ...w.deps.config, containerLaunch: { image: IMAGE, agentUrl: "https://example.com/agent.tgz", agentSha256: createHash("sha256").update("agent").digest("hex"), setupRequired: false, teamSave: false } };
  await policy({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4", "A40"] });
});

const policy = (p: Record<string, unknown>) => w.db.batch([stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify(p), w.projectId)]);
async function student(allocation = 50_000_000) {
  const s = await person(w, `${Math.random().toString(36).slice(2, 8)}@example.com`, "member");
  await w.db.batch([stmt(`UPDATE allocations SET amount = ? WHERE holder_id = ?`, allocation, s.memberId)]);
  return s;
}
const gpuTypes = async (cookie: string) => {
  const r = await call(w, "GET", `/v1/projects/${w.projectId}/gpu-types`, { cookie });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  return r.json as unknown as { items: PriceListItem[]; asOf: string; paused: { provider: string; since: string; detail?: unknown }[] };
};
const quote = async (cookie: string, body: unknown) => {
  const r = await call(w, "POST", `/v1/projects/${w.projectId}/quote`, { cookie, body });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  return r.json as unknown as Quote;
};
const start = (cookie: string, body: unknown) => call(w, "POST", `/v1/projects/${w.projectId}/machines`, { cookie, body });
// (the org's 30% margin on 440,000, as admission charges and compares it: a full minute's entry, times 60)
const PRICE = hourPrice(COST, 3000)!;

test("gpu types: each allowed type at its cheapest allowed offer with stock, priced as the started machine shows it; none for a type with no offer", async () => {
  rp.offers = [offer({ providerCostPerHour: COST + 5, dataCenter: "US-TX-3", country: "US" }), offer(), offer({ gpuType: "A40", stock: "none" }), offer({ gpuType: "RTX-4090" })];
  clearListings();
  const s = await student();
  const g = await gpuTypes(s.cookie);
  assert.deepEqual(g.items, [
    { gpuType: "L4", gpuCount: 1, gpuMemoryGb: 24, pricePerHour: PRICE, stock: "high" },
    { gpuType: "A40", gpuCount: 1, gpuMemoryGb: 48, pricePerHour: null, stock: "none" },
  ]);
  assert.deepEqual(g.paused, []);
  assert.equal(g.asOf, new Date(w.clock.t).toISOString());
  assert.deepEqual(rp.queries, [{ gpuCount: 1 }]);
  // (a start capped at the shown total is admitted: it's admission's own price, Codex final 2 on #502)
  assert.equal((await start(s.cookie, { gpuType: "L4", maxPricePerHour: PRICE.total })).res.status, 200);
});

test("gpu types: an offer over the policy's price cap is never listed; a provider that can't be listed leaves its types empty", async () => {
  await policy({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"], maxPricePerHour: 500_000 });
  const s = await student();
  assert.deepEqual((await gpuTypes(s.cookie)).items.map((i) => [i.pricePerHour, i.stock]), [[null, "none"]]);
  await policy({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"] });
  rp.listFails = true;
  clearListings();
  assert.deepEqual((await gpuTypes(s.cookie)).items.map((i) => [i.pricePerHour, i.stock]), [[null, "none"]]);
});

test("quote: the offers cheapest first, the allocation's remaining and what a start needs; canStart, and the start it describes is admitted", async () => {
  rp.offers = [offer({ providerCostPerHour: COST + 5, dataCenter: "US-TX-3", country: "US" }), offer()];
  clearListings();
  const s = await student();
  const q = await quote(s.cookie, { gpuType: "L4" });
  assert.equal(q.canStart, true, JSON.stringify(q));
  assert.equal(q.reason, undefined);
  assert.deepEqual([q.gpuType, q.gpuCount, q.offers.map((o) => o.dataCenter)], ["L4", 1, ["EU-SE-1", "US-TX-3"]]);
  assert.deepEqual(q.offers[0]!.pricePerHour, PRICE);
  assert.equal(q.remaining, 50_000_000);
  assert.ok(q.requiredToStart !== null && q.requiredToStart > 0 && q.requiredToStart <= 50_000_000);
  assert.equal(q.outside, undefined, "set only on an intent-first quote");
  const alloc = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [s.memberId]))[0]!.id;
  assert.equal(q.allocationId, alloc);
  assert.equal((await start(s.cookie, { gpuType: "L4", maxPricePerHour: q.offers[0]!.pricePerHour.total })).res.status, 200);
});

test("quote: each refusal in the contract's order, matching what a start answers", async () => {
  const s = await student();
  // (policy: a type the project doesn't allow; and a team charge with no team)
  assert.equal((await quote(s.cookie, { gpuType: "RTX-4090" })).reason, "policy");
  assert.equal((await quote(s.cookie, { gpuType: "L4", chargeTo: "team" })).reason, "policy");
  // (priceCap: offers exist, but all over the cap)
  await policy({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"], maxPricePerHour: 500_000 });
  const capped = await quote(s.cookie, { gpuType: "L4" });
  // (the demo shows the offers over the cap, with their prices)
  assert.deepEqual([capped.canStart, capped.reason, capped.offers.map((o) => o.pricePerHour)], [false, "priceCap", [PRICE]]);
  await policy({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"] });
  // (noCapacity: nothing with stock, or the provider unreachable)
  rp.offers = [offer({ stock: "none" })];
  clearListings();
  const sold = await quote(s.cookie, { gpuType: "L4" });
  assert.deepEqual([sold.reason, sold.offers.map((o) => o.stock)], ["noCapacity", ["none"]], "the demo shows the sold-out offer");
  rp.offers = [offer()];
  clearListings();
  rp.listFails = true;
  clearListings();
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).reason, "noCapacity");
  rp.listFails = false;
  clearListings();
  // (allocationTooLow: a start needs more than is left; and a start answers the same)
  const poor = await student(1_000);
  const low = await quote(poor.cookie, { gpuType: "L4" });
  assert.deepEqual([low.canStart, low.reason, low.remaining], [false, "allocationTooLow", 1_000]);
  assert.equal((await start(poor.cookie, { gpuType: "L4" })).json.error?.code, "allocationTooLow");
  // (concurrencyCap: the member's live machine; before allocationTooLow in the order)
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 200);
  const cap = await quote(s.cookie, { gpuType: "L4" });
  assert.deepEqual([cap.canStart, cap.reason], [false, "concurrencyCap"]);
  assert.equal((await start(s.cookie, { gpuType: "L4" })).json.error?.code, "concurrencyCap");
  // (projectEnded and projectNotStarted come first)
  await w.db.batch([stmt(`UPDATE projects SET starts_ms = ?, ends_ms = ? WHERE id = ?`, w.clock.t - 86_400_000, w.clock.t, w.projectId)]);
  assert.equal((await quote(s.cookie, { gpuType: "RTX-4090" })).reason, "projectEnded");
  await w.db.batch([stmt(`UPDATE projects SET starts_ms = ?, ends_ms = ? WHERE id = ?`, w.clock.t + 1, w.clock.t + 86_400_000, w.projectId)]);
  assert.equal((await quote(s.cookie, { gpuType: "RTX-4090" })).reason, "projectNotStarted");
});

test("quote: intent first (no gpuType): the best offers of any allowed type, at most 3, and the cheapest one just outside the policy", async () => {
  rp.offers = [
    offer({ gpuType: "A40", providerCostPerHour: COST + 3 }),
    offer({ dataCenter: "US-TX-3", country: "US", providerCostPerHour: COST + 2 }),
    offer({ dataCenter: "US-CA-1", country: "US", providerCostPerHour: COST + 1 }),
    offer(),
    offer({ gpuType: "RTX-4090", providerCostPerHour: 100_000 }),
    offer({ gpuType: "RTX-3090", providerCostPerHour: 50_000, stock: "none" }),
  ];
  const s = await student();
  const q = await quote(s.cookie, {});
  assert.deepEqual(q.offers.map((o) => [o.gpuType, o.dataCenter]), [["L4", "EU-SE-1"], ["L4", "US-CA-1"], ["L4", "US-TX-3"]]);
  assert.deepEqual([q.gpuType, q.gpuCount, q.canStart], ["L4", 1, true]);
  assert.deepEqual([q.outside?.offer.gpuType, q.outside?.reason], ["RTX-4090", "gpuTypeNotAllowed"], "never a sold-out offer");
  rp.offers = [offer()];
  clearListings();
  assert.equal((await quote(s.cookie, {})).outside, null);
});

test("quote: the request's exact shape, and members only", async () => {
  const s = await student();
  for (const body of [{ gpuType: "nope" }, { gpuType: "L4", gpuCount: 0 }, { gpuType: "L4", gpuCount: 9 }, { gpuType: "L4", chargeTo: "org" }, { gpuType: "L4", extra: 1 }, []]) {
    const r = await call(w, "POST", `/v1/projects/${w.projectId}/quote`, { cookie: s.cookie, body });
    assert.equal(r.json.error?.code, "badRequest", JSON.stringify(body));
  }
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/quote`, { body: { gpuType: "L4" } })).res.status, 401);
  // (the organization's owner sees the project without a member row; starting, and so a quote, is a member's)
  const cookie = await signIn(w, "owner@example.com");
  await w.db.batch([stmt(`INSERT INTO org_members (org_id, user_id, role) SELECT ?, id, 'owner' FROM users WHERE email = 'owner@example.com'`, w.orgId)]);
  assert.equal((await gpuTypes(cookie)).items.length, 2, "the owner sees the prices");
  const r = await call(w, "POST", `/v1/projects/${w.projectId}/quote`, { cookie, body: { gpuType: "L4" } });
  assert.deepEqual([r.res.status, r.json.error?.code], [403, "forbidden"]);
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/gpu-types`)).res.status, 401);
});

test("byok: offers on a provider whose key is paused are dropped; the quote says credentialUnusable with the provider; paused lists it, with its status for a manager only", async () => {
  w = await world({
    byok: true,
    container: { provider: rp as never, expect: { image: IMAGE, launcher: ["/opt/sbgpu/launcher", "--boot"], bootEnv: "SBGPU_BOOT_TOKEN" } },
    placement: { listers: { runpod: rp }, clock: () => w.clock.t },
  });
  w.deps.config = { ...w.deps.config, containerLaunch: { image: IMAGE, agentUrl: "https://example.com/agent.tgz", agentSha256: createHash("sha256").update("agent").digest("hex"), setupRequired: false, teamSave: false } };
  await policy({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4", "A40"] });
  const s = await student();
  const mgr = await person(w, "mgr@example.com", "manager");
  // (the organization's key usable: its offers stand)
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).canStart, true);
  assert.deepEqual((await gpuTypes(s.cookie)).paused, []);
  await w.db.batch([stmt(`UPDATE provider_credentials SET status = 'revoked', last_checked_ms = ? WHERE id = ?`, T0 + 10, w.credential!.id)]);
  const q = await quote(s.cookie, { gpuType: "L4" });
  assert.deepEqual([q.canStart, q.reason, q.reasonProvider, q.offers], [false, "credentialUnusable", "runpod", []]);
  assert.deepEqual((await gpuTypes(s.cookie)).paused, [{ provider: "runpod", since: new Date(T0 + 10).toISOString() }]);
  assert.deepEqual((await gpuTypes(mgr.cookie)).paused, [{ provider: "runpod", since: new Date(T0 + 10).toISOString(), detail: { status: "revoked", lastCheckedAt: new Date(T0 + 10).toISOString() } }]);
  assert.deepEqual((await gpuTypes(s.cookie)).items.map((i) => i.pricePerHour), [null, null]);
  const refused = await start(s.cookie, { gpuType: "L4" });
  assert.deepEqual([refused.res.status, refused.json.error?.code, (refused.json.error as { provider?: string }).provider], [409, "credentialUnusable", "runpod"], "a start answers the same, naming the provider (it used to throw building that body)");
});

test("one provider listing serves the price list and quotes for LISTING_TTL_MS (SEC's H1): N reads, one call; asOf is the listing's time; a start shares a fresh listing but never a failed one", async () => {
  const s = await student();
  const t0 = w.clock.t;
  for (let i = 0; i < 5; i++) await quote(s.cookie, { gpuType: "L4" });
  w.clock.t += 1_000;
  const g = await gpuTypes(s.cookie);
  assert.equal(rp.queries.length, 1, "five quotes and a price list, one listing");
  assert.equal(g.asOf, new Date(t0).toISOString(), "asOf: when it was listed");
  // (a failed listing is reused too: a provider that's down isn't called harder)
  w.clock.t = t0 + LISTING_TTL_MS;
  rp.listFails = true;
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).reason, "noCapacity");
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).reason, "noCapacity");
  assert.equal(rp.queries.length, 2);
  // (past the window, listed again; a start never reuses a listing)
  rp.listFails = false;
  w.clock.t += LISTING_TTL_MS;
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).canStart, true);
  assert.equal(rp.queries.length, 3);
  // (a start shares the fresh listing too (Codex final 1 on #502): no call of its own, so reads can't spend its quota)
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 200);
  assert.equal(rp.queries.length, 3, "the start reused the listing");
  // (but a failed listing isn't a start's answer: it lists again)
  w.clock.t += LISTING_TTL_MS;
  rp.listFails = true;
  assert.equal((await quote(s.cookie, { gpuType: "L4", gpuCount: 1 })).reason, "noCapacity");
  rp.listFails = false;
  const t = await student();
  assert.equal((await start(t.cookie, { gpuType: "L4" })).res.status, 200, "listed again after the failure");
  assert.equal(rp.queries.length, 5);
});

test("a quote's price is admission's own (Codex final 2 on #502): at 790,000 and a 30% margin, a start capped at the quoted total is admitted", async () => {
  rp.offers = [offer({ providerCostPerHour: 790_000 })];
  await policy({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"], maxPricePerHour: 2_000_000 });
  const s = await student();
  const q = await quote(s.cookie, { gpuType: "L4" });
  assert.equal(q.canStart, true);
  const total = q.offers[0]!.pricePerHour.total;
  assert.equal(total, hourPrice(790_000, 3000)!.total);
  assert.equal((await start(s.cookie, { gpuType: "L4", maxPricePerHour: total })).res.status, 200);
});

test("reads can't spend a start's provider quota (Codex final 1 on #502): with two listings allowed, a price list and quotes for one and two GPUs, then another member's start of one, is admitted", async () => {
  const listed = rp.listOffers.bind(rp);
  rp.listOffers = async (q) => {
    if (rp.queries.length >= 2) {
      rp.queries.push(q);
      throw new Error("rate limited");
    }
    return listed(q);
  };
  rp.offers = [offer(), offer({ gpuCount: 2, providerCostPerHour: 2 * COST })];
  const s = await student();
  await gpuTypes(s.cookie);
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).canStart, true);
  assert.equal((await quote(s.cookie, { gpuType: "L4", gpuCount: 2 })).canStart, true);
  const t = await student();
  assert.equal((await start(t.cookie, { gpuType: "L4" })).res.status, 200);
  assert.equal(rp.queries.length, 2, "two listings in all");
});

test("a start never inherits a stale or pending read (Codex on #502 at c65afa6): stock back after a sold-out quote starts; a start beside a read still listing makes its own call", async () => {
  // (2) quoted while sold out, stock back a second later: the start lists afresh and is admitted
  rp.offers = [offer({ stock: "none" })];
  const s = await student();
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).reason, "noCapacity");
  rp.offers = [offer()];
  w.clock.t += 1_000;
  const before = rp.queries.length;
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 200);
  assert.equal(rp.queries.length, before + 1, "one fresh listing");
  // (3) a read whose listing hasn't answered yet: a start doesn't wait on it, and lists by itself
  clearListings();
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const listed = rp.listOffers.bind(rp);
  let first = true;
  rp.listOffers = async (q) => {
    if (first) {
      first = false;
      rp.queries.push(q);
      await held;
      return rp.offers;
    }
    return listed(q);
  };
  const t = await student();
  const slowRead = quote(t.cookie, { gpuType: "L4" });
  await new Promise((r) => setTimeout(r, 5));
  const u = await student();
  const began = Date.now();
  assert.equal((await start(u.cookie, { gpuType: "L4" })).res.status, 200, "admitted without the pending read");
  // (never waiting out the pending call's listing deadline, seconds: its own call answers at once)
  assert.ok(Date.now() - began < 2_000, `the start waited ${Date.now() - began} ms`);
  release();
  await slowRead;
});
