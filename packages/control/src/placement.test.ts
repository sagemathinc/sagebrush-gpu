import { test } from "node:test";
import assert from "node:assert/strict";
import { providerCapForTotal, type Offer, type OfferQuery, type PlacementPolicy, type ProviderId } from "@sbgpu/providers";
import { LISTING_TTL_MS, clearListings, listPlacement, sharedPlacement, type OfferLister } from "./placement.ts";
import { hourlyPrice } from "./start.ts";
import { PROVIDER_CALL_DEADLINE_MS } from "./vm.ts";

function offer(o: Partial<Offer>): Offer {
  return { provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: 500_000, stock: "high", observedAt: "2026-11-26T12:00:00.000Z", ...o };
}

const policy: PlacementPolicy = { allowedGpuTypes: ["L4", "RTX-A6000"], allowedProviders: ["runpod", "hyperstack"], locality: "any", maxProviderCostPerHour: 1_000_000 };

/** A lister answering with `offers` (or throwing, or never answering), recording each query. */
function lister(answer: Offer[] | "throws" | "hangs" | "late" | unknown, calls: OfferQuery[] = []): OfferLister {
  return {
    async listOffers(q) {
      calls.push(q);
      if (answer === "throws") throw new Error("down");
      if (answer === "hangs") return new Promise<Offer[]>(() => {});
      if (answer === "late") return new Promise<Offer[]>((r) => setTimeout(() => r([offer({ dataCenter: "late" })]), PROVIDER_CALL_DEADLINE_MS + 200));
      return answer as Offer[];
    },
  };
}

test("listPlacement: allowed providers with a launch path only, each asked once for the count; ranked; one stamp after the reads", async () => {
  const runpodCalls: OfferQuery[] = [];
  const vastCalls: OfferQuery[] = [];
  let t = 1000;
  const p = await listPlacement(
    {
      listers: {
        runpod: lister([offer({ dataCenter: "b", providerCostPerHour: 600_000 }), offer({ dataCenter: "a", gpuType: "RTX-A6000", providerCostPerHour: 400_000 }), offer({ dataCenter: "dear", providerCostPerHour: 2_000_000 })], runpodCalls),
        vast: lister([offer({ provider: "vast", providerCostPerHour: 1 })], vastCalls), // (has a lister, but the policy doesn't allow it)
      },
      clock: () => (t += 1),
    },
    policy,
    1,
    null,
  );
  assert.deepEqual([runpodCalls, vastCalls], [[{ gpuCount: 1 }], []]);
  assert.deepEqual(p.offers.map((x) => x.offer.dataCenter), ["a", "b"]);
  assert.deepEqual(p.offers.map((x) => x.listedAtMs), [1001, 1001]);
  assert.deepEqual(p.unavailableProviders, [], "hyperstack is allowed but has no launch path: not listed, not unavailable");
});

test("listPlacement: a GPU type given ranks that type only; none, every allowed type", async () => {
  const listers = { runpod: lister([offer({ dataCenter: "l4" }), offer({ dataCenter: "a6000", gpuType: "RTX-A6000", providerCostPerHour: 100 })]) };
  const one = await listPlacement({ listers, clock: () => 0 }, policy, 1, "L4");
  assert.deepEqual(one.offers.map((x) => x.offer.dataCenter), ["l4"]);
  const all = await listPlacement({ listers, clock: () => 0 }, policy, 1, null);
  assert.deepEqual(all.offers.map((x) => x.offer.dataCenter), ["a6000", "l4"]);
});

test("listPlacement: a provider that throws, never answers, answers late or answers nonsense is unavailable; the others' offers stand; a late answer changes nothing", async () => {
  for (const bad of ["throws", "hangs", "late", null, { pods: [] }] as const) {
    const p = await listPlacement(
      { listers: { runpod: lister([offer({ dataCenter: "ok" })]), hyperstack: lister(bad) }, clock: () => 7 },
      policy,
      1,
      null,
    );
    assert.deepEqual([p.offers.map((x) => x.offer.dataCenter), p.unavailableProviders], [["ok"], ["hyperstack"]], String(bad));
    if (bad === "late") {
      await new Promise((r) => setTimeout(r, 400));
      assert.deepEqual(p.offers.map((x) => x.offer.dataCenter), ["ok"], "the late list was never added");
    }
  }
});

test("listPlacement: offers a provider returns for another provider are dropped; unavailable providers come in a fixed order", async () => {
  const p = await listPlacement(
    { listers: { runpod: lister([offer({ provider: "hyperstack" as ProviderId, dataCenter: "spoofed", providerCostPerHour: 1 }), offer({ dataCenter: "own" })]) }, clock: () => 0 },
    policy,
    1,
    null,
  );
  assert.deepEqual(p.offers.map((x) => x.offer.dataCenter), ["own"]);
  const both = await listPlacement(
    { listers: { runpod: lister("throws"), hyperstack: lister("throws") }, clock: () => 0 },
    { ...policy, allowedProviders: ["runpod", "hyperstack", "runpod"] },
    1,
    null,
  );
  assert.deepEqual([both.offers, both.unavailableProviders], [[], ["hyperstack", "runpod"]]);
});

test("listPlacement: the requested GPU count is what each provider is asked for, and what is ranked", async () => {
  const calls: OfferQuery[] = [];
  const echo: OfferLister = {
    async listOffers(q) {
      calls.push(q);
      return [offer({ gpuCount: q.gpuCount })];
    },
  };
  const p = await listPlacement({ listers: { runpod: echo }, clock: () => 0 }, policy, 2, null);
  assert.deepEqual(calls, [{ gpuCount: 2 }]);
  assert.deepEqual(p.offers.map((x) => x.offer.gpuCount), [2]);
});

test("listPlacement: every provider is asked before any answers, and the stamp is the clock after the last answer", async () => {
  let now = 100;
  const started: string[] = [];
  const release: Record<string, (v: Offer[]) => void> = {};
  const deferred = (p: ProviderId): OfferLister => ({
    listOffers() {
      started.push(p);
      return new Promise<Offer[]>((r) => (release[p] = r));
    },
  });
  const pending = listPlacement({ listers: { runpod: deferred("runpod"), hyperstack: deferred("hyperstack") }, clock: () => now }, policy, 1, null);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started.sort(), ["hyperstack", "runpod"], "both asked before either answered");
  now = 500;
  release.runpod!([offer({ dataCenter: "a" })]);
  await new Promise((r) => setImmediate(r));
  now = 700;
  release.hyperstack!([offer({ provider: "hyperstack", dataCenter: "b" })]);
  const p = await pending;
  // (equal price: hyperstack ranks before runpod)
  assert.deepEqual(p.offers.map((x) => [x.offer.dataCenter, x.listedAtMs]), [["b", 700], ["a", 700]]);
});

test("listPlacement: a provider's list of any length, or with entries that aren't offers, never throws; the others' offers stand", async () => {
  const many = Array.from({ length: 200_000 }, (_, i) => offer({ dataCenter: `dc${i}`, providerCostPerHour: 100_000 + (i % 1000) }));
  const big = await listPlacement({ listers: { runpod: lister(many) }, clock: () => 0 }, policy, 1, null);
  assert.equal(big.offers.length, 200_000);
  const junk = [null, 5, "x", undefined, [], offer({ dataCenter: "ok" })] as unknown as Offer[];
  const p = await listPlacement({ listers: { runpod: lister(junk), hyperstack: lister([offer({ provider: "hyperstack", dataCenter: "hs" })]) }, clock: () => 0 }, policy, 1, null);
  assert.deepEqual([p.offers.map((x) => x.offer.dataCenter).sort(), p.unavailableProviders], [["hs", "ok"], []]);
});

test("placement's price cap and admission's agree at every micro (the ledger's hourly price, both ways)", () => {
  // (a seeded grid: costs and caps around the rounding edges, at common and odd margins)
  let x = 12345;
  const next = () => (x = (x * 1103515245 + 12345) % 2 ** 31);
  for (const bps of [0, 1, 2500, 3000, 3333, 9999, 10_000]) {
    for (let i = 0; i < 400; i++) {
      const cost = next() % 5_000_000;
      const cap = hourlyPrice(cost, bps) + ((next() % 81) - 40); // (within 40 micros either side of its price)
      if (cap < 0) continue;
      const placed = cost <= providerCapForTotal(cap, bps);
      const admitted = hourlyPrice(cost, bps) <= cap;
      assert.equal(placed, admitted, `cost ${cost} cap ${cap} bps ${bps}`);
    }
  }
  // the Codex HOLD's two cases
  assert.equal(hourlyPrice(1_000_000, 3000), 1_300_020);
  assert.equal(1_000_000 <= providerCapForTotal(1_300_000, 3000), false);
  assert.equal(1_000_019 <= providerCapForTotal(1_300_020, 3000), hourlyPrice(1_000_019, 3000) <= 1_300_020);
});

test("Codex HOLD 1 (r2): an offer admission wouldn't accept is never ranked, and never breaks the listing", async () => {
  const bad = [
    offer({ dataCenter: { toString: null } as unknown as string, providerCostPerHour: 1 }),
    offer({ dataCenter: "EU SE 1", providerCostPerHour: 1 }),
    offer({ providerCostPerHour: 1_000_000_001 }),
    offer({ providerCostPerHour: -1 }),
    offer({ gpuCount: 1.5 }),
    { ...offer({}), country: undefined } as unknown as Offer,
    // (Codex HOLD 2, r3: a stock label that isn't a stock level, at the good offers' price)
    offer({ dataCenter: "EU-RO-1", providerCostPerHour: 500_000, stock: "unexpected" as Offer["stock"] }),
  ];
  const good = [offer({ dataCenter: "EU-SE-1", providerCostPerHour: 500_000 }), offer({ provider: "hyperstack", dataCenter: "hs-1", providerCostPerHour: 500_000 })];
  const deps = { listers: { runpod: lister([...bad, good[0]!]), hyperstack: lister([good[1]!]) }, clock: () => 0 };
  for (const gpuType of [null, "L4"] as const) {
    const p = await listPlacement(deps, policy, 1, gpuType);
    assert.deepEqual(p.offers.map((x) => x.offer.dataCenter).sort(), ["EU-SE-1", "hs-1"], String(gpuType));
  }
});

test("Codex HOLD 2 (r4): one offer per provider, GPU type and data center (the best), so a refusal's next offer is elsewhere", async () => {
  const a = offer({ dataCenter: "EU-SE-1", providerCostPerHour: 500_000 });
  const listed = [a, { ...a }, { ...a, stock: "low" as const }, offer({ dataCenter: "EU-RO-1", providerCostPerHour: 600_000 }), offer({ dataCenter: "EU-SE-1", providerCostPerHour: 450_000, stock: "medium" })];
  const deps = { listers: { runpod: lister(listed), hyperstack: lister([offer({ provider: "hyperstack", dataCenter: "EU-SE-1", providerCostPerHour: 500_000 })]) }, clock: () => 0 };
  for (const gpuType of [null, "L4"] as const) {
    const p = await listPlacement(deps, policy, 1, gpuType);
    assert.deepEqual(
      p.offers.map((x) => [x.offer.provider, x.offer.dataCenter, x.offer.providerCostPerHour]),
      [["runpod", "EU-SE-1", 450_000], ["hyperstack", "EU-SE-1", 500_000], ["runpod", "EU-RO-1", 600_000]],
      String(gpuType),
    );
  }
});

// ---------------------------------------------------------------- the shared listings (Codex at c659713 on #673)

/** A lister whose calls the test answers by hand, in any order. */
function heldLister() {
  const calls: Array<{ resolve: (o: Offer[]) => void; reject: (e: Error) => void }> = [];
  const lister: OfferLister = { listOffers: () => new Promise<Offer[]>((resolve, reject) => calls.push({ resolve, reject })) };
  return { lister, calls };
}
const L4: Offer = { provider: "runpod", gpuType: "L4", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: 440_000, stock: "high", observedAt: new Date(0).toISOString() } as Offer;
const Q: OfferQuery = { gpuCount: 1 };
const settle = () => new Promise((r) => setTimeout(r, 0));
const fallbackOf = (deps: { listers: Partial<Record<ProviderId, OfferLister>>; clock: () => number }) =>
  sharedPlacement(deps, "fallback").deps.listers.runpod!.listOffers(Q).then((o) => o, () => "none" as const);

test("shared listings (2): a reply past placement's deadline is never the start's fallback; reads reuse it as on main", async () => {
  clearListings();
  const { lister, calls } = heldLister();
  const deps = { listers: { runpod: lister }, clock: () => 1_000 };
  const realNow = performance.now.bind(performance);
  let skew = 0;
  performance.now = () => realNow() + skew;
  try {
    const pending = sharedPlacement(deps, "fresh").deps.listers.runpod!.listOffers(Q);
    skew = PROVIDER_CALL_DEADLINE_MS + 1;
    await settle();
    calls[0]!.resolve([L4]);
    await pending;
    await settle();
    assert.equal(await fallbackOf(deps), "none", "a late reply is no fallback");
    // (a read's late reply is dropped from the shared map too: the next read makes its own call)
    skew = 0;
    void sharedPlacement(deps, "read").deps.listers.runpod!.listOffers(Q);
    await settle();
    skew = PROVIDER_CALL_DEADLINE_MS + 1;
    calls[1]!.resolve([L4]);
    await settle();
    void sharedPlacement(deps, "read").deps.listers.runpod!.listOffers(Q);
    await settle();
    assert.equal(calls.length, 2, "reads reuse the slow answer within the window, as on main (Codex at 1c9161f, 1)");
    assert.equal(await fallbackOf(deps), "none", "but never the start's fallback");
  } finally {
    performance.now = realNow;
  }
});

test("shared listings (3): a call in flight when the listings are dropped (a sold-out refusal) is kept nowhere when it lands", async () => {
  clearListings();
  const { lister, calls } = heldLister();
  const deps = { listers: { runpod: lister }, clock: () => 1_000 };
  const lister3 = sharedPlacement(deps, "read").deps.listers.runpod!;
  const pending = lister3.listOffers(Q);
  clearListings();
  await settle();
  calls[0]!.resolve([L4]);
  await pending;
  await settle();
  lister3.verdict!(Q, true); // (even accepted by placement, it landed in an older generation)
  assert.equal(await fallbackOf(deps), "none");
  void sharedPlacement(deps, "read").deps.listers.runpod!.listOffers(Q);
  await settle();
  assert.equal(calls.length, 2, "a read after the drop lists afresh");
});

test("shared listings (4): of two calls in the same millisecond, the newer's result stands, whichever lands last", async () => {
  clearListings();
  const { lister, calls } = heldLister();
  const deps = { listers: { runpod: lister }, clock: () => 1_000 };
  const olderP = sharedPlacement(deps, "read").deps.listers.runpod!;
  const newerP = sharedPlacement(deps, "fresh").deps.listers.runpod!;
  const older = olderP.listOffers(Q);
  const newer = newerP.listOffers(Q);
  await settle();
  calls[1]!.resolve([]);
  await newer;
  await settle();
  newerP.verdict!(Q, true); // (placement accepted it)
  calls[0]!.resolve([L4]);
  await older;
  await settle();
  olderP.verdict!(Q, true);
  assert.deepEqual(await fallbackOf(deps), [], "the newer, empty listing stands");
});

test("shared listings (1): a start's failed fresh call never replaces the shared listing that reads still use", async () => {
  clearListings();
  const { lister, calls } = heldLister();
  let t = 1_000;
  const deps = { listers: { runpod: lister }, clock: () => t };
  const read = sharedPlacement(deps, "read").deps.listers.runpod!.listOffers(Q);
  await settle();
  calls[0]!.resolve([L4]);
  await read;
  await settle();
  t += 1_000;
  const fresh = sharedPlacement(deps, "fresh").deps.listers.runpod!.listOffers(Q);
  await settle();
  calls[1]!.reject(new Error("rate limited"));
  await fresh.catch(() => undefined);
  await settle();
  assert.deepEqual(await sharedPlacement(deps, "read").deps.listers.runpod!.listOffers(Q), [L4], "the read still gets the good listing");
  await settle();
  assert.equal(calls.length, 2, "with no call of its own");
  t += LISTING_TTL_MS;
  void sharedPlacement(deps, "read").deps.listers.runpod!.listOffers(Q);
  await settle();
  assert.equal(calls.length, 3, "past the window, a read lists again");
});

test("shared listings (Codex at 2f30f77 on #673): an answer placement rejects (past its deadline after arriving in time) is never the fallback; reads still see it, as on main", async () => {
  clearListings();
  const { lister, calls } = heldLister();
  const deps = { listers: { runpod: lister }, clock: () => 1_000 };
  const read = sharedPlacement(deps, "read").deps.listers.runpod!;
  const p = read.listOffers(Q);
  await settle();
  calls[0]!.resolve([L4]);
  await p;
  await settle();
  read.verdict!(Q, false); // (placement's own deadline check rejected it)
  assert.equal(await fallbackOf(deps), "none");
  const again = await sharedPlacement(deps, "read").deps.listers.runpod!.listOffers(Q).then(() => "offers", () => "failed");
  assert.equal(again, "offers", "a read still reuses it (Codex at 1c9161f, 1: a slow answer never hides stock from a quote)");
  await settle();
  assert.equal(calls.length, 1, "and the provider isn't called harder");
  // (accepted, the same answer would have been the fallback)
  clearListings();
  const read2 = sharedPlacement(deps, "read").deps.listers.runpod!;
  const p2 = read2.listOffers(Q);
  await settle();
  calls[1]!.resolve([L4]);
  await p2;
  await settle();
  read2.verdict!(Q, true);
  assert.deepEqual(await fallbackOf(deps), [L4]);
});

test("listPlacement gives each provider its verdict: accepted within the deadline, rejected past it", async () => {
  const seen: Array<boolean> = [];
  const realNow = performance.now.bind(performance);
  let skew = 0;
  performance.now = () => realNow() + skew;
  try {
    const lister: OfferLister = { listOffers: async () => [L4], verdict: (_q, ok) => void seen.push(ok) };
    await listPlacement({ listers: { runpod: lister }, clock: () => 1_000 }, { allowedGpuTypes: ["L4"], allowedProviders: ["runpod"], locality: "any", maxProviderCostPerHour: 10_000_000 } as never, 1, "L4");
    const late: OfferLister = { listOffers: async () => { skew = PROVIDER_CALL_DEADLINE_MS + 200; return [L4]; }, verdict: (_q, ok) => void seen.push(ok) };
    await listPlacement({ listers: { runpod: late }, clock: () => 1_000 }, { allowedGpuTypes: ["L4"], allowedProviders: ["runpod"], locality: "any", maxProviderCostPerHour: 10_000_000 } as never, 1, "L4");
  } finally {
    performance.now = realNow;
  }
  assert.deepEqual(seen, [true, false]);
});
