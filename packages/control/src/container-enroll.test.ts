import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { AGENT_SSH_DIAGNOSTIC_MAX, DEFAULT_POLICY, ENROLL_RETRY_AFTER_SECONDS, HOST_LISTENER_PORT, WAY_IN_MAX_CANDIDATES, isId, newId, verifyToken, type Key } from "@sbgpu/api";
import { ProviderError, RUNPOD_CONTAINER_PORTS, type LaunchSpec, type ProviderMachineStatus } from "@sbgpu/providers";
import { machineName, nameFields } from "@sbgpu/providers";
/** A pod name as control builds it here (installation "test", incarnation 1); anything else is kept as given (a name that is not ours). */
const podName = (machineId: string) => (isId("machine", machineId) ? machineName("test", machineId, 1) : machineId);

import { stmt } from "./db.ts";
import { CONNECT_WINDOW_MS, launchContainer, recordContainerId, recordContainerIntent, runContainerWatchdog, type ContainerEnv, type ContainerProvider } from "./container.ts";
import { CREATE_DEADLINE_MS } from "./vm.ts";
import { ABORT_TRIES, ERADICATION_CHECKS, HEARTBEAT_SECONDS, parseAbortDiagnostic, parseSshDiagnostic, wayInCandidates } from "./enroll.ts";
import { HEARTBEAT_LOST_MS } from "./heartbeat.ts";
import { loadAgentSigner, type AgentSigner } from "./signer.ts";
import { ORIGIN, T0, addMember, world, type World, signIn, nextIncarnation } from "./testing/world.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const AGENT = sha("the agent");
const IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";
const LAUNCHER = ["/opt/sbgpu/launcher", "--boot"];
const BOOT_ENV = "SBGPU_BOOT_TOKEN";
const RATE = { providerCostPerHour: 590_000, marginBps: 3000 };

/** A RunPod for enroll's tests: pods by id, running on demand, with failures to inject. */
class FakeRunPod implements ContainerProvider {
  pods = new Map<string, ProviderMachineStatus>();
  n = 0;
  terminated: string[] = [];
  statusFails = false;
  /** A provider error the status read throws instead of answering. */
  statusError: ProviderError | null = null;
  statusCalls = 0;
  override: Partial<ProviderMachineStatus> = {};
  /** Runs inside status, before it answers (a race injected during the provider read). */
  during: (() => Promise<void>) | null = null;
  pod(machineId: string): string {
    const id = `pod${++this.n}`;
    this.pods.set(id, {
      provider: "runpod",
      providerMachineId: id,
      ...nameFields(podName(machineId)),
      state: "provisioning",
      rawStatus: "CREATED",
      gpuType: "A40",
      gpuCount: 1,
      dataCenter: "EU-SE-1",
      image: IMAGE,
      diskGb: 20,
      volumeGb: 0,
      exposedPorts: [],
      command: [...LAUNCHER],
      envNames: [BOOT_ENV],
      unexpectedSettings: [],
      providerCostPerHour: RATE.providerCostPerHour,
      observedAt: new Date(T0).toISOString(),
    } as ProviderMachineStatus);
    return id;
  }
  async launch(spec: LaunchSpec): Promise<{ providerMachineId: string }> {
    return { providerMachineId: this.pod(spec.machineId) };
  }
  async status(id: string): Promise<ProviderMachineStatus> {
    this.statusCalls++;
    if (this.during) {
      const d = this.during;
      this.during = null;
      await d();
    }
    if (this.statusFails) throw new ProviderError("runpod", "transient", "down");
    if (this.statusError) throw this.statusError;
    const p = this.pods.get(id);
    if (!p) return { provider: "runpod", providerMachineId: id, machineId: null, parsedName: null, state: "terminated" } as ProviderMachineStatus;
    return { ...p, ...this.override };
  }
  async terminate(id: string): Promise<void> {
    this.terminated.push(id);
    this.pods.delete(id);
  }
  async listMachines(): Promise<ProviderMachineStatus[]> {
    return [...this.pods.values()];
  }
  run(id: string) {
    const p = this.pods.get(id)!;
    this.pods.set(id, { ...p, state: "running", rawStatus: "RUNNING" });
  }
}

// ---- the signer (generated per run; never a real key)
async function keyPair() {
  const k = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as { privateKey: Key; publicKey: Key };
  const priv = (await crypto.subtle.exportKey("jwk", k.privateKey)) as Record<string, unknown>;
  const pub = (await crypto.subtle.exportKey("jwk", k.publicKey)) as Record<string, unknown>;
  return { priv: { kty: priv.kty, crv: priv.crv, d: priv.d, x: priv.x }, pub: { kty: pub.kty, crv: pub.crv, x: pub.x }, publicKey: k.publicKey };
}
const KP = await keyPair();
const SIGNER = (await loadAgentSigner(JSON.stringify(KP.priv), "k1", JSON.stringify({ k1: KP.pub })))!;

let w: World;
let rp: FakeRunPod;
let signer: AgentSigner | null;
let wired: boolean;
let memberId: string;
let rnd = 0;
let allocationId: string;
beforeEach(async () => {
  rp = new FakeRunPod();
  signer = SIGNER;
  wired = true;
  const container = { provider: rp, expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: BOOT_ENV } };
  w = await world({ agentSigner: async () => signer });
  // (wired per test: a test may unwire it)
  Object.defineProperty(w.deps, "container", { get: () => (wired ? container : null) });
  memberId = await addMember(w, "m@example.com", "member", { allocation: 0 });
  allocationId = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [memberId]))[0]!.id;
});

function env(): ContainerEnv {
  return {
    installation: "test",
    db: w.db,
    clock: () => w.clock.t,
    provider: rp,
    expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: BOOT_ENV },
    randomBytes: (n) => {
      rnd++;
      return Uint8Array.from({ length: n }, (_, i) => (rnd * 37 + i * 11) & 255);
    },
    elapsedMs: () => 0,
  };
}

/** A container launched (its id recorded, its token pending): the token, as the pod's env holds it. */
async function launched(o: { running?: boolean } = {}) {
  const machineId = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
      machineId, w.projectId, allocationId, memberId, T0,
    ),
  ]);
  const before = rp.n;
  assert.equal(
    await launchContainer(env(), {
      machineId,
      incarnation: 1,
      agentSha256: AGENT,
      credentialKind: "ours",
      rate: RATE,
      spec: { machineId, gpuType: "A40", gpuCount: 1, dataCenter: "EU-SE-1", image: IMAGE, diskGb: 20, launcher: LAUNCHER, maxProviderCostPerHour: 1_000_000 },
    }),
    "created",
  );
  const pid = `pod${before + 1}`;
  if (o.running !== false) rp.run(pid);
  const token = (await w.db.all<{ token_sha256: string }>(`SELECT token_sha256 FROM boot_tokens WHERE machine_id = ?`, [machineId]))[0]!;
  return { machineId, pid, tokenSha256: token.token_sha256 };
}

/** The pod's own token: found by its hash among the creates' tokens (the fake keeps none, so it's re-derived). */
const tokens = new Map<string, string>();
const realLaunch = FakeRunPod.prototype.launch;
FakeRunPod.prototype.launch = async function (this: FakeRunPod, spec: LaunchSpec) {
  tokens.set(sha(spec.bootToken), spec.bootToken);
  return realLaunch.call(this, spec);
};

const passing = () => ({ ok: true, checks: ERADICATION_CHECKS.map((name) => ({ name, ok: true })) });

function body(l: { pid: string; tokenSha256: string }, over: Record<string, unknown> = {}) {
  return {
    bootToken: tokens.get(l.tokenSha256)!,
    agentVersion: "0.1.0",
    agentSha256: AGENT,
    providerMachineId: l.pid,
    mode: "container",
    eradication: passing(),
    gpu: { name: "NVIDIA A40", count: 1, memoryMiB: 46068 },
    hostname: "a1b2c3d4e5f6",
    ...over,
  };
}

async function enroll(b: unknown) {
  const res = await w.app.fetch(new Request(`${ORIGIN}/v1/agent/enroll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }));
  const out = (await res.json()) as Record<string, unknown>;
  await Promise.all(w.pending.splice(0));
  return { status: res.status, out, retryAfter: res.headers.get("retry-after") };
}

async function state(machineId: string) {
  const one = async (sql: string) => ({ ...(await w.db.all<Record<string, unknown>>(sql, [machineId]))[0] });
  return {
    token: await one(`SELECT used_ms, issued_ms, expires_ms FROM boot_tokens WHERE machine_id = ?`),
    launch: await one(`SELECT outcome, terminate_reason, next_ms, heartbeat_due_ms, max_end_ms, first_running_ms FROM launches WHERE machine_id = ?`),
    machine: await one(`SELECT state FROM machines WHERE id = ?`),
  };
}

/** Nothing changed: the token unused, the launch where it was, the pod up. */
async function untouched(l: { machineId: string; pid: string }, outcome: string, why: string) {
  const s = await state(l.machineId);
  assert.deepEqual([s.token.used_ms, s.launch.outcome, s.machine.state, rp.terminated], [null, outcome, "starting", []], why);
}

// ================================================================ enrolled

test("enrolled: a pending token gets its window from enroll's own read; one batch; the agent token signed for the machine", async () => {
  const l = await launched();
  assert.equal((await state(l.machineId)).token.issued_ms, null, "pending before enroll");
  // (the machine's own member's fleet and SSH keys reach the answer: host.ts)
  const email = (await w.db.all<{ email: string }>(`SELECT b.email FROM machines m JOIN members b ON b.id = m.member_id WHERE m.id = ?`, [l.machineId]))[0]!.email;
  await signIn(w, email);
  const user = (await w.db.all<{ user_id: string }>(`SELECT b.user_id FROM machines m JOIN members b ON b.id = m.member_id WHERE m.id = ?`, [l.machineId]))[0]!.user_id;
  assert.ok(user, "the member signed in");
  const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me";
  await w.db.batch([
    stmt(`INSERT INTO user_fleets (user_id, fingerprint, service_origin, updated_ms) VALUES (?, 'SHA256:me', 'https://fleet.example.com', ?)`, user, T0),
    stmt(`INSERT INTO user_ssh_keys (user_id, keys_json, updated_ms) VALUES (?, ?, ?)`, user, JSON.stringify([key]), T0),
  ]);
  w.clock.t = T0 + 5000;
  const r = await enroll(body(l));
  assert.equal(r.status, 200, JSON.stringify(r.out));
  const s = await state(l.machineId);
  assert.deepEqual(
    [s.token.used_ms, s.token.issued_ms, s.token.expires_ms, s.launch.first_running_ms],
    [T0 + 5000, T0 + 5000, T0 + 5000 + CONNECT_WINDOW_MS, T0 + 5000],
  );
  // the hard lifetime: the project's maximum session from enroll (the default policy here)
  const life = DEFAULT_POLICY.maxSessionMinutes * 60_000;
  assert.ok(life > 0);
  assert.deepEqual(
    [s.launch.outcome, s.launch.next_ms, s.launch.heartbeat_due_ms, s.launch.max_end_ms, s.machine.state],
    ["enrolled", null, T0 + 5000 + HEARTBEAT_LOST_MS, T0 + 5000 + life, "running"],
  );
  assert.deepEqual([r.out.machineId, r.out.incarnation, r.out.heartbeatSeconds, r.out.maxSessionEndsAt], [l.machineId, 1, HEARTBEAT_SECONDS, new Date(T0 + 5000 + life).toISOString()]);
  assert.deepEqual([r.out.hostMachineId, r.out.fleet, r.out.sshPublicKeys], [null, { fingerprint: "SHA256:me", serviceOrigin: "https://fleet.example.com" }, [key]]);
  // (the pod's way in, from the launch record: RunPod's proxy URL for the host's listener)
  assert.deepEqual(r.out.candidates, [{ kind: "url", addr: `wss://${l.pid}-7780.proxy.runpod.net` }]);
  // (the host's fleet name, from the machine id: the card shows the same string)
  assert.equal(r.out.hostName, `gpu-${l.machineId.slice(4, 12)}`);
  const v = await verifyToken(r.out.agentToken as string, new Map([["k1", KP.publicKey]]), "agent", Math.floor((T0 + 6000) / 1000));
  assert.ok(v.ok && v.claims.mch === l.machineId && v.claims.inc === 1 && v.claims.kind === "agent", JSON.stringify(v));
  assert.deepEqual(rp.terminated, []);
});

test("enrolled: a window already open (the launch loop saw the pod first) is kept, not moved later; its last millisecond still enrolls", async () => {
  const l = await launched();
  // the launch loop's observation, at T0 + 1000
  w.clock.t = T0 + 1000;
  const { observeContainer } = await import("./container.ts");
  assert.equal(await observeContainer(env(), l.machineId, 1), "running");
  w.clock.t = T0 + 1000 + CONNECT_WINDOW_MS - 1;
  assert.equal((await enroll(body(l))).status, 200);
  assert.deepEqual([(await state(l.machineId)).token.issued_ms, (await state(l.machineId)).launch.first_running_ms], [T0 + 1000, T0 + 1000]);
});

// ================================================================ refused: nothing changes

test("refused (403) or not ready (503 notReady, Retry-After), nothing changed: the window over; the pod not running yet, the provider unavailable; no adapter wired, no signer", async () => {
  {
    const l = await launched();
    w.clock.t = T0 + 1000;
    const { observeContainer } = await import("./container.ts");
    await observeContainer(env(), l.machineId, 1);
    w.clock.t = T0 + 1000 + CONNECT_WINDOW_MS;
    assert.equal((await enroll(body(l))).status, 403);
    await untouched(l, "issued", "the window's end");
  }
  {
    const l = await launched({ running: false });
    const r = await enroll(body(l));
    assert.deepEqual([r.status, (r.out.error as { code: string }).code, r.retryAfter], [503, "notReady", String(ENROLL_RETRY_AFTER_SECONDS)]);
    await untouched(l, "creating", "not running yet");
    assert.equal((await state(l.machineId)).token.issued_ms, null, "still pending");
  }
  {
    const l = await launched();
    rp.statusFails = true;
    const r = await enroll(body(l));
    assert.deepEqual([r.status, (r.out.error as { code: string }).code, r.retryAfter], [503, "notReady", String(ENROLL_RETRY_AFTER_SECONDS)]);
    rp.statusFails = false;
    await untouched(l, "creating", "provider down");
  }
  {
    const l = await launched();
    wired = false;
    const calls = rp.statusCalls;
    assert.equal((await enroll(body(l))).status, 403);
    wired = true;
    assert.equal(rp.statusCalls, calls, "no provider call");
    await untouched(l, "creating", "no adapter");
  }
  {
    const l = await launched();
    signer = null;
    assert.equal((await enroll(body(l))).status, 403);
    signer = SIGNER;
    await untouched(l, "creating", "no signer");
    assert.ok(w.alerts.includes("vm-enroll: the agent signer isn't ready"));
  }
});

test("not ready, nothing changed: a window already open, but enroll's own read finds the provider unavailable or the pod not running; then it enrolls", async () => {
  const { observeContainer } = await import("./container.ts");
  for (const fault of ["unavailable", "not running"] as const) {
    w.clock.t = T0;
    const l = await launched();
    // the launch loop opened the window at T0 + 1000: the launch is issued, its token in its window
    w.clock.t = T0 + 1000;
    assert.equal(await observeContainer(env(), l.machineId, 1), "running");
    w.clock.t = T0 + 2000;
    if (fault === "unavailable") rp.statusFails = true;
    else rp.override = { state: "provisioning" };
    const r = await enroll(body(l));
    assert.deepEqual([r.status, (r.out.error as { code: string }).code, r.retryAfter], [503, "notReady", String(ENROLL_RETRY_AFTER_SECONDS)], fault);
    rp.statusFails = false;
    rp.override = {};
    // (no enroll from the earlier facts: the read at enroll must itself show the pod running)
    await untouched(l, "issued", fault);
    assert.equal(await observeContainer(env(), l.machineId, 1), "running");
    assert.equal((await enroll(body(l))).status, 200, `${fault}: then enrolls once the read shows it running`);
  }
});

test("refused, not notReady: a launch marked to end between enroll's checks and its provider read", async () => {
  const l = await launched({ running: false });
  const real = w.deps.db;
  let marked = false;
  w.deps.db = { ...real, async all<T>(sql: string, p?: (string | number | null)[]) {
    if (!marked && sql.startsWith("SELECT machine_id, incarnation, provider_machine_id, watchdog_version, outcome, created_ms FROM launches")) {
      marked = true;
      await real.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'member-stop', next_ms = ? WHERE machine_id = ?`, [T0, l.machineId]);
    }
    return real.all<T>(sql, p);
  } };
  try {
    const r = await enroll(body(l));
    assert.deepEqual([r.status, r.retryAfter], [403, null]);
  } finally {
    w.deps.db = real;
  }
  assert.ok(marked, "the read happened");
});

test("refused, nothing changed: an unknown token, another pod's id, another agent, a machine not starting", async () => {
  const l = await launched();
  const calls = rp.statusCalls;
  assert.equal((await enroll(body(l, { bootToken: "A".repeat(43) }))).status, 403);
  assert.equal((await enroll(body(l, { providerMachineId: "pod99" }))).status, 403);
  assert.equal((await enroll(body(l, { providerMachineId: `${l.pid}x` }))).status, 403);
  assert.equal((await enroll(body(l, { agentSha256: sha("another agent") }))).status, 403);
  assert.equal(rp.statusCalls, calls, "refused before any provider call");
  await untouched(l, "creating", "claims");
  await w.db.run(`UPDATE machines SET state = 'stopped' WHERE id = ?`, [l.machineId]);
  assert.equal((await enroll(body(l))).status, 403);
  assert.equal((await state(l.machineId)).token.used_ms, null);
});

test("refused, nothing changed: every request outside the container shape", async () => {
  const l = await launched();
  const bad: Array<[string, Record<string, unknown>]> = [
    ["no pod id", { providerMachineId: undefined }],
    ["a null pod id", { providerMachineId: null }],
    ["a long pod id", { providerMachineId: "p".repeat(65) }],
    ["a gate report", { gate: { pass: true, fail: [] } }],
    ["an extra field", { extra: 1 }],
    ["no report", { eradication: undefined }],
    ["a report with no checks", { eradication: { ok: true, checks: [] } }],
    ["two checks", { eradication: { ok: true, checks: [{ name: "env", ok: true }, { name: "processes", ok: true }] } }],
    ["three checks (no ssh)", { eradication: { ok: true, checks: [{ name: "env", ok: true }, { name: "processes", ok: true }, { name: "files", ok: true }] } }],
    ["a fourth check", { eradication: { ok: true, checks: [...passing().checks, { name: "more", ok: true }] } }],
    ["checks out of order", { eradication: { ok: true, checks: [{ name: "processes", ok: true }, { name: "env", ok: true }, { name: "files", ok: true }, { name: "ssh", ok: true }] } }],
    ["a renamed check", { eradication: { ok: true, checks: [{ name: "env", ok: true }, { name: "procs", ok: true }, { name: "files", ok: true }, { name: "ssh", ok: true }] } }],
    ["a check's ok not boolean", { eradication: { ok: true, checks: [{ name: "env", ok: 1 }, { name: "processes", ok: true }, { name: "files", ok: true }, { name: "ssh", ok: true }] } }],
    ["a check with more fields", { eradication: { ok: true, checks: [{ name: "env", ok: true, why: "x" }, { name: "processes", ok: true }, { name: "files", ok: true }, { name: "ssh", ok: true }] } }],
    ["the report's ok not boolean", { eradication: { ok: "yes", checks: passing().checks } }],
    ["a report with more fields", { eradication: { ...passing(), extra: 1 } }],
    ["a report as a list", { eradication: [] }],
    ["a bad hostname", { hostname: "a b" }],
    ["a bad agent version", { agentVersion: "" }],
    ["a bad gpu", { gpu: { name: "A40", count: 0, memoryMiB: 1 } }],
    ["the vm mode", { mode: "vm" }],
    ["a bad token", { bootToken: "short" }],
  ];
  const calls = rp.statusCalls;
  for (const [why, over] of bad) {
    const b: Record<string, unknown> = body(l, over);
    for (const k of Object.keys(over)) if (over[k] === undefined) delete b[k];
    assert.equal((await enroll(b)).status, 403, why);
  }
  assert.equal(rp.statusCalls, calls);
  await untouched(l, "creating", "shapes");
  // and the well-formed request still enrolls
  assert.equal((await enroll(body(l))).status, 200);
});

// ================================================================ definitive: the token used, the launch ended

test("definitive: an eradication report that doesn't pass uses the token, marks the launch to terminate, then ends the pod", async () => {
  const failing = [
    { ok: false, checks: [{ name: "env", ok: false }, { name: "processes", ok: true }, { name: "files", ok: true }, { name: "ssh", ok: true }] },
    { ok: true, checks: [{ name: "env", ok: true }, { name: "processes", ok: true }, { name: "files", ok: false }, { name: "ssh", ok: true }] },
    { ok: true, checks: [{ name: "env", ok: true }, { name: "processes", ok: true }, { name: "files", ok: true }, { name: "ssh", ok: false }] },
    { ok: false, checks: passing().checks },
  ];
  for (const eradication of failing) {
    const l = await launched();
    rp.terminated = [];
    w.alerts.length = 0;
    const calls = rp.statusCalls;
    assert.equal((await enroll(body(l, { eradication }))).status, 403);
    assert.equal(rp.statusCalls, calls + 1, "the termination's own confirmation only: no read before the failure");
    const s = await state(l.machineId);
    assert.equal(typeof s.token.used_ms, "number");
    assert.deepEqual([s.launch.outcome, s.launch.terminate_reason, s.machine.state], ["terminated", "eradication-failed", "failed"], JSON.stringify(eradication));
    assert.deepEqual([w.alerts, rp.terminated], [["container-enroll: eradication-failed"], [l.pid]]);
  }
});

test("definitive: a fresh read that disagrees ends the launch (token revoked first); the request is refused", async () => {
  for (const over of [{ image: "other/image:1" }, { envNames: [BOOT_ENV, "RUNPOD_API_KEY"] }, { exposedPorts: ["22/tcp"] }, { state: "failed" as const }]) {
    const l = await launched();
    rp.terminated = [];
    rp.override = over;
    assert.equal((await enroll(body(l))).status, 403, JSON.stringify(over));
    rp.override = {};
    const s = await state(l.machineId);
    assert.equal(typeof s.token.used_ms, "number");
    assert.ok(["terminate", "terminated"].includes(s.launch.outcome as string));
    assert.ok(["provider-facts", "pod-exited"].includes(s.launch.terminate_reason as string), JSON.stringify(over));
    assert.equal(s.machine.state, "failed", "ended before enroll: the start fails");
  }
});

test("definitive: a second use of the token, after its enroll, ends the enrolled launch; its machine leaves running in the mark's batch, before the claim", async () => {
  const l = await launched();
  assert.equal((await enroll(body(l))).status, 200);
  assert.equal((await state(l.machineId)).machine.state, "running");
  w.alerts.length = 0;
  // the machine's state as committed when the termination's claim batch starts
  const atClaim: unknown[] = [];
  const batch = w.db.batch.bind(w.db);
  w.db.batch = async (ss) => {
    if (ss.some((s) => /outcome = CASE WHEN outcome IN \('creating', 'issued'\) THEN 'terminate'/.test(s.sql))) atClaim.push((await state(l.machineId)).machine.state);
    return batch(ss);
  };
  try {
    assert.equal((await enroll(body(l))).status, 403);
  } finally {
    w.db.batch = batch;
  }
  assert.deepEqual(atClaim, ["stopping"]);
  const s = await state(l.machineId);
  assert.deepEqual([s.launch.outcome, s.launch.terminate_reason, s.machine.state], ["terminated", "second-enroll", "stopped"]);
  assert.deepEqual([w.alerts, rp.terminated], [["container-enroll: second-enroll"], [l.pid]]);
});

test("definitive: two holders racing: the token used meanwhile, during the read or just before the commit, is a second use", async () => {
  {
    const l = await launched();
    // during this request's provider read, another holder uses the token
    rp.during = async () => {
      await w.db.run(`UPDATE boot_tokens SET used_ms = ? WHERE machine_id = ?`, [T0, l.machineId]);
    };
    assert.equal((await enroll(body(l))).status, 403);
    const s = await state(l.machineId);
    assert.deepEqual([s.launch.outcome, s.launch.terminate_reason], ["terminated", "second-enroll"]);
  }
  {
    const l = await launched();
    // just before this request's commit (its batch then changes no token row, and fails whole)
    const batch = w.db.batch.bind(w.db);
    w.db.batch = async (ss) => {
      if (ss.some((s) => /SET outcome = 'enrolled'/.test(s.sql))) await w.db.run(`UPDATE boot_tokens SET used_ms = ? WHERE machine_id = ?`, [T0, l.machineId]);
      return batch(ss);
    };
    try {
      assert.equal((await enroll(body(l))).status, 403);
    } finally {
      w.db.batch = batch;
    }
    const s = await state(l.machineId);
    assert.deepEqual([s.launch.outcome, s.launch.terminate_reason, s.machine.state], ["terminated", "second-enroll", "failed"]);
  }
});

test("definitive: signing fails after the commit: marked sign-failed and ended", async () => {
  const l = await launched();
  signer = { kid: "k1", privateKey: KP.publicKey };
  assert.equal((await enroll(body(l))).status, 403);
  const s = await state(l.machineId);
  assert.deepEqual([s.launch.outcome, s.launch.terminate_reason], ["terminated", "sign-failed"]);
  assert.deepEqual([w.alerts.at(-1), rp.terminated], ["container-enroll: sign-failed", [l.pid]]);
});

test("a failure that can't be recorded changes nothing and says so", async () => {
  const l = await launched();
  const batch = w.db.batch.bind(w.db);
  w.db.batch = async (ss) => {
    if (ss.some((s) => /SET outcome = 'terminate'/.test(s.sql))) throw new Error("write lost");
    return batch(ss);
  };
  try {
    assert.equal((await enroll(body(l, { eradication: { ok: false, checks: passing().checks } }))).status, 403);
  } finally {
    w.db.batch = batch;
  }
  await untouched(l, "creating", "not recorded");
  assert.deepEqual(w.alerts, ["container-enroll: eradication-failed (not recorded)"]);
});

test("VM enroll is unchanged: a VM-mode body never reaches the container path", async () => {
  const l = await launched();
  const calls = rp.statusCalls;
  const r = await enroll({ ...body(l), mode: "vm", providerMachineId: undefined, gate: { pass: true, fail: [] } });
  assert.equal(r.status, 403);
  assert.equal(rp.statusCalls, calls);
  await untouched(l, "creating", "vm body");
});

test("first running checks where and what: a pod in another data center, of another GPU type or count, ends the launch; one whose data center isn't reported yet is pending", async () => {
  const { observeContainer } = await import("./container.ts");
  for (const [what, override] of [
    ["data center (another country)", { dataCenter: "US-TX-3" }],
    ["GPU type", { gpuType: "L4" }],
    ["GPU count", { gpuCount: 2 }],
  ] as const) {
    w.clock.t = T0;
    const l = await launched();
    rp.override = override;
    w.clock.t = T0 + 1000;
    assert.equal(await observeContainer(env(), l.machineId, 1), "ended", what);
    rp.override = {};
    assert.equal((await state(l.machineId)).launch.outcome !== "issued", true, `${what}: never enrolls`);
    assert.equal((await enroll(body(l))).status, 403, `${what}: enroll refused`);
  }
  w.clock.t = T0;
  const l = await launched();
  rp.override = { dataCenter: null };
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(env(), l.machineId, 1), "pending", "no data center yet");
  const early = await enroll(body(l));
  assert.deepEqual([early.status, (early.out.error as { code: string }).code, early.retryAfter], [503, "notReady", String(ENROLL_RETRY_AFTER_SECONDS)], "not before its place is known: notReady, retry later");
  rp.override = {};
  assert.equal(await observeContainer(env(), l.machineId, 1), "running", "once reported, as admitted");
});

test("a pod whose data center is never reported stays pending, and the create deadline ends it (create-deadline)", async () => {
  const { observeContainer } = await import("./container.ts");
  w.clock.t = T0;
  const l = await launched();
  rp.override = { dataCenter: null };
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(env(), l.machineId, 1), "pending");
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  assert.equal(await runContainerWatchdog(env()), 1);
  rp.override = {};
  const s = await state(l.machineId);
  assert.deepEqual([s.launch.outcome, s.launch.terminate_reason], ["terminated", "create-deadline"]);
  assert.ok(rp.terminated.includes(l.pid), "the pod is ended");
});

test("Codex HOLD (#167): a known mismatch ends the launch even while the data center isn't reported; a machine at another incarnation isn't this launch's", async () => {
  const { observeContainer } = await import("./container.ts");
  for (const [what, override] of [
    ["GPU type", { dataCenter: null, gpuType: "L4" }],
    ["GPU count", { dataCenter: null, gpuCount: 2 }],
    ["an exposed port", { dataCenter: null, exposedPorts: [22] }],
  ] as const) {
    w.clock.t = T0;
    const l = await launched();
    rp.override = override as Partial<ProviderMachineStatus>;
    w.clock.t = T0 + 1000;
    assert.equal(await observeContainer(env(), l.machineId, 1), "ended", what);
    rp.override = {};
    const s = await state(l.machineId);
    assert.deepEqual([s.launch.outcome === "creating", s.token.used_ms === null], [false, false], `${what}: ended, token revoked`);
  }
  // the machine row moved to another incarnation: the launch at incarnation 1 reads nothing to record
  w.clock.t = T0;
  const l = await launched();
  await nextIncarnation(w.db, l.machineId);
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(env(), l.machineId, 1), "gone");
  assert.equal((await state(l.machineId)).launch.first_running_ms, null, "no first running recorded");
});

test("refused, not notReady: the window over, or the launch ended, by the time a pending or unavailable read answers", async () => {
  const { observeContainer } = await import("./container.ts");
  w.clock.t = T0;
  const l = await launched();
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(env(), l.machineId, 1), "running", "the window opens");
  w.clock.t = T0 + 1000 + CONNECT_WINDOW_MS;
  rp.override = { state: "provisioning" };
  const late = await enroll(body(l));
  rp.override = {};
  assert.deepEqual([late.status, late.retryAfter], [403, null], "at the window's end");
  w.clock.t = T0;
  const m = await launched();
  rp.statusFails = true;
  rp.during = async () => {
    await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'create-deadline', next_ms = ? WHERE machine_id = ?`, T0, m.machineId)]);
  };
  const ended = await enroll(body(m));
  rp.statusFails = false;
  assert.deepEqual([ended.status, ended.retryAfter], [403, null], "the launch ended during the read");
});

test("notReady only for a read that failed for now: transient, rate-limited, or no answer (outcome_unknown) retries; any other provider error (an answer naming another pod) is refused, and nothing changes", async () => {
  for (const [kind, status] of [["transient", 503], ["rate_limited", 503], ["outcome_unknown", 503], ["unknown", 403], ["auth", 403]] as const) {
    w.clock.t = T0;
    const l = await launched();
    rp.statusError = new ProviderError("runpod", kind, kind === "unknown" ? "RunPod answered a pod query with another pod" : kind);
    const r = await enroll(body(l));
    rp.statusError = null;
    assert.deepEqual([r.status, r.retryAfter], [status, status === 503 ? String(ENROLL_RETRY_AFTER_SECONDS) : null], kind);
    await untouched(l, "creating", kind);
  }
});

test("notReady stops at the create deadline (before the watchdog claims the launch), and never before the token's window begins", async () => {
  w.clock.t = T0;
  const l = await launched({ running: false });
  w.clock.t = T0 + CREATE_DEADLINE_MS - 1;
  assert.equal((await enroll(body(l))).status, 503, "just before the create deadline");
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  const late = await enroll(body(l));
  assert.deepEqual([late.status, late.retryAfter], [403, null], "at the create deadline");
  const { observeContainer } = await import("./container.ts");
  w.clock.t = T0;
  const m = await launched();
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(env(), m.machineId, 1), "running", "the window opens at T0 + 1000");
  w.clock.t = T0 + 999;
  rp.override = { state: "provisioning" };
  const early = await enroll(body(m));
  rp.override = {};
  assert.deepEqual([early.status, early.retryAfter], [403, null], "before the window's start");
});

test("the answer's settings (the member's fleet and keys) are read before the commit: a failed read leaves the token unused, and a retry enrolls", async () => {
  const l = await launched();
  const real = w.deps.db;
  w.deps.db = { ...real, async all<T>(sql: string, p?: (string | number | null)[]) {
    if (sql.includes("FROM user_fleets") || sql.includes("JOIN members b ON b.id = m.member_id")) throw new Error("injected");
    return real.all<T>(sql, p);
  } };
  try {
    assert.equal((await enroll(body(l))).status, 500);
  } finally {
    w.deps.db = real;
  }
  await untouched(l, "issued", "a failed settings read");
  assert.equal((await enroll(body(l))).status, 200, "then it enrolls");
});

test("first running holds the pod to its expected ports exactly, in any order; none expected means none", async () => {
  const { observeContainer } = await import("./container.ts");
  const ports = ["7780/http", "22/tcp"];
  const withPorts = (): ContainerEnv => ({ ...env(), expect: { ...env().expect, ports } });
  for (const [what, exposed, want] of [
    ["the two, reordered", ["22/tcp", "7780/http"], "running"],
    ["one missing", ["7780/http"], "ended"],
    ["one extra", ["7780/http", "22/tcp", "8888/http"], "ended"],
    ["none", [], "ended"],
  ] as const) {
    w.clock.t = T0;
    const l = await launched();
    rp.override = { exposedPorts: [...exposed] };
    w.clock.t = T0 + 1000;
    assert.equal(await observeContainer(withPorts(), l.machineId, 1), want, what);
    rp.override = {};
  }
  // (an expectation with no ports, as before: a pod exposing any port ends)
  w.clock.t = T0;
  const l = await launched();
  rp.override = { exposedPorts: ["22/tcp"] };
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(env(), l.machineId, 1), "ended");
  rp.override = {};
});

test("Codex at 222fa75: an older reading committing after a newer one keeps the newer endpoint; a failed endpoint write still records first running and says the advisory", async () => {
  const { observeContainer, recordFirstRunning } = await import("./container.ts");
  const ssh = async (m: string) => (await w.db.all<{ ssh_host: string | null; ssh_port: number | null }>(`SELECT ssh_host, ssh_port FROM launches WHERE machine_id = ?`, [m]))[0]!;
  w.clock.t = T0;
  const l = await launched();
  const pod = (await w.db.all<{ p: string }>(`SELECT provider_machine_id AS p FROM launches WHERE machine_id = ?`, [l.machineId]))[0]!.p;
  // (the newer reading (+2 s, port 40023) commits first, then the older one (+1 s, port 40022))
  await recordFirstRunning(w.db, l.machineId, 1, pod, T0 + 2000, { host: "203.0.113.7", port: 40023 });
  await recordFirstRunning(w.db, l.machineId, 1, pod, T0 + 1000, { host: "203.0.113.7", port: 40022 });
  assert.deepEqual({ ...(await ssh(l.machineId)) }, { ssh_host: "203.0.113.7", ssh_port: 40023 });
  // (two readings in one millisecond: the later commit wins (Codex final round))
  await recordFirstRunning(w.db, l.machineId, 1, pod, T0 + 2000, { host: "203.0.113.7", port: 40024 });
  assert.deepEqual({ ...(await ssh(l.machineId)) }, { ssh_host: "203.0.113.7", ssh_port: 40024 });
  // a failed endpoint write: first running is still recorded, the enrollment window opened, the advisory said
  w.clock.t = T0;
  const n = await launched();
  rp.override = { sshEndpoint: { host: "203.0.113.8", port: 40030 }, advisories: ["memory:below"] };
  const lines: string[] = [];
  const db = w.db;
  const e = { ...env(), alert: (x: string) => lines.push(x), db: { all: (q: string, p?: unknown[]) => db.all(q, p as never), run: (q: string, p?: unknown[]) => (q.includes("SET ssh_host") ? Promise.reject(new Error("write lost")) : db.run(q, p as never)), batch: (ss: never) => db.batch(ss) } };
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(e as never, n.machineId, 1), "running");
  rp.override = {};
  const r = (await w.db.all<{ first_running_ms: number | null; outcome: string }>(`SELECT first_running_ms, outcome FROM launches WHERE machine_id = ?`, [n.machineId]))[0]!;
  assert.deepEqual([r.first_running_ms, r.outcome], [T0 + 1000, "issued"]);
  assert.equal(lines.length, 1, lines.join(" | "));
  assert.deepEqual({ ...(await ssh(n.machineId)) }, { ssh_host: null, ssh_port: null });
});

test("first running records where the pod's sshd is published; a later read without one keeps it, a changed one replaces it", async () => {
  const { observeContainer } = await import("./container.ts");
  const ssh = async (m: string) => (await w.db.all<{ ssh_host: string | null; ssh_port: number | null }>(`SELECT ssh_host, ssh_port FROM launches WHERE machine_id = ?`, [m]))[0]!;
  w.clock.t = T0;
  const l = await launched();
  rp.override = { sshEndpoint: { host: "203.0.113.7", port: 40022 } };
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(env(), l.machineId, 1), "running");
  assert.deepEqual({ ...(await ssh(l.machineId)) }, { ssh_host: "203.0.113.7", ssh_port: 40022 });
  rp.override = { sshEndpoint: null };
  w.clock.t = T0 + 2000;
  await observeContainer(env(), l.machineId, 1);
  assert.deepEqual({ ...(await ssh(l.machineId)) }, { ssh_host: "203.0.113.7", ssh_port: 40022 }, "kept");
  rp.override = { sshEndpoint: { host: "pod-7.example.net", port: 41000 } };
  await observeContainer(env(), l.machineId, 1);
  assert.deepEqual({ ...(await ssh(l.machineId)) }, { ssh_host: "pod-7.example.net", ssh_port: 41000 }, "replaced");
  rp.override = {};
  // (the columns refuse what an ssh line can't carry, whatever writes them)
  for (const [host, port] of [["a b", 22], ["", 22], ["-oProxyCommand=x", 22], ["-p2222", 22], ["h", 0], ["h", 65536], ["h", 22.5]] as const) {
    await assert.rejects(w.db.run(`UPDATE launches SET ssh_host = ?, ssh_port = ? WHERE machine_id = ?`, [host, port, l.machineId]), JSON.stringify([host, port]));
  }
  // a pod that never reports one records nothing
  w.clock.t = T0;
  const n = await launched();
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(env(), n.machineId, 1), "running");
  assert.deepEqual({ ...(await ssh(n.machineId)) }, { ssh_host: null, ssh_port: null });
  // (sec2 N1) only this launch's own pod, and only while it's creating or issued: a report for another pod id, or
  // one after the launch moved on, changes nothing
  const { recordFirstRunning } = await import("./container.ts");
  const pod = (await w.db.all<{ p: string }>(`SELECT provider_machine_id AS p FROM launches WHERE machine_id = ?`, [l.machineId]))[0]!.p;
  await recordFirstRunning(w.db, l.machineId, 1, "pod-other", T0 + 3000, { host: "198.51.100.9", port: 50000 });
  assert.deepEqual({ ...(await ssh(l.machineId)) }, { ssh_host: "pod-7.example.net", ssh_port: 41000 }, "another pod's report");
  for (const outcome of ["enrolled", "terminate"] as const) {
    await w.db.run(
      `UPDATE launches SET outcome = ?, terminate_reason = ?, max_end_ms = COALESCE(max_end_ms, ?), heartbeat_due_ms = COALESCE(heartbeat_due_ms, ?), next_ms = ? WHERE machine_id = ?`,
      [outcome, outcome === "terminate" ? "member-stop" : null, T0 + 3_600_000, T0 + 200_000, outcome === "enrolled" ? null : T0 + 5000, l.machineId],
    );
    await recordFirstRunning(w.db, l.machineId, 1, pod, T0 + 4000, { host: "198.51.100.9", port: 50000 });
    assert.deepEqual({ ...(await ssh(l.machineId)) }, { ssh_host: "pod-7.example.net", ssh_port: 41000 }, outcome);
  }
});

// ================================================================ abort (POST /v1/agent/abort)

async function abort(b: unknown) {
  const res = await w.app.fetch(new Request(`${ORIGIN}/v1/agent/abort`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }));
  const out = (await res.json()) as Record<string, unknown>;
  await Promise.all(w.pending.splice(0));
  return { status: res.status, out };
}
const accrualsOpen = async (machineId: string) => (await w.db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM machine_accruals WHERE machine_id = ? AND end_ms IS NULL`, [machineId]))[0]!.n;
/** How many times the abort read its token's row while `f` ran, and what `f` gave. */
async function tokenReads<T>(f: () => Promise<T>): Promise<{ n: number; result: T }> {
  const all = w.db.all.bind(w.db);
  let n = 0;
  w.db.all = (async (sql: string, params?: unknown[]) => {
    if (/FROM boot_tokens b\s+JOIN launches v/.test(sql)) n++;
    return all(sql as never, params as never);
  }) as typeof w.db.all;
  try {
    const result = await f();
    return { n, result };
  } finally {
    w.db.all = all;
  }
}
const aborts = () => w.alerts.filter((l) => l.startsWith("container-abort:"));

test("abort: the launch's own unused token ends it at once: one claim burns the token, stops the machine, ends the pod by id and closes the accrual; the answer is {}", async () => {
  const l = await launched();
  assert.equal(await accrualsOpen(l.machineId), 1, "accruing since its id was recorded");
  w.clock.t = T0 + 20_000;
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "extra-process" });
  assert.deepEqual([r.status, r.out], [200, {}]);
  const s = await state(l.machineId);
  assert.deepEqual([s.token.used_ms, s.launch.outcome, s.launch.terminate_reason], [T0 + 20_000, "terminated", "abort"]);
  assert.notEqual(s.machine.state, "starting");
  assert.deepEqual(rp.terminated, [l.pid]);
  assert.equal(await accrualsOpen(l.machineId), 0, "the accrual closed");
  assert.deepEqual(aborts(), [`container-abort: launch ${l.machineId}/1 (pod ${l.pid}) was aborted by its agent: extra-process`]);
});

test("abort: a reason outside the closed list is recorded as other, never as its text", async () => {
  const l = await launched();
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "found /etc/secret\nRUNPOD_API_KEY" });
  assert.equal(r.status, 200);
  assert.deepEqual(aborts(), [`container-abort: launch ${l.machineId}/1 (pod ${l.pid}) was aborted by its agent: other`]);
  for (const reason of [7, null, ["env-not-clean"]]) {
    const m = await launched();
    assert.equal((await abort({ bootToken: tokens.get(m.tokenSha256)!, reason })).status, 200, JSON.stringify(reason));
  }
  assert.ok(aborts().slice(1).every((x) => x.endsWith(": other")));
});

test("abort: refused with nothing changed: a wrong or malformed token, extra or missing fields (another launch's id in the body picks nothing)", async () => {
  const l = await launched();
  const other = await launched();
  const token = tokens.get(l.tokenSha256)!;
  const bad: unknown[] = [
    { bootToken: "A".repeat(43), reason: "other" },
    { bootToken: token.slice(1), reason: "other" },
    { bootToken: token },
    { reason: "other" },
    { bootToken: token, reason: "other", machineId: other.machineId },
    { bootToken: token, reason: "other", providerMachineId: other.pid },
    [token, "other"],
    null,
  ];
  for (const b of bad) {
    const r = await abort(b);
    // (a body that isn't an object is the app's 400 before the handler; every other refusal is the handler's 403)
    const want = Array.isArray(b) || b === null ? [400, "badRequest"] : [403, "forbidden"];
    assert.deepEqual([r.status, r.out.error && (r.out.error as { code: string }).code], want, JSON.stringify(b));
  }
  await untouched(l, "creating", "the token's own launch");
  await untouched(other, "creating", "the launch named in the body");
  assert.deepEqual(aborts(), []);
});

test("abort: a used token is refused, and changes nothing: after an enroll, after an abort (a double abort), after the watchdog's claim", async () => {
  // (enrolled: the token used by the enroll; the launch stays enrolled)
  const e = await launched();
  w.clock.t = T0 + 5000;
  assert.equal((await enroll(body(e))).status, 200);
  assert.equal((await abort({ bootToken: tokens.get(e.tokenSha256)!, reason: "other" })).status, 403);
  assert.deepEqual([(await state(e.machineId)).launch.outcome, rp.terminated], ["enrolled", []]);
  // (a double abort: the second finds the token used)
  const d = await launched();
  const t = tokens.get(d.tokenSha256)!;
  assert.equal((await abort({ bootToken: t, reason: "key-file" })).status, 200);
  const after = await state(d.machineId);
  const version = (await w.db.all<{ v: number }>(`SELECT watchdog_version AS v FROM launches WHERE machine_id = ?`, [d.machineId]))[0]!.v;
  w.clock.t += 1000;
  assert.equal((await abort({ bootToken: t, reason: "ssh-access" })).status, 403);
  assert.deepEqual(await state(d.machineId), after);
  assert.equal((await w.db.all<{ v: number }>(`SELECT watchdog_version AS v FROM launches WHERE machine_id = ?`, [d.machineId]))[0]!.v, version);
  assert.equal(aborts().length, 1, "alerted once");
  // (the watchdog's create-deadline claim first: the token burned by it)
  const c = await launched({ running: false });
  w.clock.t += CREATE_DEADLINE_MS;
  await runContainerWatchdog({ ...env(), clock: () => w.clock.t });
  assert.equal((await abort({ bootToken: tokens.get(c.tokenSha256)!, reason: "other" })).status, 403);
  assert.equal(aborts().length, 1);
});

test("abort: an expired token (past its connect window) is refused; with no container path wired, refused with the token untouched", async () => {
  const l = await launched();
  // (its window opened at T0 (first running), and the agent asks after it closed)
  await w.db.batch([stmt(`UPDATE boot_tokens SET issued_ms = ?, expires_ms = ? WHERE machine_id = ?`, T0, T0 + CONNECT_WINDOW_MS, l.machineId)]);
  w.clock.t = T0 + CONNECT_WINDOW_MS;
  const reads = await tokenReads(() => abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "other" }));
  assert.deepEqual([reads.result.status, reads.n], [403, 1], "refused at the first read, never retried");
  assert.equal((await state(l.machineId)).token.used_ms, null);
  const m = await launched();
  wired = false;
  assert.equal((await abort({ bootToken: tokens.get(m.tokenSha256)!, reason: "other" })).status, 403);
  wired = true;
  await untouched(m, "creating", "unwired");
});

test("abort: a body over its cap is refused before any lookup", async () => {
  const l = await launched();
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "x".repeat(1100) });
  assert.deepEqual([r.status, (r.out.error as { code: string }).code], [400, "badRequest"]);
  await untouched(l, "creating", "too large");
});

test("abort: a token marked used, or a launch already marked to terminate, is refused even where the other half still looks live", async () => {
  // (states no path writes today (a claim burns the token in its own batch): each check stands on its own)
  const u = await launched();
  await w.db.batch([stmt(`UPDATE boot_tokens SET used_ms = ? WHERE machine_id = ?`, T0, u.machineId)]);
  const reads = await tokenReads(() => abort({ bootToken: tokens.get(u.tokenSha256)!, reason: "other" }));
  assert.deepEqual([reads.result.status, reads.n], [403, 1], "refused at the first read, never retried");
  assert.deepEqual([(await state(u.machineId)).launch.outcome, rp.terminated], ["creating", []]);
  const t = await launched();
  await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'member-stop', watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, t.machineId)]);
  assert.equal((await abort({ bootToken: tokens.get(t.tokenSha256)!, reason: "other" })).status, 403);
  assert.deepEqual([(await state(t.machineId)).token.used_ms, rp.terminated], [null, []]);
  assert.deepEqual(aborts(), []);
});

test("abort: a claim lost to an enroll between the read and the batch is refused, with no alert", async () => {
  const l = await launched();
  const batch = w.db.batch.bind(w.db);
  let raced = false;
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (!raced && stmts.some((x) => x.sql.includes("THEN 'terminate' ELSE outcome END"))) {
      raced = true;
      // (the enroll got there first: its token used, the launch enrolled at a new version)
      await batch([
        stmt(`UPDATE boot_tokens SET used_ms = ?, issued_ms = ?, expires_ms = ? WHERE machine_id = ?`, w.clock.t, w.clock.t, w.clock.t + CONNECT_WINDOW_MS, l.machineId),
        stmt(`UPDATE launches SET outcome = 'enrolled', next_ms = NULL, heartbeat_due_ms = ?, max_end_ms = ?, first_running_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, w.clock.t + 1, w.clock.t + 2, w.clock.t, l.machineId),
        stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, l.machineId),
      ]);
    }
    return batch(stmts);
  }) as typeof w.db.batch;
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "other" });
  w.db.batch = batch;
  assert.ok(raced);
  assert.equal(r.status, 403);
  assert.deepEqual([(await state(l.machineId)).launch.outcome, rp.terminated], ["enrolled", []]);
  assert.deepEqual(aborts(), []);
});

test("abort: a claim lost only to the pod id's own record (the version moved, the launch still creating) is read again and taken (Codex on #772, 1)", async () => {
  const l = await launched();
  const batch = w.db.batch.bind(w.db);
  let raced = false;
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (!raced && stmts.some((x) => x.sql.includes("THEN 'terminate' ELSE outcome END"))) {
      raced = true;
      await batch([stmt(`UPDATE launches SET watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, l.machineId)]);
    }
    return batch(stmts);
  }) as typeof w.db.batch;
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "extra-process" });
  w.db.batch = batch;
  assert.ok(raced);
  assert.equal(r.status, 200);
  assert.deepEqual([(await state(l.machineId)).launch.outcome, rp.terminated], ["terminated", [l.pid]]);
  assert.equal(aborts().length, 1);
});

/** A launch whose intent is written but whose create hasn't answered: no pod id recorded yet. Its token, as the pod's env would hold it. */
async function intentOnly() {
  const machineId = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
      machineId, w.projectId, allocationId, memberId, T0,
    ),
  ]);
  const token = `tok${machineId.slice(4)}`.padEnd(43, "x");
  await recordContainerIntent(w.db, { machineId, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(token) });
  return { machineId, token };
}

test("abort: no pod id recorded yet is read again, and refused with nothing changed if none appears; never ended by name alone (Codex on #772, 2)", async () => {
  const l = await intentOnly();
  const reads = await tokenReads(() => abort({ bootToken: l.token, reason: "extra-process" }));
  const r = reads.result;
  assert.equal(r.status, 403);
  assert.equal(reads.n, 3, "exactly ABORT_TRIES reads (Codex backlog on #795)");
  const s = await state(l.machineId);
  assert.deepEqual([s.token.used_ms, s.launch.outcome, s.machine.state, rp.terminated], [null, "creating", "starting", []]);
  assert.deepEqual(aborts(), []);
});

test("abort: a pod id recorded while the abort waits is taken: the launch ended by that id", async () => {
  const l = await intentOnly();
  const pid = rp.pod(l.machineId);
  setTimeout(() => void recordContainerId(w.db, l.machineId, 1, pid), 100);
  const r = await abort({ bootToken: l.token, reason: "other" });
  assert.equal(r.status, 200);
  assert.deepEqual([(await state(l.machineId)).launch.outcome, rp.terminated], ["terminated", [pid]]);
  assert.ok(ABORT_TRIES >= 2);
});

test("abort: eligibility, each condition on its own: an issued launch is taken; a machine not starting, or at another incarnation, is refused", async () => {
  // (issued: first seen running, its window open)
  const i = await launched();
  await w.db.batch([
    stmt(`UPDATE boot_tokens SET issued_ms = ?, expires_ms = ? WHERE machine_id = ?`, T0, T0 + CONNECT_WINDOW_MS, i.machineId),
    stmt(`UPDATE launches SET outcome = 'issued', first_running_ms = ? WHERE machine_id = ?`, T0, i.machineId),
  ]);
  w.clock.t = T0 + 1000;
  assert.equal((await abort({ bootToken: tokens.get(i.tokenSha256)!, reason: "other" })).status, 200);
  // (a machine not starting)
  const n = await launched();
  await w.db.batch([stmt(`UPDATE machines SET state = 'stopping' WHERE id = ?`, n.machineId)]);
  assert.equal((await abort({ bootToken: tokens.get(n.tokenSha256)!, reason: "other" })).status, 403);
  assert.deepEqual([(await state(n.machineId)).token.used_ms, (await state(n.machineId)).launch.outcome], [null, "creating"]);
  // (the machine at another incarnation)
  const g = await launched();
  // (stopped, then restarted as incarnation 2: the token is incarnation 1's)
  await w.db.batch([stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, g.machineId)]);
  await w.db.batch([stmt(`UPDATE machines SET state = 'starting', incarnation = 2 WHERE id = ?`, g.machineId)]);
  assert.equal((await abort({ bootToken: tokens.get(g.tokenSha256)!, reason: "other" })).status, 403);
  assert.deepEqual([(await state(g.machineId)).token.used_ms, (await state(g.machineId)).launch.outcome], [null, "creating"]);
  assert.equal(aborts().length, 1);
});

test("abort: a token that expires between the read and the claim is refused: the claim checks it at its own time (the coordinator's review of #772)", async () => {
  const l = await launched();
  await w.db.batch([
    stmt(`UPDATE boot_tokens SET issued_ms = ?, expires_ms = ? WHERE machine_id = ?`, T0, T0 + CONNECT_WINDOW_MS, l.machineId),
    stmt(`UPDATE launches SET outcome = 'issued', first_running_ms = ? WHERE machine_id = ?`, T0, l.machineId),
  ]);
  // (the handler's eligibility check reads the clock just before its expiry; every later reading, the claim's
  // included, is at it)
  const all = w.db.all.bind(w.db);
  const now = w.deps.now;
  let read = false;
  let after = 0;
  w.db.all = (async (sql: string, params?: unknown[]) => {
    const out = await all(sql as never, params as never);
    if (/FROM boot_tokens b\s+JOIN launches v/.test(sql)) read = true;
    return out;
  }) as typeof w.db.all;
  w.deps.now = () => (!read || after++ === 0 ? T0 + CONNECT_WINDOW_MS - 1 : T0 + CONNECT_WINDOW_MS);
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "other" });
  w.db.all = all;
  w.deps.now = now;
  assert.ok(after >= 2, "the claim read the clock after the check");
  assert.equal(r.status, 403);
  assert.deepEqual([(await state(l.machineId)).token.used_ms, (await state(l.machineId)).launch.outcome, rp.terminated], [null, "issued", []]);
});


test("abort: a failure after the claim committed (its account unreadable) still answers {} and alerts once; the claim is durable (Codex backlog on #772)", async () => {
  const l = await launched();
  const all = w.db.all.bind(w.db);
  let failed = false;
  w.db.all = (async (sql: string, params?: unknown[]) => {
    if (!failed && /SELECT provider, account_kind/.test(sql)) {
      failed = true;
      throw new Error("D1 unavailable");
    }
    return all(sql as never, params as never);
  }) as typeof w.db.all;
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "other" });
  w.db.all = all;
  assert.ok(failed);
  assert.deepEqual([r.status, r.out], [200, {}]);
  const s = await state(l.machineId);
  assert.notEqual(s.token.used_ms, null);
  assert.equal(s.launch.outcome, "terminate", "claimed; the watchdog ends the pod");
  assert.equal(aborts().length, 1);
});

test("abort: a claim that committed though its answer was lost is taken: {} and one alert (Codex on #795, 2)", async () => {
  const l = await launched();
  const batch = w.db.batch.bind(w.db);
  let lost = false;
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    const out = await batch(stmts);
    if (!lost && stmts.some((x) => x.sql.includes("THEN 'terminate' ELSE outcome END"))) {
      lost = true;
      throw new Error("the commit's acknowledgement was lost");
    }
    return out;
  }) as typeof w.db.batch;
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "other" });
  w.db.batch = batch;
  assert.ok(lost);
  assert.deepEqual([r.status, r.out], [200, {}]);
  assert.notEqual((await state(l.machineId)).token.used_ms, null);
  assert.equal(aborts().length, 1);
});

const CLAIM_SQL = "THEN 'terminate' ELSE outcome END";
const TOKEN_READ = /FROM boot_tokens b\s+JOIN launches v/;

test("abort: two overlapping aborts: only the one whose claim committed answers {} and alerts; the other is refused (Codex final round on #809, 1)", async () => {
  const l = await launched();
  const batch = w.db.batch.bind(w.db);
  let release = () => {};
  const gate = new Promise<void>((res) => (release = res));
  let paused = false;
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (!paused && stmts.some((x) => x.sql.includes(CLAIM_SQL))) {
      paused = true;
      await gate; // (the first abort's claim waits here, after its read)
    }
    return batch(stmts);
  }) as typeof w.db.batch;
  const first = abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "key-file" });
  while (!paused) await new Promise((res) => setTimeout(res, 5));
  const second = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "extra-process" });
  release();
  const r1 = await first;
  w.db.batch = batch;
  assert.deepEqual([second.status, r1.status], [200, 403]);
  assert.deepEqual(aborts(), [`container-abort: launch ${l.machineId}/1 (pod ${l.pid}) was aborted by its agent: extra-process`]);
});

test("abort: a committed claim whose answer was lost is taken even when it was made on the last read (the pod id on the 3rd read, or the first two reads failing) (Codex final round on #809, 2)", async () => {
  for (const variant of ["late id", "failed reads"] as const) {
    const l = await intentOnly();
    const pid = rp.pod(l.machineId);
    const all = w.db.all.bind(w.db);
    const batch = w.db.batch.bind(w.db);
    let reads = 0;
    let lost = false;
    w.db.all = (async (sql: string, params?: unknown[]) => {
      if (TOKEN_READ.test(sql)) {
        reads++;
        if (variant === "failed reads" && reads <= 2) throw new Error("D1 unavailable");
        if (variant === "late id" && reads === 3) await recordContainerId(w.db, l.machineId, 1, pid);
      }
      return all(sql as never, params as never);
    }) as typeof w.db.all;
    if (variant === "failed reads") await recordContainerId(w.db, l.machineId, 1, pid);
    w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
      const out = await batch(stmts);
      if (!lost && stmts.some((x) => x.sql.includes(CLAIM_SQL))) {
        lost = true;
        throw new Error("the commit's acknowledgement was lost");
      }
      return out;
    }) as typeof w.db.batch;
    const before = aborts().length;
    const r = await abort({ bootToken: l.token, reason: "other" });
    w.db.all = all;
    w.db.batch = batch;
    assert.ok(lost, variant);
    assert.equal(r.status, 200, variant);
    assert.equal(aborts().length, before + 1, variant);
  }
});

test("abort: a committed claim is taken though every read after it fails (its account and its confirmation) (Codex final round on #809, 3)", async () => {
  const l = await launched();
  const all = w.db.all.bind(w.db);
  let committed = false;
  const batch = w.db.batch.bind(w.db);
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    const out = await batch(stmts);
    if (stmts.some((x) => x.sql.includes(CLAIM_SQL))) committed = true;
    return out;
  }) as typeof w.db.batch;
  w.db.all = (async (sql: string, params?: unknown[]) => {
    if (committed) throw new Error("D1 unavailable");
    return all(sql as never, params as never);
  }) as typeof w.db.all;
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "other" });
  w.db.all = all;
  w.db.batch = batch;
  assert.deepEqual([r.status, r.out], [200, {}]);
  assert.equal(aborts().length, 1);
});

test("abort: a claim whose answer was lost but which never committed is not taken on another abort's later claim (Codex final round on #809, 1)", async () => {
  const l = await launched();
  const batch = w.db.batch.bind(w.db);
  let release = () => {};
  const gate = new Promise<void>((res) => (release = res));
  let paused = false;
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (!paused && stmts.some((x) => x.sql.includes(CLAIM_SQL))) {
      paused = true;
      await gate;
      throw new Error("connection reset"); // (its answer lost; it never ran)
    }
    return batch(stmts);
  }) as typeof w.db.batch;
  const first = abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "key-file" });
  while (!paused) await new Promise((res) => setTimeout(res, 5));
  w.clock.t += 1000;
  const second = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "extra-process" });
  release();
  const r1 = await first;
  w.db.batch = batch;
  assert.deepEqual([second.status, r1.status], [200, 403]);
  assert.deepEqual(aborts(), [`container-abort: launch ${l.machineId}/1 (pod ${l.pid}) was aborted by its agent: extra-process`]);
});

test("abort: three aborts in the same millisecond, the first reset before it ran: only the committed claim answers {} and alerts; ownership by the claim's own id, never its time (narrow check on #809, 1)", async () => {
  const l = await launched();
  const batch = w.db.batch.bind(w.db);
  let release = () => {};
  const gate = new Promise<void>((res) => (release = res));
  let claims = 0;
  let firstPaused = false;
  let secondPaused = false;
  let releaseSecond = () => {};
  const gate2 = new Promise<void>((res) => (releaseSecond = res));
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (stmts.some((x) => x.sql.includes(CLAIM_SQL))) {
      const n = ++claims;
      if (n === 1) {
        firstPaused = true;
        await gate;
        throw new Error("connection reset"); // (never ran: its answer is lost)
      }
      if (n === 2) {
        secondPaused = true;
        await gate2; // (held until the third has committed: then refused)
      }
    }
    return batch(stmts);
  }) as typeof w.db.batch;
  const t = tokens.get(l.tokenSha256)!;
  const a = abort({ bootToken: t, reason: "key-file" });
  while (!firstPaused) await new Promise((res) => setTimeout(res, 5));
  const b = abort({ bootToken: t, reason: "env-not-clean" });
  while (!secondPaused) await new Promise((res) => setTimeout(res, 5));
  const c = await abort({ bootToken: t, reason: "extra-process" }); // (same millisecond: the clock hasn't moved)
  releaseSecond();
  const rb = await b;
  release();
  const ra = await a;
  w.db.batch = batch;
  assert.deepEqual([ra.status, rb.status, c.status], [403, 403, 200]);
  assert.deepEqual(aborts(), [`container-abort: launch ${l.machineId}/1 (pod ${l.pid}) was aborted by its agent: extra-process`]);
});

test("abort: the read cap is absolute: ABORT_TRIES, extended once by ABORT_TRIES; claims lost again and again never extend it further (narrow check on #809, 2)", async () => {
  const l = await launched();
  const batch = w.db.batch.bind(w.db);
  let claims = 0;
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (stmts.some((x) => x.sql.includes(CLAIM_SQL)) && ++claims <= 7) throw new Error("connection reset"); // (never ran)
    return batch(stmts);
  }) as typeof w.db.batch;
  const reads = await tokenReads(() => abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "other" }));
  w.db.batch = batch;
  assert.equal(reads.result.status, 403);
  // (a claim on each read; the first lost answer extends the limit from that read by ABORT_TRIES, once: 1 + 3 reads)
  assert.equal(reads.n, 1 + ABORT_TRIES);
  assert.ok(reads.n <= 2 * ABORT_TRIES && claims === reads.n, `claims ${claims}, reads ${reads.n}`);
  assert.deepEqual([(await state(l.machineId)).token.used_ms, aborts()], [null, []]);
});

test("abort: 0056's claim id is 32 lowercase hex or NULL; anything else is refused by the schema", async () => {
  const l = await launched();
  const set = (v: string | null) => w.db.batch([stmt(`UPDATE launches SET abort_claim = ? WHERE machine_id = ?`, v, l.machineId)]);
  await set("0123456789abcdef0123456789abcdef");
  await set(null);
  for (const bad of ["0123456789ABCDEF0123456789abcdef", "0123456789abcdef0123456789abcde", "0123456789abcdef0123456789abcdeg", "zz".repeat(16)]) {
    await assert.rejects(set(bad), /CHECK/, bad);
  }
});

test("abort: a claim refused (another moved the launch's version each time) never extends the read cap: exactly ABORT_TRIES reads", async () => {
  const l = await launched();
  const batch = w.db.batch.bind(w.db);
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (stmts.some((x) => x.sql.includes(CLAIM_SQL))) await batch([stmt(`UPDATE launches SET watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, l.machineId)]);
    return batch(stmts);
  }) as typeof w.db.batch;
  const reads = await tokenReads(() => abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "other" }));
  w.db.batch = batch;
  assert.deepEqual([reads.result.status, reads.n], [403, ABORT_TRIES]);
  assert.deepEqual([(await state(l.machineId)).token.used_ms, aborts()], [null, []]);
});

test("abort: a token read that fails is read again within the tries (Codex backlog on #809)", async () => {
  const l = await launched();
  const all = w.db.all.bind(w.db);
  let failed = 0;
  w.db.all = (async (sql: string, params?: unknown[]) => {
    if (TOKEN_READ.test(sql) && failed++ === 0) throw new Error("D1 unavailable");
    return all(sql as never, params as never);
  }) as typeof w.db.all;
  const r = await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "other" });
  w.db.all = all;
  assert.equal(r.status, 200);
  assert.equal(aborts().length, 1);
});

test("abort: the body cap is exactly 1024 bytes: a valid 1024-byte abort is taken, 1025 bytes is refused before any lookup (Codex backlog on #795)", async () => {
  const sized = (token: string, n: number) => {
    const base = JSON.stringify({ bootToken: token, reason: "" });
    return JSON.stringify({ bootToken: token, reason: "x".repeat(n - base.length) });
  };
  const l = await launched();
  const ok = sized(tokens.get(l.tokenSha256)!, 1024);
  assert.equal(new TextEncoder().encode(ok).length, 1024);
  const send = (body: string) => w.app.fetch(new Request(`${ORIGIN}/v1/agent/abort`, { method: "POST", headers: { "content-type": "application/json" }, body }));
  const m = await launched();
  const over = sized(tokens.get(m.tokenSha256)!, 1025);
  const reads = await tokenReads(async () => (await send(over)).status);
  assert.deepEqual([reads.result, reads.n], [400, 0]);
  const res = await send(ok);
  await Promise.all(w.pending.splice(0));
  assert.equal(res.status, 200);
});

test("abort: a diagnostic in its closed form is alerted; anything off it is dropped whole, and the abort still taken", async () => {
  const good = { pid1: false, pid1_exe: "/sbin/docker-init", others: 2, exes: ["/usr/bin/sleep", "unknown"] };
  const l = await launched();
  assert.equal((await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "extra-process", diagnostic: good })).status, 200);
  assert.deepEqual(aborts(), [`container-abort: launch ${l.machineId}/1 (pod ${l.pid}) was aborted by its agent: extra-process (pid1 false, pid1_exe /sbin/docker-init, others 2, exes /usr/bin/sleep,unknown)`]);
  const bad: unknown[] = [
    null, [], "x", { ...good, extra: 1 }, { pid1: false, pid1_exe: "/sbin/docker-init", others: 2 }, { ...good, pid1: "false" },
    { ...good, pid1_exe: "/tmp/evil\nRUNPOD_API_KEY" }, { ...good, others: 65 }, { ...good, others: -1 }, { ...good, others: 1.5 },
    { ...good, exes: ["/usr/bin/sleep", "/usr/bin/sleep"] }, { ...good, exes: Array(9).fill(0).map((_, i) => ["/bin/bash", "/usr/bin/env", "/usr/bin/curl", "/usr/bin/tar", "/usr/bin/xz", "/usr/bin/sha256sum", "/usr/bin/flock", "/usr/bin/sudo", "/usr/sbin/cron"][i]) },
    { ...good, exes: ["/home/x"] }, { ...good, exes: "unknown" },
  ];
  for (const d of bad) assert.equal(parseAbortDiagnostic(d), null, JSON.stringify(d));
  const m = await launched();
  assert.equal((await abort({ bootToken: tokens.get(m.tokenSha256)!, reason: "extra-process", diagnostic: { ...good, pid1_exe: "/tmp/x" } })).status, 200);
  assert.equal(aborts()[1], `container-abort: launch ${m.machineId}/1 (pod ${m.pid}) was aborted by its agent: extra-process`);
  assert.deepEqual(parseAbortDiagnostic({ pid1: true, pid1_exe: "/usr/bin/python3.12", others: 0, exes: [] }), { pid1: true, pid1_exe: "/usr/bin/python3.12", others: 0, exes: [] });
  // (the maxima are inclusive: 64 others, 8 distinct exes (Codex backlog on #795))
  const eight = ["/bin/bash", "/usr/bin/env", "/usr/bin/curl", "/usr/bin/tar", "/usr/bin/xz", "/usr/bin/sha256sum", "/usr/bin/flock", "/usr/bin/sudo"];
  assert.deepEqual(parseAbortDiagnostic({ ...good, others: 64, exes: eight }), { ...good, others: 64, exes: eight });
});

test("abort: an unexplained PID 1 is named by its binary contents' sha256 and a plain basename only, and alerted; anything off that is dropped whole (SEC P1-P3, A5)", async () => {
  const sha = "a".repeat(64);
  const named = { pid1: false, pid1_exe: "unknown", others: 1, exes: ["unknown"], pid1_exe_sha256: sha, pid1_exe_base: "rp-init" };
  assert.deepEqual(parseAbortDiagnostic(named), named);
  assert.deepEqual(parseAbortDiagnostic({ ...named, pid1_exe_base: "unknown" }), { ...named, pid1_exe_base: "unknown" });
  // (the allowance's own path with other bytes: another host's docker-init, named so it can be reviewed)
  const drift = { pid1: false, pid1_exe: "/usr/sbin/docker-init", others: 1, exes: ["/usr/sbin/docker-init"], pid1_exe_sha256: sha, pid1_exe_base: "docker-init" };
  assert.deepEqual(parseAbortDiagnostic(drift), drift);
  assert.deepEqual(parseAbortDiagnostic({ pid1: false, pid1_exe: "/usr/sbin/docker-init", others: 1, exes: ["/usr/sbin/docker-init"] }),
    { pid1: false, pid1_exe: "/usr/sbin/docker-init", others: 1, exes: ["/usr/sbin/docker-init"] });
  const bad: unknown[] = [
    { ...drift, pid1_exe: "/sbin/docker-init" }, { ...drift, pid1_exe: "/usr/bin/docker-init" }, { ...named, pid1_exe: "/usr/bin/tini" }, // (P1)
    { ...named, pid1_exe_sha256: undefined }, (({ pid1_exe_base, ...r }) => r)(named), (({ pid1_exe_sha256, ...r }) => r)(named),
    { ...named, pid1_exe_sha256: "A".repeat(64) }, { ...named, pid1_exe_sha256: "a".repeat(63) }, { ...named, pid1_exe_sha256: 1 },
    { ...named, pid1_exe_sha256: "unknown" }, // (option a: the agent omits; never "unknown")
    { ...named, pid1_exe_base: "Init" }, { ...named, pid1_exe_base: "a".repeat(33) }, { ...named, pid1_exe_base: "/opt/rp-init" },
    { ...named, pid1_exe_base: "a b" }, { ...named, pid1_exe_base: "." }, { ...named, pid1_exe_base: ".." }, { ...named, pid1_exe_base: "" },
    { ...named, pid1_exe_base: "x\nRUNPOD_API_KEY" }, { ...named, extra: 1 },
    { ...named, pid1: true }, // (the agent is PID 1: nothing to name; Codex on #828)
  ];
  for (const d of bad) assert.equal(parseAbortDiagnostic(d), null, JSON.stringify(d));
  const l = await launched();
  assert.equal((await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "extra-process", diagnostic: drift })).status, 200);
  assert.deepEqual(aborts(), [`container-abort: launch ${l.machineId}/1 (pod ${l.pid}) was aborted by its agent: extra-process (pid1 false, pid1_exe /usr/sbin/docker-init [base docker-init, sha256 ${sha}], others 1, exes /usr/sbin/docker-init)`]);
});

test("abort: the ssh check's diagnostic is taken only in its closed form and only with ssh-access, and alerted (SEC, Dec 9)", async () => {
  const s = { sshd: false, port22: false, keys_root: 1, keys_other: 0, mount_root: 0, mount_other: 0, unreadable: false };
  const good = { ssh: s };
  assert.deepEqual(parseSshDiagnostic(good), good);
  assert.deepEqual(parseSshDiagnostic({ ssh: { ...s, keys_other: AGENT_SSH_DIAGNOSTIC_MAX, sshd: true } }), { ssh: { ...s, keys_other: AGENT_SSH_DIAGNOSTIC_MAX, sshd: true } });
  const bad: unknown[] = [
    null, [], s, { ssh: s, extra: 1 }, { ssh: null }, { ssh: { ...s, extra: 1 } }, (({ unreadable, ...r }) => ({ ssh: r }))(s),
    { ssh: { ...s, sshd: 1 } }, { ssh: { ...s, port22: "false" } }, { ssh: { ...s, unreadable: null } },
    { ssh: { ...s, keys_root: -1 } }, { ssh: { ...s, keys_other: AGENT_SSH_DIAGNOSTIC_MAX + 1 } }, { ssh: { ...s, mount_root: 1.5 } },
    { ssh: { ...s, mount_other: "0" } }, { ssh: { ...s, keys_root: "/root" } },
  ];
  for (const d of bad) assert.equal(parseSshDiagnostic(d), null, JSON.stringify(d));
  // (each form only with its own reason: the ssh form with another reason, or the processes form with ssh-access, is dropped)
  const l = await launched();
  assert.equal((await abort({ bootToken: tokens.get(l.tokenSha256)!, reason: "ssh-access", diagnostic: good })).status, 200);
  assert.deepEqual(aborts(), [`container-abort: launch ${l.machineId}/1 (pod ${l.pid}) was aborted by its agent: ssh-access (ssh: sshd false, port22 false, keys root 1 other 0, mount root 0 other 0, unreadable false)`]);
  const l2 = await launched();
  assert.equal((await abort({ bootToken: tokens.get(l2.tokenSha256)!, reason: "extra-process", diagnostic: good })).status, 200);
  assert.equal(aborts().at(-1), `container-abort: launch ${l2.machineId}/1 (pod ${l2.pid}) was aborted by its agent: extra-process`);
  const l3 = await launched();
  assert.equal((await abort({ bootToken: tokens.get(l3.tokenSha256)!, reason: "ssh-access", diagnostic: { pid1: true, pid1_exe: "unknown", others: 0, exes: [] } })).status, 200);
  assert.equal(aborts().at(-1), `container-abort: launch ${l3.machineId}/1 (pod ${l3.pid}) was aborted by its agent: ssh-access`);
});

test("enroll: way-in candidates come from the launch record only, RunPod's proxy URL for a plain pod id, nothing else", () => {
  assert.deepEqual(wayInCandidates("runpod", "sz3g008q5nehiw"), [{ kind: "url", addr: "wss://sz3g008q5nehiw-7780.proxy.runpod.net" }]);
  // (a pod id control can't vouch for as a DNS label part gives none, never a URL built from it)
  for (const id of [null, "", "Sz3g", "a.b", "a-b", "a/b", "a@b", "a b", "x".repeat(33), "pod1?x=1", "pod1#f"]) assert.deepEqual(wayInCandidates("runpod", id), [], String(id));
  assert.deepEqual(wayInCandidates("vast", "123"), []);
  assert.deepEqual(wayInCandidates("shadeform", "abc"), []);
  // (the port is the host's listener, which RunPod's create body exposes as http)
  assert.ok(RUNPOD_CONTAINER_PORTS.includes(`${HOST_LISTENER_PORT}/http`));
  assert.ok(wayInCandidates("runpod", "p").length <= WAY_IN_MAX_CANDIDATES);
});

