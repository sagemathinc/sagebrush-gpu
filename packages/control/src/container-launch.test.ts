import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isId, newId } from "@sbgpu/api";
import { ProviderError, type LaunchSpec, type ProviderMachineStatus } from "@sbgpu/providers";
import { machineName, nameFields } from "@sbgpu/providers";
/** A pod name as control builds it here (installation "test", incarnation 1); anything else is kept as given (a name that is not ours). */
const podName = (machineId: string) => (isId("machine", machineId) ? machineName("test", machineId, 1) : machineId);

import { runContainerSweep } from "./sweep.ts";
import { accrueAll } from "./ledger.ts";
import { stmt } from "./db.ts";
import {
  CONNECT_WINDOW_MS,
  CONTAINER_WATCHDOG_SELECT,
  HeldPodsUnknown,
  abandonContainer,
  containerRow,
  launchContainer,
  observeContainer,
  resolveProvider,
  recordContainerId,
  recordContainerIntent,
  recordFirstRunning,
  runContainerWatchdog,
  terminateContainerAttempt,
  type ContainerEnv,
  type ContainerLaunch,
  type ContainerProvider,
} from "./container.ts";
import { CREATE_DEADLINE_MS, WATCHDOG_BATCH, WATCHDOG_BUDGET_MS, runVmWatchdog } from "./vm.ts";
import { T0, addMember, signIn, world, type World } from "./testing/world.ts";
import { admitStart } from "./start.ts";
import { stopOne, stopRowOf } from "./machines.ts";
import { credentialFingerprint, credentialKeys, sealCredential } from "./credential-seal.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const AGENT = sha("the agent");
const IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";
const LAUNCHER = ["/opt/sbgpu/launcher", "--boot"];
const BOOT_ENV = "SBGPU_BOOT_TOKEN";
const RATE = { providerCostPerHour: 590_000, marginBps: 3000 };

/** A RunPod for control's tests: pods by id, with the failures a create can have. */
class FakeRunPod implements ContainerProvider {
  pods = new Map<string, ProviderMachineStatus>();
  n = 0;
  /** The state a created pod is in when the create answers. */
  createState: ProviderMachineStatus["state"] = "provisioning";
  /** What the next create does. */
  mode: "ok" | "lost" | "definitive" | "rejected" | "renamed" | "duplicate" | "several" | "throws" = "ok";
  /** The kind a "definitive" create refuses with. */
  refusal: ProviderError["kind"] = "no_capacity";
  specs: LaunchSpec[] = [];
  terminated: string[] = [];
  /** Called at each terminate, before it takes effect (to see what the database held then). */
  onTerminate: ((id: string) => void) | null = null;
  failTerminates = 0;
  /** What the next terminates do instead: throw, never answer, or answer without ending the pod. */
  terminateFaults: Array<"throw" | "hang" | "early"> = [];
  listFails = false;
  statusFails = false;
  /** A hook run at the start of each create (e.g. a stop committed while the create is pending). */
  duringLaunch: (() => Promise<unknown>) | null = null;
  /** A hook run during a status read (to move the clock while the read is in flight). */
  duringStatus: (() => void) | null = null;
  override: Partial<ProviderMachineStatus> = {};

  pod(machineId: string, state: ProviderMachineStatus["state"] = "provisioning", name: string = podName(machineId)): string {
    const id = `pod${++this.n}`;
    this.pods.set(id, {
      provider: "runpod",
      providerMachineId: id,
      ...nameFields(name),
      state,
      rawStatus: state,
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
    this.specs.push(spec);
    await this.duringLaunch?.();
    switch (this.mode) {
      case "ok":
        return { providerMachineId: this.pod(spec.machineId, this.createState, spec.name) };
      case "lost":
        this.pod(spec.machineId, "provisioning", spec.name);
        throw new ProviderError("runpod", "outcome_unknown", "no response");
      case "duplicate":
        this.pod(spec.machineId, "provisioning", spec.name);
        this.pod(spec.machineId, "provisioning", spec.name);
        throw new ProviderError("runpod", "outcome_unknown", "2 pods carry the machine");
      case "definitive":
        throw new ProviderError("runpod", this.refusal, this.refusal === "no_capacity" ? "no instances available" : "refused");
      case "throws":
        throw new TypeError("not the adapter's error");
      case "several": {
        // (a lost create's recovery found two; neither carries the name, so only their ids end them)
        const ids = [this.pod("renamed"), this.pod("renamed")];
        throw new ProviderError("runpod", "outcome_unknown", "2 pods carry the name", null, null, ids[0]!, null, null, ids.slice(1));
      }
      case "rejected":
      case "renamed": {
        // (renamed: the pod doesn't carry the machine's name, so no list finds it by the name)
        const id = this.pod(this.mode === "renamed" ? "renamed" : spec.machineId);
        throw new ProviderError("runpod", "spec_mismatch", "drift", null, null, id);
      }
    }
  }
  async status(id: string): Promise<ProviderMachineStatus> {
    this.duringStatus?.();
    if (this.statusFails) throw new Error("down");
    const p = this.pods.get(id);
    if (!p) return { ...this.blank(id), state: "terminated" };
    return { ...p, ...this.override };
  }
  blank(id: string): ProviderMachineStatus {
    return { provider: "runpod", providerMachineId: id, machineId: null, parsedName: null, state: "terminated", rawStatus: "", gpuType: null, gpuCount: 0, dataCenter: null, image: "", diskGb: 0, volumeGb: 0, exposedPorts: [], command: [], envNames: [], unexpectedSettings: [], providerCostPerHour: null, observedAt: new Date(T0).toISOString() } as ProviderMachineStatus;
  }
  async terminate(id: string): Promise<void> {
    this.onTerminate?.(id);
    this.terminated.push(id);
    const fault = this.terminateFaults.shift();
    if (fault === "throw") throw new Error("provider down");
    if (fault === "hang") return new Promise<void>(() => {});
    if (fault === "early") return;
    if (this.failTerminates > 0) {
      this.failTerminates--;
      throw new Error("provider down");
    }
    this.pods.delete(id);
  }
  async listMachines(): Promise<ProviderMachineStatus[]> {
    if (this.listFails) throw new ProviderError("runpod", "unknown", "list malformed");
    return [...this.pods.values()];
  }
  run(id: string) {
    const p = this.pods.get(id)!;
    this.pods.set(id, { ...p, state: "running", rawStatus: "RUNNING" });
  }
}

let w: World;
let rp: FakeRunPod;
let memberId: string;
let allocationId: string;
let rnd = 0;
beforeEach(async () => {
  rp = new FakeRunPod();
  w = await world({});
  memberId = await addMember(w, "m@example.com", "member", { allocation: 0 });
  allocationId = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [memberId]))[0]!.id;
});

function env(provider: ContainerProvider | null = rp, elapsed = 0): ContainerEnv {
  return {
    installation: "test",
    db: w.db,
    clock: () => w.clock.t,
    provider,
    expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: BOOT_ENV },
    randomBytes: (n) => {
      rnd++;
      return Uint8Array.from({ length: n }, (_, i) => (rnd * 37 + i * 11) & 255);
    },
    elapsedMs: () => elapsed,
  };
}

async function machine(): Promise<string> {
  const machineId = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
      machineId, w.projectId, allocationId, memberId, T0,
    ),
  ]);
  return machineId;
}

function req(machineId: string, over: Partial<ContainerLaunch> = {}): ContainerLaunch {
  return {
    machineId,
    incarnation: 1,
    agentSha256: AGENT,
    credentialKind: "ours",
    rate: RATE,
    spec: { machineId, gpuType: "A40", gpuCount: 1, dataCenter: "EU-SE-1", image: IMAGE, diskGb: 20, launcher: LAUNCHER, maxProviderCostPerHour: 1_000_000 },
    ...over,
  };
}

interface L {
  outcome: string;
  provider_machine_id: string | null;
  first_running_ms: number | null;
  next_ms: number | null;
  terminate_reason: string | null;
  watchdog_version: number;
}
const launch = async (m: string) => (await w.db.all<L>(`SELECT * FROM launches WHERE machine_id = ? AND incarnation = 1`, [m]))[0]!;
interface Tok {
  token_sha256: string;
  provider_machine_id: string | null;
  issued_ms: number | null;
  expires_ms: number | null;
  used_ms: number | null;
}
const token = async (m: string) => (await w.db.all<Tok>(`SELECT * FROM boot_tokens WHERE machine_id = ? AND incarnation = 1`, [m]))[0]!;
const accruals = (m: string) =>
  w.db.all<{ provider: string; provider_cost_per_hour: number; margin_bps: number; start_ms: number; end_ms: number | null }>(`SELECT * FROM machine_accruals WHERE machine_id = ?`, [m]);

/** Records, at each provider terminate, whether this machine's token was already revoked in the database. */
function watchRevocation(m: string): boolean[] {
  const seen: boolean[] = [];
  rp.onTerminate = () => {
    const r = w.db.raw.prepare(`SELECT used_ms FROM boot_tokens WHERE machine_id = ?`).get(m) as { used_ms: number | null } | undefined;
    seen.push(r !== undefined && r.used_ms !== null);
  };
  return seen;
}

// ================================================================ the intent

test("intent: the launch (creating, due at the create deadline), its pinned rate and a pending token, before any create", async () => {
  const m = await machine();
  assert.equal(await launchContainer(env(), req(m)), "created");
  const spec = rp.specs[0]!;
  // the token reached the create only as the pod's env value; the database keeps only its hash
  assert.equal((await token(m)).token_sha256, sha(spec.bootToken));
  assert.match(spec.bootToken, /^[A-Za-z0-9_-]{43}$/);
  const l = await launch(m);
  assert.equal(l.outcome, "creating");
  assert.equal(l.next_ms, T0 + CREATE_DEADLINE_MS);
  assert.deepEqual((await w.db.all(`SELECT provider_cost_per_hour, margin_bps FROM launch_rates WHERE machine_id = ?`, [m])).map((r) => ({ ...(r as object) })), [{ provider_cost_per_hour: 590_000, margin_bps: 3000 }]);
});

test("intent: the launch's account is pinned: ours is the platform's; an organization's key is the machine's organization at the intent", async () => {
  const m = await machine();
  assert.equal(await launchContainer(env(), req(m)), "created");
  const acct = async (x: string) => (await w.db.all<{ credential_kind: string; account_kind: string; account_org_id: string | null }>(`SELECT credential_kind, account_kind, account_org_id FROM launches WHERE machine_id = ?`, [x])).map((r) => [r.credential_kind, r.account_kind, r.account_org_id]);
  assert.deepEqual(await acct(m), [["ours", "platform", null]]);
  // (an organization's key without the key admitted: no intent, nothing written (0042); a resold organization holds none)
  const m2 = await machine();
  const before = rp.specs.length;
  // (an organization's launch never runs on our account; with no key admitted, 0042 refuses its intent: nothing
  // written, no create anywhere)
  assert.equal(await launchContainer(env(), req(m2, { credentialKind: "org" })), "not-started");
  assert.deepEqual(await acct(m2), []);
  assert.equal(rp.specs.length, before, "our provider never created an org launch's pod");
});

/** A byok organization of its own (project, member, a sealed RunPod key with `status`), its fake RunPod, and an env over both. */
async function byokFixture(status = "ok", version = 1) {
  const kek = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64");
  const fpk = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => 200 - i)).toString("base64");
  const secrets = { env: "test", CREDENTIAL_KEKS: `k1:${kek}`, CREDENTIAL_FINGERPRINT_KEY: fpk };
  const keys = (await credentialKeys(secrets.CREDENTIAL_KEKS, secrets.CREDENTIAL_FINGERPRINT_KEY))!;
  const [userId, credId, orgId, projectId] = [newId("user"), newId("credential"), newId("org"), newId("project")];
  const KEY = "rpa_ORGKEY0123456789abcdefghijklmnop";
  const sealed = await sealCredential(keys, { env: "test", orgId, provider: "runpod", credentialId: credId, version }, KEY);
  // (only a byok organization holds a key)
  await w.db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms) VALUES (?, 'B', 'byok', 0, ?)`, orgId, T0),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, margin_bps_override, budget, created_ms) VALUES (?, ?, 'P', ?, ?, NULL, 0, ?)`, projectId, orgId, T0, T0 + 86_400_000, T0),
    stmt(`INSERT INTO users (id, email, created_ms) VALUES (?, ?, ?)`, userId, `${userId}@example.com`, T0),
    stmt(
      `INSERT INTO provider_credentials (id, org_id, provider, version, sealed, nonce, kek_version, fingerprint, status, last_checked_ms, set_by, set_ms) VALUES (?, ?, 'runpod', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      credId, orgId, version, sealed.sealed, sealed.nonce, sealed.kekVersion, await credentialFingerprint(keys, KEY), status, T0, userId, T0,
    ),
  ]);
  const member = await addMember(w, `${newId("member")}@example.com`, "member", { projectId });
  const alloc = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [member]))[0]!.id;
  const machine = async () => {
    const id = newId("machine");
    await w.db.batch([
      stmt(
        `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
         VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
        id, projectId, alloc, member, T0,
      ),
    ]);
    return id;
  };
  const org = new FakeRunPod();
  const opened: string[] = [];
  // (ours counts every call: an org launch must never reach it)
  const oursCalls: string[] = [];
  const ours = new Proxy(rp, { get: (t, name, r) => { const v = Reflect.get(t, name, r); return typeof v === "function" ? (...a: unknown[]) => { oursCalls.push(String(name)); return v.apply(t, a); } : v; } });
  const orgEnv = (): ContainerEnv => ({ ...env(ours), orgProvider: (k) => { opened.push(k); return org; }, credentialSecrets: secrets });
  // (as admitted: the organization's key, pinned on the launch (0042), at margin 0)
  const orgReq = (m: string) => req(m, { credentialKind: "org", credential: { id: credId, version }, rate: { providerCostPerHour: RATE.providerCostPerHour, marginBps: 0 } });
  return { KEY, credId, org, opened, oursCalls, orgEnv, orgReq, machine, projectId };
}

test("intent: an organization's launch creates on its own key only while that key is usable (sec2 B1); ours is never called", async () => {
  const f = await byokFixture("rejected");
  // the key paused before the intent: 0042 refuses the launch row, so nothing is written and nothing created
  const m0 = await f.machine();
  assert.equal(await launchContainer(f.orgEnv(), f.orgReq(m0)), "not-started");
  assert.deepEqual([rp.specs.length, f.org.specs.length], [0, 0]);
  // the key paused between the intent and the create: no create anywhere, the launch abandoned
  await w.db.batch([stmt(`UPDATE provider_credentials SET status = 'ok' WHERE id = ?`, f.credId)]);
  const m = await f.machine();
  const paused = { ...f.orgEnv(), db: { ...w.db, async batch(ss: Parameters<typeof w.db.batch>[0]) {
    const out = await w.db.batch(ss);
    if (ss.some((s) => s.sql.includes("INSERT INTO launches"))) await w.db.batch([stmt(`UPDATE provider_credentials SET status = 'rejected' WHERE id = ?`, f.credId)]);
    return out;
  } } } as ContainerEnv;
  assert.equal(await launchContainer(paused, f.orgReq(m)), "abandoned");
  assert.deepEqual([rp.specs.length, f.org.specs.length], [0, 0]);
  // usable again: the pod is created on the organization's key (at margin 0, as byok runs), never on ours
  await w.db.batch([stmt(`UPDATE provider_credentials SET status = 'ok' WHERE id = ?`, f.credId)]);
  const m2 = await f.machine();
  assert.equal(await launchContainer(f.orgEnv(), f.orgReq(m2)), "created");
  assert.deepEqual([rp.specs.length, f.org.specs.length], [0, 1]);
  assert.ok(f.opened.length > 0 && f.opened.every((k) => k === f.KEY), "only the organization's key reached its adapter");
  assert.deepEqual(f.oursCalls, []);
});

test("intent: the organization's key removed between the intent and the create: abandoned with no create, ended at once so its start fails (Codex on #207)", async () => {
  const f = await byokFixture();
  const m = await f.machine();
  const removed = { ...f.orgEnv(), db: { ...w.db, async batch(ss: Parameters<typeof w.db.batch>[0]) {
    const out = await w.db.batch(ss);
    if (ss.some((s) => s.sql.includes("INSERT INTO launches"))) await w.db.batch([stmt(`DELETE FROM provider_credentials WHERE id = ?`, f.credId)]);
    return out;
  } } } as ContainerEnv;
  assert.equal(await launchContainer(removed, f.orgReq(m)), "abandoned");
  assert.deepEqual([rp.specs.length, f.org.specs.length, f.oursCalls.length], [0, 0, 0]);
  const ended = (await w.db.all<{ o: string; s: string }>(`SELECT l.outcome AS o, m.state AS s FROM launches l JOIN machines m ON m.id = l.machine_id WHERE l.machine_id = ?`, [m]))[0]!;
  assert.equal(ended.o, "terminated", "ended at once, not left due for a provider that never comes");
  assert.notEqual(ended.s, "starting", "its start failed, its capacity released");
});

test("BYO: every call about an org launch (observe, terminate, abandon, the recovery by name) goes to its own key, never ours (tests4)", async () => {
  const f = await byokFixture();
  // observe
  const m = await f.machine();
  assert.equal(await launchContainer(f.orgEnv(), f.orgReq(m)), "created");
  assert.equal(await observeContainer(f.orgEnv(), m, 1), "pending");
  // terminate
  const row = (await containerRow(w.db, m, 1))!;
  assert.equal(await terminateContainerAttempt(f.orgEnv(), row, "abort"), true);
  assert.deepEqual(f.org.terminated, [row.provider_machine_id], "terminated on the org's account");
  // abandon a creating launch, with the id it holds: ended on the org's account
  const m2 = await f.machine();
  f.org.mode = "lost";
  assert.equal(await launchContainer(f.orgEnv(), f.orgReq(m2)), "unknown");
  const lost2 = [...f.org.pods.keys()].pop()!;
  await abandonContainer(f.orgEnv(), m2, 1, "create-failed", [lost2]);
  assert.ok(f.org.terminated.includes(lost2), "abandoned on the org's account");
  // abandon's last chance (no write lands, so nothing durable): the held pod is still ended on the org's account
  const m4 = await f.machine();
  f.org.mode = "lost";
  assert.equal(await launchContainer(f.orgEnv(), f.orgReq(m4)), "unknown");
  const lost4 = [...f.org.pods.keys()].pop()!;
  const noWrites = { ...f.orgEnv(), db: { ...w.db, batch: async () => { throw new Error("d1 down"); } } } as ContainerEnv;
  await abandonContainer(noWrites, m4, 1, "create-failed", [lost4]).catch(() => {});
  assert.ok(f.org.terminated.includes(lost4), "the last chance ends it on the org's account");
  // a lost create: the recovery by name lists the org's account
  const m3 = await f.machine();
  assert.equal(await launchContainer(f.orgEnv(), f.orgReq(m3)), "unknown");
  f.org.mode = "ok";
  w.clock.t = T0 + CREATE_DEADLINE_MS + 1;
  await runContainerWatchdog(f.orgEnv());
  assert.ok(f.org.terminated.length >= 2, "the watchdog ended the lost pod by name on the org's account");
  assert.deepEqual(f.oursCalls, [], "our provider was never called");
});

test("intent: all or nothing, and no create without it", async () => {
  const m = await machine();
  // a rate the schema refuses: no launch, no rate, no token, and the provider never called
  assert.equal(await launchContainer(env(), req(m, { rate: { providerCostPerHour: -1, marginBps: 0 } })), "not-started");
  assert.equal(rp.specs.length, 0);
  for (const t of ["launches", "launch_rates", "boot_tokens"]) assert.deepEqual(await w.db.all(`SELECT 1 FROM ${t} WHERE machine_id = ?`, [m]), [], t);
  // a token hash already taken: nothing of the intent either
  const m2 = await machine();
  await recordContainerIntent(w.db, { machineId: m2, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha("x") });
  const m3 = await machine();
  await assert.rejects(recordContainerIntent(w.db, { machineId: m3, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha("x") }));
  for (const t of ["launches", "launch_rates", "boot_tokens"]) assert.deepEqual(await w.db.all(`SELECT 1 FROM ${t} WHERE machine_id = ?`, [m3]), [], t);
  // a second intent for the same launch: refused before any create
  assert.equal(await launchContainer(env(), req(m2)), "not-started");
  assert.equal(rp.specs.length, 0);
});

// ================================================================ the id batch

test("id batch: the id on the launch and its token, and the accrual from the pinned rate at the intent", async () => {
  w.clock.t = T0 + 12_345;
  const m = await machine();
  assert.equal(await launchContainer(env(), req(m)), "created");
  const l = await launch(m);
  assert.equal(l.outcome, "creating");
  assert.equal(l.provider_machine_id, "pod1");
  assert.equal((await token(m)).provider_machine_id, "pod1");
  assert.equal((await token(m)).issued_ms, null, "still pending: no window before first running");
  assert.deepEqual(
    (await accruals(m)).map((a) => [a.provider, a.provider_cost_per_hour, a.margin_bps, a.start_ms, a.end_ms]),
    [["runpod", 590_000, 3000, T0 + 12_345, null]],
  );
  assert.deepEqual((await w.db.all(`SELECT billed_through_ms FROM machines WHERE id = ?`, [m])).map((r) => ({ ...(r as object) })), [{ billed_through_ms: T0 }]);
});

test("id batch: a replay records nothing more (exactly one interval); another id, or a launch past creating, is refused with nothing written", async () => {
  const m = await machine();
  assert.equal(await launchContainer(env(), req(m)), "created");
  assert.equal(await recordContainerId(w.db, m, 1, "pod1"), "recorded");
  assert.equal(await recordContainerId(w.db, m, 1, "pod1"), "recorded");
  assert.equal((await accruals(m)).length, 1);
  const before = await launch(m);
  assert.equal(await recordContainerId(w.db, m, 1, "pod9"), "refused");
  assert.deepEqual(await launch(m), before);
  assert.equal((await token(m)).provider_machine_id, "pod1");
  // past creating: refused, and no accrual opened for a launch that never got an id
  const m2 = await machine();
  await recordContainerIntent(w.db, { machineId: m2, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(m2) });
  await w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'abort' WHERE machine_id = ?`, [m2]);
  assert.equal(await recordContainerId(w.db, m2, 1, "pod7"), "refused");
  assert.equal((await accruals(m2)).length, 0);
  assert.equal(await recordContainerId(w.db, m2, 1, "bad id"), "refused");
  // a launch already holding an id (its token not yet): another id doesn't replace it
  const m4 = await machine();
  await recordContainerIntent(w.db, { machineId: m4, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(m4) });
  await w.db.run(`UPDATE launches SET provider_machine_id = 'podA' WHERE machine_id = ?`, [m4]);
  assert.equal(await recordContainerId(w.db, m4, 1, "podB"), "refused");
  assert.equal((await launch(m4)).provider_machine_id, "podA");
  assert.equal((await token(m4)).provider_machine_id, null);
  assert.equal((await accruals(m4)).length, 0);
});

test("id batch: any part failing rolls the whole batch back (the id, the token's id, the accrual)", async () => {
  // the accrual refused (the machine already billed past the intent): nothing of the batch stays
  const m = await machine();
  await recordContainerIntent(w.db, { machineId: m, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(m) });
  await w.db.run(`UPDATE machines SET billed_through_ms = ? WHERE id = ?`, [T0 + 60_000, m]);
  assert.equal(await recordContainerId(w.db, m, 1, "pod1"), "refused");
  assert.equal((await launch(m)).provider_machine_id, null);
  assert.equal((await token(m)).provider_machine_id, null);
  assert.equal((await accruals(m)).length, 0);
  // the token already revoked: the guard after its write fails the batch, the launch keeps no id
  const m2 = await machine();
  await recordContainerIntent(w.db, { machineId: m2, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(m2) });
  await w.db.run(`UPDATE boot_tokens SET used_ms = ? WHERE machine_id = ?`, [T0, m2]);
  assert.equal(await recordContainerId(w.db, m2, 1, "pod2"), "refused");
  assert.equal((await launch(m2)).provider_machine_id, null);
  assert.equal((await accruals(m2)).length, 0);
  // an accrual already open for the incarnation (from anywhere): the id isn't recorded either
  const m3 = await machine();
  await recordContainerIntent(w.db, { machineId: m3, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(m3) });
  await w.db.run(`INSERT INTO machine_accruals (machine_id, incarnation, provider, provider_cost_per_hour, margin_bps, start_ms) VALUES (?, 1, 'runpod', ?, ?, ?)`, [m3, RATE.providerCostPerHour, RATE.marginBps, T0]);
  assert.equal(await recordContainerId(w.db, m3, 1, "pod3"), "refused");
  assert.equal((await launch(m3)).provider_machine_id, null);
});

// ================================================================ the schema's rate rules (0015)

test("0015: a container launch accrues exactly its rate from its intent; it moves only with a rate; a rate is fixed", async () => {
  const m = await machine();
  await recordContainerIntent(w.db, { machineId: m, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(m) });
  const acc = (over: Record<string, number | string>) => {
    const v = { provider: "runpod", provider_cost_per_hour: RATE.providerCostPerHour, margin_bps: RATE.marginBps, start_ms: T0, ...over };
    return w.db.run(`INSERT INTO machine_accruals (machine_id, incarnation, provider, provider_cost_per_hour, margin_bps, start_ms) VALUES (?, 1, ?, ?, ?, ?)`, [m, v.provider, v.provider_cost_per_hour, v.margin_bps, v.start_ms]);
  };
  for (const [why, over] of [
    ["another provider", { provider: "shadeform" }],
    ["another cost", { provider_cost_per_hour: RATE.providerCostPerHour + 1 }],
    ["another margin", { margin_bps: 0 }],
    ["another start", { start_ms: T0 + 60_000 }],
  ] as const) {
    await assert.rejects(acc(over), /accrues exactly at its rate/, why);
  }
  await acc({});
  // a rate is never changed or deleted, and belongs only to a creating launch
  await assert.rejects(w.db.run(`UPDATE launch_rates SET margin_bps = 0 WHERE machine_id = ?`, [m]), /rate is fixed/);
  await assert.rejects(w.db.run(`DELETE FROM launch_rates WHERE machine_id = ?`, [m]), /rate is kept/);
  const m2 = await machine();
  await assert.rejects(w.db.run(`INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, 1, 1, 0)`, [m2]), /creating launch/);
  // a container launch without a rate (written around the intent): it takes no id and doesn't leave creating, and accrues nothing
  await w.db.run(
    `INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, outcome, next_ms, created_ms) VALUES (?, 1, 'container', 'runpod', ?, 'ours', 'platform', 'creating', ?, ?)`,
    [m2, AGENT, T0, T0],
  );
  await assert.rejects(w.db.run(`UPDATE launches SET provider_machine_id = 'podx' WHERE machine_id = ?`, [m2]), /moves only with its rate/);
  await assert.rejects(w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'abort' WHERE machine_id = ?`, [m2]), /moves only with its rate/);
  await assert.rejects(
    w.db.run(`INSERT INTO machine_accruals (machine_id, incarnation, provider, provider_cost_per_hour, margin_bps, start_ms) VALUES (?, 1, 'runpod', 1, 0, ?)`, [m2, T0]),
    /accrues exactly at its rate/,
  );
  // a launch past creating gets no rate
  const m5 = await machine();
  await w.db.run(
    `INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, outcome, terminate_reason, next_ms, created_ms) VALUES (?, 1, 'container', 'runpod', ?, 'ours', 'platform', 'terminate', 'abort', ?, ?)`,
    [m5, AGENT, T0, T0],
  );
  await assert.rejects(w.db.run(`INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, 1, 1, 0)`, [m5]), /creating launch/);
  const m3 = await machine();
  await recordContainerIntent(w.db, { machineId: m3, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(m3) });
  await assert.rejects(
    w.db.run(`INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, 1, 1, 0)`, [m3]),
    /UNIQUE|PRIMARY KEY|launch_rates_machine_id_incarnation:/,
  );
});

// ================================================================ recovery after a lost reply

// ================================================================ names

test("names: the create carries this installation's name for this launch; a name that can't be built is not started, nothing written", async () => {
  const m = await machine();
  assert.equal(await launchContainer(env(), req(m)), "created");
  assert.deepEqual([rp.specs[0]!.name, rp.specs[0]!.incarnation], [machineName("test", m, 1), 1]);
  const nothing = async (x: string) => {
    for (const t of ["launches", "launch_rates", "boot_tokens"]) assert.deepEqual(await w.db.all(`SELECT 1 FROM ${t} WHERE machine_id = ?`, [x]), [], t);
  };
  // no installation configured
  const m2 = await machine();
  assert.equal(await launchContainer({ ...env(), installation: null }, req(m2)), "not-started");
  await nothing(m2);
  // an incarnation past the name's bound
  const m3 = await machine();
  assert.equal(await launchContainer(env(), req(m3, { incarnation: 1_000_000_000_000 })), "not-started");
  await nothing(m3);
  assert.equal(rp.specs.length, 1, "no create for either");
});

test("names: recovery by name takes only this installation's pod for this incarnation; others are never touched", async () => {
  const m = await machine();
  rp.mode = "lost";
  assert.equal(await launchContainer(env(), req(m)), "unknown");
  const theirs = [
    rp.pod(m, "running", machineName("othr", m, 1)), // another installation's
    rp.pod(m, "running", machineName("test", m, 2)), // another incarnation of this machine
    rp.pod(m, "running", `sbg-${m}`), // the old form: not a name of ours
    rp.pod(m, "running", machineName("test", newId("machine"), 1)), // another machine of this installation
  ];
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  assert.equal(await runContainerWatchdog(env()), 1);
  const l = await launch(m);
  assert.deepEqual([l.provider_machine_id, l.outcome], ["pod1", "terminated"]);
  assert.deepEqual(rp.terminated, ["pod1"]);
  for (const id of theirs) assert.ok(rp.pods.has(id), id);
});

test("names: with no installation, a search by name proves nothing: the launch stays due, no pod ended", async () => {
  const m = await machine();
  rp.mode = "lost";
  assert.equal(await launchContainer(env(), req(m)), "unknown");
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  assert.equal(await runContainerWatchdog({ ...env(), installation: null }), 1);
  assert.deepEqual([(await launch(m)).outcome, rp.terminated], ["terminate", []]);
  // configured again: found and ended
  w.clock.t += 60_000;
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.deepEqual([(await launch(m)).outcome, rp.terminated], ["terminated", ["pod1"]]);
});

test("lost reply: at the create deadline the watchdog finds the pod by name, opens its accrual at the OLD rate from the intent, revokes, then ends it", async () => {
  const m = await machine();
  rp.mode = "lost";
  assert.equal(await launchContainer(env(), req(m)), "unknown");
  assert.equal((await launch(m)).provider_machine_id, null);
  assert.equal((await accruals(m)).length, 0, "nothing billed before the pod is found");
  // the catalog and the margins change meanwhile: the launch keeps its pinned rate
  await w.db.run(`UPDATE orgs SET margin_bps = 100 WHERE id = ?`, [w.orgId]);
  await w.db.run(`UPDATE projects SET margin_bps_override = 7 WHERE id = ?`, [w.projectId]);
  w.clock.t = T0 + CREATE_DEADLINE_MS - 1;
  assert.equal(await runContainerWatchdog(env()), 0, "not due before the deadline");
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  // (an earlier pod with the name, already terminated, is no live pod of this launch)
  const old = rp.pod(m, "terminated");
  const revoked = watchRevocation(m);
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.ok(!rp.terminated.includes(old));
  assert.deepEqual(revoked, [true], "the token was revoked before the provider was called");
  const l = await launch(m);
  assert.equal(l.provider_machine_id, "pod1");
  assert.equal(l.outcome, "terminated");
  assert.equal(l.terminate_reason, "create-deadline");
  const a = await accruals(m);
  assert.deepEqual(a.map((x) => [x.provider_cost_per_hour, x.margin_bps, x.start_ms, x.end_ms]), [[590_000, 3000, T0, T0 + CREATE_DEADLINE_MS]]);
});

test("a definitive create failure: abandoned with the token revoked, and zero accruals, ever", async () => {
  const m = await machine();
  rp.mode = "definitive";
  rp.refusal = "invalid_request";
  assert.equal(await launchContainer(env(), req(m)), "abandoned");
  assert.equal((await launch(m)).outcome, "terminated", "a fresh list showed no pod: confirmed");
  assert.notEqual((await token(m)).used_ms, null);
  assert.equal((await accruals(m)).length, 0);
  assert.equal((await w.db.all(`SELECT 1 FROM launch_rates WHERE machine_id = ?`, [m])).length, 1, "the rate record stays");
  // the list unreadable: not confirmed; the watchdog confirms it later, still with no accrual
  const m2 = await machine();
  rp.listFails = true;
  assert.equal(await launchContainer(env(), req(m2)), "abandoned");
  assert.equal((await launch(m2)).outcome, "terminate");
  rp.listFails = false;
  w.clock.t += 1;
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.equal((await launch(m2)).outcome, "terminated");
  assert.equal((await accruals(m2)).length, 0);
});

test("a create's outcome by its error: only the provider's definitive refusals end the launch, and only an offer-specific one says to try the next offer; anything else is unknown, the launch kept", async () => {
  const cases: Array<[ProviderError["kind"] | "throws", "next-offer" | "abandoned" | "unknown"]> = [
    ["no_capacity", "next-offer"],
    ["unplaceable", "next-offer"],
    ["forbidden", "next-offer"],
    ["rate_limited", "abandoned"],
    ["invalid_request", "abandoned"],
    ["auth", "abandoned"],
    ["insufficient_funds", "abandoned"],
    ["not_found", "abandoned"],
    ["transient", "unknown"],
    ["outcome_unknown", "unknown"],
    ["unknown", "unknown"],
    ["throws", "unknown"],
  ];
  for (const [kind, outcome] of cases) {
    rp = new FakeRunPod();
    const m = await machine();
    if (kind === "throws") rp.mode = "throws";
    else {
      rp.mode = "definitive";
      rp.refusal = kind;
    }
    assert.equal(await launchContainer(env(), req(m)), outcome, kind);
    const l = await launch(m);
    if (outcome === "unknown") {
      // kept: still creating, due at its create deadline, its token pending; nothing ended
      assert.deepEqual([l.outcome, l.next_ms, (await token(m)).used_ms], ["creating", T0 + CREATE_DEADLINE_MS, null], kind);
    } else {
      // ended as before: the token used, the launch confirmed gone by a fresh list, no accrual
      assert.equal(l.outcome, "terminated", kind);
      assert.notEqual((await token(m)).used_ms, null, kind);
      assert.equal((await accruals(m)).length, 0, kind);
    }
  }
});

test("an accrual the ledger refuses for good: the pod waits for it 30 minutes from the intent (watchdog retries), then is ended by its id", async () => {
  const m = await machine();
  // (the machine already billed past this launch's intent: the ledger refuses its accrual)
  await w.db.run(`UPDATE machines SET billed_through_ms = ? WHERE id = ?`, [T0 + 60_000, m]);
  const revoked = watchRevocation(m);
  assert.equal(await launchContainer(env(), req(m)), "abandoned");
  assert.deepEqual(rp.terminated, [], "not ended before its accrual is open");
  assert.deepEqual([(await launch(m)).outcome, (await launch(m)).next_ms], ["terminate", T0], "due again at once");
  assert.notEqual((await token(m)).used_ms, null, "the token is revoked meanwhile");
  w.clock.t = T0 + 30 * 60_000 - 1;
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.deepEqual(rp.terminated, []);
  assert.equal((await launch(m)).outcome, "terminate");
  w.clock.t = T0 + 30 * 60_000;
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.deepEqual(rp.terminated, ["pod1"]);
  assert.deepEqual(revoked, [true]);
  assert.equal((await launch(m)).outcome, "terminated", "no pod listed after it was ended");
  assert.equal((await accruals(m)).length, 0);
});

test("a pod the adapter refused (it doesn't match the spec): ended by the id held, token revoked first, and billed while it existed", async () => {
  const m = await machine();
  rp.mode = "rejected";
  const revoked = watchRevocation(m);
  assert.equal(await launchContainer(env(), req(m)), "abandoned");
  assert.deepEqual(rp.terminated, ["pod1"]);
  assert.deepEqual(revoked, [true]);
  assert.equal((await launch(m)).outcome, "terminated");
  assert.equal((await accruals(m)).length, 1);
  // and with the list unreadable, the held pod is still ended (absence not confirmed: the row stays due)
  const m2 = await machine();
  rp.listFails = true;
  assert.equal(await launchContainer(env(), req(m2)), "abandoned");
  assert.deepEqual(rp.terminated, ["pod1", "pod2"]);
  assert.equal((await launch(m2)).outcome, "terminate");
});

test("G03-1: every pod a failed create left behind is ended by its id, not just the first", async () => {
  const m = await machine();
  rp.mode = "several";
  assert.equal(await launchContainer(env(), req(m)), "abandoned");
  assert.deepEqual(rp.terminated, ["pod1", "pod2"]);
  assert.equal(rp.pods.size, 0);
});

/** The world's database, but the next `writes` batches opening an accrual, and the next `reads` reads of the accruals, fail. */
function flakyAccruals(writes: number, reads = 0): ContainerEnv["db"] {
  const db = w.db;
  return {
    all: (sql, params) => (/FROM machine_accruals/.test(sql) && reads-- > 0 ? Promise.reject(new Error("read lost")) : db.all(sql, params)),
    run: (sql, params) => db.run(sql, params),
    batch: (ss) => (ss.some((x) => /^INSERT INTO machine_accruals/.test(x.sql.trim())) && writes-- > 0 ? Promise.reject(new Error("write lost")) : db.batch(ss)),
  };
}

test("a held pod whose accrual write fails once: not ended, the launch stays due, and the next attempt bills it from the intent, then ends it", async () => {
  for (const reads of [0, 1]) {
    const t0 = w.clock.t;
    const m = await machine();
    rp.mode = "rejected";
    rp.terminated = [];
    const e = { ...env(), db: flakyAccruals(1, reads) };
    assert.equal(await launchContainer(e, req(m)), "abandoned");
    const id = [...rp.pods.keys()].at(-1)!;
    // (with the read of the accruals failing too, it is still "not open")
    assert.deepEqual(rp.terminated, [], `held pod ended before its accrual was open (reads failing: ${reads})`);
    assert.deepEqual([(await launch(m)).outcome, (await launch(m)).next_ms], ["terminate", w.clock.t]);
    assert.notEqual((await token(m)).used_ms, null);
    assert.equal((await accruals(m)).length, 0);
    w.clock.t += 60_000;
    assert.equal(await runContainerWatchdog(e), 1);
    const a = await accruals(m);
    assert.equal(a.length, 1, `terminal launch lost its durable accrual: outcome=${(await launch(m)).outcome}, accruals=${a.length}, remainingPods=${rp.pods.size}`);
    assert.deepEqual(a.map((x) => [x.provider_cost_per_hour, x.margin_bps, x.start_ms, x.end_ms]), [[590_000, 3000, t0, w.clock.t]]);
    assert.deepEqual(rp.terminated, [id]);
    assert.equal((await launch(m)).outcome, "terminated");
  }
});

test("an accrual write failing once with the list unreadable: the held pod stays up; with a pod the list doesn't show by the name, that pod is ended now", async () => {
  const m = await machine();
  rp.mode = "rejected";
  rp.listFails = true;
  const e = { ...env(), db: flakyAccruals(1) };
  assert.equal(await launchContainer(e, req(m)), "abandoned");
  assert.deepEqual(rp.terminated, [], "a list that wasn't read doesn't show the pod can't be found again");
  rp.listFails = false;
  w.clock.t += 60_000;
  assert.equal(await runContainerWatchdog(e), 1);
  assert.deepEqual(rp.terminated, ["pod1"]);
  assert.deepEqual((await accruals(m)).map((x) => x.start_ms), [T0]);
  assert.equal((await launch(m)).outcome, "terminated");
  // the provider renamed the pod: no list will find it again, so it is ended at once, unbilled
  const m2 = await machine();
  rp.mode = "renamed";
  rp.terminated = [];
  assert.equal(await launchContainer({ ...env(), db: flakyAccruals(1) }, req(m2)), "abandoned");
  assert.deepEqual(rp.terminated, ["pod2"]);
  assert.equal((await launch(m2)).outcome, "terminate");
  assert.equal((await accruals(m2)).length, 0);
});

const cleanupIds = async (m: string) => (await w.db.all<{ provider_machine_id: string }>(`SELECT provider_machine_id FROM launch_cleanup WHERE machine_id = ?`, [m])).map((c) => c.provider_machine_id);

test("a renamed held pod whose terminate throws, never answers, or answers before the pod is gone: its id is kept, and a restarted watchdog retries that id until it reads terminated", async () => {
  for (const fault of ["throw", "hang", "early"] as const) {
    const m = await machine();
    rp.mode = "renamed";
    rp.terminated = [];
    rp.terminateFaults = [fault];
    assert.equal(await launchContainer({ ...env(), db: flakyAccruals(1) }, req(m)), "abandoned");
    const id = [...rp.pods.keys()].at(-1)!;
    assert.deepEqual(rp.terminated, [id], fault);
    assert.ok(rp.pods.has(id), `${fault}: the pod is still up`);
    assert.deepEqual(await cleanupIds(m), [id], `${fault}: the held id is durable before it is confirmed gone`);
    assert.equal((await launch(m)).outcome, "terminate");
    // a fresh watchdog (a restart: nothing held in memory), a list that never shows the pod by the name
    w.clock.t += 60_000;
    assert.equal(await runContainerWatchdog(env()), 1);
    assert.deepEqual(rp.terminated, [id, id], `${fault}: retried by its id`);
    assert.ok(!rp.pods.has(id));
    assert.deepEqual(await cleanupIds(m), [], `${fault}: forgotten once read terminated`);
    assert.equal((await launch(m)).outcome, "terminated");
    assert.deepEqual((await accruals(m)).map((a) => a.end_ms === null), [false], `${fault}: billed from the intent, closed`);
  }
});

/** The world's database, but the next `n` batches writing a cleanup id fail (the claim's, or a handoff's). */
function flakyCleanup(n: number): ContainerEnv["db"] {
  const db = w.db;
  return {
    all: (sql, params) => db.all(sql, params),
    run: (sql, params) => db.run(sql, params),
    batch: (ss) => (ss.some((x) => x.sql.includes("INSERT INTO launch_cleanup")) && n-- > 0 ? Promise.reject(new Error("write lost")) : db.batch(ss)),
  };
}

test("a claim that fails once while a renamed pod is held: tried again at once; the token revoked, the pod ended by its id, billed, terminated", async () => {
  const m = await machine();
  rp.mode = "renamed";
  rp.terminated = [];
  assert.equal(await launchContainer({ ...env(), db: flakyCleanup(1) }, req(m)), "abandoned");
  assert.notEqual((await token(m)).used_ms, null);
  assert.deepEqual(rp.terminated, ["pod1"]);
  assert.equal(rp.pods.size, 0);
  assert.equal((await launch(m)).outcome, "terminated");
  assert.deepEqual((await accruals(m)).map((a) => a.start_ms), [T0]);
  assert.deepEqual(await cleanupIds(m), []);
});

test("every claim failing while a renamed pod is held: its id handed over alone, the pod kept up; a restarted watchdog ends it by id, and terminates the launch only once it reads gone", async () => {
  const m = await machine();
  rp.mode = "renamed";
  rp.terminated = [];
  assert.equal(await launchContainer({ ...env(), db: flakyCleanup(2) }, req(m)), "unknown"); // (no claim won: not an end recorded)
  assert.deepEqual(await cleanupIds(m), ["pod1"], "the held id is durable though no claim was won");
  assert.deepEqual(rp.terminated, [], "not ended unrecorded while its id could be kept");
  assert.equal((await launch(m)).outcome, "creating");
  // a restarted watchdog (nothing in memory) at the create deadline; the first terminate answers before the pod is gone
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  rp.terminateFaults = ["early"];
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.deepEqual(rp.terminated, ["pod1"]);
  assert.ok(rp.pods.has("pod1"));
  assert.equal((await launch(m)).outcome, "terminate", "not terminated while the held pod is live");
  assert.notEqual((await token(m)).used_ms, null);
  w.clock.t += 60_000;
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.equal(rp.pods.size, 0);
  assert.deepEqual(await cleanupIds(m), []);
  assert.equal((await launch(m)).outcome, "terminated");
  assert.deepEqual((await accruals(m)).map((a) => [a.start_ms, a.end_ms !== null]), [[T0, true]]);
  // and with nothing writable at all, the held pod is ended here and dropped once its own status reads terminated
  const m2 = await machine();
  rp.terminated = [];
  assert.equal(await launchContainer({ ...env(), db: flakyCleanup(Infinity) }, req(m2)), "unknown");
  assert.deepEqual(rp.terminated, ["pod2"]);
  assert.equal(rp.pods.size, 0);
  assert.deepEqual(await cleanupIds(m2), []);
  assert.equal((await launch(m2)).outcome, "creating");
});

test("nothing writable and the held pod's terminate throws, never answers, or answers before it is gone: its id is never dropped, but thrown to the caller", async () => {
  for (const fault of ["throw", "hang", "early"] as const) {
    const m = await machine();
    rp.mode = "renamed";
    rp.terminated = [];
    rp.terminateFaults = [fault];
    const id = `pod${rp.n + 1}`;
    await assert.rejects(launchContainer({ ...env(), db: flakyCleanup(Infinity) }, req(m)), (e: unknown) => {
      assert.ok(e instanceof HeldPodsUnknown, `${fault}: ${String(e)}`);
      assert.deepEqual([e.machineId, e.incarnation, e.providerMachineIds], [m, 1, [id]], fault);
      return true;
    });
    assert.ok(rp.pods.has(id), `${fault}: the pod is live, and its id was thrown, not dropped`);
    assert.deepEqual(rp.terminated, [id]);
    assert.deepEqual(await cleanupIds(m), []);
  }
  // a status answering terminated for another id is no proof
  const m = await machine();
  rp.mode = "renamed";
  rp.terminateFaults = ["early"];
  rp.override = { providerMachineId: "pod999", state: "terminated" };
  await assert.rejects(launchContainer({ ...env(), db: flakyCleanup(Infinity) }, req(m)), HeldPodsUnknown);
  rp.override = {};
  // no adapter to end it with: thrown too
  const m2 = await machine();
  await recordContainerIntent(w.db, { machineId: m2, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(m2) });
  await assert.rejects(abandonContainer({ ...env(null), db: flakyCleanup(Infinity) }, m2, 1, "create-failed", ["podX"]), (e: unknown) => e instanceof HeldPodsUnknown && e.providerMachineIds.join() === "podX");
});

test("a held id other than the recorded one: kept until its own status reads terminated; the launch isn't terminated before", async () => {
  const m = await machine();
  assert.equal(await launchContainer(env(), req(m)), "created");
  const stray = rp.pod("renamed");
  const l = await launch(m);
  // (the recorded pod's terminate works; the stray's answers before the pod is gone, `early` times)
  let early = 1;
  rp.onTerminate = (id) => {
    if (id === stray && early-- > 0) rp.terminateFaults.unshift("early");
  };
  // written with the claim, before any provider call (no adapter: nothing else happens)
  assert.equal(await terminateContainerAttempt(env(null), { ...l, machine_id: m, incarnation: 1, created_ms: T0 }, "abort", [stray, "pod1", "bad id"]), true);
  assert.deepEqual(await cleanupIds(m), [stray], "the recorded id and an invalid one are no cleanup ids");
  // a held id a second time: kept once, the claim still won
  const l2 = await launch(m);
  assert.equal(await terminateContainerAttempt(env(), { ...l2, machine_id: m, incarnation: 1, created_ms: T0 }, "abort", [stray]), true);
  assert.deepEqual(await cleanupIds(m), [stray]);
  assert.ok(rp.pods.has(stray) && !rp.pods.has("pod1"));
  assert.equal((await launch(m)).outcome, "terminate", "the recorded pod is gone, the stray isn't");
  // a status answering terminated for another id proves nothing about this one
  early = 1;
  rp.override = { providerMachineId: "pod9", state: "terminated" };
  w.clock.t += 1;
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.deepEqual(await cleanupIds(m), [stray]);
  assert.equal((await launch(m)).outcome, "terminate");
  rp.override = {};
  w.clock.t += 1;
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.deepEqual(await cleanupIds(m), []);
  assert.equal((await launch(m)).outcome, "terminated");
  // the schema: no terminated launch with cleanup left, no cleanup for a terminated launch, ids fixed
  const m2 = await machine();
  await recordContainerIntent(w.db, { machineId: m2, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(m2) });
  await w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'abort' WHERE machine_id = ?`, [m2]);
  await w.db.run(`INSERT INTO launch_cleanup (machine_id, incarnation, provider_machine_id) VALUES (?, 1, 'podZ')`, [m2]);
  await assert.rejects(w.db.run(`UPDATE launch_cleanup SET provider_machine_id = 'podY' WHERE machine_id = ?`, [m2]), /cleanup id is fixed/);
  await assert.rejects(w.db.run(`INSERT INTO launch_cleanup (machine_id, incarnation, provider_machine_id) VALUES (?, 1, 'pod Y')`, [m2]), /CHECK/);
  await assert.rejects(w.db.run(`UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL WHERE machine_id = ?`, [T0, m2]), /pods left to end/);
  await w.db.run(`DELETE FROM launch_cleanup WHERE machine_id = ?`, [m2]);
  await w.db.run(`UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL WHERE machine_id = ?`, [T0, m2]);
  await assert.rejects(w.db.run(`INSERT INTO launch_cleanup (machine_id, incarnation, provider_machine_id) VALUES (?, 1, 'podZ')`, [m2]), /not yet terminated/);
  await assert.rejects(w.db.run(`INSERT INTO launch_cleanup (machine_id, incarnation, provider_machine_id) VALUES (?, 1, 'podZ')`, [newId("machine")]), /not yet terminated/);
});

test("two pods with the name: both ended (token revoked first), one accrual from the pinned rate, terminated once none is listed", async () => {
  const m = await machine();
  rp.mode = "duplicate";
  assert.equal(await launchContainer(env(), req(m)), "unknown");
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  const revoked = watchRevocation(m);
  // one terminate fails: a pod is still listed, so the launch isn't terminated yet
  rp.failTerminates = 1;
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.equal((await launch(m)).outcome, "terminate");
  assert.equal((await accruals(m))[0]!.end_ms, null);
  w.clock.t += 60_000;
  rp.terminated = [];
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.deepEqual(rp.terminated.sort(), ["pod1"]);
  assert.ok(revoked.length === 3 && revoked.every(Boolean));
  const l = await launch(m);
  assert.equal(l.terminate_reason, "duplicate-name");
  assert.equal(l.outcome, "terminated");
  assert.equal(l.provider_machine_id, null, "no single id to record");
  assert.equal((await accruals(m)).length, 1);
});

// ================================================================ first running

test("first running: a verified read, timed by control after the read; the launch issued, the token's window and the connect deadline", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  rp.run("pod1");
  rp.duringStatus = () => {
    w.clock.t = T0 + 5000; // (the read takes time: first running is the time after it)
  };
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(env(), m, 1), "running");
  const l = await launch(m);
  assert.equal(l.outcome, "issued");
  assert.equal(l.first_running_ms, T0 + 5000);
  assert.equal(l.next_ms, T0 + 5000 + 120_000);
  const t = await token(m);
  assert.deepEqual([t.issued_ms, t.expires_ms, t.used_ms], [T0 + 5000, T0 + 5000 + 120_000, null]);
});

test("first running with an advisory (e.g. RAM below the floor): still running, never ended; said once to staff", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  rp.run("pod1");
  rp.override = { advisories: ["memory:below"] };
  const lines: string[] = [];
  const e = { ...env(), alert: (l: string) => lines.push(l) };
  w.clock.t = T0 + 1000;
  assert.equal(await observeContainer(e, m, 1), "running");
  assert.equal((await launch(m)).outcome, "issued");
  assert.deepEqual(lines, [`control: alert: launch ${m}/1 (pod pod1) is running with advisories: memory:below`]);
  // (a later read says nothing more)
  await observeContainer(e, m, 1);
  assert.equal(lines.length, 1);
  rp.override = {};
});

test("overlapping reads of a pod with an advisory: the older one committing second moves first running back but says nothing more (Codex at 5d1cbbc, 16b02ff)", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  rp.run("pod1");
  rp.override = { advisories: ["memory:below"] };
  const lines: string[] = [];
  // Two reads truly overlap: each has read the pod and the database before either records first running;
  // their recording batches are held until both are waiting, then the newer (+2 s) commits first.
  const batch = w.db.batch.bind(w.db);
  const held: Array<{ at: number; go: () => void; done: Promise<void> }> = [];
  let bothWaiting!: () => void;
  const both = new Promise<void>((ok) => (bothWaiting = ok));
  w.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    if (stmts.some((st) => /SET first_running_ms = \?/.test(st.sql))) {
      const at = stmts.find((st) => /SET first_running_ms = \?/.test(st.sql))!.params[0] as number;
      let finished!: () => void;
      const done = new Promise<void>((ok) => (finished = ok));
      await new Promise<void>((go) => {
        held.push({ at, go, done });
        if (held.length === 2) bothWaiting();
      });
      try {
        return await batch(stmts);
      } finally {
        finished();
      }
    }
    return batch(stmts);
  }) as typeof w.db.batch;
  try {
    const read = (at: number) => observeContainer({ ...env(), clock: () => at, alert: (l: string) => lines.push(l) }, m, 1);
    const reads = [read(T0 + 1000), read(T0 + 2000)];
    await both;
    held.sort((x, y) => y.at - x.at);
    held[0]!.go();
    await held[0]!.done;
    held[1]!.go();
    assert.deepEqual(await Promise.all(reads), ["running", "running"]);
  } finally {
    w.db.batch = batch;
  }
  assert.equal((await launch(m)).first_running_ms, T0 + 1000);
  assert.equal(lines.length, 1, lines.join(" | "));
  rp.override = {};
});

test("first running only moves earlier: an older sample committing after a newer one wins; a later one changes nothing", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  assert.equal(await recordFirstRunning(w.db, m, 1, "pod1", T0 + 9000), "first");
  assert.equal(await recordFirstRunning(w.db, m, 1, "pod1", T0 + 4000), "earlier");
  let l = await launch(m);
  assert.deepEqual([l.first_running_ms, l.next_ms], [T0 + 4000, T0 + 4000 + 120_000]);
  assert.deepEqual([(await token(m)).issued_ms, (await token(m)).expires_ms], [T0 + 4000, T0 + 124_000]);
  for (const t of [T0 + 4000, T0 + 7000]) assert.equal(await recordFirstRunning(w.db, m, 1, "pod1", t), "kept");
  l = await launch(m);
  assert.equal(l.first_running_ms, T0 + 4000);
  assert.equal((await token(m)).issued_ms, T0 + 4000);
});

test("first running: another provider id, a revoked token, or a launch past issued changes nothing", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  assert.equal(await recordFirstRunning(w.db, m, 1, "pod9", T0 + 1), "kept");
  assert.equal((await launch(m)).outcome, "creating");
  await w.db.run(`UPDATE boot_tokens SET used_ms = ? WHERE machine_id = ?`, [T0, m]);
  assert.equal(await recordFirstRunning(w.db, m, 1, "pod1", T0 + 1), "kept");
  const l = await launch(m);
  assert.deepEqual([l.outcome, l.first_running_ms], ["creating", null], "the launch didn't move without its token's window");
});

test("observation: a read answering for another pod, drift, or an exited pod ends the launch (token revoked first)", async () => {
  for (const [why, setup, reason] of [
    ["another pod's answer", () => (rp.override = { providerMachineId: "pod-other" }), "provider-facts"],
    ["another machine's name", () => (rp.override = { machineId: null }), "provider-facts"],
    ["another image", () => (rp.override = { state: "running", image: "evil:latest" }), "provider-facts"],
    ["another entrypoint", () => (rp.override = { state: "running", command: ["sh"] }), "provider-facts"],
    ["an extra env name", () => (rp.override = { state: "running", envNames: [BOOT_ENV, "X"] }), "provider-facts"],
    ["an exposed port", () => (rp.override = { state: "running", exposedPorts: ["22/tcp"] }), "provider-facts"],
    ["an unexpected setting", () => (rp.override = { state: "running", unexpectedSettings: ["ssh:proxy"] }), "provider-facts"],
    ["exited", () => (rp.override = { state: "terminated" }), "pod-exited"],
    ["failed", () => (rp.override = { state: "failed" }), "pod-exited"],
  ] as const) {
    rp.override = {};
    const m = await machine();
    await launchContainer(env(), req(m));
    setup();
    const revoked = watchRevocation(m);
    assert.equal(await observeContainer(env(), m, 1), "ended", why);
    const l = await launch(m);
    assert.equal(l.terminate_reason, reason, why);
    assert.equal(l.first_running_ms, null, why);
    assert.ok(revoked.length > 0 && revoked.every(Boolean), why);
  }
  // still provisioning, or the read unavailable: nothing changes
  rp.override = {};
  const m = await machine();
  await launchContainer(env(), req(m));
  assert.equal(await observeContainer(env(), m, 1), "pending");
  rp.statusFails = true;
  assert.equal(await observeContainer(env(), m, 1), "unavailable");
  assert.equal((await launch(m)).outcome, "creating");
});

// ================================================================ the connect watchdog

test("connect watchdog: not enrolled 120 s after first running: revoked, then ended; terminated and the accrual closed only once the pod is gone", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  rp.run("pod1");
  w.clock.t = T0 + 30_000;
  await observeContainer(env(), m, 1);
  w.clock.t = T0 + 30_000 + 120_000 - 1;
  assert.equal(await runContainerWatchdog(env()), 0);
  w.clock.t = T0 + 30_000 + 120_000;
  assert.equal(CONNECT_WINDOW_MS, 120_000);
  rp.failTerminates = 1;
  const revoked = watchRevocation(m);
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.deepEqual(revoked, [true]);
  let l = await launch(m);
  assert.deepEqual([l.outcome, l.terminate_reason], ["terminate", "connect-deadline"], "the provider failed: not confirmed");
  assert.equal((await accruals(m))[0]!.end_ms, null);
  w.clock.t += 60_000;
  assert.equal(await runContainerWatchdog(env()), 1);
  l = await launch(m);
  assert.equal(l.outcome, "terminated");
  assert.equal((await accruals(m))[0]!.end_ms, w.clock.t);
});

test("create deadline: a pod never seen running is ended at 10 minutes", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  assert.equal(await runContainerWatchdog(env()), 1);
  const l = await launch(m);
  assert.deepEqual([l.outcome, l.terminate_reason], ["terminated", "create-deadline"]);
});

test("create deadline: the alert names the pod and the provider's last word on it (state and status word only)", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  const lines: string[] = [];
  const e = () => ({ ...env(), alert: (l: string) => lines.push(l) });
  // (the provider's status string as it reports it, with characters a log line mustn't carry)
  rp.override = { state: "provisioning", rawStatus: "PENDING image pull\n\u001b[0m; key=SECRET-ish/../" };
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  assert.equal(await runContainerWatchdog(e()), 1);
  assert.deepEqual(lines, [`control: alert: launch ${m}/1 (pod pod1) reached its create deadline with no enroll from its agent; the provider says provisioning (PENDINGimagepull0mkeySECRET-ish.)`], "cleaned to [A-Za-z0-9_.-] and cut at 32");
  assert.equal((await launch(m)).terminate_reason, "create-deadline");
});

/** A launch run to its create deadline with the provider's status overridden: the watchdog's alert lines. */
async function deadlineAlert(override: Partial<ProviderMachineStatus>): Promise<{ m: string; lines: string[] }> {
  const m = await machine();
  await launchContainer(env(), req(m));
  const lines: string[] = [];
  rp.override = override;
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  await runContainerWatchdog({ ...env(), alert: (l: string) => lines.push(l) });
  rp.override = {};
  return { m, lines };
}
const deadlineLine = (m: string, said: string) => `control: alert: launch ${m}/1 (pod pod1) reached its create deadline with no enroll from its agent; the provider says ${said}`;

test("create deadline: a pod running at the provider whose agent never enrolled says running", async () => {
  const { m, lines } = await deadlineAlert({ state: "running", rawStatus: "RUNNING" });
  assert.deepEqual(lines, [deadlineLine(m, "running (RUNNING)")]);
});

test("create deadline: a status naming another pod reads unavailable", async () => {
  const other = await deadlineAlert({ providerMachineId: "pod999" });
  assert.deepEqual(other.lines, [deadlineLine(other.m, "unavailable")]);
});

test("create deadline: the diagnostic is best effort: a status read that throws reads unavailable, and the launch is still claimed and ended (SEC on #726)", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  const lines: string[] = [];
  let reads = 0;
  rp.duringStatus = () => {
    if (reads++ === 0) throw new Error("injected status failure");
  };
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  assert.equal(await runContainerWatchdog({ ...env(), alert: (l: string) => lines.push(l) }), 1);
  rp.duringStatus = null;
  assert.deepEqual(lines, [deadlineLine(m, "unavailable")]);
  const l = await launch(m);
  assert.deepEqual([l.outcome, l.terminate_reason], ["terminated", "create-deadline"]);
});

test("create deadline: the provider is read only after the claim is written, so no enroll can overtake it (Codex final round on #726, 1)", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  const e = env();
  const batch = e.db.batch.bind(e.db);
  let claimed = false;
  e.db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
    const r = await batch(stmts);
    if (stmts.some((x) => x.sql.includes("THEN 'terminate' ELSE outcome END"))) claimed = true;
    return r;
  }) as typeof e.db.batch;
  const seenAtRead: boolean[] = [];
  rp.duringStatus = () => void seenAtRead.push(claimed);
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  const lines: string[] = [];
  assert.equal(await runContainerWatchdog({ ...e, alert: (l: string) => lines.push(l) }), 1);
  rp.duringStatus = null;
  assert.ok(seenAtRead.length > 0 && seenAtRead.every(Boolean), `every status read after the claim: ${seenAtRead}`);
  assert.equal((await token(m)).used_ms, T0 + CREATE_DEADLINE_MS, "the token was revoked by the claim");
  assert.equal(lines.length, 1);
});

test("create deadline: with no room left in the tick, the alert reads no status and every due launch is still claimed (Codex final round on #726, 2)", async () => {
  const a = await machine();
  const b = await machine();
  await launchContainer(env(), req(a));
  await launchContainer(env(), req(b));
  const lines: string[] = [];
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  let reads = 0;
  rp.duringStatus = () => void reads++;
  assert.equal(await runContainerWatchdog({ ...env(rp, WATCHDOG_BUDGET_MS - 1000), alert: (l: string) => lines.push(l) }), 2);
  rp.duringStatus = null;
  const pods = [(await launch(a)).provider_machine_id!, (await launch(b)).provider_machine_id!];
  assert.deepEqual([...lines].sort(), [deadlineLine(a, "unavailable").replace("pod pod1", `pod ${pods[0]}`), deadlineLine(b, "unavailable").replace("pod pod1", `pod ${pods[1]}`)].sort());
  // (the only status reads are the terminations' own confirmations, one per pod: none for the alerts)
  assert.equal(reads, 2);
  for (const m of [a, b]) assert.equal((await launch(m)).terminate_reason, "create-deadline");
});

test("create deadline: the alert's status read never holds up the ends: a slow read and the next due launch are still ended in the same tick (Codex at f9732d1)", async () => {
  const a = await machine();
  const b = await machine();
  await launchContainer(env(), req(a));
  await launchContainer(env(), req(b));
  // (6 s left in the tick; each end takes 2.5 s; the first alert's read takes 4 s, answering well after both ends: a
  // watchdog that waited for it would spend 6.5 s and leave the second launch to the next tick)
  let spent = 0;
  let reads = 0;
  const gate = new Promise<void>((res) => setTimeout(res, 200));
  const status = rp.status.bind(rp);
  const terminate = rp.terminate.bind(rp);
  rp.status = async (id: string) => {
    if (reads++ === 0) { await gate; spent += 4000; }
    return status(id);
  };
  rp.terminate = async (id: string) => {
    spent += 2500;
    await terminate(id);
  };
  const lines: string[] = [];
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  const e = { ...env(), elapsedMs: () => WATCHDOG_BUDGET_MS - 6000 + spent, alert: (l: string) => lines.push(l) };
  assert.equal(await runContainerWatchdog(e), 2);
  // (the run returns only once the slow read is done and its alert written)
  const atReturn = [...lines];
  for (const m of [a, b]) {
    const l = await launch(m);
    assert.deepEqual([l.outcome, l.terminate_reason], ["terminated", "create-deadline"], m);
  }
  // (the first launch taken, whichever it is, got its slow read's word; the second had no room left for a read)
  assert.equal(atReturn.length, 2, "both alerted, the first read awaited before the run returned");
  assert.deepEqual(atReturn.map((l) => l.endsWith("says unavailable")).sort(), [false, true], atReturn.join("\n"));
});

test("create deadline: a state the adapter doesn't know reads unknown, never a JavaScript value (Codex backlog on #726)", async () => {
  const { m, lines } = await deadlineAlert({ state: Object.prototype.toString as never, rawStatus: "toString" });
  assert.deepEqual(lines, [deadlineLine(m, "unknown (toString)")]);
});

test("create deadline: a failing alert sink still leaves the launch claimed and ended", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  assert.equal(await runContainerWatchdog({ ...env(), alert: () => { throw new Error("log down"); } }), 1);
  assert.deepEqual([(await launch(m)).outcome, (await launch(m)).terminate_reason], ["terminated", "create-deadline"]);
});

test("create deadline: alerted once: a claimed launch revisited on a later tick isn't alerted again", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  const lines: string[] = [];
  // (the provider's status can't be read: the claim is written, but the pod can't be confirmed gone)
  rp.statusFails = true;
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  await runContainerWatchdog({ ...env(), alert: (l: string) => lines.push(l) });
  assert.equal((await launch(m)).outcome, "terminate", "claimed, not yet confirmed gone");
  w.clock.t += 60_000;
  await runContainerWatchdog({ ...env(), alert: (l: string) => lines.push(l) });
  assert.deepEqual(lines.filter((l) => l.includes("reached its create deadline")), [deadlineLine(m, "unavailable")]);
  rp.statusFails = false;
});

test("create deadline: an empty provider status word reads none", async () => {
  const { m, lines } = await deadlineAlert({ state: "provisioning", rawStatus: "" });
  assert.deepEqual(lines, [deadlineLine(m, "provisioning (none)")]);
});

test("a claim is won once: two attempts from the same version call the provider once", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  const l = await launch(m);
  const r = { machine_id: m, incarnation: 1, provider_machine_id: "pod1", watchdog_version: l.watchdog_version, outcome: "creating", created_ms: T0 };
  const [a, b] = await Promise.all([terminateContainerAttempt(env(), r, "abort"), terminateContainerAttempt(env(), r, "abort")]);
  assert.deepEqual([a, b].sort(), [false, true]);
  assert.deepEqual(rp.terminated, ["pod1"]);
  // an enrolled or terminated launch isn't claimed here
  const done = await launch(m);
  assert.equal(await terminateContainerAttempt(env(), { ...r, watchdog_version: done.watchdog_version }, "abort"), false);
  await abandonContainer(env(), m, 1, "create-failed");
  assert.deepEqual(rp.terminated, ["pod1"]);
});

test("the watchdogs keep to their mode; the container search is a range scan of the due index, nothing sorted", async () => {
  const m = await machine();
  await launchContainer(env(), req(m));
  w.clock.t = T0 + CREATE_DEADLINE_MS;
  // the VM watchdog never touches a container launch
  assert.equal(await runVmWatchdog({ db: w.db, now: w.clock.t, vm: null, elapsedMs: () => 0 }), 0);
  assert.equal((await launch(m)).outcome, "creating");
  const plan = (w.db.raw.prepare(`EXPLAIN QUERY PLAN ${CONTAINER_WATCHDOG_SELECT}`).all(w.clock.t, WATCHDOG_BATCH) as Array<{ detail: string }>).map((p) => p.detail);
  assert.ok(plan.some((d) => /^SEARCH v USING (COVERING )?INDEX launches_next \(next_ms<\?\)$|^SEARCH v USING (COVERING )?INDEX launches_next \(next_ms>\? AND next_ms<\?\)$/.test(d)), JSON.stringify(plan));
  assert.ok(plan.every((d) => !/\bSCAN\b|TEMP B-TREE/.test(d)), JSON.stringify(plan));
  // the budget: no claim once it's spent
  assert.equal(await runContainerWatchdog(env(rp, 60_000)), 0);
  assert.equal(await runContainerWatchdog(env()), 1);
  // and the container watchdog never touches a VM launch, due or not
  const v = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, ?, ?, ?, 'shadeform', 'L4', 1, 'X', 'starting', 1, ?)`,
      v, w.projectId, allocationId, memberId, T0,
    ),
    stmt(
      `INSERT INTO launches (machine_id, incarnation, mode, account_kind, provider, nonce_sha256, boot_script_sha256, agent_sha256, outcome, terminate_reason, next_ms, created_ms)
       VALUES (?, 1, 'vm', 'platform', 'shadeform', ?, ?, ?, 'terminate', 'abort', ?, ?)`,
      v, AGENT, AGENT, AGENT, T0, T0,
    ),
  ]);
  const before = (await w.db.all(`SELECT * FROM launches WHERE machine_id = ?`, [v])).map((r) => ({ ...(r as object) }));
  assert.equal(await runContainerWatchdog(env()), 0);
  // a full batch of VM launches due earlier takes none of the container watchdog's places
  for (let i = 0; i < WATCHDOG_BATCH; i++) {
    const x = newId("machine");
    await w.db.batch([
      stmt(
        `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms) VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, ?, ?, ?, 'shadeform', 'L4', 1, 'X', 'starting', 1, ?)`,
        x, w.projectId, allocationId, memberId, T0,
      ),
      stmt(
        `INSERT INTO launches (machine_id, incarnation, mode, account_kind, provider, nonce_sha256, boot_script_sha256, agent_sha256, outcome, terminate_reason, next_ms, created_ms) VALUES (?, 1, 'vm', 'platform', 'shadeform', ?, ?, ?, 'terminate', 'abort', ?, ?)`,
        x, AGENT, AGENT, AGENT, T0, T0,
      ),
    ]);
  }
  const c = await machine();
  await launchContainer(env(), req(c));
  w.clock.t = T0 + 2 * CREATE_DEADLINE_MS;
  assert.equal(await runContainerWatchdog(env()), 1);
  assert.equal((await launch(c)).terminate_reason, "create-deadline");
  assert.deepEqual((await w.db.all(`SELECT * FROM launches WHERE machine_id = ?`, [v])).map((r) => ({ ...(r as object) })), before);
});

/** The db, with every termination claim batch failing `n` times (the first statement moves the launch to terminate). */
function failingClaims(n: number): ContainerEnv["db"] {
  const db = w.db;
  return {
    all: (sql, params) => db.all(sql, params),
    run: (sql, params) => db.run(sql, params),
    batch: (ss) => (ss[0]?.sql.includes("THEN 'terminate'") && n-- > 0 ? Promise.reject(new Error("write lost")) : db.batch(ss)),
  };
}

test("next-offer only once the refused launch's end is durable: with every claim failing it is unknown (the token still pending), with a claim won it is next-offer (the token used)", async () => {
  rp.mode = "definitive";
  rp.refusal = "no_capacity";
  const m = await machine();
  assert.equal(await launchContainer({ ...env(), db: failingClaims(Infinity) }, req(m)), "unknown");
  assert.equal((await launch(m)).outcome, "creating");
  assert.equal((await token(m)).used_ms, null, "the token isn't revoked, so no second offer may start");
  const m2 = await machine();
  assert.equal(await launchContainer({ ...env(), db: failingClaims(1) }, req(m2)), "next-offer", "the second claim try wins");
  assert.notEqual((await token(m2)).used_ms, null);
});

test("Codex HOLD 2/3 (r2): next-offer only once the refused launch reads terminated; abandoned only once its claim is written", async () => {
  // a capacity refusal with the pod list unreadable: the claim is won (the token revoked) but the
  // pods can't be confirmed gone, so the launch is still terminate and its machine still holds the allocation
  rp.mode = "definitive";
  rp.refusal = "no_capacity";
  rp.listFails = true;
  const m = await machine();
  assert.equal(await launchContainer(env(), req(m)), "unknown");
  assert.equal((await launch(m)).outcome, "terminate");
  assert.notEqual((await token(m)).used_ms, null, "the token is revoked all the same");
  rp.listFails = false;
  const m2 = await machine();
  assert.equal(await launchContainer(env(), req(m2)), "next-offer", "with the list readable, absence is confirmed");
  assert.equal((await launch(m2)).outcome, "terminated");
  // a definitive refusal that isn't next-offer (a rate limit) with every claim failing: not abandoned
  rp.refusal = "rate_limited";
  const m3 = await machine();
  assert.equal(await launchContainer({ ...env(), db: failingClaims(Infinity) }, req(m3)), "unknown");
  assert.equal((await launch(m3)).outcome, "creating");
  assert.equal((await token(m3)).used_ms, null);
  const m4 = await machine();
  assert.equal(await launchContainer(env(), req(m4)), "abandoned", "with the claim written, it is abandoned");
});

/** The db, with every final "terminated" write failing. */
function failingFinal(): ContainerEnv["db"] {
  const db = w.db;
  return {
    all: (sql, params) => db.all(sql, params),
    run: (sql, params) => db.run(sql, params),
    batch: (ss) => (ss[0]?.sql.includes("SET outcome = 'terminated'") ? Promise.reject(new Error("write lost")) : db.batch(ss)),
  };
}

test("Codex HOLD 1 (r3): a failed final write doesn't reject the launch: capacity is unknown, a rate limit abandoned, and the watchdog finishes it", async () => {
  rp.mode = "definitive";
  for (const [refusal, outcome] of [["no_capacity", "unknown"], ["rate_limited", "abandoned"]] as const) {
    rp.refusal = refusal;
    const m = await machine();
    assert.equal(await launchContainer({ ...env(), db: failingFinal() }, req(m)), outcome, refusal);
    assert.equal((await launch(m)).outcome, "terminate", "claimed, not yet marked terminated");
    assert.notEqual((await token(m)).used_ms, null, "the token is revoked");
    assert.equal(await runContainerWatchdog(env()), 1, "still due: the watchdog retries it");
    assert.equal((await launch(m)).outcome, "terminated");
  }
});

test("Codex HOLD 1 (r4): a stop committed while the create is pending ends the start: a capacity refusal then is abandoned, never next-offer", async () => {
  rp.mode = "definitive";
  rp.refusal = "no_capacity";
  const m = await machine();
  rp.duringLaunch = () =>
    w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'member-stop', watchdog_version = watchdog_version + 1 WHERE machine_id = ? AND mode = 'container'`, [m]);
  assert.equal(await launchContainer(env(), req(m)), "abandoned");
  const r = (await w.db.all<{ outcome: string; terminate_reason: string }>(`SELECT outcome, terminate_reason FROM launches WHERE machine_id = ?`, [m]))[0]!;
  assert.deepEqual([r.outcome, r.terminate_reason], ["terminated", "member-stop"]);
  rp.duringLaunch = null;
  const m2 = await machine();
  assert.equal(await launchContainer(env(), req(m2)), "next-offer", "without the stop, the refusal's own end is next-offer");
});

test("Codex HOLD 3 (r5): a stop whose cleanup completed before the refusal returned: abandoned, never unknown, never next-offer", async () => {
  rp.mode = "definitive";
  rp.refusal = "no_capacity";
  const m = await machine();
  rp.duringLaunch = () =>
    w.db.run(`UPDATE launches SET outcome = 'terminated', terminate_reason = 'member-stop', terminated_ms = ?, next_ms = NULL, watchdog_version = watchdog_version + 1 WHERE machine_id = ? AND mode = 'container'`, [w.clock.t, m]);
  assert.equal(await launchContainer(env(), req(m)), "abandoned");
  assert.equal((await launch(m)).outcome, "terminated");
});

/** A member's stop of machine `m` (incarnation 1), as the stop route asks it of a starting machine whose launch is ending. */
const memberStop = (m: string) =>
  stopOne(w.db, { id: m, incarnation: 1, state: "starting", outcome: "terminate", launch_mode: "container" } as never, w.clock.t, false, false);

test("Codex at 2c60b1a (1): a stop asked while a refused create's own end is in flight is recorded and ends the start: abandoned, never next-offer", async () => {
  rp.mode = "definitive";
  rp.refusal = "no_capacity";
  const m = await machine();
  // (the refusal's claim (create-failed) is written; the stop comes before the launch reads terminated)
  let stopped: boolean | null = null;
  const db = w.db;
  const e: ContainerEnv = {
    ...env(),
    db: {
      all: (sql, params) => db.all(sql, params),
      run: (sql, params) => db.run(sql, params),
      batch: async (ss) => {
        if (stopped === null && ss[0]?.sql.includes("SET outcome = 'terminated'")) stopped = await memberStop(m);
        return db.batch(ss);
      },
    },
  };
  assert.equal(await launchContainer(e, req(m)), "abandoned");
  assert.equal(stopped, true, "the stop was recorded, while the machine was starting");
  assert.equal((await launch(m)).terminate_reason, "create-failed");
  assert.equal((await w.db.all(`SELECT 1 FROM machine_stops WHERE machine_id = ?`, [m])).length, 1);
  // (once the machine has failed, a stop is too late for this start: nothing written)
  assert.equal(await memberStop(m), false);
  const m2 = await machine();
  assert.equal(await launchContainer(env(), req(m2)), "next-offer", "with no stop, the refusal's own end is next-offer");
  // (a stop after that start's machine failed is too late for it, though none was recorded: nothing written)
  assert.equal(await memberStop(m2), false);
  assert.equal((await w.db.all(`SELECT 1 FROM machine_stops WHERE machine_id = ?`, [m2])).length, 0);
});

test("Codex at f590d0a (1): a stop that read the launch as creating, written after the refusal's claim, is still recorded and ends the start: abandoned", async () => {
  rp.mode = "definitive";
  rp.refusal = "no_capacity";
  const m = await machine();
  let stopped: boolean | null = null;
  const db = w.db;
  const e: ContainerEnv = {
    ...env(),
    db: {
      all: (sql, params) => db.all(sql, params),
      run: (sql, params) => db.run(sql, params),
      batch: async (ss) => {
        // (the stop read the launch before the refusal's claim: its row says creating)
        if (stopped === null && ss[0]?.sql.includes("SET outcome = 'terminated'")) {
          stopped = await stopOne(w.db, { id: m, incarnation: 1, state: "starting", outcome: "creating", launch_mode: "container" } as never, w.clock.t, false, false);
        }
        return db.batch(ss);
      },
    },
  };
  assert.equal(await launchContainer(e, req(m)), "abandoned");
  assert.equal(stopped, true);
  assert.equal((await w.db.all(`SELECT 1 FROM machine_stops WHERE machine_id = ?`, [m])).length, 1);
});

test("Codex at 2c60b1a (2): a stop completed before the create returned, then a reply naming a pod (created, or refused as drift): abandoned once that pod reads terminated", async () => {
  for (const mode of ["ok", "rejected"] as const) {
    rp.mode = mode;
    const m = await machine();
    rp.duringLaunch = () =>
      w.db.run(`UPDATE launches SET outcome = 'terminated', terminate_reason = 'member-stop', terminated_ms = ?, next_ms = NULL, watchdog_version = watchdog_version + 1 WHERE machine_id = ? AND mode = 'container'`, [w.clock.t, m]);
    assert.equal(await launchContainer(env(), req(m)), "abandoned", mode);
    rp.duringLaunch = null;
    assert.equal((await launch(m)).outcome, "terminated");
    assert.ok([...rp.pods.values()].every((p) => p.machineId !== m), "the late pod was ended by its id");
    // (a pod that can't be confirmed gone, and can't be handed over to a launch already terminated, is reported: HeldPodsUnknown)
    const m2 = await machine();
    rp.duringLaunch = () =>
      w.db.run(`UPDATE launches SET outcome = 'terminated', terminate_reason = 'member-stop', terminated_ms = ?, next_ms = NULL, watchdog_version = watchdog_version + 1 WHERE machine_id = ? AND mode = 'container'`, [w.clock.t, m2]);
    rp.statusFails = true;
    await assert.rejects(launchContainer(env(), req(m2)), HeldPodsUnknown, mode);
    rp.statusFails = false;
    rp.duringLaunch = null;
  }
});

test("Codex via #476: a slow create answering RUNNING after the member's stop and the watchdog ended its launch, whose own cleanup then fails, is ended by the minute's orphan sweep by its id: alerted, never billed to the member", async () => {
  const m = await machine();
  // (while the create is pending: the member's stop, then the watchdog finalizing it: the launch terminated, its boot
  // token revoked, all before any pod exists)
  const seen: unknown[] = [];
  rp.duringLaunch = async () => {
    rp.duringLaunch = null;
    // (the stop route's own path: the machine's stop row as read now, its launch creating)
    seen.push(await stopOne(w.db, (await stopRowOf(w.db, m))!, w.clock.t, false, false));
    w.clock.t += 1;
    seen.push(await runContainerWatchdog(env()));
    seen.push((await launch(m)).outcome, (await token(m)).used_ms !== null);
  };
  const hook = rp.duringLaunch;
  rp.duringLaunch = () => hook().catch((e: unknown) => { seen.push(`threw: ${String(e)}`); throw e; });
  // (the create then answers with a RUNNING pod, and every terminate the start's own cleanup tries fails)
  rp.createState = "running";
  rp.terminateFaults = ["throw", "throw", "throw", "throw"];
  const outcome = await launchContainer(env(), req(m)).then((o) => o, (e: unknown) => e);
  rp.createState = "provisioning";
  rp.terminateFaults = [];
  // (the stop recorded while starting, one launch finalized by the watchdog: terminated, its token revoked)
  assert.deepEqual(seen, [true, 1, "terminated", true]);
  const late = [...rp.pods.values()].filter((p) => p.machineId === m);
  assert.equal(late.length, 1, `the late pod is still there after the start's cleanup failed (${String(outcome)})`);
  const podId = late[0]!.providerMachineId;
  assert.equal(late[0]!.state, "running");
  assert.ok(rp.terminated.includes(podId), "the start's own cleanup tried to end the late pod by its id");
  // (the next scheduled sweep, at most a minute on: the pod of a terminated launch is ended by its id, and the alert
  // names that pod and the reason)
  w.clock.t += 60_000;
  const before = rp.terminated.length;
  const alerts: string[] = [];
  assert.equal(await runContainerSweep({ ...env(), alert: (line) => void alerts.push(line) }), 1);
  assert.ok(![...rp.pods.values()].some((p) => p.machineId === m), "the sweep ended the late pod");
  assert.deepEqual(rp.terminated.slice(before), [podId], "ended by its id");
  assert.ok(alerts.some((l) => l.includes(`orphan pod ${podId} `) && l.includes("launch-terminated")), alerts.join("\n"));
  // (never the member's cost: no accrual was ever opened for it, and the ledger, run past the sweep, charges no compute)
  assert.deepEqual(await w.db.all(`SELECT 1 FROM machine_accruals WHERE machine_id = ?`, [m]), []);
  w.clock.t += 5 * 60_000;
  await accrueAll(w.db, w.clock.t);
  assert.deepEqual(await w.db.all(`SELECT 1 FROM ledger_entries WHERE machine_id = ? AND kind = 'compute'`, [m]), []);
});

test("Codex HOLD 2 (r5): a create reply whose id isn't a provider id is unknown: the launch stays creating, its token pending, due at the create deadline", async () => {
  for (const id of [" ", "", "has space", "x".repeat(300)]) {
    const m = await machine();
    const ok = rp.launch.bind(rp);
    rp.launch = async (spec) => (await ok(spec), { providerMachineId: id });
    assert.equal(await launchContainer(env(), req(m)), "unknown", JSON.stringify(id));
    rp.launch = ok;
    assert.equal((await launch(m)).outcome, "creating");
    assert.equal((await token(m)).used_ms, null);
  }
});

test("Codex HOLD 1 (r6): a refused create whose error names a malformed id is unknown; the watchdog finds the pod by its name at the create deadline", async () => {
  for (const bad of [" ", "has space"]) {
    const m = await machine();
    let made = "";
    rp.launch = async (spec) => {
      made = rp.pod(spec.machineId, "running", spec.name); // (the pod exists, by its name)
      throw new ProviderError("runpod", "spec_mismatch", "drift", null, null, bad); // (the only id it names is malformed)
    };
    assert.equal(await launchContainer(env(), req(m)), "unknown", JSON.stringify(bad));
    assert.equal((await launch(m)).outcome, "creating");
    assert.equal((await token(m)).used_ms, null);
    w.clock.t += CREATE_DEADLINE_MS;
    assert.equal(await runContainerWatchdog(env()), 1);
    assert.equal((await launch(m)).outcome, "terminated");
    assert.ok(rp.terminated.includes(made) && !rp.pods.has(made), "the pod found by its name is ended");
  }
});

test("Codex HOLD 1 (r7): a refusal naming a malformed id beside a valid one ends the valid one by its id (in either order), never leaving it running", async () => {
  for (const order of ["blank-first", "valid-first"] as const) {
    const m = await machine();
    let made = "";
    rp.launch = async () => {
      made = rp.pod("renamed"); // (renamed: no list finds it by the launch's name; only its id ends it)
      const ids = order === "blank-first" ? [" ", made] : [made, " "];
      throw new ProviderError("runpod", "spec_mismatch", "drift", null, null, ids[0]!, null, null, ids.slice(1));
    };
    assert.equal(await launchContainer(env(), req(m)), "unknown", order);
    assert.equal((await launch(m)).outcome, "creating", `${order}: the allocation stays held`);
    // the watchdog ends the renamed pod by its kept id at the deadline
    w.clock.t += CREATE_DEADLINE_MS;
    await runContainerWatchdog(env());
    assert.ok(rp.terminated.includes(made) && !rp.pods.has(made), `${order}: the valid id is ended`);
  }
});

test("Codex HOLD 1 (r8): a refusal naming a blank id and a valid one: unknown, the allocation held; at the deadline the watchdog ends both pods (the valid by id, the other by name)", async () => {
  for (const order of ["blank-first", "valid-first"] as const) {
    const m = await machine();
    let known = "";
    let named = "";
    rp.launch = async (spec) => {
      known = rp.pod("renamed"); // (renamed: only its id ends it)
      named = rp.pod(spec.machineId, "running", spec.name); // (reported with a blank id: only its name finds it)
      const ids = order === "blank-first" ? [" ", known] : [known, " "];
      throw new ProviderError("runpod", "spec_mismatch", "drift", null, null, ids[0]!, null, null, ids.slice(1));
    };
    assert.equal(await launchContainer(env(), req(m)), "unknown", order);
    assert.equal((await launch(m)).outcome, "creating", order);
    assert.equal((await token(m)).used_ms, null, order);
    w.clock.t += CREATE_DEADLINE_MS;
    await runContainerWatchdog(env());
    assert.ok(!rp.pods.has(known) && !rp.pods.has(named), `${order}: both pods ended`);
    assert.equal((await launch(m)).outcome, "terminated", order);
  }
});

test("Codex (r9, via #159): a malformed id beside a renamed pod's valid one, with the cleanup write and the terminate both failing: the id is never lost (HeldPodsUnknown names it)", async () => {
  const m = await machine();
  let known = "";
  rp.launch = async () => {
    known = rp.pod("renamed");
    throw new ProviderError("runpod", "spec_mismatch", "drift", null, null, " ", null, null, [known]);
  };
  rp.failTerminates = 1;
  const db = w.db;
  const failCleanup: ContainerEnv["db"] = {
    all: (sql, params) => db.all(sql, params),
    run: (sql, params) => db.run(sql, params),
    batch: (ss) => (ss[0]?.sql.includes("INSERT INTO launch_cleanup") ? Promise.reject(new Error("write lost")) : db.batch(ss)),
  };
  await assert.rejects(launchContainer({ ...env(), db: failCleanup }, req(m)), (e) => e instanceof HeldPodsUnknown && e.providerMachineIds.includes(known));
  assert.ok(rp.pods.has(known), "still running, and named in the error for the caller to keep");
  assert.equal((await launch(m)).outcome, "creating", "the allocation stays held");
  // with the write working, the renamed pod is kept for the watchdog
  rp.launch = async () => {
    known = rp.pod("renamed");
    throw new ProviderError("runpod", "spec_mismatch", "drift", null, null, " ", null, null, [known]);
  };
  const m2 = await machine();
  assert.equal(await launchContainer(env(), req(m2)), "unknown");
  assert.deepEqual((await w.db.all<{ provider_machine_id: string }>(`SELECT provider_machine_id FROM launch_cleanup WHERE machine_id = ?`, [m2])).map((r) => r.provider_machine_id), [known]);
});

test("Codex HOLD 2 (r9, r10): cleanup writes that fail twice are tried again: the renamed pod's id is kept, and the watchdog ends it by id at the deadline", async () => {
  const m = await machine();
  let known = "";
  rp.launch = async () => {
    known = rp.pod("renamed");
    throw new ProviderError("runpod", "spec_mismatch", "drift", null, null, " ", null, null, [known]);
  };
  rp.terminateFaults = ["early"]; // (an immediate terminate would return without ending it)
  let fails = 2; // (as many as the abandon path survives: its two claim writes)
  const db = w.db;
  const flaky: ContainerEnv["db"] = {
    all: (sql, params) => db.all(sql, params),
    run: (sql, params) => db.run(sql, params),
    batch: (ss) => (ss[0]?.sql.includes("INSERT INTO launch_cleanup") && fails-- > 0 ? Promise.reject(new Error("write lost")) : db.batch(ss)),
  };
  assert.equal(await launchContainer({ ...env(), db: flaky }, req(m)), "unknown");
  assert.deepEqual((await w.db.all<{ provider_machine_id: string }>(`SELECT provider_machine_id FROM launch_cleanup WHERE machine_id = ?`, [m])).map((r) => r.provider_machine_id), [known]);
  w.clock.t += CREATE_DEADLINE_MS;
  rp.terminateFaults = [];
  await runContainerWatchdog(env());
  assert.ok(!rp.pods.has(known), "the renamed pod is ended by its kept id");
});

test("byok: a launch on the organization's key, as admitted (version 2), is created on that key and its intent pins exactly it", async () => {
  const f = await byokFixture("ok", 2);
  const m = await f.machine();
  assert.equal(await launchContainer(f.orgEnv(), f.orgReq(m)), "created");
  const l = (await w.db.all<Record<string, unknown>>(`SELECT credential_kind, account_kind, credential_id, credential_version FROM launches WHERE machine_id = ?`, [m]))[0];
  assert.deepEqual({ ...l }, { credential_kind: "org", account_kind: "org", credential_id: f.credId, credential_version: 2 });
  assert.deepEqual([f.org.specs.length, rp.specs.length, f.oursCalls.length], [1, 0, 0], "one create, on the organization's key");
});

test("the pin: the key on file at another version (a fault) is unavailable with an alert, never opened; a removed key is gone (sec2 on #207)", async () => {
  const f = await byokFixture();
  const m = await f.machine();
  assert.equal(await launchContainer(f.orgEnv(), f.orgReq(m)), "created");
  const alerts: string[] = [];
  const e = (): ContainerEnv => ({ ...f.orgEnv(), alert: (line) => alerts.push(line) });
  f.opened.length = 0;
  const calls = () => [f.org.specs.length, f.org.terminated.length, f.opened.length, f.oursCalls.length];
  const before = calls();
  // (the row moved to version 2 under the launch, as no route allows while it lives)
  await w.db.batch([stmt(`UPDATE provider_credentials SET version = 2 WHERE id = ?`, f.credId)]);
  assert.deepEqual(await resolveProvider(e(), m, 1), { missing: "unavailable" });
  assert.equal(await observeContainer(e(), m, 1), "unavailable", "never read as ended");
  assert.deepEqual(calls(), before, "no key opened, no provider call");
  assert.ok(alerts.length >= 1 && alerts.every((a) => a.includes(m) && a.includes("another version")), JSON.stringify(alerts));
  // (removed: break-glass, gone)
  await w.db.batch([stmt(`DELETE FROM provider_credentials WHERE id = ?`, f.credId)]);
  assert.deepEqual(await resolveProvider(e(), m, 1), { missing: "gone" });
});

test("byok, end to end (sec2 H1 on #207): a start admitted on the organization's key creates its pod on that key, pinned; ours is never called", async () => {
  const f = await byokFixture();
  const email = `${newId("member")}@example.com`;
  // (the project funded from the organization's credit, as the credit writers do: a byok org's budget is its own)
  const orgId = (await w.db.all<{ o: string }>(`SELECT org_id AS o FROM projects WHERE id = ?`, [f.projectId]))[0]!.o;
  await w.db.batch([
    stmt(`UPDATE orgs SET total_credit = total_credit + ? WHERE id = ?`, 200_000_000, orgId),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms) VALUES (?, ?, 'credit', ?, 'TEST', ?)`, newId("creditEvent"), orgId, 200_000_000, T0),
    stmt(`UPDATE projects SET budget = budget + ? WHERE id = ?`, 200_000_000, f.projectId),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, project_id, created_ms) VALUES (?, ?, 'to_project', ?, ?, ?)`, newId("creditEvent"), orgId, 200_000_000, f.projectId, T0),
    // (the offer inside the project's policy: admission checks the offer against it, #114)
    stmt(`UPDATE projects SET policy_json = ? WHERE id = ?`, JSON.stringify({ allowedGpuTypes: ["A40"], allowedProviders: ["runpod"] }), f.projectId),
  ]);
  await addMember(w, email, "member", { projectId: f.projectId, allocation: 100_000_000 });
  await signIn(w, email);
  const userId = (await w.db.all<{ id: string }>(`SELECT id FROM users WHERE email = ?`, [email]))[0]!.id;
  const a = await admitStart(w.db, w.clock.t, {
    userId, projectId: f.projectId, payer: "member", gpuType: "A40", gpuCount: 1,
    listed: { offer: { provider: "runpod", gpuType: "A40", gpuCount: 1, dataCenter: "EU-SE-1", country: "SE", providerCostPerHour: RATE.providerCostPerHour, stock: "high", observedAt: new Date(w.clock.t).toISOString() }, listedAtMs: w.clock.t },
  });
  if (!a.ok || a.credentialKind !== "org") return assert.fail(JSON.stringify(a));
  assert.deepEqual([a.credential, a.rate.marginBps], [{ id: f.credId, version: 1 }, 0]);
  const r = await launchContainer(f.orgEnv(), { ...req(a.machineId), credentialKind: a.credentialKind, credential: a.credential, rate: a.rate });
  assert.equal(r, "created");
  assert.deepEqual([f.org.specs.length, rp.specs.length, f.oursCalls.length], [1, 0, 0], "created on the organization's key; ours never called");
  assert.ok(f.opened.length > 0 && f.opened.every((k) => k === f.KEY));
  assert.deepEqual((await w.db.all<{ i: string; v: number }>(`SELECT credential_id AS i, credential_version AS v FROM launches WHERE machine_id = ?`, [a.machineId])).map((x) => [x.i, x.v]), [[f.credId, 1]]);
});
