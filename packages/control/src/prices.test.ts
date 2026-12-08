// The price list and the quote (prices.ts), through the app with a fake RunPod listing offers and no network: the
// prices a member sees, each refusal in the contract's order, the intent-first quote, an organization's paused key,
// and a quote that says yes only to a start admission accepts.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type PriceListItem, type Quote } from "@sbgpu/api";
import { ProviderError, nameFields, type Offer, type OfferQuery, type ProviderMachineStatus } from "@sbgpu/providers";
import { stmt } from "./db.ts";
import { hourPrice } from "./prices.ts";
import { parseAlert } from "./staff-alerts.ts";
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
  /** The data centers whose creates the provider refuses as sold out (next-offer). */
  soldOut = new Set<string>();
  launched: string[] = [];
  async launch(spec: { dataCenter: string }): Promise<{ providerMachineId: string }> {
    if (this.soldOut.has(spec.dataCenter)) throw new ProviderError("runpod", "no_capacity", "no instances available");
    this.launched.push(spec.dataCenter);
    return { providerMachineId: `pod${Math.random().toString(36).slice(2, 10)}` };
  }
  async status(id: string): Promise<ProviderMachineStatus> {
    return { provider: "runpod", providerMachineId: id, ...nameFields("x"), state: "terminated" } as unknown as ProviderMachineStatus;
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

test("one provider listing serves the price list and quotes for LISTING_TTL_MS (SEC's H1): N reads, one call; asOf is the listing's time; a start lists fresh", async () => {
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
  // (a start lists fresh, never from the shared listing: the provider's current rate and stock (Codex at 05efd60 on #502))
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 200);
  assert.equal(rp.queries.length, 4, "the start made its own call");
  // (and a failed read isn't a start's answer: it lists again)
  w.clock.t += LISTING_TTL_MS;
  rp.listFails = true;
  assert.equal((await quote(s.cookie, { gpuType: "L4", gpuCount: 1 })).reason, "noCapacity");
  rp.listFails = false;
  const t = await student();
  assert.equal((await start(t.cookie, { gpuType: "L4" })).res.status, 200, "listed again after the failure");
  assert.equal(rp.queries.length, 6);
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

test("reads can't spend a start's provider quota (Codex final 1 on #502): with two listings allowed, a price list and quotes for one and two GPUs, then another member's start of one is admitted on the reads' listing (its own fresh call refused), and marked", async () => {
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
  const r = await start(t.cookie, { gpuType: "L4" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.equal(rp.queries.length, 3, "two listings, and the start's own fresh call, refused");
  // (the start on the cached listing is marked for reconciling: a staff alert that the staff record keeps by the machine
  // and its incarnation, with the listing's time and the admitted rate in its line)
  const id = (r.json as { id: string }).id;
  const marks = w.alerts.filter((l) => l.includes("started on a cached listing"));
  assert.equal(marks.length, 1, w.alerts.join("\n"));
  const rec = parseAlert(marks[0]!);
  assert.deepEqual([rec.machineId, rec.incarnation], [id, 1]);
  assert.match(marks[0]!, new RegExp(`admitted at ${COST} micro-USD/h`));
  // (and the record (0052): the machine and incarnation, the listing's time and the rate, so the charge can be reconciled)
  const rows = await w.db.all<{ incarnation: number; c: number; listed: number; admitted: number }>(
    `SELECT incarnation, provider_cost_per_hour AS c, listed_at_ms AS listed, admitted_ms AS admitted FROM cached_starts WHERE machine_id = ?`, [id]);
  assert.deepEqual(rows.map((x) => ({ ...x })), [{ incarnation: 1, c: COST, listed: rows[0]!.listed, admitted: w.clock.t }]);
  assert.ok(rows[0]!.listed <= w.clock.t && w.clock.t - rows[0]!.listed < LISTING_TTL_MS);
  // (Codex at c659713 on #673, 1: that start's refused fresh call didn't hide the listing from another member's quote)
  const u = await student();
  assert.equal((await quote(u.cookie, { gpuType: "L4" })).canStart, true);
});

test("Codex at 05efd60 on #502 (1): a start after a quote whose first-ranked place has since sold out starts at the other place, at once", async () => {
  rp.offers = [offer({ providerCostPerHour: 480_000 }), offer({ providerCostPerHour: 480_000, dataCenter: "US-TX-3", country: "US" })];
  const s = await student();
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).canStart, true);
  w.clock.t += 1_000;
  const first = rp.offers[0]!.dataCenter;
  rp.offers = rp.offers.map((o) => (o.dataCenter === first ? { ...o, stock: "none" as const } : o));
  const r = await start(s.cookie, { gpuType: "L4", maxPricePerHour: 624_000 });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.deepEqual(rp.launched, [rp.offers.find((o) => o.dataCenter !== first)!.dataCenter]);
});

test("Codex at 05efd60 on #502 (1): a place the provider refuses as sold out falls through to the next at once; every place refused drops the shared listings, so the retry lists afresh and starts elsewhere", async () => {
  rp.offers = [offer({ providerCostPerHour: 480_000, dataCenter: "EU-SE-1" }), offer({ providerCostPerHour: 490_000, dataCenter: "US-TX-3", country: "US" })];
  const s = await student();
  rp.soldOut.add("EU-SE-1");
  const fell = await start(s.cookie, { gpuType: "L4" });
  assert.equal(fell.res.status, 200, "the next place, in the same start");
  assert.deepEqual(rp.launched, ["US-TX-3"]);
  rp.launched = [];
  const t = await student();
  rp.soldOut.add("US-TX-3");
  assert.equal((await start(t.cookie, { gpuType: "L4" })).res.status, 503, "noCapacity: the provider refused every place");
  rp.soldOut.delete("US-TX-3");
  // (the listing still shows it, but the provider now reports it sold out: the retry's fresh listing is what counts)
  rp.offers = [offer({ providerCostPerHour: 480_000, dataCenter: "EU-SE-1", stock: "none" }), offer({ providerCostPerHour: 490_000, dataCenter: "US-TX-3", country: "US" })];
  const before = rp.queries.length;
  assert.equal((await quote(t.cookie, { gpuType: "L4" })).canStart, true);
  assert.equal(rp.queries.length, before + 1, "the quote lists afresh: the shared listing was dropped");
  const r = await start(t.cookie, { gpuType: "L4" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.deepEqual(rp.launched, ["US-TX-3"]);
});

test("Codex at 05efd60 on #502 (2, 3): after a price drop within the listing window, a start capped below the old price is admitted, at the new rate, and billed at it", async () => {
  rp.offers = [offer({ providerCostPerHour: 790_000 })];
  await policy({ allowedProviders: ["runpod"], allowedGpuTypes: ["L4"], maxPricePerHour: 2_000_000 });
  const s = await student();
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).offers[0]!.pricePerHour.total, hourPrice(790_000, 3000)!.total);
  rp.offers = [offer({ providerCostPerHour: 440_000 })];
  w.clock.t += 1_000;
  // (2) a cap of 600,000 is above the new all-in price (572,000), below the old one
  const r = await start(s.cookie, { gpuType: "L4", maxPricePerHour: 600_000 });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  // (3) admitted, and so billed, at the provider's current rate: never the cached one
  const id = (r.json as { id: string }).id;
  const m = (await w.db.all<{ c: number }>(`SELECT admitted_cost_per_hour AS c FROM machines WHERE id = ?`, [id]))[0]!;
  assert.equal(m.c, 440_000);
  const lr = (await w.db.all<{ c: number }>(`SELECT provider_cost_per_hour AS c FROM launch_rates WHERE machine_id = ?`, [id]))[0]!;
  assert.equal(lr.c, 440_000);
  // (a start on a fresh listing is never marked)
  assert.deepEqual(w.alerts.filter((l) => l.includes("cached listing")), []);
  assert.deepEqual(await w.db.all(`SELECT 1 FROM cached_starts WHERE machine_id = ?`, [id]), []);
});

test("the start's fallback: only when its fresh call fails, only a listing that succeeded within LISTING_TTL_MS, never one older; else noCapacity", async () => {
  const s = await student();
  // (no earlier listing: a failed fresh call is noCapacity)
  rp.listFails = true;
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 503);
  // (a listing that succeeded (past the failed one's window), then the provider down: the start uses it within the window)
  rp.listFails = false;
  w.clock.t += LISTING_TTL_MS;
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).canStart, true);
  rp.listFails = true;
  w.clock.t += LISTING_TTL_MS - 1;
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 200);
  // (one past the window: not used)
  const t = await student();
  w.clock.t += 2;
  assert.equal((await start(t.cookie, { gpuType: "L4" })).res.status, 503);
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

test("Codex final round on #673 (1): a listing that answers past the deadline by control's clock is no answer: noCapacity, no launch, and no fallback from it", async () => {
  const s = await student();
  const listed = rp.listOffers.bind(rp);
  let calls = 0;
  rp.listOffers = async (q) => {
    calls++;
    if (calls === 1) {
      w.clock.t += 5_020; // (answers 5,020 ms after it was asked, by control's clock)
      return listed(q);
    }
    rp.queries.push(q);
    throw new Error("down");
  };
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 503);
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 503, "the retry's fallback isn't the late listing");
  assert.deepEqual(rp.launched, []);
});

test("Codex final round on #673 (2): a failed cached-start record never aborts the admitted start: it launches, and an alert names it", async () => {
  const s = await student();
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).canStart, true);
  rp.listFails = true;
  const real = w.deps.db;
  w.deps.db = { ...real, async run(sql: string, params?: unknown[]) {
    if (sql.includes("INSERT INTO cached_starts")) throw new Error("injected");
    return real.run(sql, params as never);
  } } as typeof real;
  try {
    const r = await start(s.cookie, { gpuType: "L4" });
    assert.equal(r.res.status, 200, JSON.stringify(r.json));
    const id = (r.json as { id: string }).id;
    assert.equal(rp.launched.length, 1);
    assert.equal((await real.all(`SELECT 1 FROM launches WHERE machine_id = ?`, [id])).length, 1);
    assert.ok(w.alerts.some((l) => l.includes(id) && l.includes("cached-start record wasn't written")), w.alerts.join("\n"));
  } finally {
    w.deps.db = real;
  }
});

test("Codex at 1c9161f on #673 (1): a quote after a timed-out one, within the window, still shows the stock", async () => {
  const s = await student();
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).canStart, true);
  w.clock.t += LISTING_TTL_MS; // (a new window: the next quote lists)
  const listed = rp.listOffers.bind(rp);
  rp.listOffers = async (q) => {
    rp.listOffers = listed;
    w.clock.t += 5_100; // (this one answers past the quote's deadline)
    return listed(q);
  };
  await quote(s.cookie, { gpuType: "L4" });
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).canStart, true, "the slow answer, reused, still shows the stock");
  assert.ok((await gpuTypes(s.cookie)).items.some((i) => i.gpuType === "L4" && i.pricePerHour !== null));
});

test("Codex at 1c9161f on #673 (2): an answer late only by control's clock is refused by the start and never its fallback", async () => {
  const s = await student();
  const listed = rp.listOffers.bind(rp);
  let calls = 0;
  rp.listOffers = async (q) => {
    calls++;
    if (calls === 1) {
      const offers = await listed(q);
      w.clock.t += 5_200; // (control's clock passes the deadline; the timer's doesn't)
      return offers;
    }
    rp.queries.push(q);
    throw new Error("down");
  };
  assert.equal((await start(s.cookie, { gpuType: "L4" })).res.status, 503);
  const t = await student();
  assert.equal((await start(t.cookie, { gpuType: "L4" })).res.status, 503);
  assert.deepEqual(rp.launched, []);
  assert.deepEqual(await w.db.all(`SELECT 1 FROM cached_starts`), []);
});

test("Codex at 1c9161f on #673 (3): an empty answer late by control's clock is no answer: the start falls back to the good quote's listing", async () => {
  const s = await student();
  assert.equal((await quote(s.cookie, { gpuType: "L4" })).canStart, true);
  const listed = rp.listOffers.bind(rp);
  rp.listOffers = async (q) => {
    rp.queries.push(q);
    w.clock.t += 5_020;
    return [];
  };
  const r = await start(s.cookie, { gpuType: "L4" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.equal(rp.launched.length, 1);
  rp.listOffers = listed;
});
