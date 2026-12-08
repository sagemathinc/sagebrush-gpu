// The RunPod adapter, over RunPod's public REST API v2 (https://api.runpod.io/v2).
//
// Launch shape (SEC ruling on RunPod's injected pod key, Nov 24 2026): our launcher is the
// container entrypoint (PID 1); no ports, no RunPod SSH or Jupyter, no template, no volume; the
// only environment variable is the boot token. Secure Cloud only.

import { commandShape, driftMarkers, specDrift, expectedSpec } from "../drift.ts";
import { ProviderError, type ProviderErrorKind } from "../errors.ts";
import { failureName, isSuccess, readBody, readPrefix, retryAfterSeconds, type Fetch } from "../http.ts";
import { nameFields, sameMachineName, specNameMatches } from "../machine-name.ts";
import { MAX_GPU_COUNT, MAX_QUOTED_COST_PER_HOUR } from "../availability.ts";
import { parseProviderJson, usdToMicros } from "../money.ts";
import { parseIsoUtc, type BillingQuery, type BillingSource, type ProviderBillingRecord } from "../reconcile.ts";
import type {
  AdapterInfo,
  LaunchOptions,
  LaunchResult,
  LaunchSpec,
  MachineState,
  Offer,
  OfferQuery,
  ProviderAdapter,
  ProviderMachineStatus,
  SshEndpoint,
  StockLevel,
} from "../types.ts";
import { gpuFromRunPod, gpuToRunPod, runpodCountry } from "./catalog.ts";

export const RUNPOD_API = "https://api.runpod.io";
export const BOOT_TOKEN_ENV = "SBGPU_BOOT_TOKEN";
const MAX_PAGES = 50;
const TIMEOUT_MS = 30_000;

export interface RunPodOptions {
  /** From the control plane's secrets. Only ever sent in the Authorization header. */
  apiKey: string;
  fetch: Fetch;
  baseUrl?: string;
  now?: () => Date;
  timeoutMs?: number;
}

/** A RunPod refusal that means capacity (RunPod has no machine-readable code for it). */
/** How much of a 400 reply is read to classify it: enough for any capacity message. */
export const ERROR_PREFIX_BYTES = 4096;
/** The most of a 2xx reply read (as Vast's and Hyperstack's): past it, the reply is refused unread. */
export const MAX_REPLY_BYTES = 4 * 1024 * 1024;
/** The pod list's page size, asked for and checked: a page with more rows is refused. */
export const POD_PAGE_LIMIT = 1000;
const NO_CAPACITY = /no longer any instances available|no (gpu )?capacity|not enough (free )?gpus|no available (machines|gpus|instances)/i;

/**
 * Map one RunPod HTTP error to a ProviderError (see RunPod's create-pod retry table). The
 * provider's response text is read only to recognise a capacity refusal and is never kept: it
 * can echo request values such as the boot token. Messages hold only the status and our kind.
 */
export function runpodError(status: number, body: string, retryAfter: string | null): ProviderError {
  const kind: ProviderErrorKind =
    status === 400
      ? NO_CAPACITY.test(errorDetail(body)) ? "no_capacity" : "unplaceable"
      : status === 401
        ? "auth"
        : status === 402
          ? "insufficient_funds"
          : status === 403
            ? "forbidden"
            : status === 404
              ? "not_found"
              : status === 409 || status === 413 || status === 422
                ? "invalid_request"
                : status === 429
                  ? "rate_limited"
                  : status >= 500 && status <= 599
                    ? "transient"
                    : "unknown";
  return new ProviderError(
    "runpod",
    kind,
    `RunPod HTTP ${status} (${kind})`,
    status,
    status === 429 ? retryAfterSeconds(retryAfter) : null,
  );
}

/** The `detail` of a problem+json body (or the raw text), for classification only. */
function errorDetail(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isObject(parsed) && typeof parsed["detail"] === "string") return parsed["detail"].slice(0, 1000);
  } catch {
    // not JSON
  }
  return body.slice(0, 1000);
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

const STATES: Readonly<Record<string, MachineState>> = {
  PROVISIONING: "provisioning",
  STARTING: "provisioning",
  RUNNING: "running",
  // Our launcher is PID 1: if the container exited, the machine is of no use.
  EXITED: "failed",
  ERROR: "failed",
  TERMINATED: "terminated",
};

const STOCK: Readonly<Record<string, StockLevel>> = {
  HIGH: "high",
  MEDIUM: "medium",
  LOW: "low",
  NONE: "none",
};

/**
 * The value that stands for a field RunPod sent malformed or not at all. It never equals an
 * expected value, so specDrift reports the field and the machine is terminated.
 */
export const UNREADABLE = "<unreadable>";

/** An array of strings, or null when `x` is anything else (including an array with a non-string). */
function stringArray(x: unknown): string[] | null {
  return Array.isArray(x) && x.every((s) => typeof s === "string") ? [...x] : null;
}

/** A non-negative integer, or NaN (which never equals an expected number). */
function count(x: unknown): number {
  return typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : Number.NaN;
}

const MOUNT_KEYS = new Set(["persistent", "network", "global"]);

/**
 * GB of volume attached, from a Pod's `mounts`: 0 for `{}`, the size of a persistent mount,
 * Infinity for any network or global volume (never expected), NaN when unreadable.
 */
function volumeGb(mounts: unknown): number {
  if (!isObject(mounts) || Object.keys(mounts).some((k) => !MOUNT_KEYS.has(k))) return Number.NaN;
  let gb = 0;
  const persistent = mounts["persistent"];
  if (persistent !== undefined && persistent !== null) {
    if (!isObject(persistent)) return Number.NaN;
    // A persistent mount is a volume whatever its reported size: never "no volume".
    const size = count(persistent["size"]);
    gb += size > 0 ? size : Number.NaN;
  }
  for (const k of ["network", "global"]) {
    const v = mounts[k];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v)) return Number.NaN;
    if (v.length > 0) gb = Number.POSITIVE_INFINITY;
  }
  return gb;
}

/**
 * The ports every container pod exposes, exactly (drift and control's first-running check hold a
 * pod to them): the agent host's listener (7780/http, end-to-end encrypted, so RunPod's HTTP proxy
 * is only a pipe) and the pod's own sshd (22/tcp), started by our agent after enroll with keys only
 * and only the student's keys. Under the Dec 2 model the pod is its user's; RunPod's own SSH setup
 * (`startSsh`, which injects the account owner's keys as PUBLIC_KEY) stays off.
 */
export const RUNPOD_CONTAINER_PORTS: readonly string[] = Object.freeze(["7780/http", "22/tcp"]);

/** The pod id the key check deletes: not one RunPod issues (theirs are 14 lowercase letters and digits). */
export const KEY_CHECK_POD_ID = "sbgpu-keycheck-0";

/**
 * The host CUDA floor every pod is placed under: RunPod's default PyTorch image (cu1281, CUDA 12.8.1; William, Dec 7)
 * needs a host driver for CUDA 12.8 or later (was 12.2 for the cu126 image, #188). The create body asks RunPod for it
 * (`gpu.minCudaVersion`), and a pod reporting a lower `cudaVersion` drifts, so it's ended rather than handed to a student.
 */
export const RUNPOD_MIN_CUDA = "12.8";

/**
 * The host RAM floor, in GB per GPU (ruling, Dec 3): the save engine buffers up to about 768 MiB of packs in flight,
 * so no pod is placed on a host with less than this. The create body asks RunPod for it (`gpu.minRamPerGpu`, v2's
 * name for v1's minRAMPerGPU: a placement filter). A pod reporting less (`gpu.memory`, RunPod's v2 OpenAPI: total
 * system RAM in GB across the GPUs) is only an ADVISORY for staff until G6b's paid smoke confirms that field on a
 * live pod (gpu4's ruling): a misread would end healthy pods.
 */
export const RUNPOD_MIN_RAM_GB = 16;

/** "major.minor" as [major, minor], or null for anything else. */
function cudaOf(v: string): [number, number] | null {
  const m = /^([0-9]{1,3})\.([0-9]{1,3})$/.exec(v);
  return m === null ? null : [Number(m[1]), Number(m[2])];
}

/** A published SSH endpoint: a hostname or IP and a TCP port; null for anything else. */
function sshEndpointOf(x: unknown): SshEndpoint | null {
  if (!isObject(x)) return null;
  const host = x["host"];
  const port = x["port"];
  if (typeof host !== "string" || !sshHostOk(host) || !Number.isSafeInteger(port) || (port as number) < 1 || (port as number) > 65535) return null;
  return { host, port: port as number };
}

/**
 * A DNS name, a dotted-quad IPv4 or an IPv6 literal, and nothing else (so never a leading "-", and
 * never a colon-only string like ":::"): what an ssh line can carry as its host.
 */
function sshHostOk(host: string): boolean {
  if (host.length < 1 || host.length > 253) return false;
  if (host.includes(":")) {
    // (not "::", the unspecified address, which nothing listens on)
    if (!/^[0-9A-Fa-f:.]+$/.test(host) || !/[0-9A-Fa-f]/.test(host)) return false;
    try {
      // WHATWG URL parsing is the IPv6 grammar: it throws on anything else
      return new URL(`http://[${host}]/`).hostname !== "";
    } catch {
      return false;
    }
  }
  const labels = host.split(".");
  // (a name a resolver could read as an IPv4 literal in another spelling must be the strict dotted-decimal quad:
  // every part numeric or hex, like "0xcb.0.113.7" (inet_aton reads those as addresses), or a numeric last part, as in
  // "203.7" or "a.1" (no DNS name ends in one). A real name with a hex-looking label, like "0xface.ssh.example", stays
  // a name.)
  const ipLike = /^[0-9]+$/.test(labels.at(-1) ?? "") || labels.every((l) => /^(0x[0-9a-f]*|[0-9]+)$/i.test(l));
  if (ipLike || labels.every((l) => /^[0-9]+$/.test(l))) {
    // (no leading zeros: ssh's resolver may read "010" as octal)
    return labels.length === 4 && labels.every((l) => /^(0|[1-9][0-9]{0,2})$/.test(l) && Number(l) <= 255);
  }
  return labels.every((l) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(l));
}

/**
 * RunPod settings that differ from our launch shape: Secure Cloud, no template, no global
 * networking, SSH only as our launch has it, and a host CUDA version at our floor or above.
 * Missing or malformed values are reported too.
 *
 * SSH (Dec 2 model, superseding SEC Nov 25's "no sshd"): `startSsh` must be absent or false, even with
 * no route reported. The `direct`
 * route is accepted when it's a well-formed endpoint (RunPod's mapping of our 22/tcp, to the sshd
 * our agent runs); the `proxy` route, which RunPod reports for every pod, reaches that same sshd,
 * which accepts only the student's keys. Exposed ports are held exactly by drift.
 */
/** The pod's RAM against the floor, as an advisory (never drift; see RUNPOD_MIN_RAM_GB): absent or null means not placed yet. */
function advisories(pod: Record<string, unknown>): string[] {
  const g = isObject(pod["gpu"]) ? pod["gpu"] : {};
  const mem = g["memory"];
  if (mem === undefined || mem === null) return [];
  const n = typeof g["count"] === "number" && Number.isSafeInteger(g["count"]) && g["count"] > 0 ? g["count"] : 1;
  if (typeof mem !== "number" || !Number.isFinite(mem) || mem < 0) return ["memory:unreadable"];
  return mem < RUNPOD_MIN_RAM_GB * n ? ["memory:below"] : [];
}

function unexpectedSettings(pod: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (pod["cloud"] !== "SECURE") out.push(`cloud:${typeof pod["cloud"] === "string" ? pod["cloud"] : UNREADABLE}`);
  const ssh = pod["ssh"];
  if (!isObject(ssh)) out.push(`ssh:${UNREADABLE}`);
  else {
    // A closed object: exactly the two known endpoints. Any other key drifts, whatever its value.
    for (const k of ["proxy", "direct"]) if (!Object.hasOwn(ssh, k)) out.push(`ssh:${k}:${UNREADABLE}`);
    const proxyOk = pod["startSsh"] === undefined || pod["startSsh"] === false;
    // RunPod's own SSH setup on is drift whatever the routes say (it may report no route yet)
    if (!proxyOk) out.push("startSsh");
    for (const k of Object.keys(ssh)) {
      if (k !== "proxy" && k !== "direct") {
        out.push(`ssh:${k}`);
        continue;
      }
      if (ssh[k] === null || (k === "proxy" && proxyOk) || (k === "direct" && proxyOk && sshEndpointOf(ssh[k]) !== null)) continue;
      out.push(`ssh:${k}`);
    }
  }
  // The host's CUDA version, once RunPod reports one (absent or null: not placed yet)
  const cuda = pod["cudaVersion"];
  if (cuda !== undefined && cuda !== null) {
    const have = typeof cuda === "string" ? cudaOf(cuda) : null;
    const floor = cudaOf(RUNPOD_MIN_CUDA)!;
    if (have === null) out.push(`cudaVersion:${UNREADABLE}`);
    else if (have[0] < floor[0] || (have[0] === floor[0] && have[1] < floor[1])) out.push("cudaVersion:below");
  }
  if (pod["template"] !== null) out.push(`template:${typeof pod["template"] === "string" ? pod["template"] : UNREADABLE}`);
  const gn = pod["globalNetworking"];
  if (!isObject(gn) || gn["enabled"] !== false) out.push(`globalNetworking:${isObject(gn) && gn["enabled"] === true ? "enabled" : UNREADABLE}`);
  return out;
}

/**
 * A RunPod Pod object as our ProviderMachineStatus. Only a missing id throws: every other field
 * that is missing or malformed is kept as an unreadable value, so the drift check fails closed
 * on it (and a fresh pod with such a field is terminated, not left running).
 */
export function podStatus(pod: unknown, observedAt: string): ProviderMachineStatus {
  if (!isObject(pod) || typeof pod["id"] !== "string" || pod["id"] === "") {
    throw new ProviderError("runpod", "unknown", "RunPod returned a pod without an id");
  }
  const gpu = isObject(pod["gpu"]) ? pod["gpu"] : {};
  const env = pod["env"];
  const envNames =
    isObject(env) && Object.values(env).every((v) => typeof v === "string") ? Object.keys(env) : [UNREADABLE];
  const rawStatus = typeof pod["status"] === "string" ? pod["status"] : "";
  // The command is the entrypoint alone, and only when cmd is empty: RunPod omits an empty cmd from
  // its reply, so absent or [] is empty; null, malformed or non-empty makes the command unreadable,
  // so no part of the launcher can move between the two fields (SEC, Nov 25). `args`, RunPod's own
  // rendering of the command, is never read, here or in the command diagnostic.
  const entrypoint = stringArray(pod["entrypoint"]);
  const cmd = pod["cmd"];
  const cmdEmpty = cmd === undefined || (Array.isArray(cmd) && cmd.length === 0);
  const command = entrypoint !== null && cmdEmpty ? [...entrypoint] : [UNREADABLE];
  const cost = pod["cost"];
  return {
    provider: "runpod",
    providerMachineId: pod["id"],
    ...nameFields(pod["name"]),
    state: STATES[rawStatus] ?? "unknown",
    rawStatus,
    gpuType: typeof gpu["id"] === "string" ? gpuFromRunPod(gpu["id"]) : null,
    gpuCount: count(gpu["count"]),
    dataCenter: typeof pod["dataCenterId"] === "string" ? pod["dataCenterId"] : null,
    image: typeof pod["image"] === "string" ? pod["image"] : UNREADABLE,
    diskGb: count(pod["disk"]),
    volumeGb: volumeGb(pod["mounts"]),
    envNames,
    exposedPorts: stringArray(pod["ports"]) ?? [UNREADABLE],
    unexpectedSettings: unexpectedSettings(pod),
    command,
    providerCostPerHour: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? usdToMicros(cost) : null,
    observedAt,
    sshEndpoint: isObject(pod["ssh"]) ? sshEndpointOf(pod["ssh"]["direct"]) : null,
    advisories: advisories(pod),
  };
}

const BILLING_BUCKET_MS = { hour: 3_600_000, day: 86_400_000 } as const;
/** A window longer than this many buckets is refused: ask for it in parts. */
export const MAX_BILLING_BUCKETS = 1000;

function usdField(r: Record<string, unknown>, name: string): number {
  const v = r[name];
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new ProviderError("runpod", "unknown", `RunPod billing record has no valid ${name}`);
  }
  return usdToMicros(v);
}

/**
 * RunPod's pod billing response as our records. Fails unless the response is complete: the
 * echoed window must be exactly the one asked for, every record must be one bucket inside it,
 * and the records must add up to the reported totals (to within a micro per record, since each
 * amount is rounded separately).
 */
export function parsePodBilling(json: unknown, query: BillingQuery): ProviderBillingRecord[] {
  const bad = (why: string) => new ProviderError("runpod", "unknown", `RunPod billing response ${why}`);
  if (!isObject(json) || !Array.isArray(json["records"]) || !isObject(json["metadata"])) throw bad("is malformed");
  const meta = json["metadata"];
  const q = meta["query"];
  if (!isObject(q) || q["bucketSize"] !== query.bucket) throw bad("has another bucket size");
  if (!sameInstant(q["startTime"], query.start) || !sameInstant(q["endTime"], query.end)) {
    throw bad("covers another window");
  }
  if (q["podId"] !== undefined && q["podId"] !== null) throw bad("is filtered to one pod");
  const totals = meta["totals"];
  if (!isObject(totals)) throw bad("has no totals");
  if (meta["recordCount"] !== json["records"].length) throw bad("has a record count that doesn't match");
  const start = parseIsoUtc(query.start);
  const end = parseIsoUtc(query.end);
  if (start === null || end === null) throw new RangeError("billing query times must be valid ISO-8601 UTC");
  const size = BILLING_BUCKET_MS[query.bucket];
  const out: ProviderBillingRecord[] = [];
  let sum = 0;
  // RunPod emits one record per pod per bucket; a repeat would be counted twice.
  const seen = new Set<string>();
  const pods = new Set<string>();
  for (const r of json["records"]) {
    if (!isObject(r) || typeof r["podId"] !== "string" || r["podId"] === "") throw bad("has a record without a pod");
    const s = parseIsoUtc(r["startTime"]) ?? Number.NaN;
    const e = parseIsoUtc(r["endTime"]) ?? Number.NaN;
    if (!Number.isFinite(s) || !Number.isFinite(e) || e - s !== size || s < start || e > end || s % size !== 0) {
      throw bad("has a record outside its buckets");
    }
    const key = `${r["podId"]}\u0000${s}`;
    if (seen.has(key)) throw bad("has two records for one pod and bucket");
    seen.add(key);
    pods.add(r["podId"]);
    const total = usdField(r, "totalAmount");
    out.push({
      provider: "runpod",
      providerMachineId: r["podId"],
      bucketStart: new Date(s).toISOString(),
      bucketEnd: new Date(e).toISOString(),
      total,
      gpu: usdField(r, "gpuAmount"),
      cpu: usdField(r, "cpuAmount"),
      disk: usdField(r, "diskAmount"),
    });
    sum += total;
    if (!Number.isSafeInteger(sum)) throw bad("adds up to more than a safe integer of micros");
  }
  if (meta["uniquePodCount"] !== pods.size) throw bad("has a pod count that doesn't match");
  if (Math.abs(sum - usdField(totals, "totalAmount")) > out.length) throw bad("doesn't add up to its totals");
  return out;
}

function sameInstant(a: unknown, b: string): boolean {
  const x = parseIsoUtc(a);
  return x !== null && x === parseIsoUtc(b);
}

export class RunPodAdapter implements ProviderAdapter, BillingSource {
  readonly info: AdapterInfo = {
    provider: "runpod",
    selfIdentity: { env: "RUNPOD_POD_ID" },
    bootDelivery: { kind: "env", name: BOOT_TOKEN_ENV },
    exposedPorts: RUNPOD_CONTAINER_PORTS,
  };

  readonly #apiKey: string;
  readonly #fetch: Fetch;
  readonly #base: string;
  readonly #now: () => Date;
  readonly #timeoutMs: number;

  constructor(opts: RunPodOptions) {
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetch;
    this.#base = opts.baseUrl ?? RUNPOD_API;
    this.#now = opts.now ?? (() => new Date());
    this.#timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  }

  /**
   * One API call. Network failures and timeouts throw kind "outcome_unknown", and so does a
   * `shouldStop` that says to stop before the request is sent.
   */
  async #call(method: string, path: string, body?: unknown, shouldStop?: () => boolean): Promise<{ status: number; json: unknown }> {
    if (shouldStop?.() === true) {
      throw new ProviderError("runpod", "outcome_unknown", `RunPod ${method} ${path.split("?")[0]}: stopped at the caller's deadline`);
    }
    const deadline = Date.now() + this.#timeoutMs;
    const init: Parameters<Fetch>[1] = {
      method,
      headers: { Authorization: `Bearer ${this.#apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(this.#timeoutMs),
      // Never follow a redirect: the key header would go to wherever it points.
      redirect: "manual",
    };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await this.#fetch(this.#base + path, init);
    } catch (e) {
      // Never include the request (it carries the key), nor the exception's text: a fixed name.
      const name = failureName(e);
      throw new ProviderError("runpod", "outcome_unknown", `RunPod ${method} ${path.split("?")[0]}: no response (${name})`);
    }
    if (!isSuccess(res.status)) {
      // Classified before any full body read. Only a 400's body is read, and at most
      // ERROR_PREFIX_BYTES of it, to tell no capacity from another refusal.
      const detail = res.status === 400 ? await readPrefix(res, ERROR_PREFIX_BYTES) : "";
      throw runpodError(res.status, detail, res.headers.get("Retry-After"));
    }
    // A request that changes something (POST, DELETE) succeeded but its reply can't be read whole:
    // the change may have happened. Only a read can be called a plain failure.
    const kind: ProviderErrorKind = method === "GET" ? "unknown" : "outcome_unknown";
    // Within the request's own deadline and at most MAX_REPLY_BYTES (Codex audit G03-4): a stalled,
    // oversized or non-UTF-8 reply is refused without being kept.
    const read = await readBody(res, MAX_REPLY_BYTES, deadline);
    if (!read.ok) throw new ProviderError("runpod", kind, `RunPod ${method} ${path.split("?")[0]}: reply not read (${read.why})`, res.status);
    if (read.text === "") return { status: res.status, json: null };
    try {
      return { status: res.status, json: parseProviderJson(read.text) };
    } catch {
      throw new ProviderError("runpod", kind, `RunPod ${method} ${path.split("?")[0]}: response is not JSON`, res.status);
    }
  }

  #observedAt(): string {
    return this.#now().toISOString();
  }

  async listOffers(query: OfferQuery): Promise<Offer[]> {
    if (!Number.isSafeInteger(query.gpuCount) || query.gpuCount < 1 || query.gpuCount > MAX_GPU_COUNT) {
      throw new RangeError(`gpuCount must be a whole number from 1 to ${MAX_GPU_COUNT}`);
    }
    const qs = new URLSearchParams({ include: "AVAILABILITY", product: "POD", cloud: "SECURE", count: String(query.gpuCount) });
    const { json } = await this.#call("GET", `/v2/catalog/gpus?${qs}`);
    if (!isObject(json) || !Array.isArray(json["gpus"])) {
      throw new ProviderError("runpod", "unknown", "RunPod GPU catalog is malformed");
    }
    const gpus = json["gpus"];
    const observedAt = this.#observedAt();
    const offers: Offer[] = [];
    for (const g of gpus) {
      if (!isObject(g) || typeof g["id"] !== "string" || g["secure"] !== true) continue;
      const gpuType = gpuFromRunPod(g["id"]);
      const price = isObject(g["price"]) ? g["price"]["secure"] : undefined;
      if (gpuType === null || typeof price !== "number" || !(price > 0)) continue;
      // Exact micro-USD, never free and never past control's $1,000/h ceiling (Codex audit Y05 F2, F3, F4):
      // a price that rounds to nothing would be admitted as free, and one control refuses isn't an offer.
      let perGpu: number;
      try {
        perGpu = usdToMicros(price);
      } catch {
        continue;
      }
      const total = perGpu * query.gpuCount;
      if (perGpu <= 0 || !Number.isSafeInteger(total) || total > MAX_QUOTED_COST_PER_HOUR) continue;
      for (const dc of Array.isArray(g["dataCenters"]) ? g["dataCenters"] : []) {
        if (!isObject(dc) || typeof dc["id"] !== "string") continue;
        // A data center we can't place in a country is never offered: no locality can be checked.
        const country = runpodCountry(dc["id"]);
        if (country === null) continue;
        offers.push({
          provider: "runpod",
          gpuType,
          gpuCount: query.gpuCount,
          dataCenter: dc["id"],
          country,
          providerCostPerHour: total,
          stock: (typeof dc["availability"] === "string" ? STOCK[dc["availability"]] : undefined) ?? "unknown",
          observedAt,
        });
      }
    }
    return offers;
  }

  /** The create-pod request body for a spec. */
  createBody(spec: LaunchSpec): Record<string, unknown> {
    const gpuId = gpuToRunPod(spec.gpuType);
    if (gpuId === null) throw new ProviderError("runpod", "invalid_request", `RunPod has no GPU type ${spec.gpuType}`);
    if (spec.launcher.length === 0) throw new ProviderError("runpod", "invalid_request", "empty launcher");
    if (spec.bootToken === "") throw new ProviderError("runpod", "invalid_request", "empty boot token");
    if (!specNameMatches(spec)) throw new ProviderError("runpod", "invalid_request", "RunPod: the spec's name isn't its machine's");
    return {
      name: spec.name,
      cloud: "SECURE",
      gpu: { id: gpuId, count: spec.gpuCount, minCudaVersion: RUNPOD_MIN_CUDA, minRamPerGpu: RUNPOD_MIN_RAM_GB },
      dataCenterIds: [spec.dataCenter],
      image: spec.image,
      disk: spec.diskGb,
      mounts: {},
      env: { [BOOT_TOKEN_ENV]: spec.bootToken },
      entrypoint: [...spec.launcher],
      cmd: [],
      ports: [...RUNPOD_CONTAINER_PORTS],
      startSsh: false,
      startJupyter: false,
    };
  }

  async launch(spec: LaunchSpec, opts: LaunchOptions = {}): Promise<LaunchResult> {
    const body = this.createBody(spec);
    const stop = opts.shouldStop;
    if (stop?.() === true) throw new ProviderError("runpod", "unknown", "stopped at the caller's deadline before launching");
    let json: unknown;
    try {
      ({ json } = await this.#call("POST", "/v2/pods", body));
    } catch (e) {
      if (!(e instanceof ProviderError) || (e.kind !== "outcome_unknown" && e.kind !== "transient")) throw e;
      // The pod may exist even though the call failed: look for it by name before anyone retries.
      // The search stops at the caller's deadline; a search that didn't finish proves nothing.
      const found = await this.#findByName(spec.name, stop).catch(() => {
        throw new ProviderError("runpod", "outcome_unknown", `${e.message}; the pod list could not be read`);
      });
      if (found.length === 0) throw e;
      if (found.length > 1) {
        throw new ProviderError("runpod", "outcome_unknown", `${found.length} pods carry machine ${spec.machineId}`);
      }
      return this.#accept(spec, found[0]!);
    }
    let status: ProviderMachineStatus;
    try {
      status = podStatus(json, this.#observedAt());
    } catch {
      // Created, but we can't tell which pod: only a listing by name can find it.
      throw new ProviderError("runpod", "outcome_unknown", "RunPod created a pod but its response has no id");
    }
    return this.#accept(spec, status, isObject(json) ? json : null);
  }

  /**
   * Check a fresh pod against the spec. A pod that doesn't match is reported, not cleaned up
   * here: the caller revokes its boot token first, then terminates it and confirms it is gone
   * (placement's launchWithFallback does).
   */
  #accept(spec: LaunchSpec, status: ProviderMachineStatus, record: Record<string, unknown> | null = null): LaunchResult {
    // The scheduler may not have reported the data center yet; the watchdog checks it later.
    const drift = specDrift(expectedSpec(spec, this.info, status.providerMachineId), status).filter(
      (d) => !(d.field === "dataCenter" && status.dataCenter === null),
    );
    if (drift.length > 0) {
      const priceOnly = drift.every((d) => d.field === "providerCostPerHour") && status.providerCostPerHour !== null;
      throw new ProviderError(
        "runpod",
        priceOnly ? "price_above_cap" : "spec_mismatch",
        `launched pod does not match the spec in: ${drift.map((d) => d.field).join(", ")}`,
        null,
        null,
        status.providerMachineId,
        driftMarkers(drift, status),
        // How RunPod reported the command, when that drifted and the create reply is at hand.
        record !== null && drift.some((d) => d.field === "command") ? commandShape(record, spec.launcher) : null,
      );
    }
    return { providerMachineId: status.providerMachineId, status };
  }

  /**
   * Whether this API key can run our launches, for an organization's own key (BYO) at set time (a scheduled
   * re-check is a later row). It reads (lists one pod) and writes (deletes a pod id no pod can have, which a key allowed
   * to delete answers with 404), and never creates or changes anything. "rejected": RunPod refuses the
   * key (401 or 403) on either call; "error": anything else that isn't the two expected answers, so a
   * key is never called good or bad on an answer we don't understand. (Checked live on Dec 2: list 200,
   * the unknown id 404, a bad key 401 on both.)
   */
  async checkKey(): Promise<"ok" | "rejected" | "error"> {
    const refused = (e: unknown) => e instanceof ProviderError && (e.kind === "auth" || e.kind === "forbidden");
    try {
      const { json } = await this.#call("GET", "/v2/pods?limit=1");
      if (!isObject(json) || !Array.isArray(json["pods"])) return "error";
    } catch (e) {
      return refused(e) ? "rejected" : "error";
    }
    try {
      await this.#call("DELETE", `/v2/pods/${KEY_CHECK_POD_ID}`);
      return "error"; // (a pod with that id can't exist: deleting one is an answer we don't understand)
    } catch (e) {
      if (e instanceof ProviderError && e.kind === "not_found") return "ok";
      return refused(e) ? "rejected" : "error";
    }
  }

  async status(providerMachineId: string): Promise<ProviderMachineStatus> {
    try {
      const { json } = await this.#call("GET", `/v2/pods/${encodeURIComponent(providerMachineId)}`);
      const s = podStatus(json, this.#observedAt());
      if (s.providerMachineId !== providerMachineId) {
        throw new ProviderError("runpod", "unknown", "RunPod answered a pod query with another pod");
      }
      return s;
    } catch (e) {
      if (e instanceof ProviderError && e.kind === "not_found") return goneStatus(providerMachineId, this.#observedAt());
      throw e;
    }
  }

  async terminate(providerMachineId: string): Promise<void> {
    try {
      await this.#call("DELETE", `/v2/pods/${encodeURIComponent(providerMachineId)}`);
    } catch (e) {
      if (e instanceof ProviderError && e.kind === "not_found") return;
      throw e;
    }
  }

  /**
   * Pod billing for a window of whole buckets. Windows must be bucket-aligned (RunPod widens
   * unaligned ones) and at most MAX_BILLING_BUCKETS long.
   */
  async billing(query: BillingQuery): Promise<ProviderBillingRecord[]> {
    const size = Object.hasOwn(BILLING_BUCKET_MS, query.bucket) ? BILLING_BUCKET_MS[query.bucket] : Number.NaN;
    const start = parseIsoUtc(query.start) ?? Number.NaN;
    const end = parseIsoUtc(query.end) ?? Number.NaN;
    if (!Number.isFinite(size) || !Number.isFinite(start) || !Number.isFinite(end)) {
      throw new RangeError("billing query needs ISO start and end and a bucket of hour or day");
    }
    if (start % size !== 0 || end % size !== 0 || end <= start || (end - start) / size > MAX_BILLING_BUCKETS) {
      throw new RangeError(`billing window must be 1 to ${MAX_BILLING_BUCKETS} whole ${query.bucket} buckets`);
    }
    const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
    const norm = { start: iso(start), end: iso(end), bucket: query.bucket };
    const qs = new URLSearchParams({ startTime: norm.start, endTime: norm.end, bucketSize: norm.bucket });
    const { json } = await this.#call("GET", `/v2/billing/pods?${qs}`);
    return parsePodBilling(json, norm);
  }

  async listMachines(opts: LaunchOptions = {}): Promise<ProviderMachineStatus[]> {
    const out: ProviderMachineStatus[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const qs = new URLSearchParams({ limit: String(POD_PAGE_LIMIT) });
      if (cursor !== null) qs.set("cursor", cursor);
      const { json } = await this.#call("GET", `/v2/pods?${qs}`, undefined, opts.shouldStop);
      const observedAt = this.#observedAt();
      // A malformed page proves nothing: not that a machine is absent, nor that the list is complete.
      if (!isObject(json) || !Array.isArray(json["pods"]) || !isObject(json["pagination"])) {
        throw new ProviderError("runpod", "unknown", "RunPod pod list is malformed");
      }
      const pagination = json["pagination"];
      if (typeof pagination["hasNextPage"] !== "boolean") {
        throw new ProviderError("runpod", "unknown", "RunPod pod list has no hasNextPage");
      }
      // (more rows than asked for is not the reply we asked for; so at most MAX_PAGES pages of them are kept)
      if (json["pods"].length > POD_PAGE_LIMIT) {
        throw new ProviderError("runpod", "unknown", `RunPod pod list page has more than ${POD_PAGE_LIMIT} pods`);
      }
      for (const pod of json["pods"]) {
        const s = podStatus(pod, observedAt);
        if (s.machineId !== null) out.push(s);
      }
      if (!pagination["hasNextPage"]) return out;
      if (typeof pagination["nextCursor"] !== "string" || pagination["nextCursor"] === "") {
        throw new ProviderError("runpod", "unknown", "RunPod said there is another page but gave no cursor");
      }
      cursor = pagination["nextCursor"];
    }
    // A partial list would hide machines from the watchdog: fail instead.
    throw new ProviderError("runpod", "unknown", `RunPod pod list has more than ${MAX_PAGES} pages`);
  }

  /** Live pods carrying exactly this name (installation, machine and incarnation). */
  async #findByName(name: string, shouldStop?: () => boolean): Promise<ProviderMachineStatus[]> {
    const opts: LaunchOptions = {};
    if (shouldStop !== undefined) opts.shouldStop = shouldStop;
    return (await this.listMachines(opts)).filter((s) => sameMachineName(s.parsedName, name) && s.state !== "terminated");
  }
}

function goneStatus(providerMachineId: string, observedAt: string): ProviderMachineStatus {
  return {
    provider: "runpod",
    providerMachineId,
    machineId: null,
    parsedName: null,
    state: "terminated",
    rawStatus: "NOT_FOUND",
    gpuType: null,
    gpuCount: 0,
    dataCenter: null,
    image: "",
    diskGb: 0,
    volumeGb: 0,
    envNames: [],
    exposedPorts: [],
    unexpectedSettings: [],
    command: [],
    providerCostPerHour: null,
    observedAt,
  };
}
