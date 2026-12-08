import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { newId, signToken, type AgentClaims, type Key } from "@sbgpu/api";
import type { ProviderMachineStatus, LaunchSpec } from "@sbgpu/providers";
import { machineName, nameFields } from "@sbgpu/providers";
import { stmt, type SqlValue } from "./db.ts";
import { CONNECT_WINDOW_MS, CONTAINER_LIFETIME_SELECT, launchContainer, recordContainerId, recordContainerIntent, recordFirstRunning, runContainerWatchdog, type ContainerEnv, type ContainerProvider } from "./container.ts";
import { ERADICATION_CHECKS } from "./enroll.ts";
import { runContainerLifetime } from "./hard-stop.ts";
import { endSavingStmts, queueSave, runSaveDeadlines } from "./commands.ts";
import { HEARTBEAT_GRACE_MS, HEARTBEAT_LOST_MS, HEARTBEAT_WATCHDOG_BATCH, HEARTBEAT_WATCHDOG_SELECT, SETUP_DEADLINE_MS, runHeartbeatWatchdog, setupStmts } from "./heartbeat.ts";
import { machineView, rowOf, stopOne, stopRowOf } from "./machines.ts";
import { TEAM_LEASE_GRACE_MS, leaseOf, releaseTeamLeaseStmts, runTeamLeaseExpiry, takeTeamLeaseStmts } from "./team-save.ts";
import { LOCK_CHECK_MAX_AGE_MS } from "./team-storage.ts";
import { mockStorage } from "./storage.ts";
import { containerLifetime } from "./jobs.ts";
import { loadAgentPublicKeys, loadAgentSigner } from "./signer.ts";
import { WATCHDOG_BATCH, type JobEnv } from "./vm.ts";
import { ORIGIN, T0, addMember, call, person, signIn, world, type World, nextIncarnation, nextIncarnationStmts } from "./testing/world.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const AGENT = sha("the agent");
const IMAGE = "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404";
const LAUNCHER = ["/opt/sbgpu/launcher", "--boot"];
const BOOT_ENV = "SBGPU_BOOT_TOKEN";
const RATE = { providerCostPerHour: 590_000, marginBps: 3000 };
const LIFE_MS = 8 * 3600_000;

/** A RunPod holding running pods, each showing the launch's shape; terminate removes one, and a missing pod reads terminated. */
class FakeRunPod implements ContainerProvider {
  pods = new Set<string>();
  owner = new Map<string, string>();
  terminated: string[] = [];
  /** Each create's boot token (the pod's env), by pod. */
  tokens = new Map<string, string>();
  n = 0;
  async launch(spec: LaunchSpec): Promise<{ providerMachineId: string }> {
    const id = `pod${++this.n}`;
    this.pods.add(id);
    this.owner.set(id, spec.machineId);
    this.tokens.set(id, spec.bootToken);
    return { providerMachineId: id };
  }
  async status(id: string): Promise<ProviderMachineStatus> {
    if (!this.pods.has(id)) return { provider: "runpod", providerMachineId: id, machineId: null, parsedName: null, state: "terminated" } as ProviderMachineStatus;
    return {
      provider: "runpod", providerMachineId: id, ...nameFields(machineName("test", this.owner.get(id)!, 1)), state: "running", rawStatus: "RUNNING",
      gpuType: "A40", gpuCount: 1, dataCenter: "EU-SE-1", image: IMAGE, diskGb: 20, volumeGb: 0, exposedPorts: [], command: [...LAUNCHER], envNames: [BOOT_ENV],
      unexpectedSettings: [], providerCostPerHour: RATE.providerCostPerHour, observedAt: new Date(T0).toISOString(),
    } as ProviderMachineStatus;
  }
  async terminate(id: string): Promise<void> {
    this.terminated.push(id);
    this.pods.delete(id);
  }
  async listMachines(): Promise<ProviderMachineStatus[]> {
    return [];
  }
}

async function keyPair() {
  const k = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as { privateKey: Key; publicKey: Key };
  const priv = (await crypto.subtle.exportKey("jwk", k.privateKey)) as Record<string, unknown>;
  const pub = (await crypto.subtle.exportKey("jwk", k.publicKey)) as Record<string, unknown>;
  return { priv: { kty: priv.kty, crv: priv.crv, d: priv.d, x: priv.x }, pub: { kty: pub.kty, crv: pub.crv, x: pub.x } };
}
const KP = await keyPair();
const PINS = JSON.stringify({ k1: KP.pub });
const SIGNER = (await loadAgentSigner(JSON.stringify(KP.priv), "k1", PINS))!;
const KEYS = (await loadAgentPublicKeys(PINS))!;

let w: World;
let rp: FakeRunPod;
let memberId: string;
let allocationId: string;
beforeEach(async () => {
  rp = new FakeRunPod();
  w = await world({ agentSigner: async () => SIGNER, agentPublicKeys: async () => KEYS, container: { provider: rp, expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: BOOT_ENV } } });
  memberId = await addMember(w, "m@example.com", "member", { allocation: 0 });
  allocationId = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [memberId]))[0]!.id;
});

const cenv = (): ContainerEnv => ({
  installation: "test",
  db: w.db,
  clock: () => w.clock.t,
  provider: rp,
  expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: BOOT_ENV },
  randomBytes: (n) => randomBytes(n),
  elapsedMs: () => 0,
});
const jenv = (): JobEnv => ({ db: w.db, now: w.clock.t, vm: null, elapsedMs: () => 0 });

/**
 * A container launch taken as far as `upTo`: its intent, id and accrual (#73's batches), first
 * running at T0 + 1000, and, for "enrolled", the writes container enroll makes at `enrollAt` (T0 + 2000 unless given; the
 * token used, the launch enrolled with its first heartbeat due and its lifetime, the machine
 * running). "revoked": the token used by a termination claim instead, never enrolled.
 */
async function container(upTo: "issued" | "enrolled" | "revoked" = "enrolled", enrollAt = T0 + 2000) {
  const machineId = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
      machineId, w.projectId, allocationId, memberId, T0,
    ),
  ]);
  await recordContainerIntent(w.db, { machineId, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(machineId) });
  const pid = `pod-${machineId.slice(-6)}`;
  rp.pods.add(pid);
  assert.equal(await recordContainerId(w.db, machineId, 1, pid), "recorded");
  assert.equal(await recordFirstRunning(w.db, machineId, 1, pid, T0 + 1000), "first");
  if (upTo === "enrolled") {
    const at = enrollAt;
    await w.db.batch([
      stmt(`UPDATE boot_tokens SET used_ms = ? WHERE machine_id = ?`, at, machineId),
      stmt(
        `UPDATE launches SET outcome = 'enrolled', next_ms = NULL, heartbeat_due_ms = ?, max_end_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`,
        at + HEARTBEAT_LOST_MS, at + LIFE_MS, machineId,
      ),
      stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, machineId),
    ]);
  } else if (upTo === "revoked") {
    await w.db.batch([
      stmt(`UPDATE boot_tokens SET used_ms = ? WHERE machine_id = ?`, T0 + 2000, machineId),
      stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'abort', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, T0 + 2000, machineId),
    ]);
  }
  return { machineId, pid };
}

const agentToken = (mch: string) => {
  const iat = Math.floor(w.clock.t / 1000);
  return signToken({ v: 1, kind: "agent", jti: randomBytes(16).toString("base64url"), iat, exp: iat + 3600, mch, inc: 1 } as AgentClaims, SIGNER.privateKey, SIGNER.kid);
};
const iso = (ms: number) => new Date(ms).toISOString();
const report = (over: Record<string, unknown> = {}) => ({
  incarnation: 1,
  uptimeS: 60,
  activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: 12, gpuMemUsedMiB: 1024 },
  idleSince: null,
  save: { state: "idle", lastSavedAt: null, progress: null, error: null, snapshotId: null, dirtyBytes: 0 },
  ...over,
});
async function beat(mch: string, body: unknown = report()) {
  const res = await w.app.fetch(
    new Request(`${ORIGIN}/v1/agent/heartbeat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${await agentToken(mch)}` }, body: JSON.stringify(body) }),
  );
  await Promise.all(w.pending.splice(0));
  return res.status;
}
const launch = async (m: string) => ({ ...(await w.db.all<Record<string, unknown>>(`SELECT outcome, terminate_reason, next_ms, heartbeat_due_ms FROM launches WHERE machine_id = ?`, [m]))[0] });
const hbRows = async (m: string) => (await w.db.all<{ last_ms: number }>(`SELECT last_ms FROM machine_heartbeats WHERE machine_id = ?`, [m])).map((r) => r.last_ms);

// ================================================================ the handler

test("an enrolled container's heartbeat is kept and moves its due time on, as a VM's does", async () => {
  const c = await container();
  w.clock.t = T0 + 30_000;
  assert.equal(await beat(c.machineId), 200);
  assert.deepEqual(await hbRows(c.machineId), [T0 + 30_000]);
  assert.equal((await launch(c.machineId)).heartbeat_due_ms, T0 + 30_000 + HEARTBEAT_LOST_MS);
});

test("a container that never enrolled is refused (401) with nothing written: its window open, or its token revoked by a termination", async () => {
  for (const upTo of ["issued", "revoked"] as const) {
    const c = await container(upTo);
    w.clock.t = T0 + 30_000;
    const before = await launch(c.machineId);
    assert.equal(await beat(c.machineId), 401, upTo);
    assert.deepEqual(await hbRows(c.machineId), [], upTo);
    assert.deepEqual(await launch(c.machineId), before, upTo);
  }
  assert.ok(CONNECT_WINDOW_MS > 0);
});

test("the enroll time (the token's use) bounds a container report's times from below", async () => {
  const c = await container();
  w.clock.t = T0 + 30_000;
  assert.equal(await beat(c.machineId, report({ idleSince: iso(T0 + 1999) })), 400);
  assert.equal(await beat(c.machineId, report({ idleSince: iso(T0 + 2000) })), 200);
});

// ================================================================ the watchdog

test("a container silent past its due time is kept for its grace (Dec 3), then marked heartbeat-lost, revoked and ended by the container watchdog", async () => {
  const c = await container();
  w.clock.t = T0 + 2000 + HEARTBEAT_LOST_MS;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0, "not lost at exactly its due time");
  w.clock.t += 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0, "found silent: kept, not marked");
  assert.deepEqual([(await launch(c.machineId)).outcome, await machineState(c.machineId)], ["enrolled", "running"]);
  const lost = w.clock.t;
  assert.equal(HEARTBEAT_GRACE_MS, 30 * 60_000, "the ruling's 30 minutes (Dec 3)");
  w.clock.t = lost + HEARTBEAT_GRACE_MS - 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0, "within its grace");
  // (kept, its due time moved on (never left due, crowding the watchdog's batch), at most to just before the grace's end)
  assert.equal((await launch(c.machineId)).heartbeat_due_ms, lost + HEARTBEAT_GRACE_MS - 1);
  // (its grace's end is reached exactly: marked at that instant, not a tick later, Codex 6 on #276)
  w.clock.t = lost + HEARTBEAT_GRACE_MS;
  assert.equal(await runHeartbeatWatchdog(jenv()), 1);
  assert.deepEqual([(await launch(c.machineId)).outcome, (await launch(c.machineId)).terminate_reason, (await launch(c.machineId)).next_ms], ["terminate", "heartbeat-lost", w.clock.t]);
  assert.equal(await machineState(c.machineId), "stopping", "the machine leaves running in the mark's own batch");
  const revokedFirst = watchRevocation(c.machineId);
  assert.equal(await runContainerWatchdog(cenv()), 1);
  assert.deepEqual(rp.terminated, [c.pid]);
  assert.deepEqual(revokedFirst, [[true, "stopping"]]);
  assert.equal((await launch(c.machineId)).outcome, "terminated");
  assert.equal(await machineState(c.machineId), "stopped", "stopped once the pod is confirmed gone");
  const acc = (await w.db.all<{ end_ms: number | null }>(`SELECT end_ms FROM machine_accruals WHERE machine_id = ?`, [c.machineId]))[0]!;
  assert.equal(acc.end_ms, w.clock.t, "the accrual closed when the pod was confirmed gone");
});

const machineState = async (m: string) => (await w.db.all<{ state: string }>(`SELECT state FROM machines WHERE id = ?`, [m]))[0]!.state;

/** Records, at each provider terminate, whether the machine's token was used and its machine's state, as committed. */
function watchRevocation(m: string): [boolean, string][] {
  const seen: [boolean, string][] = [];
  const terminate = rp.terminate.bind(rp);
  rp.terminate = async (id) => {
    const t = (await w.db.all<{ used_ms: number | null }>(`SELECT used_ms FROM boot_tokens WHERE machine_id = ?`, [m]))[0]!;
    seen.push([t.used_ms !== null, await machineState(m)]);
    return terminate(id);
  };
  return seen;
}

test("revocation in the claim: a running or saving machine whose launch was marked without moving it leaves for stopping before the provider; stopped once gone", async () => {
  for (const from of ["running", "saving"]) {
    rp = new FakeRunPod();
    const c = await container();
    await w.db.run(`UPDATE machines SET state = ? WHERE id = ?`, [from, c.machineId]);
    // (a mark that left the machine as it was, as a stop path landing later might)
    await w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'abort', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, [w.clock.t, c.machineId]);
    const seen = watchRevocation(c.machineId);
    assert.equal(await runContainerWatchdog(cenv()), 1, from);
    assert.deepEqual(seen, [[true, "stopping"]], from);
    assert.deepEqual([(await launch(c.machineId)).outcome, await machineState(c.machineId)], ["terminated", "stopped"], from);
  }
});

test("revocation leaves a starting machine for the start path (no workspace or page tokens yet), a machine at another incarnation, and a VM's", async () => {
  // a pod never enrolled: ended at its connect deadline; the machine stays starting throughout
  const s = await container("issued");
  w.clock.t = T0 + 1000 + CONNECT_WINDOW_MS + 1;
  const seen = watchRevocation(s.machineId);
  assert.equal(await runContainerWatchdog(cenv()), 1);
  assert.deepEqual(seen, [[true, "starting"]]);
  // (starting until the pod is confirmed gone; then the terminated batch fails it, releasing its liability)
  assert.deepEqual([(await launch(s.machineId)).outcome, await machineState(s.machineId)], ["terminated", "failed"]);
  // the machine moved on to another incarnation: the old launch's end leaves it running
  const o = await container();
  await nextIncarnation(w.db, o.machineId);
  await w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'abort', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, [w.clock.t, o.machineId]);
  assert.equal(await runContainerWatchdog(cenv()), 1);
  assert.deepEqual([(await launch(o.machineId)).outcome, await machineState(o.machineId)], ["terminated", "running"]);
  // the same, with the newer incarnation already stopping: the old launch's end doesn't make it stopped
  const p = await container();
  await w.db.batch(nextIncarnationStmts(p.machineId, "stopping"));
  await w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'abort', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, [w.clock.t, p.machineId]);
  assert.equal(await runContainerWatchdog(cenv()), 1);
  assert.deepEqual([(await launch(p.machineId)).outcome, await machineState(p.machineId)], ["terminated", "stopping"]);
});

test("a heartbeat landing first keeps the container; a machine not running is deferred, not marked", async () => {
  const c = await container();
  w.clock.t = T0 + 2000 + HEARTBEAT_LOST_MS - 1;
  assert.equal(await beat(c.machineId), 200);
  w.clock.t = T0 + 2000 + HEARTBEAT_LOST_MS + 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0);
  assert.equal((await launch(c.machineId)).outcome, "enrolled");
  // the machine stopping (not live): its due time moves 120 s on
  const d = await container();
  await w.db.run(`UPDATE machines SET state = 'stopping' WHERE id = ?`, [d.machineId]);
  w.clock.t = T0 + 2000 + HEARTBEAT_LOST_MS + 10;
  await runHeartbeatWatchdog(jenv());
  assert.deepEqual([(await launch(d.machineId)).outcome, (await launch(d.machineId)).heartbeat_due_ms], ["enrolled", w.clock.t + HEARTBEAT_LOST_MS]);
});

test("a silent agent's pod stopped by its time limit, then held for its final save, is still ended at its grace's end: never kept for the save's deadline and a day's hold (SEC's C1 on #276)", async () => {
  const c = await container();
  const maxEnd = T0 + 2000 + LIFE_MS;
  // (the agent goes silent: found so 10 minutes before the time limit, its grace starts)
  const silentAt = maxEnd - 10 * 60_000;
  await w.db.run(`UPDATE launches SET heartbeat_due_ms = ? WHERE machine_id = ?`, [silentAt - 1, c.machineId]);
  w.clock.t = silentAt;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0, "kept for its grace");
  const lost = (await w.db.all<{ l: number }>(`SELECT heartbeat_lost_ms AS l FROM launches WHERE machine_id = ?`, [c.machineId]))[0]!.l;
  assert.equal(lost, silentAt);
  // (the time limit: stopped with its final save first, which the dead agent never makes)
  w.clock.t = maxEnd;
  assert.equal(await runContainerLifetime(jenv()), 1);
  assert.equal(await machineState(c.machineId), "saving");
  // (its deadline passes: the failed final save is held, as any is)
  w.clock.t = maxEnd + 15 * 60_000;
  await runSaveDeadlines(w.db, w.clock.t);
  assert.equal((await w.db.all(`SELECT 1 FROM save_holds WHERE machine_id = ?`, [c.machineId])).length, 1, "held");
  // (the watchdog still runs the silent agent's grace: just before its end, kept; at its end, ended)
  w.clock.t = lost + HEARTBEAT_GRACE_MS - 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0);
  assert.equal(await machineState(c.machineId), "saving");
  w.clock.t = lost + HEARTBEAT_GRACE_MS + 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 1);
  const l = await launch(c.machineId);
  assert.deepEqual([l.outcome, l.terminate_reason, await machineState(c.machineId)], ["terminate", "heartbeat-lost", "stopping"], "ended at the grace's end, not after a day");
});

test("the time limit alerts a stop it couldn't make (thrown), and makes it on its next run (SEC's N2 on #276)", async () => {
  const c = await container();
  w.clock.t = T0 + 2000 + LIFE_MS;
  const alerts: string[] = [];
  const real = w.db;
  const failing = { ...real, batch: async () => { throw new Error("D1 down"); } } as typeof real;
  assert.equal(await runContainerLifetime({ ...jenv(), db: failing, alert: (l) => alerts.push(l) }), 0);
  assert.equal(alerts.length, 1);
  // (by the error's name only: never its message, which could carry data into the kept logs)
  assert.match(alerts[0]!, /time limit's stop wasn't made \(Error\); retried next run$/);
  assert.doesNotMatch(alerts[0]!, /D1 down/);
  assert.equal(await machineState(c.machineId), "running");
  assert.equal(await runContainerLifetime(jenv()), 1, "the next run makes it");
  assert.equal(await machineState(c.machineId), "saving");
});

test("a heartbeat back within the grace ends it, and a second silence gets its own grace from its own due time, never the first grace's end (Codex 3 on #276)", async () => {
  const c = await container();
  const due = T0 + 2000 + HEARTBEAT_LOST_MS;
  w.clock.t = due + 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0, "found silent: its grace begins");
  // (one heartbeat a minute in, then silent again)
  w.clock.t = due + 60_000;
  assert.equal(await beat(c.machineId), 200);
  const back = w.clock.t;
  // (found silent again at its own due time (back + the period), not 30 minutes on: a new grace begins there)
  w.clock.t = back + HEARTBEAT_LOST_MS + 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0);
  const lost2 = (await w.db.all<{ l: number | null }>(`SELECT heartbeat_lost_ms AS l FROM launches WHERE machine_id = ?`, [c.machineId]))[0]!.l;
  assert.equal(lost2, back + HEARTBEAT_LOST_MS + 1, "the second silence found at its own due time");
  // (and ended at that grace's end, exactly)
  w.clock.t = lost2! + HEARTBEAT_GRACE_MS - 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0);
  w.clock.t = lost2! + HEARTBEAT_GRACE_MS;
  assert.equal(await runHeartbeatWatchdog(jenv()), 1);
  assert.deepEqual([(await launch(c.machineId)).outcome, (await launch(c.machineId)).terminate_reason], ["terminate", "heartbeat-lost"]);
});

test("the watchdog's search takes VM and container launches alike, in due order", async () => {
  const a = await container();
  const b = await container();
  w.clock.t = T0 + 2000 + HEARTBEAT_LOST_MS + 1;
  const picked = (await w.db.all<{ machine_id: string }>(HEARTBEAT_WATCHDOG_SELECT, [w.clock.t, HEARTBEAT_WATCHDOG_BATCH])).map((r) => r.machine_id);
  assert.deepEqual(new Set(picked), new Set([a.machineId, b.machineId]));
});

test("end to end: launched, enrolled through the endpoint, then heartbeating with the agent token enroll returned", async () => {
  const machineId = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
      machineId, w.projectId, allocationId, memberId, T0,
    ),
  ]);
  const spec = { machineId, gpuType: "A40", gpuCount: 1, dataCenter: "EU-SE-1", image: IMAGE, diskGb: 20, launcher: LAUNCHER, maxProviderCostPerHour: 1_000_000 };
  assert.equal(await launchContainer(cenv(), { machineId, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, spec }), "created");
  w.clock.t = T0 + 5000;
  const res = await w.app.fetch(new Request(`${ORIGIN}/v1/agent/enroll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      bootToken: rp.tokens.get("pod1"), agentVersion: "0.1.0", agentSha256: AGENT, providerMachineId: "pod1", mode: "container",
      eradication: { ok: true, checks: ERADICATION_CHECKS.map((name) => ({ name, ok: true })) }, gpu: null, hostname: "pod1",
    }),
  }));
  const out = (await res.json()) as { agentToken: string };
  await Promise.all(w.pending.splice(0));
  assert.equal(res.status, 200, JSON.stringify(out));
  w.clock.t = T0 + 35_000;
  const hb = await w.app.fetch(new Request(`${ORIGIN}/v1/agent/heartbeat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${out.agentToken}` }, body: JSON.stringify(report()) }));
  assert.equal(hb.status, 200);
  assert.deepEqual(await hbRows(machineId), [T0 + 35_000]);
  assert.equal((await launch(machineId)).heartbeat_due_ms, T0 + 35_000 + HEARTBEAT_LOST_MS);
});

// ---------------------------------------------------------------- the hard lifetime

test("lifetime, through the scheduled job: an enrolled container at its max_end_ms (not a millisecond before) is stopped with its final save first, recorded as its time limit's (Dec 3); once saved, marked max-session, revoked and ended", async () => {
  const c = await container();
  const end = T0 + 2000 + LIFE_MS;
  assert.equal((await w.db.all<{ max_end_ms: number }>(`SELECT max_end_ms FROM launches WHERE machine_id = ?`, [c.machineId]))[0]!.max_end_ms, end);
  w.clock.t = end - 1;
  assert.equal(await containerLifetime.run(jenv()), 0);
  assert.deepEqual([(await launch(c.machineId)).outcome, await machineState(c.machineId)], ["enrolled", "running"]);
  w.clock.t = end;
  assert.equal(await containerLifetime.run(jenv()), 1);
  assert.deepEqual([(await launch(c.machineId)).outcome, await machineState(c.machineId)], ["enrolled", "saving"], "its final save first");
  assert.deepEqual((await w.db.all<{ op: string }>(`SELECT op FROM machine_commands WHERE machine_id = ?`, [c.machineId])).map((x) => x.op), ["stop-after-save"]);
  assert.deepEqual((await w.db.all<{ r: string }>(`SELECT reason AS r FROM machine_stops WHERE machine_id = ?`, [c.machineId])).map((x) => x.r), ["max-session"]);
  // (its save done: the stop goes ahead, as its time limit's)
  await w.db.batch(endSavingStmts(c.machineId, 1, end));
  const l = await launch(c.machineId);
  assert.deepEqual([l.outcome, l.terminate_reason, l.next_ms, await machineState(c.machineId)], ["terminate", "max-session", end, "stopping"]);
  // its agent is refused at once
  assert.equal(await beat(c.machineId), 401);
  const seen = watchRevocation(c.machineId);
  assert.equal(await runContainerWatchdog(cenv()), 1);
  assert.deepEqual([rp.terminated, seen], [[c.pid], [[true, "stopping"]]]);
  assert.deepEqual([(await launch(c.machineId)).outcome, await machineState(c.machineId)], ["terminated", "stopped"]);
  const acc = (await w.db.all<{ end_ms: number | null }>(`SELECT end_ms FROM machine_accruals WHERE machine_id = ?`, [c.machineId]))[0]!;
  assert.equal(acc.end_ms, end, "the accrual closed when the pod was confirmed gone");
  assert.equal(await containerLifetime.run(jenv()), 0, "nothing left to mark");
});

test("lifetime: a launch another mark ended first, or one changed after the read, is left as it is; a launch not yet enrolled has no lifetime", async () => {
  const end = T0 + 2000 + LIFE_MS;
  // heartbeat-lost came first
  const a = await container();
  await w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'heartbeat-lost', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, [T0 + 3000, a.machineId]);
  // changed between the lifetime job's read and its mark (a heartbeat-lost mark lands then)
  w.clock.t = T0;
  const b = await container();
  const batch = w.db.batch.bind(w.db);
  let raced = false;
  w.db.batch = async (ss) => {
    if (!raced && ss.some((s) => /UPDATE machines SET state = 'saving'/.test(s.sql))) {
      raced = true;
      await w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'heartbeat-lost', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, [end, b.machineId]);
    }
    return batch(ss);
  };
  // never enrolled: issued, past the lifetime it would have had
  const i = await container("issued");
  w.clock.t = end + 5000;
  try {
    assert.equal(await runContainerLifetime(jenv()), 0);
  } finally {
    w.db.batch = batch;
  }
  assert.ok(raced);
  assert.equal((await launch(a.machineId)).terminate_reason, "heartbeat-lost");
  assert.deepEqual([(await launch(b.machineId)).terminate_reason, await machineState(b.machineId)], ["heartbeat-lost", "running"], "the failed mark moved nothing");
  assert.deepEqual([(await launch(i.machineId)).outcome, await machineState(i.machineId)], ["issued", "starting"]);
});

test("lifetime: at most a batch a run, earliest lifetime first; the search is a range scan of the lifetime index, nothing sorted", async () => {
  const ids: string[] = [];
  for (let k = 0; k <= WATCHDOG_BATCH; k++) ids.push((await container("enrolled", T0 + 2000 + (WATCHDOG_BATCH - k) * 1000)).machineId); // (later fixtures end earlier)
  w.clock.t = T0 + WATCHDOG_BATCH * 1000 + 2000 + LIFE_MS;
  assert.equal(await runContainerLifetime(jenv()), WATCHDOG_BATCH);
  assert.equal(await machineState(ids[0]!), "running", "the latest lifetime waits for the next run");
  for (const m of ids.slice(1)) assert.equal(await machineState(m), "saving", "stopped, its final save first");
  assert.equal(await runContainerLifetime(jenv()), 1);
  const plan = (w.db.raw.prepare(`EXPLAIN QUERY PLAN ${CONTAINER_LIFETIME_SELECT}`).all(w.clock.t, WATCHDOG_BATCH) as Array<{ detail: string }>).map((p) => p.detail);
  assert.ok(plan.some((d) => /^SEARCH launches USING (COVERING )?INDEX launches_container_lifetime \(max_end_ms<\?\)$/.test(d)), JSON.stringify(plan));
  assert.ok(plan.every((d) => !/\bSCAN\b|TEMP B-TREE/.test(d)), JSON.stringify(plan));
});

test("a container back within its grace is no longer lost: its heartbeat clears the grace, and at the grace's end it isn't ended (Dec 3)", async () => {
  const c = await container();
  w.clock.t = T0 + 2000 + HEARTBEAT_LOST_MS + 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0, "kept for its grace");
  const lost = w.clock.t;
  w.clock.t = lost + 60_000;
  assert.equal(await beat(c.machineId), 200, "back");
  w.clock.t = lost + HEARTBEAT_GRACE_MS + 1;
  assert.equal(await runHeartbeatWatchdog(jenv()), 0, "not ended: found silent again at most, a new grace");
  assert.deepEqual([(await launch(c.machineId)).outcome, await machineState(c.machineId)], ["enrolled", "running"]);
});

// ================================================================ the host install at boot (0049)

const setupOf = async (m: string) => { const r = (await w.db.all<Record<string, unknown>>(`SELECT state, step, error, detail, uptime_s FROM machine_setup WHERE machine_id = ?`, [m]))[0]; return r ? { ...r } : null; };
const view = async (m: string) => machineView((await rowOf(w.db, m))!, true, w.clock.t);
const st = (state: string, step: string, error: string | null = null, detail: string | null = null) => ({ state, step, error, detail });
const with_ = (setup: unknown, uptimeS: number) => report({ uptimeS, setup });
/** A container launch whose release requires the install's report (launches.setup_required). */
async function required(enrollAt = T0 + 2000) {
  const c = await container("enrolled", enrollAt);
  await w.db.batch([stmt(`UPDATE launches SET setup_required = 1 WHERE machine_id = ?`, c.machineId)]);
  return c;
}
const tick = async (m: string, body: unknown) => { w.clock.t += 30_000; return beat(m, body); };

test("setup: only its exact shape and closed words are taken (every step, error and detail, each on its own); anything else is a 400 with nothing written", async () => {
  const c = await required();
  w.clock.t = T0 + 30_000;
  const bad: unknown[] = [
    null, "installing", { state: "installing", step: "preflight", error: null }, { ...st("installing", "preflight"), extra: 1 },
    st("installing", "download"), st("none", "install"), st("installing", "preflight", "no_space"), st("done", "install", "no_space"), st("done", "install", null, "io"),
    st("failed", "preflight"), st("failed", "preflight", "disk full"), st("failed", "install", "fetch_failed", "io"),
    st("failed", "install", "install_failed", "something else"), st("installing", "install", null, "io"), st("failed", "fetch_node", "deadline"),
    // (the preflight's words (0055) only with error preflight, and the installer's only with install_failed)
    st("failed", "install", "install_failed", "torch"), st("failed", "preflight", "preflight", "io"), st("failed", "preflight", "no_space", "torch"),
    st("failed", "preflight", "preflight", "cuda"),
  ];
  for (const setup of bad) assert.equal(await beat(c.machineId, with_(setup, 60)), 400, JSON.stringify(setup));
  assert.deepEqual(await hbRows(c.machineId), []);
  assert.equal(await setupOf(c.machineId), null);
  for (const step of ["preflight", "fetch_node", "fetch_agent", "fetch_engine", "install"]) assert.equal(await tick(c.machineId, with_(st("installing", step), 60)), 200, step);
  assert.equal((await setupOf(c.machineId))!.step, "install");
  // (each failure word, and each installer word with install_failed, is taken and kept: a failure ends its launch, so one each)
  for (const error of ["no_space", "preflight", "fetch_failed", "hash_mismatch", "install_failed"]) {
    const f = await required();
    w.clock.t = T0 + 30_000;
    assert.equal(await beat(f.machineId, with_(st("failed", "install", error), 10)), 200, error);
    assert.equal((await setupOf(f.machineId))!.error, error);
  }
  for (const detail of ["usage", "not_regular", "untrusted_path", "hash_mismatch", "unsafe_member", "extract_failed", "not_a_bundle", "engine_pin", "node_broken", "io"]) {
    const f = await required();
    w.clock.t = T0 + 30_000;
    assert.equal(await beat(f.machineId, with_(st("failed", "install", "install_failed", detail), 10)), 200, detail);
    assert.equal((await setupOf(f.machineId))!.detail, detail);
  }
  // (the boot preflight's own words, with error preflight: which check of the provider's stock image failed, 0055)
  for (const detail of ["no_gpu", "driver", "python", "torch", "tools"]) {
    const f = await required();
    w.clock.t = T0 + 30_000;
    assert.equal(await beat(f.machineId, with_(st("failed", "preflight", "preflight", detail), 10)), 200, detail);
    assert.deepEqual(await setupOf(f.machineId), { state: "failed", step: "preflight", error: "preflight", detail, uptime_s: 10 });
  }
});

test("0055 over a populated 0054: machine_setup's rows kept with their values; still forward only; the preflight's words only with error preflight", async () => {
  const org = newId("org"), P = newId("project"), M = newId("member"), mch = newId("machine");
  const u = await world({
    upgrade: {
      at: "0055",
      seed(raw) {
        raw.prepare(`INSERT INTO orgs (id, name, margin_bps, created_ms, billing_mode) VALUES (?, 'old', 0, 0, 'resold')`).run(org);
        raw.prepare(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'old', 0, 1, 0, 0)`).run(P, org);
        raw.prepare(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES ('alc_x', ?, 'member', ?, 0, 0)`).run(P, M);
        raw.prepare(
          `INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
           VALUES (?, ?, 'alc_x', ?, 'runpod', 'L4', 1, 'X', 'stopped', 4, 0)`,
        ).run(mch, P, M);
        const ins = raw.prepare(`INSERT INTO machine_setup (machine_id, incarnation, state, step, error, detail, uptime_s, since_ms, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        ins.run(mch, 1, "failed", "install", "install_failed", "io", 40, 5, 6);
        ins.run(mch, 2, "done", "install", null, null, 50, 7, 8);
        ins.run(mch, 3, "installing", "fetch_node", null, null, 10, 9, 10);
        // (a word with no error, which 0049's pair check let through: the upgrade keeps the row, without the word)
        ins.run(mch, 4, "done", "install", null, "io", 60, 11, 12);
      },
    },
  });
  const rows = async () => (await u.db.all<Record<string, unknown>>(`SELECT * FROM machine_setup WHERE machine_id = ? ORDER BY incarnation`, [mch])).map((r) => ({ ...r }));
  assert.deepEqual(await rows(), [
    { machine_id: mch, incarnation: 1, state: "failed", step: "install", error: "install_failed", detail: "io", uptime_s: 40, since_ms: 5, updated_ms: 6 },
    { machine_id: mch, incarnation: 2, state: "done", step: "install", error: null, detail: null, uptime_s: 50, since_ms: 7, updated_ms: 8 },
    { machine_id: mch, incarnation: 3, state: "installing", step: "fetch_node", error: null, detail: null, uptime_s: 10, since_ms: 9, updated_ms: 10 },
    { machine_id: mch, incarnation: 4, state: "done", step: "install", error: null, detail: null, uptime_s: 60, since_ms: 11, updated_ms: 12 },
  ]);
  const set = (inc: number, sets: string, ...p: SqlValue[]) => u.db.batch([stmt(`UPDATE machine_setup SET ${sets} WHERE machine_id = ? AND incarnation = ?`, ...p, mch, inc)]);
  // (the trigger, made again: a final row is never changed, nor a row's identity)
  await assert.rejects(set(1, "uptime_s = 41"), /only moves forward/);
  await assert.rejects(set(2, "state = 'failed', error = 'deadline'"), /only moves forward/);
  await assert.rejects(set(3, "since_ms = 1"), /only moves forward/);
  // (the CHECK: the preflight's words with error preflight, the installer's with install_failed, never crossed)
  for (const [error, detail] of [["install_failed", "torch"], ["preflight", "io"], ["no_space", "no_gpu"], ["preflight", "cuda"]] as const) {
    await assert.rejects(set(3, "state = 'failed', step = 'preflight', error = ?, detail = ?", error, detail), /CHECK/, `${error} ${detail}`);
  }
  // (a word with no error at all: a CHECK passes a NULL comparison, so 0055 coalesces (Codex on #756))
  for (const detail of ["torch", "io"]) await assert.rejects(set(3, "state = 'done', step = 'install', error = NULL, detail = ?", detail), /CHECK/, detail);
  await set(3, "state = 'failed', step = 'preflight', error = 'preflight', detail = 'torch'");
  assert.deepEqual((await rows())[2], { machine_id: mch, incarnation: 3, state: "failed", step: "preflight", error: "preflight", detail: "torch", uptime_s: 10, since_ms: 9, updated_ms: 10 });
  await assert.rejects(set(3, "detail = 'driver'"), /only moves forward/);
});

test("setup: a launch that doesn't require it (today's releases) ignores a container's setup: no row, ready as before", async () => {
  const c = await container();
  w.clock.t = T0 + 30_000;
  assert.equal(await beat(c.machineId, with_(st("failed", "install", "install_failed", "io"), 10)), 200);
  assert.equal(await setupOf(c.machineId), null);
  assert.equal((await launch(c.machineId)).outcome, "enrolled");
  const v = await view(c.machineId);
  assert.deepEqual([v.startStage, v.terminalAvailable], [null, true]);
});

test("setup: a required launch is 'installing' from enroll, not ready (no terminal, no Save now, a stop asks no save), until the agent reports done; a plain report finishes nothing", async () => {
  const c = await required();
  let v = await view(c.machineId);
  assert.deepEqual([v.state, v.startStage, v.terminalAvailable, v.jupyterAvailable], ["running", "installing", false, false]);
  await assert.rejects(queueSave(w.db, c.machineId, 1, w.clock.t, null), "Save now is refused before the install is done");
  w.clock.t = T0 + 30_000;
  assert.equal(await beat(c.machineId, report({ uptimeS: 20 })), 200);
  assert.equal(await setupOf(c.machineId), null);
  assert.equal((await view(c.machineId)).startStage, "installing", "a plain report finishes nothing (Codex 2, 6)");
  assert.equal(await tick(c.machineId, with_(st("installing", "fetch_node"), 30)), 200);
  assert.equal(await tick(c.machineId, with_(st("installing", "install"), 60)), 200);
  assert.deepEqual(await setupOf(c.machineId), { state: "installing", step: "install", error: null, detail: null, uptime_s: 60 });
  assert.equal(await tick(c.machineId, with_(st("done", "install"), 90)), 200);
  assert.equal((await setupOf(c.machineId))!.state, "done");
  v = await view(c.machineId);
  assert.deepEqual([v.startStage, v.terminalAvailable, v.jupyterAvailable], [null, true, false], "no Jupyter until its path exists (JUPYTER_PATH)");
});

test("setup: a delayed older report never moves it back; done and failed are final, even for a later report (a restart reinstalling: done is sticky per incarnation)", async () => {
  const c = await required();
  w.clock.t = T0 + 30_000;
  assert.equal(await beat(c.machineId, with_(st("installing", "install"), 20)), 200);
  assert.equal(await tick(c.machineId, with_(st("installing", "fetch_node"), 10)), 200);
  assert.equal((await setupOf(c.machineId))!.step, "install");
  // (a delayed older failure, before the deadline, never fails the start)
  assert.equal(await tick(c.machineId, with_(st("failed", "fetch_node", "fetch_failed"), 15)), 200);
  assert.deepEqual([(await setupOf(c.machineId))!.state, (await launch(c.machineId)).outcome], ["installing", "enrolled"]);
  assert.equal(await tick(c.machineId, with_(st("done", "install"), 30)), 200);
  w.alerts.length = 0;
  assert.equal(await tick(c.machineId, with_(st("installing", "preflight"), 40)), 200);
  assert.equal(await tick(c.machineId, with_(st("failed", "install", "install_failed", "io"), 50)), 200);
  assert.deepEqual([(await setupOf(c.machineId))!.state, (await launch(c.machineId)).outcome, w.alerts], ["done", "enrolled", []]);
  await assert.rejects(w.db.batch([stmt(`UPDATE machine_setup SET state = 'installing' WHERE machine_id = ?`, c.machineId)]), /only moves forward/);
  const f = await required();
  assert.equal(await tick(f.machineId, with_(st("failed", "fetch_engine", "hash_mismatch"), 20)), 200);
  await assert.rejects(w.db.batch([stmt(`UPDATE machine_setup SET state = 'done', error = NULL WHERE machine_id = ?`, f.machineId)]), /only moves forward/);
});

test("setup: a failed install ends the start once: the launch marked (gate-failed), the machine stopping with no final save, one alert; its confirmed end fails the machine (setupFailed), nothing incomplete to save", async () => {
  const c = await required();
  w.clock.t = T0 + 30_000;
  assert.equal(await beat(c.machineId, with_(st("installing", "install"), 10)), 200);
  w.alerts.length = 0;
  assert.equal(await tick(c.machineId, with_(st("failed", "install", "install_failed", "node_broken"), 20)), 200);
  assert.deepEqual(await setupOf(c.machineId), { state: "failed", step: "install", error: "install_failed", detail: "node_broken", uptime_s: 20 });
  assert.deepEqual([(await launch(c.machineId)).outcome, (await launch(c.machineId)).terminate_reason], ["terminate", "gate-failed"]);
  assert.equal((await rowOf(w.db, c.machineId))!.state, "stopping");
  assert.deepEqual(w.alerts, [`control: alert: machine ${c.machineId}/1: its host install failed at step install (install_failed, node_broken); the start failed and the pod is being stopped`]);
  assert.equal((await w.db.all(`SELECT 1 FROM machine_commands WHERE machine_id = ? AND op = 'stop-after-save'`, [c.machineId])).length, 0);
  assert.equal(await tick(c.machineId, with_(st("failed", "install", "install_failed", "node_broken"), 30)), 401, "its launch is ending: refused");
  assert.equal(w.alerts.length, 1);
  await runContainerWatchdog(cenv());
  assert.ok(rp.terminated.includes(c.pid));
  const v = await view(c.machineId);
  assert.deepEqual([v.state, v.startFailure, v.finalSaveIncomplete, v.startStage], ["failed", "setupFailed", false, null]);
  const acc = await w.db.all<{ end_ms: number | null }>(`SELECT end_ms FROM machine_accruals WHERE machine_id = ?`, [c.machineId]);
  assert.ok(acc.length === 1 && acc[0]!.end_ms !== null, JSON.stringify(acc));
});

test("setup: a person's stop during the install asks no final save, stands as theirs, and reports no lost work (Codex 9)", async () => {
  const c = await required();
  w.clock.t = T0 + 30_000;
  assert.equal(await beat(c.machineId, with_(st("installing", "fetch_agent"), 10)), 200);
  assert.equal(await stopOne(w.db, (await stopRowOf(w.db, c.machineId))!, w.clock.t, false, false), true);
  assert.equal((await w.db.all(`SELECT 1 FROM machine_commands WHERE machine_id = ? AND op = 'stop-after-save'`, [c.machineId])).length, 0);
  assert.equal((await launch(c.machineId)).terminate_reason, "member-stop");
  await runContainerWatchdog(cenv());
  const v = await view(c.machineId);
  assert.deepEqual([v.state, v.startFailure, v.stopReason, v.finalSaveIncomplete], ["stopped", null, "user", false]);
});

test("setup: not done SETUP_DEADLINE_MS (10 minutes) after enroll fails the start at the next heartbeat, with or without a report; a done reported at the deadline is too late (Codex 5), a millisecond before is in time", async () => {
  assert.equal(SETUP_DEADLINE_MS, 10 * 60_000);
  const quiet = await required(T0 + 2000);
  w.clock.t = T0 + 2000 + SETUP_DEADLINE_MS;
  w.alerts.length = 0;
  assert.equal(await beat(quiet.machineId, report({ uptimeS: 600 })), 200);
  assert.deepEqual(await setupOf(quiet.machineId), { state: "failed", step: null, error: "deadline", detail: null, uptime_s: 600 });
  assert.equal((await launch(quiet.machineId)).terminate_reason, "gate-failed");
  assert.deepEqual(w.alerts, [`control: alert: machine ${quiet.machineId}/1: its host install failed before any report (deadline); the start failed and the pod is being stopped`]);
  const late = await required(T0 + 2000);
  w.clock.t = T0 + 2000 + SETUP_DEADLINE_MS - 31_000;
  assert.equal(await beat(late.machineId, with_(st("installing", "fetch_engine"), 500)), 200);
  w.clock.t = T0 + 2000 + SETUP_DEADLINE_MS;
  assert.equal(await beat(late.machineId, with_(st("done", "install"), 530)), 200);
  assert.deepEqual(await setupOf(late.machineId), { state: "failed", step: "install", error: "deadline", detail: null, uptime_s: 530 });
  const ok = await required(T0 + 2000);
  w.clock.t = T0 + 2000 + SETUP_DEADLINE_MS - 1;
  assert.equal(await beat(ok.machineId, with_(st("done", "install"), 500)), 200);
  assert.equal((await setupOf(ok.machineId))!.state, "done");
  w.clock.t += 60_000;
  assert.equal(await beat(ok.machineId, report({ uptimeS: 560 })), 200);
  assert.equal((await launch(ok.machineId)).outcome, "enrolled", "done stays done past the deadline");
});

test("setup: reversed commits keep the newer failure (Codex 4); a heartbeat committing after a stop writes nothing (Codex 7) (statements run directly)", async () => {
  const c = await required();
  const failed = setupStmts(c.machineId, 1, { setup: { state: "failed", step: "install", error: "install_failed", detail: "io" }, uptimeS: 7 }, T0 + 2000, T0 + 30_000);
  w.clock.t = T0 + 40_000;
  assert.equal(await beat(c.machineId, with_(st("installing", "install"), 5)), 200);
  await w.db.batch(failed.stmts);
  assert.deepEqual([(await setupOf(c.machineId))!.state, (await launch(c.machineId)).terminate_reason], ["failed", "gate-failed"]);
  const d = await required();
  const late = setupStmts(d.machineId, 1, { setup: { state: "failed", step: "install", error: "install_failed", detail: "io" }, uptimeS: 7 }, T0 + 2000, T0 + 30_000);
  assert.equal(await stopOne(w.db, (await stopRowOf(w.db, d.machineId))!, T0 + 31_000, false, false), true);
  await w.db.batch(late.stmts);
  assert.equal(await setupOf(d.machineId), null);
  assert.equal((await launch(d.machineId)).terminate_reason, "member-stop");
});

test("setup: a failure's stop moves the machine only for its own mark, never for a launch another reason is ending", async () => {
  const c = await required();
  // (the launch ending for another reason, the machine still running: the statements alone, as the endpoint refuses its agent)
  await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'abort', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, T0 + 3000, c.machineId)]);
  await w.db.batch(setupStmts(c.machineId, 1, { setup: { state: "failed", step: "install", error: "install_failed", detail: "io" }, uptimeS: 20 }, T0 + 2000, T0 + 30_000).stmts);
  assert.equal((await launch(c.machineId)).terminate_reason, "abort");
  assert.equal((await rowOf(w.db, c.machineId))!.state, "running");
});

test("setup with the restore in parallel (William, Dec 4): awaiting the key shows first, then restoring (with its percent), then installing; ready only once both are done", async () => {
  const c = await required();
  w.clock.t = T0 + 30_000;
  const both = (save: Record<string, unknown>, uptimeS: number, setup: unknown = st("installing", "fetch_node")) =>
    report({ uptimeS, setup, save: { state: "idle", lastSavedAt: null, progress: null, error: null, snapshotId: null, dirtyBytes: 0, ...save } });
  assert.equal(await beat(c.machineId, both({ state: "awaiting_key" }, 10)), 200);
  assert.equal((await view(c.machineId)).startStage, "awaiting_key");
  assert.equal(await tick(c.machineId, both({ state: "restoring", progress: { bytesDone: 50, bytesTotal: 100 } }, 20)), 200);
  let v = await view(c.machineId);
  assert.deepEqual([v.startStage, v.restorePercent, v.terminalAvailable], ["restoring", 50, false]);
  assert.equal(await tick(c.machineId, both({ state: "idle" }, 30)), 200);
  v = await view(c.machineId);
  assert.deepEqual([v.startStage, v.terminalAvailable], ["installing", false]);
  assert.equal(await tick(c.machineId, both({ state: "idle" }, 40, st("done", "install"))), 200);
  v = await view(c.machineId);
  assert.deepEqual([v.startStage, v.terminalAvailable], [null, true]);
});

test("the restore gate: a failed restore is never ready, and a delayed older report never overwrites a newer one (the heartbeat row is ordered by the agent's uptime too, Codex 3)", async () => {
  const c = await container();
  w.clock.t = T0 + 30_000;
  const save = (state: string, error: string | null, uptimeS: number, progress: unknown = null) =>
    report({ uptimeS, save: { state, lastSavedAt: null, progress, error, snapshotId: null, dirtyBytes: 0 } });
  assert.equal(await beat(c.machineId, save("restoring", null, 20, { bytesDone: 1, bytesTotal: 10 })), 200);
  assert.equal(await tick(c.machineId, save("idle", null, 10)), 200);
  let v = await view(c.machineId);
  assert.deepEqual([v.startStage, v.terminalAvailable], ["restoring", false]);
  assert.equal(await tick(c.machineId, save("failed", "restoring", 30)), 200);
  v = await view(c.machineId);
  assert.deepEqual([v.terminalAvailable, v.jupyterAvailable], [false, false]);
});

test("setup, Codex's final round: crossed heartbeats keep the one later in the agent's uptime, whatever their arrival (1); a heartbeat committing after a stop is refused with nothing written (2); past the deadline a delayed older report never replaces the last step, and the alert names what was stored (3)", async () => {
  // (1) the uptime-20 report (done, restoring) commits after the uptime-10 one (idle), with an earlier control time
  const c = await required();
  const both = (save: Record<string, unknown>, uptimeS: number, setup: unknown) =>
    report({ uptimeS, setup, save: { state: "idle", lastSavedAt: null, progress: null, error: null, snapshotId: null, dirtyBytes: 0, ...save } });
  w.clock.t = T0 + 60_000;
  assert.equal(await beat(c.machineId, both({ state: "idle" }, 10, st("installing", "install"))), 200);
  w.clock.t = T0 + 30_000;
  assert.equal(await beat(c.machineId, both({ state: "restoring", progress: { bytesDone: 1, bytesTotal: 10 } }, 20, st("done", "install"))), 200);
  let v = await view(c.machineId);
  assert.deepEqual([v.startStage, v.terminalAvailable], ["restoring", false]);
  await assert.rejects(queueSave(w.db, c.machineId, 1, w.clock.t, null));
  // (and at the same control time, the later one in uptime still wins)
  assert.equal(await beat(c.machineId, both({ state: "failed", error: "restoring" }, 30, st("done", "install"))), 200);
  v = await view(c.machineId);
  assert.deepEqual([v.save.state, v.terminalAvailable], ["failed", false]);

  // (2) a stop commits between the heartbeat's authentication and its batch
  const d = await required();
  w.clock.t = T0 + 30_000;
  assert.equal(await beat(d.machineId, with_(st("installing", "install"), 10)), 200);
  const orig = w.deps.db.batch.bind(w.deps.db);
  let once = true;
  w.deps.db.batch = async (stmts) => {
    if (once) {
      once = false;
      assert.equal(await stopOne(w.db, (await stopRowOf(w.db, d.machineId))!, w.clock.t, false, false), true);
    }
    return orig(stmts);
  };
  w.clock.t += 30_000;
  try {
    assert.equal(await beat(d.machineId, with_(st("failed", "install", "install_failed", "io"), 20)), 401);
  } finally {
    w.deps.db.batch = orig;
  }
  assert.deepEqual(await hbRows(d.machineId), [T0 + 30_000], "the heartbeat row isn't advanced");
  assert.equal((await setupOf(d.machineId))!.state, "installing");
  assert.equal((await launch(d.machineId)).terminate_reason, "member-stop");

  // (3) installing at fetch_engine (uptime 570), then at the deadline a delayed older failure (uptime 20, fetch_node)
  const e = await required(T0 + 2000);
  w.clock.t = T0 + 2000 + SETUP_DEADLINE_MS - 30_000;
  assert.equal(await beat(e.machineId, with_(st("installing", "fetch_engine"), 570)), 200);
  w.clock.t = T0 + 2000 + SETUP_DEADLINE_MS;
  w.alerts.length = 0;
  assert.equal(await beat(e.machineId, with_(st("failed", "fetch_node", "fetch_failed"), 20)), 200);
  assert.deepEqual(await setupOf(e.machineId), { state: "failed", step: "fetch_engine", error: "deadline", detail: null, uptime_s: 570 });
  assert.deepEqual(w.alerts, [`control: alert: machine ${e.machineId}/1: its host install failed at step fetch_engine (deadline); the start failed and the pod is being stopped`]);
  // (a plain heartbeat at the cutoff, with a row: the alert names its step too)
  const f = await required(T0 + 2000);
  w.clock.t = T0 + 2000 + SETUP_DEADLINE_MS - 30_000;
  assert.equal(await beat(f.machineId, with_(st("installing", "fetch_agent"), 570)), 200);
  w.clock.t = T0 + 2000 + SETUP_DEADLINE_MS;
  w.alerts.length = 0;
  assert.equal(await beat(f.machineId, report({ uptimeS: 600 })), 200);
  assert.deepEqual(w.alerts, [`control: alert: machine ${f.machineId}/1: its host install failed at step fetch_agent (deadline); the start failed and the pod is being stopped`]);
});

test("setup: a gate-failed end with no failed install row ends stopped, not failed (the container end's own guard)", async () => {
  const c = await required();
  await w.db.batch([
    stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'gate-failed', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, T0 + 3000, c.machineId),
    stmt(`UPDATE machines SET state = 'stopping' WHERE id = ?`, c.machineId),
  ]);
  w.clock.t = T0 + 4000;
  await runContainerWatchdog(cenv());
  assert.equal((await rowOf(w.db, c.machineId))!.state, "stopped");
});

// ================================================================ the team folder's lease (0050)

const KEY = "c".repeat(64);
/** A live team of the project, with a repository unless repo is false; the given members join it. */
async function team(members: string[], repo = true) {
  const id = newId("team");
  await w.db.batch([
    stmt(`INSERT INTO teams (id, project_id, name, created_ms) VALUES (?, ?, ?, ?)`, id, w.projectId, `team ${id.slice(-4)}`, T0),
    ...(repo ? [stmt(`UPDATE teams SET repo_key_id = ? WHERE id = ?`, KEY, id)] : []),
    ...members.map((m) => stmt(`UPDATE members SET team_id = ? WHERE id = ?`, id, m)),
    // (team access is for active members: each gets a user and is activated, as a sign-in would)
    ...members.flatMap((m) => [
      stmt(`INSERT INTO users (id, email, created_ms) SELECT ?, email, ? FROM members WHERE id = ? AND user_id IS NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.email = members.email)`, newId("user"), T0, m),
      stmt(`UPDATE members SET user_id = (SELECT u.id FROM users u WHERE u.email = members.email), status = 'active' WHERE id = ? AND status <> 'active'`, m),
    ]),
  ]);
  return id;
}
/** An enrolled container of `member` (its own allocation), whose launch saves the team folder unless teamSave is false. */
async function teamContainer(member: string, teamSave = true, enrollAt = T0 + 2000) {
  const [m0, a0] = [memberId, allocationId];
  memberId = member;
  allocationId = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [member]))[0]!.id;
  try {
    const c = await container("enrolled", enrollAt);
    if (teamSave) await w.db.batch([stmt(`UPDATE launches SET team_save = 1 WHERE machine_id = ?`, c.machineId)]);
    return c;
  } finally {
    [memberId, allocationId] = [m0, a0];
  }
}
const events = async (teamId: string) => (await w.db.all<{ kind: string; machine_id: string }>(`SELECT kind, machine_id FROM team_lease_events WHERE team_id = ? ORDER BY id`, [teamId])).map((r) => [r.kind, r.machine_id]);

test("team lease: the first eligible machine of a team takes it (one 'taken' event); a teammate's machine is a reader; until is its launch's session bound", async () => {
  const other = await addMember(w, "o@example.com", "member", { allocation: 0 });
  const t = await team([memberId, other]);
  const a = await teamContainer(memberId);
  await w.db.batch(takeTeamLeaseStmts(a.machineId, 1, T0 + 2000));
  const l = await leaseOf(w.db, a.machineId, 1);
  assert.deepEqual([l?.team_id, l?.until_ms], [t, T0 + 2000 + LIFE_MS]);
  const b = await teamContainer(other);
  await w.db.batch(takeTeamLeaseStmts(b.machineId, 1, T0 + 3000));
  assert.equal(await leaseOf(w.db, b.machineId, 1), undefined, "a reader");
  assert.deepEqual(await events(t), [["taken", a.machineId]]);
});

test("team lease: never taken without a repository, a live team, the member in it, or a launch that saves the team folder", async () => {
  const cases: Array<[string, () => Promise<{ machineId: string }>]> = [
    ["no repository (before Q-B)", async () => { await team([memberId], false); return teamContainer(memberId); }],
    ["a launch that doesn't save the team folder", async () => { await team([memberId]); return teamContainer(memberId, false); }],
    ["a member in no team", async () => teamContainer(await addMember(w, `n${Math.random()}@example.com`, "member", { allocation: 0 }))],
    ["a deleted team", async () => {
      const t = await team([memberId]);
      await w.db.batch([stmt(`UPDATE members SET team_id = NULL WHERE id = ?`, memberId), stmt(`UPDATE teams SET deleted_ms = ? WHERE id = ?`, T0, t)]);
      return teamContainer(memberId);
    }],
  ];
  for (const [name, make] of cases) {
    const c = await make();
    await w.db.batch(takeTeamLeaseStmts(c.machineId, 1, T0 + 2000));
    assert.equal(await leaseOf(w.db, c.machineId, 1), undefined, name);
  }
  assert.equal((await w.db.all(`SELECT 1 FROM team_lease_events`)).length, 0);
});

test("team lease: released (with its event) only when the holder's launch ends, through the container end; a lease past its session bound is expired by the job, or by the next taker", async () => {
  const other = await addMember(w, "o@example.com", "member", { allocation: 0 });
  const t = await team([memberId, other]);
  const a = await teamContainer(memberId);
  await w.db.batch(takeTeamLeaseStmts(a.machineId, 1, T0 + 2000));
  // (a lost heartbeat, the grace begun: the lease stays)
  await w.db.batch([stmt(`UPDATE launches SET heartbeat_lost_ms = ? WHERE machine_id = ?`, T0 + 5000, a.machineId)]);
  assert.ok(await leaseOf(w.db, a.machineId, 1), "kept through the grace");
  // (the launch marked to end, then its end confirmed by the container watchdog: released then)
  await w.db.batch([
    stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'heartbeat-lost', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, T0 + 6000, a.machineId),
    stmt(`UPDATE machines SET state = 'stopping' WHERE id = ?`, a.machineId),
  ]);
  assert.ok(await leaseOf(w.db, a.machineId, 1), "kept while the launch is still ending");
  w.clock.t = T0 + 7000;
  await runContainerWatchdog(cenv());
  assert.equal(await leaseOf(w.db, a.machineId, 1), undefined);
  assert.deepEqual(await events(t), [["taken", a.machineId], ["released", a.machineId]]);
  // (a release for a machine that held none changes nothing)
  await w.db.batch(releaseTeamLeaseStmts(a.machineId, 1, T0 + 8000));
  assert.equal((await events(t)).length, 2);

  // (past its until_ms: the job expires it; and a next taker expires a stale one before taking)
  const b = await teamContainer(other);
  await w.db.batch(takeTeamLeaseStmts(b.machineId, 1, T0 + 9000));
  assert.equal(await runTeamLeaseExpiry(w.db, T0 + 2000 + LIFE_MS + TEAM_LEASE_GRACE_MS - 1), 0, "not a millisecond before its launch's session bound plus the grace");
  assert.equal(await runTeamLeaseExpiry(w.db, T0 + 2000 + LIFE_MS + TEAM_LEASE_GRACE_MS), 1);
  assert.equal(await leaseOf(w.db, b.machineId, 1), undefined);
  assert.deepEqual((await events(t)).slice(-2), [["taken", b.machineId], ["expired", b.machineId]]);
});

test("team lease: one lease row per team, never changed in place; its events and every audit row are kept", async () => {
  const t = await team([memberId]);
  const a = await teamContainer(memberId);
  await w.db.batch(takeTeamLeaseStmts(a.machineId, 1, T0 + 2000));
  await assert.rejects(w.db.batch([stmt(`UPDATE team_leases SET until_ms = until_ms + 1 WHERE team_id = ?`, t)]), /never changed/);
  await assert.rejects(w.db.batch([stmt(`UPDATE team_lease_events SET kind = 'released' WHERE team_id = ?`, t)]), /never changed/);
  await assert.rejects(w.db.batch([stmt(`DELETE FROM team_lease_events WHERE team_id = ?`, t)]), /never removed/);
  await assert.rejects(w.db.batch([stmt(`UPDATE teams SET repo_key_id = ? WHERE id = ?`, "d".repeat(64), t)]), /written once/);
});

test("team lease through the real enroll: a launch whose release saves the team folder (teamSave) takes its team's lease in the enroll batch; one that doesn't, doesn't", async () => {
  const t = await team([memberId]);
  for (const teamSave of [false, true]) {
    const machineId = newId("machine");
    await w.db.batch([
      stmt(
        `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
         VALUES ('m:prj_00000000000000000000:mbr_00000000000000000000', ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
        machineId, w.projectId, allocationId, memberId, T0,
      ),
    ]);
    const spec = { machineId, gpuType: "A40", gpuCount: 1, dataCenter: "EU-SE-1", image: IMAGE, diskGb: 20, launcher: LAUNCHER, maxProviderCostPerHour: 1_000_000 };
    assert.equal(await launchContainer(cenv(), { machineId, incarnation: 1, agentSha256: AGENT, credentialKind: "ours", rate: RATE, spec, ...(teamSave ? { teamSave: true } : {}) }), "created");
    const pod = `pod${rp.n}`;
    w.clock.t = T0 + 5000;
    const res = await w.app.fetch(new Request(`${ORIGIN}/v1/agent/enroll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bootToken: rp.tokens.get(pod), agentVersion: "0.1.0", agentSha256: AGENT, providerMachineId: pod, mode: "container",
        eradication: { ok: true, checks: ERADICATION_CHECKS.map((name) => ({ name, ok: true })) }, gpu: null, hostname: pod,
      }),
    }));
    await Promise.all(w.pending.splice(0));
    assert.equal(res.status, 200, `teamSave ${teamSave}`);
    const l = await leaseOf(w.db, machineId, 1);
    assert.equal(l?.team_id, teamSave ? t : undefined, `teamSave ${teamSave}`);
  }
});

// ================================================================ the team folder's storage routes (0050)

async function agentPost(mch: string, path: string, body: unknown) {
  const res = await w.app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${await agentToken(mch)}` }, body: JSON.stringify(body) }));
  await Promise.all(w.pending.splice(0));
  return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}
const lockChecked = (atMs: number, ok = 1) => w.db.batch([stmt(`INSERT INTO storage_locks (prefix, bucket, checked_ms, rule_ok) VALUES ('teams/', 'sbgpu-local', ?, ?) ON CONFLICT (prefix, bucket) DO UPDATE SET checked_ms = excluded.checked_ms, rule_ok = excluded.rule_ok`, atMs, ok)]);
/** A team of two with a repository: the holder's machine took the lease, the teammate's machine reads. */
async function teamPair() {
  w.deps.storage = mockStorage((n) => randomBytes(n));
  const other = await addMember(w, `o${Math.random()}@example.com`, "member", { allocation: 0 });
  const t = await team([memberId, other]);
  const holder = await teamContainer(memberId);
  await w.db.batch(takeTeamLeaseStmts(holder.machineId, 1, T0 + 2000));
  const reader = await teamContainer(other);
  await w.db.batch(takeTeamLeaseStmts(reader.machineId, 1, T0 + 2000));
  w.clock.t = T0 + 30_000;
  return { t, holder, reader };
}

test("team credentials: team-restore for any machine of the team (get, head, list) on teams/<project>/<team>/; team-save only for the lease holder, put but never delete, and only while the deploy's lock check stands", async () => {
  const { t, holder, reader } = await teamPair();
  const restore = await agentPost(reader.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-restore" });
  assert.equal(restore.status, 200, JSON.stringify(restore.json));
  assert.deepEqual([restore.json!.prefix, restore.json!.actions, restore.json!.purpose], [`teams/${w.projectId}/${t}/`, ["get", "head", "list"], "team-restore"]);
  assert.equal((await agentPost(reader.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409, "a reader never writes");
  // (the lock check: missing, failed, or stale refuses even the holder; fresh lets it write)
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409, "no lock check yet");
  await lockChecked(w.clock.t, 0);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409, "a failed lock check");
  await lockChecked(w.clock.t - LOCK_CHECK_MAX_AGE_MS - 1, 1);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409, "a stale lock check");
  await lockChecked(w.clock.t - LOCK_CHECK_MAX_AGE_MS, 1);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409, "exactly 30 days old: stale (under 30 days counts)");
  await lockChecked(w.clock.t - LOCK_CHECK_MAX_AGE_MS + 1, 1);
  const save = await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" });
  assert.equal(save.status, 200, JSON.stringify(save.json));
  assert.deepEqual([save.json!.prefix, save.json!.actions], [`teams/${w.projectId}/${t}/`, ["get", "head", "list", "put"]]);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 429, "one live credential per purpose");
  const mints = await w.db.all<{ machine_id: string; purpose: string; team_id: string }>(`SELECT machine_id, purpose, team_id FROM team_mints ORDER BY rowid`);
  assert.deepEqual(mints.map((r) => [r.machine_id, r.purpose, r.team_id]), [[reader.machineId, "team-restore", t], [holder.machineId, "team-save", t]]);
});

test("team credentials: refused for a machine whose launch doesn't save the team folder, a member in no team, or a team with no repository (before Q-B)", async () => {
  w.deps.storage = mockStorage((n) => randomBytes(n));
  const plain = await teamContainer(memberId, false);
  await team([memberId]);
  const lone = await teamContainer(await addMember(w, "l@example.com", "member", { allocation: 0 }));
  const noRepoMember = await addMember(w, "r@example.com", "member", { allocation: 0 });
  await team([noRepoMember], false);
  const noRepo = await teamContainer(noRepoMember);
  w.clock.t = T0 + 30_000;
  for (const [name, c] of [["no team save on the launch", plain], ["no team", lone], ["no repository", noRepo]] as const) {
    assert.equal((await agentPost(c.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-restore" })).status, 409, name);
    assert.equal((await agentPost(c.machineId, "/v1/agent/team-restore-point", { incarnation: 1 })).status, 409, name);
  }
  assert.equal((await w.db.all(`SELECT 1 FROM team_mints`)).length, 0);
});

test("team restore point and save status: null until the holder's good save is recorded, then that snapshot (never a listing's), with the repository's key id; a reader's report is refused and records nothing", async () => {
  const { holder, reader } = await teamPair();
  let rp = await agentPost(reader.machineId, "/v1/agent/team-restore-point", { incarnation: 1 });
  assert.deepEqual([rp.status, rp.json], [200, { snapshotId: null, keyId: KEY }]);
  const snap = "e".repeat(64);
  assert.equal((await agentPost(reader.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: snap })).status, 409);
  // (the holder's report needs a team-save grant first: a save it was refused never becomes the restore point)
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: snap })).status, 409, "no grant yet");
  await lockChecked(w.clock.t);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 200);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: "E".repeat(64) })).status, 400);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: snap })).status, 200);
  rp = await agentPost(reader.machineId, "/v1/agent/team-restore-point", { incarnation: 1 });
  assert.deepEqual(rp.json, { snapshotId: snap, keyId: KEY });
  const later = "f".repeat(64);
  w.clock.t += 1000;
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: later })).status, 200);
  assert.equal((await agentPost(reader.machineId, "/v1/agent/team-restore-point", { incarnation: 1 })).json!.snapshotId, later, "the latest recorded");
  assert.deepEqual((await w.db.all<{ machine_id: string }>(`SELECT machine_id FROM team_snapshots`)).map((r) => r.machine_id), [holder.machineId, holder.machineId]);
});

test("team lease break: a manager ends it (an audit row names who); the holder then gets no team-save credential; a member can't; a second break, or another project's team, is 404", async () => {
  const { t, holder } = await teamPair();
  await lockChecked(w.clock.t);
  const member = await person(w, "plain@example.com", "member");
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/teams/${t}/lease/break`, { cookie: member.cookie })).res.status, 403);
  assert.ok(await leaseOf(w.db, holder.machineId, 1));
  const mgr = await person(w, "mgr@example.com", "manager");
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/teams/${t}/lease/break`, { cookie: mgr.cookie })).res.status, 200);
  assert.equal(await leaseOf(w.db, holder.machineId, 1), undefined);
  const ev = (await w.db.all<{ kind: string; machine_id: string; by_id: string | null }>(`SELECT kind, machine_id, by_id FROM team_lease_events WHERE team_id = ? ORDER BY id`, [t])).map((r) => [r.kind, r.machine_id, r.by_id]);
  const mgrUser = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [mgr.memberId]))[0]!.user_id;
  assert.ok(mgrUser);
  assert.deepEqual(ev.at(-1), ["broken", holder.machineId, mgrUser]);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409, "no write after the break");
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-restore" })).status, 200, "it can still read");
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/teams/${t}/lease/break`, { cookie: mgr.cookie })).res.status, 404);
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/teams/${newId("team")}/lease/break`, { cookie: mgr.cookie })).res.status, 404);
});

test("the view's team block (0050): the writer sees write with no holder; a reader sees read and the holder's name; the agent's state and rescue; read-only since a break; null with no team folder", async () => {
  const { holder, reader } = await teamPair();
  await w.db.batch([stmt(`UPDATE members SET name = 'Holder H' WHERE id = ?`, memberId)]);
  let hv = await view(holder.machineId), rv = await view(reader.machineId);
  assert.deepEqual(hv.team, { access: "write", holder: null, state: null, readOnlySince: null, rescued: false });
  assert.deepEqual(rv.team, { access: "read", holder: "Holder H", state: null, readOnlySince: null, rescued: false });
  // (the agent's team report, through the heartbeat; a VM's is refused in vm-heartbeat.test's shape rows)
  assert.equal(await beat(reader.machineId, report({ uptimeS: 70, team: { state: "restored", rescued: false } })), 200);
  assert.equal((await view(reader.machineId)).team!.state, "restored");
  for (const bad of [{ state: "done", rescued: false }, { state: "restored" }, { state: "restored", rescued: 1 }, { state: "restored", rescued: false, x: 1 }, null]) {
    w.clock.t += 1000;
    assert.equal(await beat(reader.machineId, report({ uptimeS: 80, team: bad })), 400, JSON.stringify(bad));
  }
  // (a manager's break: the holder's view is read since then; its stop's rescue is reported)
  const mgr = await person(w, "mgr2@example.com", "manager");
  w.clock.t += 1000;
  const breakAt = w.clock.t;
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/teams/${(await view(holder.machineId)).team ? (await w.db.all<{ team_id: string }>(`SELECT team_id FROM team_leases`))[0]!.team_id : ""}/lease/break`, { cookie: mgr.cookie })).res.status, 200);
  hv = await view(holder.machineId);
  assert.deepEqual([hv.team!.access, hv.team!.readOnlySince], ["read", new Date(breakAt).toISOString()]);
  assert.equal(await beat(holder.machineId, report({ uptimeS: 90, team: { state: "save_failed", rescued: true } })), 200);
  hv = await view(holder.machineId);
  assert.deepEqual([hv.team!.state, hv.team!.rescued], ["save_failed", true]);
  rv = await view(reader.machineId);
  assert.equal(rv.team!.holder, null, "no holder after the break");
  // (a machine whose launch doesn't save the team folder: no team block)
  const plain = await teamContainer(memberId, false);
  assert.equal((await view(plain.machineId)).team, null);
});

test("team lease edges: never taken at or past its launch's own session bound; an enroll run twice writes one 'taken'; a stale lease is expired by the next taker, which then takes it", async () => {
  const other = await addMember(w, "o@example.com", "member", { allocation: 0 });
  const t = await team([memberId, other]);
  const a = await teamContainer(memberId);
  // (at its launch's session bound: no lease)
  await w.db.batch(takeTeamLeaseStmts(a.machineId, 1, T0 + 2000 + LIFE_MS));
  assert.equal(await leaseOf(w.db, a.machineId, 1), undefined);
  // (an enroll's statements run twice at the same instant: one lease, one event)
  await w.db.batch(takeTeamLeaseStmts(a.machineId, 1, T0 + 3000));
  await w.db.batch(takeTeamLeaseStmts(a.machineId, 1, T0 + 3000));
  assert.deepEqual(await events(t), [["taken", a.machineId]]);
  // (past a's bound plus the grace, the next taker (enrolled later, so its own bound is later) expires it, then takes it)
  const b = await teamContainer(other, true, T0 + 2000 + TEAM_LEASE_GRACE_MS + 5000);
  await w.db.batch(takeTeamLeaseStmts(b.machineId, 1, T0 + 2000 + LIFE_MS + TEAM_LEASE_GRACE_MS));
  assert.deepEqual(await events(t), [["taken", a.machineId], ["expired", a.machineId], ["taken", b.machineId]]);
  assert.ok(await leaseOf(w.db, b.machineId, 1));
});

test("team lease break: another project's manager can't break this project's team lease (404, the lease kept)", async () => {
  const { t, holder } = await teamPair();
  const otherProject = newId("project");
  const orgId = (await w.db.all<{ org_id: string }>(`SELECT org_id FROM projects WHERE id = ?`, [w.projectId]))[0]!.org_id;
  await w.db.batch([stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Other', ?, ?, 0, ?)`, otherProject, orgId, T0, T0 + 86_400_000, T0)]);
  await addMember(w, "om@example.com", "manager", { projectId: otherProject });
  const cookie = await signIn(w, "om@example.com");
  assert.equal((await call(w, "POST", `/v1/projects/${otherProject}/teams/${t}/lease/break`, { cookie })).res.status, 404);
  assert.ok(await leaseOf(w.db, holder.machineId, 1), "kept");
  assert.equal((await w.db.all(`SELECT 1 FROM team_lease_events WHERE team_id = ? AND kind = 'broken'`, [t])).length, 0, "and no audit row of a break that didn't happen");
});

test("team credentials: no mint is ever made for a reader's team-save or without the deploy's lock check (refused before the minter); a lock check 31 days old is stale", async () => {
  const { holder, reader } = await teamPair();
  let mints = 0;
  const real = mockStorage((n) => randomBytes(n));
  w.deps.storage = { ...real, mint: async (r) => { mints++; return real.mint(r); } };
  await lockChecked(w.clock.t);
  assert.equal((await agentPost(reader.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409);
  assert.equal(mints, 0, "a reader's team-save never reaches the minter");
  await lockChecked(w.clock.t - 31 * 24 * 3600_000);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409, "31 days old: stale");
  assert.equal(mints, 0, "no lock check, no mint");
  await lockChecked(w.clock.t - 29 * 24 * 3600_000);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 200, "29 days old: fresh");
  assert.equal(mints, 1);
});

test("team lease through a time-limited stop (SEC's HOLD on #449): at its session bound the holder still gets team-save for its final save and records it; a teammate enrolling meanwhile is a reader; the job doesn't expire it", async () => {
  const { holder, reader } = await teamPair();
  await lockChecked(T0 + 2000 + LIFE_MS);
  // (the time limit: the stop, team save first, starts at max_end_ms; 10 minutes into the final save)
  w.clock.t = T0 + 2000 + LIFE_MS + 10 * 60_000;
  await w.db.batch([stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, holder.machineId)]);
  const save = await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" });
  assert.equal(save.status, 200, JSON.stringify(save.json));
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: "d".repeat(64) })).status, 200);
  assert.equal(await runTeamLeaseExpiry(w.db, w.clock.t), 0);
  // (an active teammate, so only the holder's live lease keeps it a reader)
  const lateMember = await addMember(w, "late@example.com", "member", { allocation: 0 });
  await w.db.batch([
    stmt(`UPDATE members SET team_id = (SELECT team_id FROM team_leases LIMIT 1) WHERE id = ?`, lateMember),
    stmt(`INSERT INTO users (id, email, created_ms) VALUES (?, 'late@example.com', ?)`, newId("user"), T0),
    stmt(`UPDATE members SET user_id = (SELECT id FROM users WHERE email = 'late@example.com'), status = 'active' WHERE id = ?`, lateMember),
  ]);
  const late = await teamContainer(lateMember, true, w.clock.t - 1000);
  await w.db.batch(takeTeamLeaseStmts(late.machineId, 1, w.clock.t));
  assert.ok((await w.db.all(`SELECT 1 FROM launches WHERE machine_id = ? AND team_id IS NOT NULL`, [late.machineId])).length === 1, "the teammate's launch has the team");
  assert.equal(await leaseOf(w.db, late.machineId, 1), undefined, "a reader while the holder saves");
  assert.ok(await leaseOf(w.db, holder.machineId, 1));
  assert.ok(reader);
});

test("team credentials: a lease released while the mint runs refuses the credential (409) and records nothing (the record's own guard)", async () => {
  const { holder } = await teamPair();
  await lockChecked(w.clock.t);
  const real = mockStorage((n) => randomBytes(n));
  w.deps.storage = {
    ...real,
    mint: async (r) => {
      await w.db.batch(releaseTeamLeaseStmts(holder.machineId, 1, w.clock.t));
      return real.mint(r);
    },
  };
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409);
  assert.equal((await w.db.all(`SELECT 1 FROM team_mints`)).length, 0);
});

test("team-save: another machine's team-save grant recorded while this one is minted refuses the record (two writers never overlap, even in a race)", async () => {
  const { t, holder, reader } = await teamPair();
  await lockChecked(w.clock.t);
  const real = mockStorage((n) => randomBytes(n));
  w.deps.storage = {
    ...real,
    mint: async (r) => {
      await w.db.batch([stmt(
        `INSERT INTO team_mints (team_id, machine_id, incarnation, purpose, access_key_id, minted_ms, expires_ms) VALUES (?, ?, 1, 'team-save', 'other', ?, ?)`,
        t, reader.machineId, w.clock.t, w.clock.t + 15 * 60_000,
      )]);
      return real.mint(r);
    },
  };
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409);
  assert.equal((await w.db.all(`SELECT 1 FROM team_mints WHERE machine_id = ?`, [holder.machineId])).length, 0);
});

test("team folder, Codex round 1 on #449:one writer at a time (a successor writes only once the old holder's grant ends); a retried report never rolls the restore point back; a removed or moved member gets no fresh team access and the lease's team never splits; the holder's email never shows", async () => {
  // (1) a break, then a successor: refused while the old holder's grant lives, granted after it ends
  const { t, holder, reader } = await teamPair();
  await lockChecked(w.clock.t);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 200);
  const mgr = await person(w, "mgr3@example.com", "manager");
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/teams/${t}/lease/break`, { cookie: mgr.cookie })).res.status, 200);
  await w.db.batch(takeTeamLeaseStmts(reader.machineId, 1, w.clock.t));
  assert.ok(await leaseOf(w.db, reader.machineId, 1), "the successor holds the lease");
  const store = w.deps.storage!;
  let mints = 0;
  w.deps.storage = { ...store, mint: async (r) => (mints++, store.mint(r)) };
  assert.equal((await agentPost(reader.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409, "the old grant still lives");
  assert.equal(mints, 0, "refused before any credential is minted");
  w.deps.storage = store;
  w.clock.t += 15 * 60_000 + 1;
  await lockChecked(w.clock.t);
  assert.equal((await agentPost(reader.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 200, "after it ends");
  // (3) A, then B, then A retried: still B
  const [A, B] = ["a".repeat(64), "b".repeat(64)];
  assert.equal((await agentPost(reader.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: A })).status, 200);
  assert.equal((await agentPost(reader.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: B })).status, 200);
  const retry = await agentPost(reader.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: A });
  assert.deepEqual([retry.status, retry.json], [200, { ok: true }]);
  assert.equal((await agentPost(reader.machineId, "/v1/agent/team-restore-point", { incarnation: 1 })).json!.snapshotId, B);
  // (6) the reader's view: the holder's name, never its email (the holder has no name set)
  assert.equal((await view(holder.machineId)).team!.holder, null);
  // (4) a removed member: no fresh team grant from its running machine
  await w.db.batch([stmt(`UPDATE members SET status = 'removed' WHERE id = (SELECT member_id FROM machines WHERE id = ?)`, reader.machineId)]);
  w.clock.t += 15 * 60_000 + 1;
  for (const purpose of ["team-save", "team-restore"]) {
    assert.equal((await agentPost(reader.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose })).status, 409, purpose);
  }
});

test("team folder: a member moved to another team gets no grant from the running machine for either team; the launch's team stays the one fixed at enroll", async () => {
  const { holder } = await teamPair();
  const other = await team([]);
  await w.db.batch([stmt(`UPDATE members SET team_id = ? WHERE id = ?`, other, memberId)]);
  for (const purpose of ["team-save", "team-restore"]) {
    assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose })).status, 409, purpose);
  }
  assert.equal((await view(holder.machineId)).team, null);
  assert.notEqual((await w.db.all<{ team_id: string }>(`SELECT team_id FROM launches WHERE machine_id = ?`, [holder.machineId]))[0]!.team_id, other);
});

test("team folder backlog (Codex round 1 on #449): the view drops an elapsed lease before the job runs; a reported rescue stays; a mint whose window closed is a 409; NUL-padded hex ids are refused by the schema", async () => {
  const { holder, reader } = await teamPair();
  // (elapsed lease: past its bound plus the grace, the views show no writer and no holder, job or not)
  w.clock.t = T0 + 2000 + LIFE_MS + TEAM_LEASE_GRACE_MS;
  assert.deepEqual([(await view(holder.machineId)).team!.access, (await view(reader.machineId)).team!.holder], ["read", null]);
  // (a rescue stays reported when a later heartbeat omits the team)
  const c = await teamPair();
  assert.equal(await beat(c.holder.machineId, report({ uptimeS: 70, team: { state: "save_failed", rescued: true } })), 200);
  w.clock.t += 1000;
  assert.equal(await beat(c.holder.machineId, report({ uptimeS: 80 })), 200);
  assert.deepEqual([(await view(c.holder.machineId)).team!.rescued, (await view(c.holder.machineId)).team!.state], [true, "save_failed"]);
  // (a mint whose own window closed while minting: 409, nothing recorded)
  await lockChecked(w.clock.t);
  const real = mockStorage((n) => randomBytes(n));
  w.deps.storage = { ...real, mint: async (r) => ({ ...(await real.mint(r)), expiresMs: w.clock.t }) };
  assert.equal((await agentPost(c.holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409);
  // (the schema refuses 64 hex plus a NUL and more)
  const bad = "a".repeat(64) + "\0x";
  await assert.rejects(w.db.batch([stmt(`INSERT INTO team_snapshots (team_id, snapshot_id, machine_id, incarnation, at_ms) VALUES ((SELECT id FROM teams LIMIT 1), ?, ?, 1, ?)`, bad, c.holder.machineId, T0)]));
  await assert.rejects(w.db.batch([stmt(`INSERT INTO teams (id, project_id, name, created_ms, repo_key_id) VALUES (?, ?, 'Bad', ?, ?)`, newId("team"), w.projectId, T0, bad)]));
});

test("team folder, Codex final on #449: a member removed during a restore-point read or a save report gets no later snapshot and moves nothing; a lock check of another bucket never counts; a rescue in an older report is kept", async () => {
  const { holder, reader } = await teamPair();
  await lockChecked(w.clock.t);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 200);
  const [A, B, C] = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: A })).status, 200);
  const remove = (mch: string) => w.db.batch([stmt(`UPDATE members SET status = 'removed' WHERE id = (SELECT member_id FROM machines WHERE id = ?)`, mch)]);
  // (right after the handler's read of the machine's team (its active-member check): the step a request could pause at)
  const afterFirstRead = (then: () => Promise<unknown>) => {
    const all = w.db.all.bind(w.db);
    let done = false;
    w.db.all = (async (sql: string, params?: SqlValue[]) => {
      const out = await all(sql, params);
      if (!done && sql.includes("mb.status = 'active' AND mb.team_id = v.team_id")) {
        done = true;
        await then();
      }
      return out;
    }) as typeof w.db.all;
    return () => {
      w.db.all = all;
      assert.ok(done, "the team read was reached");
    };
  };
  // (1) the reader removed and B recorded after the read began: never B
  let undo = afterFirstRead(async () => {
    await remove(reader.machineId);
    await w.db.batch([stmt(`INSERT INTO team_snapshots (team_id, snapshot_id, machine_id, incarnation, at_ms) SELECT team_id, ?, ?, 1, ? FROM team_leases WHERE machine_id = ?`, B, holder.machineId, w.clock.t, holder.machineId)]);
  });
  const rp = await agentPost(reader.machineId, "/v1/agent/team-restore-point", { incarnation: 1 });
  undo();
  assert.equal((await w.db.all(`SELECT 1 FROM team_snapshots WHERE snapshot_id = ?`, [B])).length, 1, "B was recorded meanwhile");
  assert.ok(rp.status === 409 || rp.json!.snapshotId === A, `got ${rp.status} ${rp.json?.snapshotId}`);
  // (2) the writer removed during its report: 409, the restore point unchanged
  undo = afterFirstRead(() => remove(holder.machineId));
  const st = await agentPost(holder.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: C });
  undo();
  assert.equal(st.status, 409);
  assert.equal((await w.db.all(`SELECT 1 FROM team_snapshots WHERE snapshot_id = ?`, [C])).length, 0);
  // (3) a lock check of this bucket counts nowhere else: the minter is never called
  const d = await teamPair();
  await lockChecked(w.clock.t);
  const other = mockStorage((n) => randomBytes(n), "http://127.0.0.1:9000", "sbgpu-other");
  let mints = 0;
  w.deps.storage = { ...other, mint: async (r) => (mints++, other.mint(r)) };
  assert.equal((await agentPost(d.holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 409);
  assert.equal(mints, 0);
  // (4) uptime 80 without a team report, then the older uptime 70 with the rescue: the rescue stays, the newer report stands
  assert.equal(await beat(d.reader.machineId, report({ uptimeS: 80 })), 200);
  w.clock.t += 1000;
  assert.equal(await beat(d.reader.machineId, report({ uptimeS: 70, team: { state: "save_failed", rescued: true } })), 200);
  assert.equal((await view(d.reader.machineId)).team!.rescued, true);
  assert.equal((await w.db.all<{ uptime_s: number }>(`SELECT uptime_s FROM machine_heartbeats WHERE machine_id = ?`, [d.reader.machineId]))[0]!.uptime_s, 80);
  // (a repeated rescue report is still a good heartbeat, with the one record)
  w.clock.t += 1000;
  assert.equal(await beat(d.reader.machineId, report({ uptimeS: 90, team: { state: "save_failed", rescued: true } })), 200);
  assert.equal((await w.db.all(`SELECT 1 FROM team_rescues WHERE machine_id = ?`, [d.reader.machineId])).length, 1);
});

test("team-save: two identical requests at once get 200 and 429, with one audit row", async () => {
  const { holder } = await teamPair();
  await lockChecked(w.clock.t);
  const real = mockStorage((n) => randomBytes(n));
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let waiting = 0;
  w.deps.storage = { ...real, mint: async (r) => { waiting++; await gate; return real.mint(r); } };
  const both = Promise.all([1, 2].map(() => agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })));
  while (waiting < 2) await new Promise((r) => setTimeout(r, 1));
  open();
  assert.deepEqual((await both).map((x) => x.status).sort(), [200, 429]);
  assert.equal((await w.db.all(`SELECT 1 FROM team_mints WHERE machine_id = ?`, [holder.machineId])).length, 1);
});

test("team folder: a granted holder whose lease was broken records no snapshot; a launch enrolled before its team had a repository stays without team access", async () => {
  const { t, holder } = await teamPair();
  await lockChecked(w.clock.t);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-save" })).status, 200);
  const mgr = await person(w, "mgr4@example.com", "manager");
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/teams/${t}/lease/break`, { cookie: mgr.cookie })).res.status, 200);
  assert.equal((await agentPost(holder.machineId, "/v1/agent/team-save-status", { incarnation: 1, snapshotId: "d".repeat(64) })).status, 409);
  assert.equal((await w.db.all(`SELECT 1 FROM team_snapshots`)).length, 0);
  // (no repository at enroll: the launch's team stays unset, even once the repository exists)
  const solo = await addMember(w, `s${Math.random()}@example.com`, "member", { allocation: 0 });
  const t2 = await team([solo], false);
  const c = await teamContainer(solo);
  await w.db.batch(takeTeamLeaseStmts(c.machineId, 1, T0 + 2000));
  await w.db.batch([stmt(`UPDATE teams SET repo_key_id = ? WHERE id = ?`, KEY, t2)]);
  assert.equal((await agentPost(c.machineId, "/v1/agent/team-storage-credentials", { incarnation: 1, purpose: "team-restore" })).status, 409);
  assert.equal(await leaseOf(w.db, c.machineId, 1), undefined);
});

test("team lease expiry through the registered scheduled job:due past its bound plus the grace, it's expired with its event", async () => {
  const { SCHEDULED_JOBS } = await import("./jobs.ts");
  const job = SCHEDULED_JOBS.find((j) => j.name === "team lease expiry")!;
  const { holder } = await teamPair();
  const env = (now: number) => ({ ...jenv(), now }) as never;
  assert.equal(await job.run(env(T0 + 2000 + LIFE_MS + TEAM_LEASE_GRACE_MS - 1)), 0);
  assert.equal(await job.run(env(T0 + 2000 + LIFE_MS + TEAM_LEASE_GRACE_MS)), 1);
  assert.equal(await leaseOf(w.db, holder.machineId, 1), undefined);
});
