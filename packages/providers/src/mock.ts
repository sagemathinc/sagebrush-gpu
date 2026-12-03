// Mock providers for local development (the local full-stack mode): container providers for RunPod and
// Vast that keep their pods in memory, and offer listers with fixed offers. No network, no spend, and
// deterministic: pod ids count up from 1 per provider, the offers are a fixed table, and every time comes
// from the clock the caller gives, so the same clicks give the same screens.
//
// A pod is "provisioning" from its launch until podDelayMs has passed on the clock, then "running",
// reporting exactly what it was launched with (the image, the launcher as its command, and only the boot
// token's variable) at its offer's price, so control's first-running check passes as it would on a real
// provider. A launch is priced from the offer table, as each adapter prices it: Vast refuses an ask above
// the cap before creating anything, RunPod makes the pod and then refuses it by its id (price_above_cap).
// The failure knobs make each error flow happen on demand: a create the provider refuses for capacity, a
// create whose reply is lost (the pod exists; control finds it by name later), and a running pod that exits.

import { BOOT_TOKEN_ENV } from "@sbgpu/machine";
import { ProviderError } from "./errors.ts";
import { nameFields } from "./machine-name.ts";
import { MAX_GPU_COUNT, MAX_QUOTED_COST_PER_HOUR } from "./availability.ts";
import { RUNPOD_CONTAINER_PORTS, RunPodAdapter } from "./runpod/adapter.ts";
import { MAX_ARGS, MAX_COMMAND_CHARS, UNREADABLE, VastAdapter } from "./vast/adapter.ts";
import type { LaunchSpec, Offer, OfferQuery, ProviderId, ProviderMachineStatus } from "./types.ts";

/** The providers the mock stands in for (container mode). */
export const MOCK_PROVIDERS = ["runpod", "vast"] as const;
export type MockProviderId = (typeof MOCK_PROVIDERS)[number];

/** Error flows the mock can produce on demand. */
export type MockFailure =
  /** The next create is refused for capacity (no pod is made). */
  | "no_capacity"
  /** The next create makes its pod but its reply is lost (outcome unknown). */
  | "lost_reply"
  /** The next pod to reach running (by the clock, whichever is read first) exits right after (it reads "failed"). */
  | "pod_exits";

export const MOCK_FAILURES: readonly MockFailure[] = ["no_capacity", "lost_reply", "pod_exits"];

/** A pod as the hooks see it: its provider, its id, and the spec it was launched with (the boot token included). */
export interface MockPodEvent {
  provider: MockProviderId;
  providerMachineId: string;
  spec: LaunchSpec;
}

export interface MockProvidersOptions {
  /** How long a pod stays provisioning before it runs (default 3000 ms). */
  podDelayMs?: number;
  /** The time source for pod states and offers' observedAt (default Date.now). */
  clock?: () => number;
  /**
   * Called after a pod is made (a lost reply's pod included), e.g. to spawn a local mock machine that
   * enrolls with the spec's boot token. Its errors are ignored: a hook can't change the create's outcome.
   */
  onCreate?: (pod: MockPodEvent) => unknown;
  /** Called once, on a pod's first terminate (e.g. to kill its local mock machine). Its errors are ignored. */
  onTerminate?: (pod: MockPodEvent) => unknown;
}

/** A provider's container calls, the shape control's ContainerProvider takes. */
export interface MockContainerProvider {
  launch(spec: LaunchSpec): Promise<{ providerMachineId: string }>;
  status(providerMachineId: string): Promise<ProviderMachineStatus>;
  terminate(providerMachineId: string): Promise<void>;
  listMachines(): Promise<ProviderMachineStatus[]>;
}

export interface MockProviders {
  /** One container provider per mocked provider. */
  container: Record<MockProviderId, MockContainerProvider>;
  /** Offer listers by provider, for placement (listOffers only). */
  listers: Record<MockProviderId, { listOffers(query: OfferQuery): Promise<Offer[]> }>;
  /** Makes `failure` happen on the next matching call to `provider` (or to either, when omitted), `times` times. */
  fail(failure: MockFailure, o?: { provider?: MockProviderId; times?: number }): void;
  /** Clears every pending failure and every pod, and restarts the id counters. */
  reset(): void;
  /** The pods each provider holds, for a test or a debug view (copies). */
  pods(provider: MockProviderId): ProviderMachineStatus[];
}

/** The fixed offer table: per provider, a GPU type, a data center and country, an hourly price (micro-USD) and a stock level. */
const OFFERS: Record<MockProviderId, ReadonlyArray<readonly [string, string, string, number, Offer["stock"]]>> = {
  runpod: [
    ["L4", "EU-SE-1", "SE", 430_000, "high"],
    ["RTX-A4000", "EU-RO-1", "RO", 250_000, "medium"],
    ["A40", "EU-SE-1", "SE", 400_000, "high"],
    ["RTX-4090", "US-TX-3", "US", 690_000, "low"],
    ["A100-80GB-PCIE", "US-KS-2", "US", 1_640_000, "medium"],
    ["H100-80GB-SXM", "US-GA-1", "US", 2_990_000, "none"],
  ],
  // (Vast's data-center id is its host machine, "machine-<id>", as the Vast adapter lists and launches it)
  vast: [
    ["RTX-3090", "machine-4242", "CA", 220_000, "high"],
    ["RTX-4090", "machine-5150", "US", 380_000, "medium"],
    ["L4", "machine-6011", "NO", 360_000, "low"],
    ["A100-80GB-SXM", "machine-7337", "US", 1_200_000, "medium"],
  ],
};

interface Pod {
  spec: LaunchSpec;
  id: string;
  createdMs: number;
  /** The offer's price for the launch's GPU count (micro-USD per hour). */
  costPerHour: number;
  terminated: boolean;
  /** The latest time any call has read since the pod was made (offer listings too): its state follows it. */
  seenMs: number;
  /** Whether it exits once running: decided the first time it is seen running (null until then). */
  exits: boolean | null;
}

/** Calls a hook, ignoring what it throws. */
function hook(f: ((pod: MockPodEvent) => unknown) | undefined, pod: MockPodEvent): void {
  try {
    const r = f?.(pod);
    // (an async hook's rejection is caught as well: it must never become an unhandled rejection)
    // (as Promise.resolve adopts it: any thenable, an object or a function, its rejection handled)
    if ((r !== null && typeof r === "object") || typeof r === "function") Promise.resolve(r).then(undefined, () => {});
  } catch {
    // (a hook's failure is the caller's; the provider's outcome stays as it was)
  }
}

/** The table's price for a GPU type at a data center and a GPU count, as the adapters list it; null when there is no such offer or its price isn't one they would quote. */
/** Whether the table has an offer for a GPU type at a data center (whatever its price for a count). */
function hasOffer(provider: MockProviderId, gpuType: string, dataCenter: string): boolean {
  return OFFERS[provider].some(([g, d]) => g === gpuType && d === dataCenter);
}

/** A launcher as Vast reports it back: copied only within MAX_ARGS and MAX_COMMAND_CHARS, otherwise unreadable. */
function vastCommand(launcher: readonly string[]): string[] {
  return vastReadable(launcher) ? [...launcher] : [UNREADABLE];
}

/** Whether Vast reports a launcher back whole: within MAX_ARGS and MAX_COMMAND_CHARS. */
function vastReadable(launcher: readonly string[]): boolean {
  // (as the adapter reads the args back: an entry that isn't a string is unreadable too)
  if (launcher.length > MAX_ARGS || launcher.some((a) => typeof a !== "string")) return false;
  return launcher.reduce((n, a) => n + a.length, 0) <= MAX_COMMAND_CHARS;
}

/** A disk size as RunPod reads it back: a whole, non-negative number of GB, otherwise NaN. */
function runpodDisk(diskGb: number): number {
  return Number.isSafeInteger(diskGb) && diskGb >= 0 ? diskGb : Number.NaN;
}

function offerPrice(provider: MockProviderId, gpuType: string, dataCenter: string, gpuCount: number): number | null {
  const row = OFFERS[provider].find(([g, d]) => g === gpuType && d === dataCenter);
  if (!row || !Number.isSafeInteger(gpuCount) || gpuCount < 1) return null;
  const total = row[3] * gpuCount;
  return Number.isSafeInteger(total) && total <= MAX_QUOTED_COST_PER_HOUR ? total : null;
}

/** A query's GPU count as each real lister checks it (RangeError otherwise). */
function checkCount(provider: MockProviderId, gpuCount: number): void {
  if (provider === "runpod" && (!Number.isSafeInteger(gpuCount) || gpuCount < 1 || gpuCount > MAX_GPU_COUNT)) throw new RangeError(`gpuCount must be a whole number from 1 to ${MAX_GPU_COUNT}`);
  if (!Number.isInteger(gpuCount) || gpuCount < 1) throw new RangeError("gpuCount must be a positive integer");
}

/**
 * Each adapter's own create-request checks (createBody, which makes no call): a spec the real adapter
 * refuses before its create (invalid_request) is refused here the same way, with no pod made.
 */
const noFetch = () => Promise.reject(new Error("the mock never calls a provider"));
const REQUEST_CHECKS: Record<MockProviderId, (spec: LaunchSpec) => unknown> = {
  runpod: (spec) => new RunPodAdapter({ apiKey: "", fetch: noFetch }).createBody(spec),
  vast: (spec) => new VastAdapter({ apiKey: "", fetch: noFetch }).createBody(spec),
};

/** A copy of a launch spec (its launcher too), frozen: what the pod keeps, and what each hook gets (no hook can change it). */
function copySpec(spec: LaunchSpec): LaunchSpec {
  return Object.freeze({ ...spec, launcher: Object.freeze([...spec.launcher]) });
}

export function mockProviders(o: MockProvidersOptions = {}): MockProviders {
  const podDelayMs = o.podDelayMs ?? 3000;
  const clock = o.clock ?? (() => Date.now());
  const pods = new Map<MockProviderId, Map<string, Pod>>();
  const counters = new Map<MockProviderId, number>();
  let pending: Array<{ failure: MockFailure; provider: MockProviderId | null; left: number }> = [];
  const reset = () => {
    for (const p of MOCK_PROVIDERS) {
      pods.set(p, new Map());
      counters.set(p, 0);
    }
    pending = [];
  };
  reset();

  /** Takes one pending failure of this kind for this provider, if any. */
  const take = (failure: MockFailure, provider: MockProviderId): boolean => {
    const i = pending.findIndex((f) => f.failure === failure && (f.provider === null || f.provider === provider));
    if (i < 0) return false;
    if (--pending[i]!.left <= 0) pending.splice(i, 1);
    return true;
  };

  // Each call reads the clock once and every pod remembers the latest time read since it was made
  // (offer listings too): a pod's state follows that, so a clock that steps back never makes a pod
  // that reached running read provisioning again, and a pod made after the step still waits its
  // own delay (observedAt is the call's own time)
  const tick = (): number => {
    const t = clock();
    for (const p of MOCK_PROVIDERS) for (const pod of pods.get(p)!.values()) pod.seenMs = Math.max(pod.seenMs, t);
    return t;
  };

  /**
   * Decides "pod_exits" for every pod that has reached running by `now`, in the order they reached it
   * (then provider, then id): run before every call, so which pod exits never depends on which is read first.
   */
  const settle = (): void => {
    const due: Array<[MockProviderId, Pod]> = [];
    for (const p of MOCK_PROVIDERS) for (const pod of pods.get(p)!.values()) if (!pod.terminated && pod.exits === null && pod.seenMs >= pod.createdMs + podDelayMs) due.push([p, pod]);
    due.sort(([pa, a], [pb, b]) => a.createdMs - b.createdMs || pa.localeCompare(pb) || a.id.localeCompare(b.id));
    for (const [p, pod] of due) pod.exits = take("pod_exits", p);
  };

  const statusOf = (provider: MockProviderId, pod: Pod, now: number): ProviderMachineStatus => {
    // (once seen running, a pod never reads provisioning again, whatever the clock says)
    const running = pod.exits !== null || pod.seenMs >= pod.createdMs + podDelayMs;
    const state = pod.terminated ? "terminated" : !running ? "provisioning" : pod.exits ? "failed" : "running";
    return {
      provider,
      providerMachineId: pod.id,
      ...nameFields(pod.spec.name),
      state,
      rawStatus: state === "running" ? "RUNNING" : state === "provisioning" ? "CREATED" : state === "failed" ? "EXITED" : "TERMINATED",
      gpuType: pod.spec.gpuType,
      gpuCount: pod.spec.gpuCount,
      dataCenter: pod.spec.dataCenter,
      image: pod.spec.image,
      diskGb: provider === "runpod" ? runpodDisk(pod.spec.diskGb) : pod.spec.diskGb,
      volumeGb: 0,
      // (a RunPod pod exposes exactly the launch's ports, and publishes its sshd once running)
      exposedPorts: provider === "runpod" ? [...RUNPOD_CONTAINER_PORTS] : [],
      command: provider === "vast" ? vastCommand(pod.spec.launcher) : [...pod.spec.launcher],
      envNames: [BOOT_TOKEN_ENV],
      unexpectedSettings: [],
      providerCostPerHour: pod.costPerHour,
      observedAt: new Date(now).toISOString(),
      sshEndpoint: provider === "runpod" && state === "running" ? { host: "ssh.mock.invalid", port: 20_000 + Number(pod.id.slice(-4)) } : null,
    };
  };

  const containerFor = (provider: MockProviderId): MockContainerProvider => {
    const mine = () => pods.get(provider)!;
    return {
      async launch(spec) {
        const now = tick();
        settle();
        REQUEST_CHECKS[provider](spec);
        // what each adapter refuses before any create, in its order: Vast reads the machine's asks
        // first (none usable: no_capacity; above the cap: unplaceable); RunPod refuses a GPU count
        // past its maximum (unplaceable, as its create's refusal names no pod)
        const cost = offerPrice(provider, spec.gpuType, spec.dataCenter, spec.gpuCount);
        if (provider === "vast") {
          if (!hasOffer("vast", spec.gpuType, spec.dataCenter)) throw new ProviderError("vast", "no_capacity", "Vast: the machine has no usable offer now");
          // (an ask it can't price, past the safe range or control's ceiling, is skipped as unpriced)
          if (cost === null) throw new ProviderError("vast", "unplaceable", "Vast: the offer has no price now");
          if (cost > spec.maxProviderCostPerHour) throw new ProviderError("vast", "unplaceable", "Vast: the offer is above the price cap now");
        }
        if (provider === "runpod" && !(Number.isSafeInteger(spec.gpuCount) && spec.gpuCount >= 1 && spec.gpuCount <= MAX_GPU_COUNT)) {
          throw new ProviderError("runpod", "unplaceable", `RunPod: a pod has 1 to ${MAX_GPU_COUNT} GPUs`);
        }
        // the create itself: a capacity failure armed for it, or no such offer
        if (take("no_capacity", provider)) throw new ProviderError(provider as ProviderId, "no_capacity", "no instances available (mock)");
        if (cost === null) throw new ProviderError(provider as ProviderId, "no_capacity", "no such offer (mock)");
        const n = counters.get(provider)! + 1;
        counters.set(provider, n);
        // (from here on only the pod's own copy is read: neither the caller nor a hook can change the outcome)
        const pod: Pod = { spec: copySpec(spec), id: `mock-${provider}-${String(n).padStart(4, "0")}`, createdMs: now, seenMs: now, costPerHour: cost, terminated: false, exits: null };
        mine().set(pod.id, pod);
        // (this create's own outcome is decided before the hook runs: a failure the hook arms is the next create's)
        const lost = take("lost_reply", provider);
        const aboveCap = cost > pod.spec.maxProviderCostPerHour;
        hook(o.onCreate, { provider, providerMachineId: pod.id, spec: pod.spec });
        if (lost) throw new ProviderError(provider as ProviderId, "outcome_unknown", "the create's reply was lost (mock)");
        // RunPod reads the pod back after its create: a disk size that isn't a whole, non-negative number of GB doesn't match
        if (provider === "runpod" && Number.isNaN(runpodDisk(pod.spec.diskGb))) {
          throw new ProviderError("runpod", "spec_mismatch", "launched pod does not match the spec in: diskGb", null, null, pod.id, ["diskGb"]);
        }
        // Vast reads the instance back after its create: a launcher it can't report whole doesn't match
        if (provider === "vast" && !vastReadable(pod.spec.launcher)) {
          throw new ProviderError("vast", "spec_mismatch", "launched instance does not match the spec in: command", null, null, pod.id, ["command"]);
        }
        if (aboveCap) {
          throw new ProviderError(provider as ProviderId, "price_above_cap", "launched pod does not match the spec in: providerCostPerHour", null, null, pod.id, ["providerCostPerHour"]);
        }
        return { providerMachineId: pod.id };
      },
      async status(id) {
        const now = tick();
        settle();
        const pod = mine().get(id);
        if (pod) return statusOf(provider, pod, now);
        // (a pod the provider doesn't know reads terminated, as the real adapters report it)
        return { ...statusOf(provider, { spec: GONE_SPEC, id, createdMs: 0, seenMs: 0, costPerHour: 0, terminated: true, exits: false }, now), machineId: null, parsedName: null, gpuType: null, dataCenter: null, image: "", command: [], envNames: [], providerCostPerHour: null };
      },
      async terminate(id) {
        tick();
        settle();
        const pod = mine().get(id);
        if (pod && !pod.terminated) {
          pod.terminated = true;
          hook(o.onTerminate, { provider, providerMachineId: pod.id, spec: pod.spec });
        }
      },
      async listMachines() {
        const now = tick();
        settle();
        return [...mine().values()].map((p) => statusOf(provider, p, now));
      },
    };
  };

  const listerFor = (provider: MockProviderId) => ({
    async listOffers(query: OfferQuery): Promise<Offer[]> {
      checkCount(provider, query.gpuCount);
      const observedAt = new Date(tick()).toISOString();
      const offers: Offer[] = [];
      for (const [gpuType, dataCenter, country, , stock] of OFFERS[provider]) {
        // (a price the adapter wouldn't quote, past the safe range or control's ceiling, isn't an offer)
        const cost = offerPrice(provider, gpuType, dataCenter, query.gpuCount);
        if (cost !== null) offers.push({ provider: provider as ProviderId, gpuType, gpuCount: query.gpuCount, dataCenter, country, providerCostPerHour: cost, stock, observedAt });
      }
      return offers;
    },
  });

  return {
    container: { runpod: containerFor("runpod"), vast: containerFor("vast") },
    listers: { runpod: listerFor("runpod"), vast: listerFor("vast") },
    fail(failure, f = {}) {
      if (!MOCK_FAILURES.includes(failure)) throw new RangeError(`not a mock failure: ${String(failure)}`);
      const times = f.times ?? 1;
      if (!Number.isSafeInteger(times) || times < 1) throw new RangeError("times is a count of at least 1");
      // (pods that reached running before it was armed have had their turn)
      tick();
      settle();
      pending.push({ failure, provider: f.provider ?? null, left: times });
    },
    reset,
    pods: (provider) => {
      const now = tick();
      settle();
      return [...pods.get(provider)!.values()].map((p) => statusOf(provider, p, now));
    },
  };
}

/** The spec a pod the provider doesn't know is read with (only its id and state matter). */
const GONE_SPEC: LaunchSpec = {
  machineId: "",
  incarnation: 0,
  name: "",
  gpuType: "L4",
  gpuCount: 0,
  dataCenter: "",
  image: "",
  diskGb: 0,
  bootToken: "",
  launcher: [],
  maxProviderCostPerHour: 0,
};
