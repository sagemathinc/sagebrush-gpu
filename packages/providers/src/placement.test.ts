import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderError } from "./errors.ts";
import { PRESET_COUNTRIES } from "./locality.ts";
import { checkedMul, entrySplit, priceSplit, DEFAULT_POLICY } from "@sbgpu/api";

const EUROPE = PRESET_COUNTRIES.europe;
import {
  backoffMs,
  launchWithFallback,
  PlacementError,
  OFFER_MISSES,
  placementPolicy,
  policyMiss,
  providerCapForTotal,
  quoteOffers,
  rankAllowed,
  rankOffers,
  terminateAndConfirm,
  type FallbackOptions,
  type PlacementPolicy,
} from "./placement.ts";
import type { LaunchSpec, Offer, ProviderAdapter, ProviderId, ProviderMachineStatus } from "./types.ts";

function offer(o: Partial<Offer>): Offer {
  return {
    provider: "runpod",
    gpuType: "L4",
    gpuCount: 1,
    dataCenter: "EU-SE-1",
    country: "SE",
    providerCostPerHour: 690_000,
    stock: "high",
    observedAt: "2026-11-24T12:00:00.000Z",
    ...o,
  };
}

const policy: PlacementPolicy = {
  allowedGpuTypes: ["L4", "RTX-A6000"],
  allowedProviders: ["runpod", "hyperstack"],
  locality: EUROPE,
  maxProviderCostPerHour: 1_000_000,
};
const req = { gpuType: "L4", gpuCount: 1 };

test("rankOffers keeps only offers the policy and request allow", () => {
  const ok = offer({ dataCenter: "OK" });
  const offers = [
    ok,
    offer({ dataCenter: "wrong-type", gpuType: "RTX-A6000" }),
    offer({ dataCenter: "wrong-count", gpuCount: 2 }),
    offer({ dataCenter: "provider", provider: "nebius" }),
    offer({ dataCenter: "us", country: "US" }),
    offer({ dataCenter: "too-dear", providerCostPerHour: 1_000_001 }),
    offer({ dataCenter: "at-cap", providerCostPerHour: 1_000_000 }),
    offer({ dataCenter: "no-stock", stock: "none" }),
    offer({ dataCenter: "low-stock", stock: "low" }),
  ];
  assert.deepEqual(
    rankOffers(offers, policy, req).map((o) => o.dataCenter),
    ["OK", "low-stock", "at-cap"],
  );
});

test("rankOffers returns nothing for a GPU type the policy doesn't allow", () => {
  assert.deepEqual(rankOffers([offer({ gpuType: "H100-80GB-SXM" })], policy, { gpuType: "H100-80GB-SXM", gpuCount: 1 }), []);
});

test("rankOffers with locality any keeps every country", () => {
  const r = rankOffers([offer({ country: "US" }), offer({ country: "JP" })], { ...policy, locality: "any" }, req);
  assert.equal(r.length, 2);
});

/** The ledger's hourly price in BigInt, as an independent oracle: 60 times a minute's entry (cost, then margin, each round-half-up). */
function oracleHourly(p: bigint, bps: bigint): bigint {
  const half = (n: bigint, d: bigint) => { const q = n / d; return 2n * (n - q * d) >= d ? q + 1n : q; };
  const minute = half(p * 60n, 3600n);
  return 60n * (minute + half(minute * bps, 10_000n));
}

test("providerCapForTotal is the largest provider cost whose price as the ledger charges it fits", () => {
  for (const bps of [0, 1, 2500, 3000, 3333, 10_000]) {
    for (const total of [0, 1, 2, 3, 59, 60, 99, 100, 129, 130, 131, 899_999, 900_000, 1_000_000, 1_300_000, 1_300_020, 2_000_000, 12_345_678]) {
      const p = BigInt(providerCapForTotal(total, bps));
      assert.ok(oracleHourly(p, BigInt(bps)) <= BigInt(total), `${bps} ${total} ${p}`);
      assert.ok(oracleHourly(p + 1n, BigInt(bps)) > BigInt(total), `${bps} ${total} ${p}+1`);
    }
  }
  // (the Codex HOLD's cases: at 30% a cost of 1,000,000 is charged 1,300,020, so a 1,300,000 cap
  // excludes it; a 1,300,020 cap admits a cost of 1,000,019)
  assert.ok(providerCapForTotal(1_300_000, 3000) < 1_000_000);
  assert.ok(providerCapForTotal(1_300_020, 3000) >= 1_000_019);
  assert.throws(() => providerCapForTotal(-1, 3000), RangeError);
  assert.throws(() => providerCapForTotal(1.5, 3000), RangeError);
  assert.throws(() => providerCapForTotal(2 ** 53, 3000), RangeError);
  for (const bps of [-1, 1.5, Number.NaN, 1_000_001]) assert.throws(() => providerCapForTotal(100, bps), RangeError, String(bps));
});

/** Admission's own hourly price (control's hourlyPrice), or null where its checked arithmetic refuses the cost. */
function admissionHourly(p: number, bps: number): number | null {
  try {
    return checkedMul(entrySplit(p, 60, bps as never).total, 60);
  } catch {
    return null;
  }
}

test("providerCapForTotal is exact at the safe-integer edges: a cost admission can price, the next one not (or over)", () => {
  const max = Number.MAX_SAFE_INTEGER;
  for (const bps of [0, 1, 3000, 9999, 10_000, 1_000_000]) {
    for (const total of [max, max - 1, max - 3, 9007199254740988, 2 ** 52, 2 ** 52 + 1, 1e15 + 7, 1e12 + 3]) {
      const p = providerCapForTotal(total, bps);
      const h = admissionHourly(p, bps);
      assert.ok(h !== null && h <= total, `${bps} ${total} ${p}: priced ${h}`);
      const h1 = admissionHourly(p + 1, bps);
      assert.ok(h1 === null || h1 > total, `${bps} ${total} ${p}+1: priced ${h1}`);
      assert.ok(oracleHourly(BigInt(p), BigInt(bps)) === BigInt(h!), `${bps} ${total}: the BigInt oracle agrees`);
    }
  }
  // (Codex's HOLD 4: at the largest cap and a 10,000% margin, the largest cost admission can price)
  assert.equal(providerCapForTotal(max, 1_000_000), 540_431_955_269);
});

test("placementPolicy reads the project policy", () => {
  const p = placementPolicy(
    { ...DEFAULT_POLICY, allowedGpuTypes: ["L4"], allowedProviders: ["runpod"], locality: "europe", allowedCountries: ["SE", "US"], maxPricePerHour: 1_300_000 },
    3000,
  );
  assert.deepEqual(p, { allowedGpuTypes: ["L4"], allowedProviders: ["runpod"], locality: ["SE"], maxProviderCostPerHour: 999_989 }); // (charged 1,299,960; one micro more is charged 1,300,020)
});

test("rankOffers orders by price, then stock, then provider and data center", () => {
  const offers = [
    offer({ dataCenter: "D", providerCostPerHour: 700_000 }),
    offer({ dataCenter: "C", providerCostPerHour: 600_000, stock: "unknown" }),
    offer({ dataCenter: "B", providerCostPerHour: 600_000, stock: "low" }),
    offer({ dataCenter: "A", providerCostPerHour: 600_000, stock: "medium" }),
    offer({ dataCenter: "Z", providerCostPerHour: 600_000, stock: "high" }),
    offer({ dataCenter: "Y", providerCostPerHour: 600_000, stock: "high" }),
    offer({ dataCenter: "ZZ", providerCostPerHour: 600_000, stock: "high", provider: "hyperstack" }),
    offer({ dataCenter: "E", providerCostPerHour: 500_000, stock: "low" }),
  ];
  assert.deepEqual(
    rankOffers(offers, policy, req).map((o) => o.dataCenter),
    ["E", "ZZ", "Y", "Z", "A", "B", "C", "D"],
  );
});

function fakeStatus(id: string, state: ProviderMachineStatus["state"] = "provisioning"): ProviderMachineStatus {
  return {
    provider: "runpod", providerMachineId: id, machineId: "mch_a", parsedName: null, state, rawStatus: state.toUpperCase(),
    gpuType: "L4", gpuCount: 1, dataCenter: null, image: "img", diskGb: 40, volumeGb: 0, envNames: [],
    exposedPorts: [], unexpectedSettings: [], command: [], providerCostPerHour: 690_000, observedAt: "",
  };
}

type Step = ProviderError | Error | "ok";

interface Script {
  /** Launch replies, per data center, in order. */
  launch: Record<string, Step[]>;
  /** Terminate failure per machine id (default: success). */
  terminate?: Record<string, Error>;
  /** Status replies per machine id, in order (default: terminated). */
  status?: Record<string, Array<ProviderMachineStatus["state"] | Error>>;
  /** Fields that override every status reply for a machine id. */
  statusAs?: Record<string, Partial<ProviderMachineStatus>>;
}

/** A scripted adapter; every call is appended to `log`. */
function scripted(provider: ProviderId, script: Script, log: string[]): ProviderAdapter {
  return {
    info: { provider, selfIdentity: null, bootDelivery: { kind: "env", name: "T" } },
    listOffers: async () => [],
    listMachines: async () => [],
    terminate: async (id) => {
      log.push(`terminate:${id}`);
      const e = script.terminate?.[id];
      if (e) throw e;
    },
    status: async (id) => {
      log.push(`status:${id}`);
      const next = script.status?.[id]?.shift() ?? "terminated";
      if (next instanceof Error) throw next;
      return { ...fakeStatus(id, next), ...script.statusAs?.[id] };
    },
    launch: async (spec: LaunchSpec) => {
      log.push(`launch:${spec.dataCenter}:${spec.bootToken}`);
      const next = script.launch[spec.dataCenter]?.shift();
      if (next === undefined) throw new Error(`unexpected launch in ${spec.dataCenter}`);
      if (next === "ok") return { providerMachineId: `pod-${spec.dataCenter}`, status: fakeStatus(`pod-${spec.dataCenter}`) };
      throw next;
    },
  };
}

const err = (kind: ProviderError["kind"], retryAfter: number | null = null, machine: string | null = null) =>
  new ProviderError("runpod", kind, kind, null, retryAfter, machine);

/** launchWithFallback with test defaults: fresh tokens t1, t2, ...; revocations and sleeps logged. */
function run(
  dcs: string[],
  script: Script,
  extra: Partial<FallbackOptions> = {},
  offers: Offer[] = dcs.map((dc) => offer({ dataCenter: dc })),
) {
  const log: string[] = [];
  const sleeps: number[] = [];
  let n = 0;
  const promise = launchWithFallback({
    offers,
    adapters: { runpod: scripted("runpod", script, log) },
    spec: (o) => ({
      machineId: "mch_a", incarnation: 1, name: "sbg-test-a-1", gpuType: o.gpuType, gpuCount: o.gpuCount, dataCenter: o.dataCenter, image: "img",
      diskGb: 40, bootToken: `t${++n}`, launcher: ["/bin/sh"], maxProviderCostPerHour: 1_000_000,
    }),
    revokeBootToken: async (spec) => { log.push(`revoke:${spec.bootToken}`); },
    sleep: async (ms) => { sleeps.push(ms); },
    ...extra,
  });
  return { promise, log, sleeps };
}

const placementError = (kind: string, attempts?: number) => (e: unknown) =>
  e instanceof PlacementError && e.kind === kind && (attempts === undefined || e.attempts.length === attempts);

test("launchWithFallback moves on after capacity refusals, revoking each failed call's token", async () => {
  const { promise, log, sleeps } = run(["A", "B", "C", "D"], {
    launch: { A: [err("no_capacity")], B: [err("unplaceable")], C: [err("forbidden")], D: ["ok"] },
  });
  const placed = await promise;
  assert.equal(placed.offer.dataCenter, "D");
  assert.equal(placed.result.providerMachineId, "pod-D");
  assert.deepEqual(log, ["launch:A:t1", "revoke:t1", "launch:B:t2", "revoke:t2", "launch:C:t3", "revoke:t3", "launch:D:t4"]);
  assert.deepEqual(placed.attempts.map((a) => a.outcome), ["no_capacity", "unplaceable", "forbidden", "launched"]);
  assert.deepEqual(sleeps, []);
});

test("a pod above the price cap is revoked, terminated and confirmed gone before the next offer", async () => {
  const { promise, log, sleeps } = run(["A", "B"], {
    launch: { A: [err("price_above_cap", null, "podA")], B: ["ok"] },
    status: { podA: ["running", "stopping", "terminated"] },
  });
  assert.equal((await promise).offer.dataCenter, "B");
  assert.deepEqual(log, [
    "launch:A:t1", "revoke:t1", "terminate:podA", "status:podA", "status:podA", "status:podA", "launch:B:t2",
  ]);
  assert.deepEqual(sleeps, [3000, 3000]);
});

test("a pod that doesn't match the spec is cleaned up, then the search stops", async () => {
  const { promise, log } = run(["A", "B"], { launch: { A: [err("spec_mismatch", null, "podA")], B: ["ok"] } });
  await assert.rejects(promise, placementError("spec_mismatch", 1));
  assert.deepEqual(log, ["launch:A:t1", "revoke:t1", "terminate:podA", "status:podA"]);
});

test("G03-1: every machine a failed launch left behind is terminated and confirmed, not just the first", async () => {
  const several = new ProviderError("runpod", "outcome_unknown", "3 machines carry the name", null, null, "podA", null, null, ["podB", "podC"]);
  const { promise, log } = run(["A", "B"], { launch: { A: [several], B: ["ok"] } });
  await assert.rejects(promise, placementError("outcome_unknown", 1));
  assert.deepEqual(log, ["launch:A:t1", "revoke:t1", "terminate:podA", "status:podA", "terminate:podB", "status:podB", "terminate:podC", "status:podC"]);
});

test("G03-1: one machine not confirmed gone doesn't stop the others' cleanup, and every one not confirmed is named", async () => {
  const several = new ProviderError("runpod", "outcome_unknown", "3 machines carry the name", null, null, "podA", null, null, ["podB", "podC"]);
  const { promise, log } = run(["A"], { launch: { A: [several] }, terminate: { podA: err("transient"), podC: err("transient") } });
  await assert.rejects(promise, (e: unknown) => e instanceof PlacementError && e.kind === "outcome_unknown" && /machines podA, podC were rejected but their termination is not confirmed/.test(e.message));
  assert.deepEqual(log.filter((l) => l.startsWith("terminate:")), ["terminate:podA", "terminate:podB", "terminate:podC"]);
});

test("G03-1: ProviderError.machinesLeft is the first machine then the rest, once each; the rest need a first", () => {
  assert.deepEqual(new ProviderError("vast", "outcome_unknown", "x").machinesLeft, []);
  assert.deepEqual(new ProviderError("vast", "spec_mismatch", "x", null, null, "1").machinesLeft, ["1"]);
  assert.deepEqual(new ProviderError("vast", "outcome_unknown", "x", null, null, "1", null, null, ["2", "1", "3", "2"]).machinesLeft, ["1", "2", "3"]);
  assert.throws(() => new ProviderError("vast", "outcome_unknown", "x", null, null, null, null, null, ["2"]), RangeError);
  assert.ok(Object.isFrozen(new ProviderError("vast", "outcome_unknown", "x", null, null, "1").machinesLeft));
});

const cleanupFailures: Array<[string, Script["terminate"], Script["status"]]> = [
  ["DELETE 503", { podA: err("transient") }, undefined],
  ["DELETE 429", { podA: err("rate_limited", 5) }, undefined],
  ["DELETE network failure", { podA: err("outcome_unknown") }, undefined],
  ["a status read that fails", undefined, { podA: [new Error("boom")] }],
  ["a pod that never reports terminated", undefined, { podA: Array(10).fill("stopping") }],
];

for (const [what, terminate, status] of cleanupFailures) {
  test(`cleanup with ${what} stops the search: no second launch`, async () => {
    const script: Script = { launch: { A: [err("price_above_cap", null, "podA")], B: ["ok"] } };
    if (terminate) script.terminate = terminate;
    if (status) script.status = status;
    const { promise, log } = run(["A", "B"], script);
    await assert.rejects(promise, placementError("outcome_unknown", 1));
    assert.equal(log.filter((l) => l.startsWith("launch:")).length, 1);
    assert.deepEqual(log.slice(0, 3), ["launch:A:t1", "revoke:t1", "terminate:podA"]);
  });
}

for (const [what, as] of [
  ["another machine id", { providerMachineId: "unrelated-pod" }],
  ["another provider", { provider: "hyperstack" }],
] as const) {
  test(`a termination confirmed for ${what} confirms nothing: the search stops`, async () => {
    const { promise, log } = run(["A", "B"], {
      launch: { A: [err("price_above_cap", null, "podA")], B: ["ok"] },
      statusAs: { podA: as },
    });
    await assert.rejects(promise, placementError("outcome_unknown", 1));
    assert.equal(log.filter((l) => l.startsWith("launch:")).length, 1);
  });
}

test("cleanup confirmation is bounded by confirmPolls", async () => {
  const { promise, log, sleeps } = run(
    ["A"],
    { launch: { A: [err("price_above_cap", null, "podA")] }, status: { podA: ["stopping", "stopping", "terminated"] } },
    { confirmPolls: 2, confirmIntervalMs: 5 },
  );
  await assert.rejects(promise, placementError("outcome_unknown"));
  assert.equal(log.filter((l) => l === "status:podA").length, 2);
  assert.deepEqual(sleeps, [5]);
});

test("a failed revocation stops the search before any cleanup or next launch", async () => {
  const log: string[] = [];
  const { promise } = run(["A", "B"], { launch: { A: [err("price_above_cap", null, "podA")], B: ["ok"] } }, {
    revokeBootToken: async (spec) => { log.push(`revoke:${spec.bootToken}`); throw new Error("D1 down"); },
  });
  await assert.rejects(promise, placementError("outcome_unknown", 1));
  assert.deepEqual(log, ["revoke:t1"]);
});

test("a non-provider error is revoked, then passed through unchanged", async () => {
  const boom = new TypeError("bug");
  const { promise, log } = run(["A"], { launch: { A: [boom] } });
  await assert.rejects(promise, (e: unknown) => e === boom);
  assert.deepEqual(log, ["launch:A:t1", "revoke:t1"]);
});

test("launchWithFallback retries the same offer after rate limits and transient errors, with backoff and fresh tokens", async () => {
  const { promise, log, sleeps } = run(["A", "B"], { launch: { A: [err("rate_limited", 7), err("transient"), "ok"] } });
  assert.equal((await promise).offer.dataCenter, "A");
  assert.deepEqual(log, ["launch:A:t1", "revoke:t1", "launch:A:t2", "revoke:t2", "launch:A:t3"]);
  assert.deepEqual(sleeps, [7000, 2000]);
});

test("launchWithFallback gives up on an offer after maxRetriesPerOffer retries, then tries the next", async () => {
  const { promise, log } = run(["A", "B"], { launch: { A: [err("transient"), err("transient"), err("transient")], B: ["ok"] } }, { maxRetriesPerOffer: 2 });
  assert.equal((await promise).offer.dataCenter, "B");
  assert.equal(log.filter((l) => l.startsWith("launch:A")).length, 3);
});

test("maxRetriesPerOffer 0 never retries", async () => {
  const { promise, log } = run(["A", "B"], { launch: { A: [err("transient")], B: ["ok"] } }, { maxRetriesPerOffer: 0 });
  assert.equal((await promise).offer.dataCenter, "B");
  assert.deepEqual(log.filter((l) => l.startsWith("launch:")), ["launch:A:t1", "launch:B:t2"]);
});

for (const kind of ["outcome_unknown", "auth", "insufficient_funds", "invalid_request", "unknown"] as const) {
  test(`launchWithFallback stops at ${kind}`, async () => {
    const { promise, log } = run(["A", "B"], { launch: { A: [err(kind)], B: ["ok"] } });
    await assert.rejects(promise, placementError(kind, 1));
    assert.deepEqual(log, ["launch:A:t1", "revoke:t1"]);
  });
}

test("launchWithFallback caps the total number of launch calls", async () => {
  const dcs = ["A", "B", "C", "D"];
  const launch: Script["launch"] = {};
  for (const dc of dcs) launch[dc] = [err("no_capacity")];
  const { promise, log } = run(dcs, { launch }, { maxAttempts: 3 });
  await assert.rejects(promise, placementError("no_capacity"));
  assert.equal(log.filter((l) => l.startsWith("launch:")).length, 3);
  const one = run(dcs, { launch: { A: [err("no_capacity")], B: ["ok"] } }, { maxAttempts: 1 });
  await assert.rejects(one.promise, placementError("no_capacity"));
  assert.equal(one.log.filter((l) => l.startsWith("launch:")).length, 1);
});

for (const [name, value] of [
  ["maxAttempts", 0], ["maxAttempts", -1], ["maxAttempts", 1.5], ["maxAttempts", Number.NaN],
  ["maxAttempts", Number.POSITIVE_INFINITY], ["maxAttempts", 21], ["maxAttempts", 2 ** 53],
  ["maxRetriesPerOffer", -1], ["maxRetriesPerOffer", 0.5], ["maxRetriesPerOffer", Number.NaN],
  ["maxRetriesPerOffer", Number.POSITIVE_INFINITY], ["maxRetriesPerOffer", 21],
  ["confirmPolls", 0], ["confirmPolls", Number.NaN], ["confirmPolls", 21],
  ["confirmIntervalMs", -1], ["confirmIntervalMs", 1.5], ["confirmIntervalMs", Number.NaN], ["confirmIntervalMs", 60_001],
] as const) {
  test(`launchWithFallback rejects ${name} = ${value} before any effect`, async () => {
    const { promise, log, sleeps } = run(["A"], { launch: { A: ["ok"] } }, { [name]: value });
    await assert.rejects(promise, RangeError);
    assert.deepEqual(log, []);
    assert.deepEqual(sleeps, []);
  });
}

test("launchWithFallback accepts the bounds' edges", async () => {
  for (const extra of [
    { maxAttempts: 1 }, { maxAttempts: 20 }, { maxRetriesPerOffer: 0 }, { maxRetriesPerOffer: 20 },
    { confirmPolls: 1 }, { confirmPolls: 20 }, { confirmIntervalMs: 0 }, { confirmIntervalMs: 60_000 },
  ]) {
    assert.equal((await run(["A"], { launch: { A: ["ok"] } }, extra).promise).offer.dataCenter, "A", JSON.stringify(extra));
  }
});

test("launchWithFallback reports the last refusal when every offer refuses", async () => {
  const { promise } = run(["A", "B"], { launch: { A: [err("no_capacity")], B: [err("unplaceable")] } });
  await assert.rejects(promise, placementError("unplaceable", 2));
});

test("launchWithFallback skips offers of providers without an adapter, and reports no offers", async () => {
  const offers = [offer({ provider: "nebius", dataCenter: "N" }), offer({ dataCenter: "A" })];
  const placed = await run([], { launch: { A: ["ok"] } }, {}, offers).promise;
  assert.equal(placed.offer.dataCenter, "A");
  assert.equal(placed.attempts[0]!.outcome, "no_adapter");
  await assert.rejects(run([], { launch: {} }, {}, []).promise, placementError("no_offers"));
  await assert.rejects(run([], { launch: {} }, {}, [offer({ provider: "nebius" })]).promise, placementError("no_offers"));
});

test("terminateAndConfirm", async () => {
  const log: string[] = [];
  const a = scripted("runpod", { launch: {}, status: { p: ["running", "terminated"] } }, log);
  assert.equal(await terminateAndConfirm(a, "p", async () => {}, 3, 1), true);
  assert.deepEqual(log, ["terminate:p", "status:p", "status:p"]);
  const b = scripted("runpod", { launch: {}, status: { p: ["running", "running"] } }, []);
  assert.equal(await terminateAndConfirm(b, "p", async () => {}, 2, 1), false);
  const c = scripted("runpod", { launch: {}, terminate: { p: new Error("x") } }, []);
  assert.equal(await terminateAndConfirm(c, "p", async () => {}, 3, 1), false);
  const edges = scripted("runpod", { launch: {} }, []);
  assert.equal(await terminateAndConfirm(edges, "p", async () => {}, 1, 0), true);
  assert.equal(await terminateAndConfirm(edges, "p", async () => {}, 20, 60_000), true);
});

for (const [polls, interval] of [
  [0, 1], [-1, 1], [1.5, 1], [Number.NaN, 1], [Number.POSITIVE_INFINITY, 1], [21, 1],
  [1, -1], [1, 1.5], [1, Number.NaN], [1, Number.POSITIVE_INFINITY], [1, 60_001],
] as const) {
  test(`terminateAndConfirm rejects polls=${polls} intervalMs=${interval} before any effect`, async () => {
    const log: string[] = [];
    const sleeps: number[] = [];
    const a = scripted("runpod", { launch: {} }, log);
    await assert.rejects(terminateAndConfirm(a, "p", async (ms) => { sleeps.push(ms); }, polls, interval), RangeError);
    assert.deepEqual(log, []);
    assert.deepEqual(sleeps, []);
  });
}

test("backoffMs", () => {
  assert.equal(backoffMs(0, null), 1000);
  assert.equal(backoffMs(1, null), 2000);
  assert.equal(backoffMs(3, null), 8000);
  assert.equal(backoffMs(10, null), 30_000);
  assert.equal(backoffMs(0, 5), 5000);
  assert.equal(backoffMs(0, 0), 0);
  assert.equal(backoffMs(0, 31), 30_000);
  for (const [retry, after] of [[-1, null], [0.5, null], [Number.NaN, null], [0, -1], [0, Number.NaN], [0, Number.POSITIVE_INFINITY]] as const) {
    assert.throws(() => backoffMs(retry, after), RangeError, `${retry} ${after}`);
  }
});

// ---------------------------------------------------------------- policy misses, rankAllowed, quoteOffers

// (allowed: L4 24 GB and RTX A6000 48 GB, so 24..48 GB)
test("policyMiss: inside is null; each reason on its own; the GPU type's reason by its memory against the allowed types'", () => {
  assert.equal(policyMiss(offer({}), policy, 1), null);
  const cases: Array<[Partial<Offer>, string]> = [
    [{ gpuCount: 2 }, "gpuCount"],
    [{ gpuType: "RTX-A4000" }, "gpuTooSmall"], // 16 GB
    [{ gpuType: "RTX-4000-ADA" }, "gpuTooSmall"], // 20 GB
    [{ gpuType: "H100-80GB-SXM" }, "gpuTooLarge"], // 80 GB
    [{ gpuType: "RTX-3090" }, "gpuTypeNotAllowed"], // 24 GB, the smallest allowed's own size
    [{ gpuType: "A40" }, "gpuTypeNotAllowed"], // 48 GB, the largest allowed's own size
    [{ gpuType: "not-a-gpu" }, "gpuTypeNotAllowed"], // (no memory known)
    [{ provider: "nebius" }, "providerNotAllowed"],
    [{ country: "US" }, "locality"],
    [{ providerCostPerHour: 1_000_001 }, "overPrice"],
    [{ stock: "none" }, "noStock"],
  ];
  for (const [o, why] of cases) assert.equal(policyMiss(offer(o), policy, 1), why, JSON.stringify(o));
  assert.equal(policyMiss(offer({ providerCostPerHour: 1_000_000 }), policy, 1), null, "exactly at the cap is inside");
  assert.equal(policyMiss(offer({ providerCostPerHour: 1_000_001 }), policy, 1), "overPrice", "one over the cap is over");
  // a price or cap that isn't a valid amount (a safe non-negative integer of micros) is over the
  // price, never inside: ranked nowhere, never among the best
  const invalid = [NaN, Infinity, -Infinity, -1, 0.5, 2 ** 53, "100" as unknown as number, null as unknown as number, undefined as unknown as number];
  for (const bad of invalid) {
    for (const [o, p] of [[offer({ providerCostPerHour: bad }), policy], [offer({ providerCostPerHour: 1 }), { ...policy, maxProviderCostPerHour: bad }]] as const) {
      assert.equal(policyMiss(o, p, 1), "overPrice", String(bad));
      assert.deepEqual([rankOffers([o], p, req), rankAllowed([o], p, 1), quoteOffers([o], p, 1).best], [[], [], []], String(bad));
    }
  }
  // the valid edges: zero, and the largest safe integer, both ways
  assert.equal(policyMiss(offer({ providerCostPerHour: 0 }), { ...policy, maxProviderCostPerHour: 0 }, 1), null);
  assert.equal(policyMiss(offer({ providerCostPerHour: 1 }), { ...policy, maxProviderCostPerHour: 0 }, 1), "overPrice");
  const top = Number.MAX_SAFE_INTEGER;
  assert.equal(policyMiss(offer({ providerCostPerHour: top }), { ...policy, maxProviderCostPerHour: top }, 1), null);
  assert.equal(policyMiss(offer({ providerCostPerHour: top - 1 }), { ...policy, maxProviderCostPerHour: top }, 1), null);
  assert.deepEqual([...OFFER_MISSES].sort(), [...new Set(cases.map((c) => c[1]))].sort(), "every reason has a row");
});

test("policyMiss: an offer failing several checks reports the first, in the listed order", () => {
  const all = { gpuCount: 2, gpuType: "H100-80GB-SXM", provider: "nebius" as const, country: "US", providerCostPerHour: 9_000_000, stock: "none" as const };
  const order: Array<[Partial<Offer>, string]> = [
    [all, "gpuCount"],
    [{ ...all, gpuCount: 1 }, "gpuTooLarge"],
    [{ ...all, gpuCount: 1, gpuType: "L4" }, "providerNotAllowed"],
    [{ ...all, gpuCount: 1, gpuType: "L4", provider: "runpod" }, "locality"],
    [{ ...all, gpuCount: 1, gpuType: "L4", provider: "runpod", country: "SE" }, "overPrice"],
    [{ ...all, gpuCount: 1, gpuType: "L4", provider: "runpod", country: "SE", providerCostPerHour: 1 }, "noStock"],
  ];
  for (const [o, why] of order) assert.equal(policyMiss(offer(o), policy, 1), why, why);
  // with no allowed type of known memory, a disallowed type is just not allowed
  assert.equal(policyMiss(offer({ gpuType: "RTX-A4000" }), { ...policy, allowedGpuTypes: [] }, 1), "gpuTypeNotAllowed");
  assert.equal(policyMiss(offer({ gpuType: "H100-80GB-SXM" }), { ...policy, allowedGpuTypes: ["not-a-gpu"] }, 1), "gpuTypeNotAllowed");
});

test("rankAllowed: every allowed type's in-policy offers, rankOffers' order, with the GPU type as the last key", () => {
  const offers = [
    offer({ dataCenter: "a6000", gpuType: "RTX-A6000", providerCostPerHour: 500_000 }),
    offer({ dataCenter: "l4", providerCostPerHour: 600_000 }),
    offer({ dataCenter: "x", gpuType: "RTX-A6000", providerCostPerHour: 400_000, stock: "low" }),
    offer({ dataCenter: "x", gpuType: "L4", providerCostPerHour: 400_000, stock: "low" }),
    offer({ dataCenter: "small", gpuType: "RTX-A4000", providerCostPerHour: 1 }),
    offer({ dataCenter: "two", gpuCount: 2, providerCostPerHour: 1 }),
    offer({ dataCenter: "gone", stock: "none", providerCostPerHour: 1 }),
  ];
  assert.deepEqual(
    rankAllowed(offers, policy, 1).map((o) => `${o.dataCenter}/${o.gpuType}`),
    ["x/L4", "x/RTX-A6000", "a6000/RTX-A6000", "l4/L4"],
  );
  assert.deepEqual(rankAllowed(offers, policy, 2).map((o) => o.dataCenter), ["two"]);
  // the GPU type is the LAST key: at equal price, the better stock, then provider, then data center
  // win over the type, even where the type alone would order them the other way
  const tie = (o: Partial<Offer>) => offer({ providerCostPerHour: 500_000, ...o });
  const byType = (a: Offer, b: Offer) => rankAllowed([a, b], policy, 1).map((o) => o.gpuType);
  assert.deepEqual(byType(tie({ gpuType: "L4", stock: "low" }), tie({ gpuType: "RTX-A6000", stock: "high" })), ["RTX-A6000", "L4"], "stock");
  assert.deepEqual(byType(tie({ gpuType: "L4", provider: "runpod" }), tie({ gpuType: "RTX-A6000", provider: "hyperstack" })), ["RTX-A6000", "L4"], "provider");
  assert.deepEqual(byType(tie({ gpuType: "L4", dataCenter: "b" }), tie({ gpuType: "RTX-A6000", dataCenter: "a" })), ["RTX-A6000", "L4"], "data center");
  assert.deepEqual(byType(tie({ gpuType: "RTX-A6000" }), tie({ gpuType: "L4" })), ["L4", "RTX-A6000"], "type, when all else is equal");
  // the quote's best list keeps that order too
  const best = (a: Offer, b: Offer) => quoteOffers([a, b], policy, 1).best.map((o) => o.gpuType);
  assert.deepEqual(best(tie({ gpuType: "L4", stock: "low" }), tie({ gpuType: "RTX-A6000", stock: "high" })), ["RTX-A6000", "L4"], "quote: stock");
  assert.deepEqual(best(tie({ gpuType: "L4", provider: "runpod" }), tie({ gpuType: "RTX-A6000", provider: "hyperstack" })), ["RTX-A6000", "L4"], "quote: provider");
  assert.deepEqual(best(tie({ gpuType: "L4", dataCenter: "b" }), tie({ gpuType: "RTX-A6000", dataCenter: "a" })), ["RTX-A6000", "L4"], "quote: data center");
  // rankOffers is rankAllowed for one type
  assert.deepEqual(rankOffers(offers, policy, req), rankAllowed(offers, policy, 1).filter((o) => o.gpuType === "L4"));
});

test("quoteOffers: the best few inside, and the cheapest a member could otherwise take just outside, with why", () => {
  const offers = [
    offer({ dataCenter: "in1", providerCostPerHour: 300_000 }),
    offer({ dataCenter: "in2", providerCostPerHour: 400_000 }),
    offer({ dataCenter: "in3", gpuType: "RTX-A6000", providerCostPerHour: 500_000 }),
    offer({ dataCenter: "in4", providerCostPerHour: 600_000 }),
    offer({ dataCenter: "big", gpuType: "H100-80GB-SXM", providerCostPerHour: 2_000_000 }),
    offer({ dataCenter: "small", gpuType: "RTX-A4000", providerCostPerHour: 90_000 }),
    offer({ dataCenter: "small-gone", gpuType: "RTX-A4000", providerCostPerHour: 10_000, stock: "none" }),
    offer({ dataCenter: "pair", gpuCount: 2, providerCostPerHour: 5_000 }),
  ];
  const q = quoteOffers(offers, policy, 1);
  assert.deepEqual(q.best.map((o) => o.dataCenter), ["in1", "in2", "in3"]);
  assert.deepEqual([q.outside?.offer.dataCenter, q.outside?.reason], ["small", "gpuTooSmall"]);
  assert.deepEqual(quoteOffers(offers, policy, 1, 1).best.map((o) => o.dataCenter), ["in1"]);
  assert.equal(quoteOffers(offers, policy, 1, 20).best.length, 4);
  // nothing outside: null; nothing inside: no best, the outside one still shown
  assert.equal(quoteOffers(offers.slice(0, 4), policy, 1).outside, null);
  const crunch = quoteOffers(offers.slice(4), policy, 1);
  assert.deepEqual([crunch.best, crunch.outside?.offer.dataCenter], [[], "small"]);
  // an offer whose price isn't a valid amount is never the one shown: the real over-cap offer is
  const dear = offer({ dataCenter: "dear", providerCostPerHour: 2_000_000 });
  for (const bad of [-1, NaN, -Infinity, Infinity, 0.5, 2 ** 53, "5" as unknown as number, null as unknown as number, undefined as unknown as number]) {
    const q = quoteOffers([offer({ dataCenter: "bad", providerCostPerHour: bad }), dear], policy, 1);
    assert.deepEqual([q.best, q.outside?.offer.dataCenter, q.outside?.reason], [[], "dear", "overPrice"], String(bad));
    assert.equal(quoteOffers([offer({ dataCenter: "bad", providerCostPerHour: bad })], policy, 1).outside, null, String(bad));
  }
  // an out-of-policy offer that is also sold out is never the one shown
  assert.equal(quoteOffers([offer({ providerCostPerHour: 2_000_000, stock: "none" })], policy, 1).outside, null);
  // ties go by the same order as rankAllowed
  const tie = quoteOffers([offer({ dataCenter: "b", country: "US" }), offer({ dataCenter: "a", country: "US" })], policy, 1);
  assert.deepEqual([tie.outside?.offer.dataCenter, tie.outside?.reason], ["a", "locality"]);
  // and the outside offer's ties put the data center before the type
  const typeTie = quoteOffers([offer({ dataCenter: "b", gpuType: "L4", country: "US" }), offer({ dataCenter: "a", gpuType: "RTX-A6000", country: "US" })], policy, 1);
  assert.deepEqual([typeTie.outside?.offer.dataCenter, typeTie.outside?.offer.gpuType], ["a", "RTX-A6000"]);
  for (const n of [0, 21, 1.5]) assert.throws(() => quoteOffers(offers, policy, 1, n), RangeError, String(n));
});
