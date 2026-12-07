import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { newId } from "@sbgpu/api";
import type { ProviderMachineStatus, LaunchSpec } from "@sbgpu/providers";
import { machineName, nameFields } from "@sbgpu/providers";
import { stmt } from "./db.ts";
import { recordContainerId, recordContainerIntent, type ContainerProvider } from "./container.ts";
import { SWEEP_BACKOFF_BASE_MS, SWEEP_BACKOFF_CAP_MS, SWEEP_CLAIM, SWEEP_END_BATCH, backoffMs, runContainerSweep, type SweepEnv } from "./sweep.ts";
import { WATCHDOG_BUDGET_MS } from "./vm.ts";
import { T0, addMember, world, type World } from "./testing/world.ts";
import { credentialFingerprint, credentialKeys, sealCredential } from "./credential-seal.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const RATE = { providerCostPerHour: 590_000, marginBps: 3000 };

/** A RunPod listing the pods it holds (by name), each running unless given another state. */
class FakeRunPod implements ContainerProvider {
  pods = new Map<string, { name: string; state: ProviderMachineStatus["state"] }>();
  terminated: string[] = [];
  /** Every terminate call, taken or not. */
  calls = 0;
  listFails = false;
  terminateFails = new Set<string>();
  /** Every terminate fails: "reject" (nothing happens) or "lost" (the pod is ended, then the reply is lost). */
  failAll: "reject" | "lost" | null = null;
  add(id: string, name: string, state: ProviderMachineStatus["state"] = "running") {
    this.pods.set(id, { name, state });
  }
  async launch(spec: LaunchSpec): Promise<{ providerMachineId: string }> {
    throw new Error(`no creates here (${spec.machineId})`);
  }
  async status(id: string): Promise<ProviderMachineStatus> {
    throw new Error(`no status reads here (${id})`);
  }
  /** Terminate calls per pod. */
  callsById = new Map<string, number>();
  async terminate(id: string): Promise<void> {
    this.calls++;
    this.callsById.set(id, (this.callsById.get(id) ?? 0) + 1);
    if (this.failAll === "lost") this.pods.delete(id);
    if (this.failAll !== null) throw new Error("provider down");
    if (this.terminateFails.has(id)) throw new Error("provider down");
    this.terminated.push(id);
    this.pods.delete(id);
  }
  /** listMachines calls. */
  listCalls = 0;
  async listMachines(_opts?: { shouldStop?: () => boolean }): Promise<ProviderMachineStatus[]> {
    this.listCalls++;
    if (this.listFails) throw new Error("list malformed");
    return [...this.pods].map(([id, p]) => ({ provider: "runpod", providerMachineId: id, ...nameFields(p.name), state: p.state }) as ProviderMachineStatus);
  }
}

let w: World;
let rp: FakeRunPod;
let alerts: string[];
let elapsed = 0;
let memberId: string;
let allocationId: string;
beforeEach(async () => {
  rp = new FakeRunPod();
  alerts = [];
  elapsed = 0;
  w = await world({});
  memberId = await addMember(w, "m@example.com", "member", { allocation: 0 });
  allocationId = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [memberId]))[0]!.id;
});

const env = (): SweepEnv => ({
  installation: "test",
  db: w.db,
  clock: () => w.clock.t,
  provider: rp,
  expect: { image: "", launcher: [], bootEnv: "SBGPU_BOOT_TOKEN" },
  randomBytes: (n) => new Uint8Array(n),
  elapsedMs: () => elapsed,
  alert: (line) => alerts.push(line),
});

/** A machine with a container launch at incarnation 1: its intent, and its pod's id when given. */
async function launch(podId: string | null = null): Promise<string> {
  const machineId = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
      `m:${w.projectId}:${memberId}`, machineId, w.projectId, allocationId, memberId, T0,
    ),
  ]);
  await recordContainerIntent(w.db, { machineId, incarnation: 1, agentSha256: sha("a"), credentialKind: "ours", rate: RATE, createdMs: T0, tokenSha256: sha(machineId) });
  if (podId !== null) assert.equal(await recordContainerId(w.db, machineId, 1, podId), "recorded");
  return machineId;
}
const mark = (m: string) =>
  w.db.run(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'abort', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, [T0, m]);
const finish = async (m: string) => {
  await mark(m);
  await w.db.run(`UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL WHERE machine_id = ?`, [T0 + 1000, m]);
};
const name = (m: string, inc = 1, installation = "test") => machineName(installation, m, inc);

test("kept: a live launch's own pod, a pod of a launch with no id yet, and one the watchdog is ending; ended by id, each alerted: no launch, a terminated launch, a stale incarnation, a live launch's extra pod", async () => {
  const live = await launch("pod-live");
  rp.add("pod-live", name(live));
  const noId = await launch();
  rp.add("pod-noid", name(noId));
  const ending = await launch("pod-ending");
  await mark(ending);
  rp.add("pod-ending", name(ending));
  const none = newId("machine");
  rp.add("pod-none", name(none));
  const done = await launch("pod-done");
  await finish(done);
  rp.add("pod-done", name(done));
  rp.add("pod-stale", name(live, 2)); // (the live machine's incarnation 2 has no launch)
  rp.add("pod-extra", name(live));
  rp.add("pod-gone", name(none, 3), "terminated"); // (listed, but gone: nothing to do)
  assert.equal(await runContainerSweep(env()), 4);
  assert.deepEqual(rp.terminated.sort(), ["pod-done", "pod-extra", "pod-none", "pod-stale"]);
  assert.deepEqual(alerts.sort(), [
    `orphan pod pod-done (${done} incarnation 1): launch-terminated; ended`,
    `orphan pod pod-extra (${live} incarnation 1): not-the-launch-pod; ended`,
    `orphan pod pod-none (${none} incarnation 1): no-launch; ended`,
    `orphan pod pod-stale (${live} incarnation 2): no-launch; ended`,
  ].sort());
  // nothing else touched: the next run ends nothing
  alerts.length = 0;
  assert.equal(await runContainerSweep(env()), 0);
  assert.deepEqual(alerts, []);
});

test("another installation's pods are reported (one line a run) and never touched, whatever their launch rows say", async () => {
  const m = newId("machine");
  rp.add("pod-a", name(m, 1, "othr"));
  rp.add("pod-b", name(m, 2, "othr"));
  assert.equal(await runContainerSweep(env()), 0);
  assert.deepEqual([rp.terminated, alerts], [[], ["2 pod(s) of another installation; left as they are"]]);
});

test("a list that can't be read ends nothing and fails the run; a launch row that can't be read leaves that pod and fails the run after the others", async () => {
  const a = newId("machine");
  const b = newId("machine");
  rp.add("pod-a", name(a));
  rp.add("pod-b", name(b));
  rp.listFails = true;
  await assert.rejects(runContainerSweep(env()), /^Error: the pod list couldn't be read$/);
  assert.deepEqual(rp.terminated, []);
  rp.listFails = false;
  const all = w.db.all.bind(w.db);
  w.db.all = (async (sql: string, params?: unknown[]) => {
    if (/FROM launches WHERE machine_id = \? AND incarnation = \? AND mode = 'container'/.test(sql) && (params as unknown[])[0] === a) throw new Error("D1 down");
    return all(sql, params as never);
  }) as typeof w.db.all;
  try {
    await assert.rejects(runContainerSweep(env()), /^Error: pod-a: its launch couldn't be read$/);
  } finally {
    w.db.all = all;
  }
  assert.deepEqual(rp.terminated, ["pod-b"]);
});

test("a termination the provider doesn't take is reported after the others; it is tried again once its back-off has passed", async () => {
  const a = newId("machine");
  const b = newId("machine");
  rp.add("pod-a", name(a));
  rp.add("pod-b", name(b));
  rp.terminateFails.add("pod-a");
  await assert.rejects(runContainerSweep(env()), /^Error: pod-a: its termination wasn't taken$/);
  assert.deepEqual(rp.terminated, ["pod-b"]);
  rp.terminateFails.clear();
  // the next run within the back-off doesn't ask again: one count, not a failure
  w.clock.t += SWEEP_BACKOFF_BASE_MS - 1;
  alerts = [];
  assert.equal(await runContainerSweep(env()), 0);
  assert.equal(rp.calls, 2);
  assert.deepEqual(alerts, ["1 orphan pod(s) waiting to be tried again (back-off; most attempts 1)"]);
  w.clock.t += 1;
  assert.equal(await runContainerSweep(env()), 1);
  assert.deepEqual(rp.terminated, ["pod-b", "pod-a"]);
});

test("back-off (0030): a new orphan is tried at once; each refused attempt doubles the wait, from the last attempt, up to the cap", async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 1000].map(backoffMs), [1, 2, 4, 8, 16, 32, 60, 60, 60].map((m) => m * 60_000));
  assert.equal(backoffMs(7), SWEEP_BACKOFF_CAP_MS);
  for (const n of [0, -1, 1.5, NaN]) assert.throws(() => backoffMs(n), RangeError, String(n));
  const mx = newId("machine");
  rp.add("pod-x", name(mx));
  rp.terminateFails.add("pod-x");
  const t0 = w.clock.t;
  const asked: number[] = [];
  // a run every minute for three hours: asked only at each back-off's end
  for (let minute = 0; minute <= 180; minute++) {
    w.clock.t = t0 + minute * 60_000;
    const before = rp.calls;
    await runContainerSweep(env()).catch(() => {});
    if (rp.calls > before) asked.push(minute);
  }
  assert.deepEqual(asked, [0, 1, 3, 7, 15, 31, 63, 123]);
  const row = await w.db.all<{ attempts: number; last_ms: number; machine_id: string }>(`SELECT attempts, last_ms, machine_id FROM sweep_attempts WHERE provider_machine_id = 'pod-x'`);
  // (with the pod's machine, from its name, so deleteMachine waits for it all this time (0054; Codex on #476 at 796de50))
  assert.deepEqual(row.map((r) => ({ ...r })), [{ attempts: 8, last_ms: t0 + 123 * 60_000, machine_id: mx }]);
  // (a row from before 0054, with no machine: the next claim writes it)
  await w.db.batch([stmt(`UPDATE sweep_attempts SET machine_id = NULL, last_ms = ? WHERE provider_machine_id = 'pod-x'`, w.clock.t - SWEEP_BACKOFF_CAP_MS)]);
  await runContainerSweep(env()).catch(() => {});
  assert.deepEqual((await w.db.all<{ machine_id: string }>(`SELECT machine_id FROM sweep_attempts WHERE provider_machine_id = 'pod-x'`)).map((r) => r.machine_id), [mx], "refreshed at its next claim");
  // another orphan seen meanwhile is tried at once, not behind the first one's back-off
  rp.add("pod-y", name(newId("machine")));
  const before = rp.calls;
  await runContainerSweep(env()).catch(() => {});
  assert.equal(rp.calls, before + 1);
  assert.deepEqual(rp.terminated, ["pod-y"]);
});

test("back-off (0030): the attempt is recorded before the call; a machine no longer an orphan is forgotten; an unreadable list forgets nothing", async () => {
  rp.add("pod-a", name(newId("machine")));
  rp.failAll = "lost"; // (ended, then the reply is lost)
  await assert.rejects(runContainerSweep(env()));
  assert.equal((await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id = 'pod-a'`)).length, 1, "recorded though the call failed");
  rp.failAll = null;
  rp.add("pod-b", name(newId("machine")));
  rp.terminateFails.add("pod-b");
  w.clock.t += 1; // (a row is forgotten only by a run that listed after it was stamped)
  await assert.rejects(runContainerSweep(env()));
  // pod-a is gone from the list: its row goes; pod-b's stays
  assert.deepEqual((await w.db.all<{ id: string }>(`SELECT provider_machine_id AS id FROM sweep_attempts ORDER BY id`)).map((r) => r.id), ["pod-b"]);
  rp.listFails = true;
  rp.pods.clear();
  await assert.rejects(runContainerSweep(env()), /couldn't be read/);
  assert.deepEqual((await w.db.all<{ id: string }>(`SELECT provider_machine_id AS id FROM sweep_attempts`)).map((r) => r.id), ["pod-b"]);
  // a kept machine (its launch's own pod) is no orphan: never recorded
  rp.listFails = false;
  const m = await launch("pod-own");
  rp.add("pod-own", name(m));
  w.clock.t += 1;
  await runContainerSweep(env());
  assert.deepEqual((await w.db.all<{ id: string }>(`SELECT provider_machine_id AS id FROM sweep_attempts`)).map((r) => r.id), []);
});

test("back-off: a run whose whole list holds no pod of ours forgets the attempts (their pods are gone), so a machine's DELETE is held no longer (0054; Codex's narrow check on #476 at 71012d7); an unreadable list still forgets nothing", async () => {
  const mz = newId("machine");
  rp.add("pod-z", name(mz));
  rp.terminateFails.add("pod-z");
  await assert.rejects(runContainerSweep(env()));
  assert.deepEqual((await w.db.all<{ m: string }>(`SELECT machine_id AS m FROM sweep_attempts WHERE provider_machine_id = 'pod-z'`)).map((r) => r.m), [mz], "the attempt names its machine");
  // (the pod ends; the next lists are empty)
  rp.terminateFails.clear();
  rp.pods.clear();
  w.clock.t += 1;
  rp.listFails = true;
  await assert.rejects(runContainerSweep(env()), /couldn't be read/);
  assert.equal((await w.db.all(`SELECT 1 FROM sweep_attempts`)).length, 1, "an unreadable empty list proves nothing: kept");
  rp.listFails = false;
  await runContainerSweep(env());
  assert.deepEqual(await w.db.all(`SELECT 1 FROM sweep_attempts`), [], "a whole empty list: forgotten");
  // (a row stamped in this run's own listing millisecond is still kept: another run's, about a pod not listed yet)
  await w.db.batch([stmt(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms, machine_id) VALUES ('runpod', 'pod-new', 1, ?, ?)`, w.clock.t, mz)]);
  await runContainerSweep(env());
  assert.equal((await w.db.all(`SELECT 1 FROM sweep_attempts`)).length, 1, "claimed at the list's moment: kept");
});

test("at most a batch of orphans ended a run; the rest wait for the next, and the run says so", async () => {
  for (let i = 0; i <= SWEEP_END_BATCH; i++) rp.add(`pod-${i}`, name(newId("machine")));
  await assert.rejects(runContainerSweep(env()), /^Error: more orphans than one run ends$/);
  assert.equal(rp.terminated.length, SWEEP_END_BATCH);
  assert.equal(await runContainerSweep(env()), 1);
});

test("the cap counts attempts, not confirmations: terminations that are rejected, or whose reply is lost after the pod ended, still stop at a batch a run", async () => {
  for (const mode of ["reject", "lost"] as const) {
    rp = new FakeRunPod();
    for (let i = 0; i < SWEEP_END_BATCH + 5; i++) rp.add(`pod-${mode}-${i}`, name(newId("machine")));
    rp.failAll = mode;
    await assert.rejects(runContainerSweep(env()), /more orphans than one run ends/, mode);
    assert.equal(rp.calls, SWEEP_END_BATCH, mode);
    assert.equal(rp.pods.size, mode === "lost" ? 5 : SWEEP_END_BATCH + 5, mode);
  }
});

test("no termination once the run's time budget is spent; the orphans left are reported for the next run", async () => {
  rp.add("pod-a", name(newId("machine")));
  elapsed = 60_000;
  const sqls: string[] = [];
  await assert.rejects(runContainerSweep({ ...env(), db: spendingDb((sql) => void sqls.push(sql)) }), /^Error: the run's time was spent with orphans left$/);
  assert.equal(rp.calls, 0);
  assert.ok(!sqls.some((q) => q.includes("sweep_attempts (provider")), "no attempt claimed, so none to give back");
  elapsed = 59_999;
  assert.equal(await runContainerSweep(env()), 1);
});

test("the sweep needs its adapter and this installation", async () => {
  await assert.rejects(runContainerSweep({ ...env(), provider: null }), /no adapter or installation/);
  await assert.rejects(runContainerSweep({ ...env(), installation: null }), /no adapter or installation/);
  assert.equal(rp.terminated.length, 0);
});

// ---------------------------------------------------------------- back-off kept for orphans a run didn't reach (#136 H1)

const rows = async () =>
  new Map((await w.db.all<{ id: string; attempts: number; last_ms: number }>(`SELECT provider_machine_id AS id, attempts, last_ms FROM sweep_attempts`)).map((r) => [r.id, { attempts: r.attempts, last_ms: r.last_ms }]));
const seed = (id: string, attempts: number, lastMs: number) =>
  w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', ?, ?, ?)`, [id, attempts, lastMs]);

test("back-off: 25 refusing orphans over 10 runs a minute apart: each pod's calls are its recorded attempts, none past the schedule", async () => {
  const ids = Array.from({ length: SWEEP_END_BATCH + 5 }, (_, i) => `pod-${String(i).padStart(2, "0")}`);
  for (const id of ids) {
    rp.add(id, name(newId("machine")));
    rp.terminateFails.add(id);
  }
  const t0 = w.clock.t;
  for (let minute = 0; minute < 10; minute++) {
    w.clock.t = t0 + minute * 60_000;
    await runContainerSweep(env()).catch(() => {});
  }
  const r = await rows();
  // (within 9 minutes the schedule allows attempts at 0, 1, 3 and 7 minutes after the first: at most 4)
  for (const id of ids) {
    const calls = rp.callsById.get(id) ?? 0;
    assert.equal(r.get(id)?.attempts ?? 0, calls, `${id}: its row counts every call`);
    assert.ok(calls >= 1 && calls <= 4, `${id}: ${calls} calls`);
  }
});

test("back-off: a batch break keeps a later orphan's wait (21 new orphans, then one an hour into its back-off)", async () => {
  for (let i = 0; i <= SWEEP_END_BATCH; i++) rp.add(`pod-${String(i).padStart(2, "0")}`, name(newId("machine")));
  rp.add("pod-late", name(newId("machine")));
  await seed("pod-late", 7, w.clock.t);
  await assert.rejects(runContainerSweep(env()), /more orphans than one run ends/);
  assert.deepEqual((await rows()).get("pod-late"), { attempts: 7, last_ms: w.clock.t });
  w.clock.t += 60_000;
  await runContainerSweep(env()).catch(() => {});
  assert.equal(rp.callsById.get("pod-late") ?? 0, 0, "still waiting its hour");
});

test("back-off: a time budget spent before the first pod keeps every waiting orphan's row", async () => {
  rp.add("pod-a", name(newId("machine")));
  rp.add("pod-b", name(newId("machine")));
  await seed("pod-b", 3, w.clock.t);
  elapsed = 60_000;
  await assert.rejects(runContainerSweep(env()), /time was spent/);
  assert.deepEqual((await rows()).get("pod-b"), { attempts: 3, last_ms: w.clock.t });
  assert.equal(rp.calls, 0);
});

test("back-off: a pod whose launch row can't be read keeps its row; one its launch now keeps, or no longer listed, is forgotten", async () => {
  const a = newId("machine");
  rp.add("pod-a", name(a));
  rp.add("pod-c", name(newId("machine"))); // (a readable orphan beside it, so the run reads the table)
  await seed("pod-a", 5, w.clock.t);
  const all = w.db.all.bind(w.db);
  w.db.all = (async (sql: string, params?: unknown[]) => {
    if (/FROM launches WHERE machine_id = \? AND incarnation = \? AND mode = 'container'/.test(sql) && (params as unknown[])[0] === a) throw new Error("D1 down");
    return all(sql, params as never);
  }) as typeof w.db.all;
  try {
    await assert.rejects(runContainerSweep(env()), /pod-a: its launch couldn't be read/);
  } finally {
    w.db.all = all;
  }
  assert.deepEqual((await rows()).get("pod-a"), { attempts: 5, last_ms: w.clock.t });
  // kept by its launch: forgotten
  const m = await launch("pod-own");
  rp.add("pod-own", name(m));
  await seed("pod-own", 2, w.clock.t);
  rp.pods.delete("pod-a"); // (no longer listed: forgotten too)
  rp.pods.delete("pod-c");
  w.clock.t += 1; // (a row is forgotten only by a run that listed after it was stamped)
  await runContainerSweep(env());
  assert.deepEqual([...(await rows()).keys()], []);
});

test("back-off: the waiting line names the most attempts, and says when an orphan is at the hourly cap", async () => {
  rp.add("pod-a", name(newId("machine")));
  rp.add("pod-b", name(newId("machine")));
  await seed("pod-a", 2, w.clock.t);
  await seed("pod-b", 9, w.clock.t);
  alerts = [];
  await runContainerSweep(env());
  assert.deepEqual(alerts, ["2 orphan pod(s) waiting to be tried again (back-off; most attempts 9, at the hourly cap)"]);
});

test("Y05 F1: two sweeps at once over one new orphan: one claims it and calls the provider once; the other sees it waiting", async () => {
  rp.add("pod-race", name(newId("machine")));
  rp.terminateFails.add("pod-race");
  // both runs read the pod list (and, with it, no attempt row) before either claims
  let arrived = 0;
  let release!: () => void;
  const both = new Promise<void>((ok) => (release = ok));
  const list = rp.listMachines.bind(rp);
  rp.listMachines = async () => {
    const out = await list();
    if (++arrived === 2) release();
    await both;
    return out;
  };
  alerts = [];
  const results = await Promise.allSettled([runContainerSweep(env()), runContainerSweep(env())]);
  assert.equal(rp.callsById.get("pod-race"), 1, "one provider call between the two runs");
  assert.deepEqual((await rows()).get("pod-race"), { attempts: 1, last_ms: w.clock.t });
  assert.deepEqual(results.map((r) => (r.status === "rejected" ? String(r.reason) : r.value)).sort(), [0, "Error: pod-race: its termination wasn't taken"].sort(), "the claiming run reports the refusal; the other ends cleanly");
  assert.ok(alerts.includes("1 orphan pod(s) waiting to be tried again (back-off; most attempts 1)"), "the other sees it waiting");
  // and a due orphan claimed by two runs at once: still one call
  w.clock.t += SWEEP_BACKOFF_BASE_MS;
  arrived = 0;
  const both2 = new Promise<void>((ok) => (release = ok));
  rp.listMachines = async () => {
    const out = await list();
    if (++arrived === 2) release();
    await both2;
    return out;
  };
  await Promise.allSettled([runContainerSweep(env()), runContainerSweep(env())]);
  assert.equal(rp.callsById.get("pod-race"), 2);
  assert.equal((await rows()).get("pod-race")!.attempts, 2);
});

test("Y05 (TESTS H1): a later orphan's back-off runs from when it was claimed, not from when the sweep began", async () => {
  const T = w.clock.t;
  rp.add("slow-first", name(newId("machine")));
  rp.add("later", name(newId("machine")));
  rp.terminateFails.add("later");
  // the first termination takes 4 s of the run's time
  const terminate = rp.terminate.bind(rp);
  rp.terminate = async (id: string) => {
    await terminate(id);
    if (id === "slow-first") {
      w.clock.t += 4_000;
      elapsed += 4_000;
    }
  };
  await assert.rejects(runContainerSweep(env()), /later: its termination wasn't taken/);
  assert.deepEqual((await rows()).get("later"), { attempts: 1, last_ms: T + 4_000 }, "stamped when it was claimed");
  // a sweep 56 s after the later pod was tried: still within its 60 s back-off
  w.clock.t = T + 60_000;
  elapsed = 0;
  await runContainerSweep(env()).catch(() => {});
  assert.equal(rp.callsById.get("later"), 1);
  w.clock.t = T + 64_000;
  await runContainerSweep(env()).catch(() => {});
  assert.equal(rp.callsById.get("later"), 2, "and tried again once its 60 s have passed");
});

test("Y05 r3 F2: the back-off runs from the termination request, though the claim's write took time", async () => {
  const T = w.clock.t;
  rp.add("pod-slow", name(newId("machine")));
  rp.terminateFails.add("pod-slow");
  // the first claim write takes 4 s
  const run = w.db.run.bind(w.db);
  let slowed = false;
  w.db.run = (async (sql: string, params?: unknown[]) => {
    const r = await run(sql, params as never);
    if (!slowed && sql === SWEEP_CLAIM) {
      slowed = true;
      w.clock.t += 4_000;
      elapsed += 4_000;
    }
    return r;
  }) as typeof w.db.run;
  try {
    await assert.rejects(runContainerSweep(env()), /pod-slow: its termination wasn't taken/);
  } finally {
    w.db.run = run;
  }
  assert.deepEqual((await rows()).get("pod-slow"), { attempts: 1, last_ms: T + 4_000 }, "stamped at the request");
  w.clock.t = T + 60_000;
  elapsed = 0;
  await runContainerSweep(env()).catch(() => {});
  assert.equal(rp.callsById.get("pod-slow"), 1, "56 s after the request: still waiting");
  w.clock.t = T + 64_000;
  await runContainerSweep(env()).catch(() => {});
  assert.equal(rp.callsById.get("pod-slow"), 2);
});

test("Y05 r3 (TESTS H1): a run paused between its claim and the restamp still holds the orphan from the claim's own time", async () => {
  const T = w.clock.t;
  rp.add("pod-claim-gap", name(newId("machine")));
  rp.terminateFails.add("pod-claim-gap");
  w.clock.t = T + 4_000;
  let announce!: () => void;
  const claimed = new Promise<void>((ok) => (announce = ok));
  let release!: () => void;
  const gate = new Promise<void>((ok) => (release = ok));
  const run = w.db.run.bind(w.db);
  let paused = false;
  w.db.run = (async (sql: string, params?: unknown[]) => {
    const r = await run(sql, params as never);
    if (!paused && sql === SWEEP_CLAIM && r.changes === 1) {
      paused = true;
      announce();
      await gate;
    }
    return r;
  }) as typeof w.db.run;
  const first = runContainerSweep({ ...env(), elapsedMs: () => w.clock.t - T }).catch(() => {});
  try {
    await claimed;
    // (paused to the first run's deadline: the second run sees the claim, stamped at its own time, and waits)
    w.clock.t = T + 60_000;
    await runContainerSweep(env()).catch(() => {});
  } finally {
    release();
    await first;
    w.db.run = run;
  }
  // (the second run waited on the claim; the first, its time spent when it resumed, sent nothing either)
  assert.equal(rp.callsById.get("pod-claim-gap"), undefined, "no run called the provider");
});

test("Y05 r2 F1: a sweep that listed before an orphan appeared doesn't forget another run's newer claim on it", async () => {
  const T = w.clock.t;
  rp.terminateFails.add("pod-late");
  // (a pod of ours already listed, so the older run reads the attempt rows and reaches its cleanup)
  rp.add("pod-already-there", name(newId("machine")));
  // the older run lists (no pod-late yet), then waits while a newer run lists, claims and tries it
  let release!: () => void;
  const hold = new Promise<void>((ok) => (release = ok));
  const list = rp.listMachines.bind(rp);
  let first = true;
  rp.listMachines = async () => {
    const out = await list();
    if (first) {
      first = false;
      await hold;
    }
    return out;
  };
  const older = runContainerSweep(env());
  await new Promise((r) => setTimeout(r, 0));
  rp.listMachines = list;
  rp.add("pod-late", name(newId("machine")));
  // (the newer claim in the very millisecond of the older list: still kept; Codex Y05 r3 F1)
  await assert.rejects(runContainerSweep(env()), /pod-late: its termination wasn't taken/);
  assert.equal(rp.callsById.get("pod-late"), 1);
  // the older run ends: pod-late wasn't in its list, but the claim is newer than its list, so it stays
  release();
  await older.catch(() => {});
  assert.deepEqual((await rows()).get("pod-late"), { attempts: 1, last_ms: T }, "the newer claim is kept");
  // and within its back-off, the next run doesn't call the provider again
  w.clock.t = T + 2;
  await runContainerSweep(env()).catch(() => {});
  assert.equal(rp.callsById.get("pod-late"), 1, "one termination request in the first 60 s");
});

// ---------------------------------------------------------------- each organization's own account (BYO, #204)

/** A byok organization with a sealed RunPod key (status `status`), a project and a member; launches on its own account. */
async function byok(status = "ok", KEY = "rpa_ORGKEY0123456789abcdefghijklmnop") {
  const kek = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 3)).toString("base64");
  const fpk = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => 190 - i)).toString("base64");
  const secrets = { env: "test", CREDENTIAL_KEKS: `k1:${kek}`, CREDENTIAL_FINGERPRINT_KEY: fpk };
  const keys = (await credentialKeys(secrets.CREDENTIAL_KEKS, secrets.CREDENTIAL_FINGERPRINT_KEY))!;
  const [userId, credId, orgId, projectId] = [newId("user"), newId("credential"), newId("org"), newId("project")];
  const sealed = await sealCredential(keys, { env: "test", orgId, provider: "runpod", credentialId: credId, version: 1 }, KEY);
  await w.db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms) VALUES (?, 'B', 'byok', 0, ?)`, orgId, T0),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, margin_bps_override, budget, created_ms) VALUES (?, ?, 'P', ?, ?, NULL, 0, ?)`, projectId, orgId, T0, T0 + 86_400_000, T0),
    stmt(`INSERT INTO users (id, email, created_ms) VALUES (?, ?, ?)`, userId, `${userId}@example.com`, T0),
    stmt(
      `INSERT INTO provider_credentials (id, org_id, provider, version, sealed, nonce, kek_version, fingerprint, status, last_checked_ms, set_by, set_ms) VALUES (?, ?, 'runpod', 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      credId, orgId, sealed.sealed, sealed.nonce, sealed.kekVersion, await credentialFingerprint(keys, KEY), status, T0, userId, T0,
    ),
  ]);
  const member = await addMember(w, `${newId("member")}@example.com`, "member", { projectId });
  const alloc = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [member]))[0]!.id;
  const orgLaunch = async (podId: string | null = null) => {
    const machineId = newId("machine");
    await w.db.batch([
      stmt(
        `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
         VALUES (?, ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
        `m:${projectId}:${member}`, machineId, projectId, alloc, member, T0,
      ),
    ]);
    await recordContainerIntent(w.db, { machineId, incarnation: 1, agentSha256: sha("a"), credentialKind: "org", credential: { id: credId, version: 1 }, rate: { providerCostPerHour: RATE.providerCostPerHour, marginBps: 0 }, createdMs: T0, tokenSha256: sha(machineId) });
    if (podId !== null) assert.equal(await recordContainerId(w.db, machineId, 1, podId), "recorded");
    return machineId;
  };
  const org = new FakeRunPod();
  const keysSeen: string[] = [];
  const orgEnv = (o: Partial<SweepEnv> = {}): SweepEnv => ({ ...env(), orgProvider: (k) => { keysSeen.push(k); return org; }, credentialSecrets: secrets, ...o });
  return { orgId, credId, KEY, org, keysSeen, orgEnv, orgLaunch };
}

test("BYO sweep: an org's account is listed with its own key; its orphans are ended there, its live pods kept, ours untouched", async () => {
  const b = await byok();
  const kept = await b.orgLaunch("orgpod1");
  b.org.add("orgpod1", machineName("test", kept, 1));
  b.org.add("orgpod2", machineName("test", newId("machine"), 1)); // (no launch: an orphan on the org's account)
  b.org.add("orgpod3", machineName("othr", newId("machine"), 1)); // (another installation: left alone)
  assert.equal(await runContainerSweep(b.orgEnv()), 1);
  assert.deepEqual(b.org.terminated, ["orgpod2"]);
  assert.deepEqual(rp.terminated, [], "our provider ends nothing of the org's");
  assert.deepEqual(b.keysSeen, [b.KEY], "the org's key, opened once for this run");
  assert.ok(alerts.some((a) => /orgpod2 on organization .*'s account .*no-launch; ended/.test(a)), alerts.join(" | "));
  assert.ok(alerts.some((a) => /1 pod\(s\) of another installation/.test(a)));
});

test("BYO sweep: a live launch's own pod listed through another account's key is left running and alerted (keys may share an account)", async () => {
  const b = await byok();
  const plat = await launch("platpod");
  const orgm = await b.orgLaunch("orgpod");
  // (each pod named for a LIVE launch of the other account)
  b.org.add("platpod", machineName("test", plat, 1));
  rp.add("orgpod", machineName("test", orgm, 1));
  await runContainerSweep(b.orgEnv());
  assert.deepEqual(b.org.terminated, []);
  assert.deepEqual(rp.terminated, []);
  assert.equal(alerts.filter((a) => /may share one RunPod account; left running/.test(a)).length, 2, alerts.join(" | "));
  // (and out of the back-off: no attempt recorded for either)
  assert.deepEqual(await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id IN ('platpod', 'orgpod')`), []);
});

test("two orgs' keys on one account: a live launch's own pod is never ended by the other org's sweep (sec2 B1)", async () => {
  const shared = new FakeRunPod();
  const a = await byok("ok", "rpa_KEYAAAA0123456789abcdefghijklmnop");
  const b = await byok("ok", "rpa_KEYBBBB0123456789abcdefghijklmnop");
  const bm = await b.orgLaunch("bpod");
  shared.add("bpod", machineName("test", bm, 1));
  await runContainerSweep(a.orgEnv({ orgProvider: () => shared }));
  assert.deepEqual(shared.terminated, []);
  // (seen on A's list, it's B's live pod: left running AND said, not quietly taken as A's)
  assert.ok(alerts.some((x) => /pod bpod of a live launch on organization .*'s account also appears on organization .*'s list/.test(x)), alerts.join(" | "));
});

test("an org key on our account: the org's live pod is never ended by the platform sweep (sec2 B1)", async () => {
  const b = await byok();
  const bm = await b.orgLaunch("orgpod");
  rp.add("orgpod", machineName("test", bm, 1));
  await runContainerSweep(b.orgEnv({ orgProvider: () => rp }));
  assert.deepEqual(rp.terminated, []);
});

test("a terminated launch's pod on a shared account is ended once, not by both sweeps (gpu1)", async () => {
  const shared = new FakeRunPod();
  shared.failAll = "reject"; // (the first termination isn't taken: the second list must still not try again at once)
  const a = await byok("ok", "rpa_KEYAAAA0123456789abcdefghijklmnop");
  const b = await byok("ok", "rpa_KEYBBBB0123456789abcdefghijklmnop");
  const bm = await b.orgLaunch("deadpod");
  await finish(bm);
  shared.add("deadpod", machineName("test", bm, 1));
  // (both orgs' keys list the same account in this one run)
  await runContainerSweep(a.orgEnv({ orgProvider: () => shared })).catch(() => {});
  assert.equal(shared.callsById.get("deadpod") ?? 0, 1, "one attempt across both lists (the back-off claim)");
});

test("BYO sweep: a paused key still sweeps its own account; a key that can't be opened is alerted and the run goes on with the others", async () => {
  for (const status of ["rejected", "revoked", "error"]) {
    const b = await byok(status);
    b.org.add(`orph-${status}`, machineName("test", newId("machine"), 1));
    await runContainerSweep(b.orgEnv());
    assert.ok(b.org.terminated.includes(`orph-${status}`), status);
  }
  // another store's KEKs: the key doesn't open; alerted, ours still swept, nothing thrown for it
  const b = await byok();
  b.org.add("orgorph", machineName("test", newId("machine"), 1));
  rp.add("ourorph", machineName("test", newId("machine"), 1));
  alerts = [];
  await runContainerSweep(b.orgEnv({ credentialSecrets: { env: "test" } }));
  assert.ok(rp.terminated.includes("ourorph"));
  assert.ok(!b.org.terminated.includes("orgorph"));
  assert.ok(alerts.some((a) => /organization .* can't be checked \(its key doesn't open: unavailable\)/.test(a)), alerts.join(" | "));
});

test("BYO sweep: an org list that can't be read fails the run by name after the others are swept, and no attempt is forgotten that run", async () => {
  const b = await byok();
  b.org.listFails = true;
  rp.add("ourorph", machineName("test", newId("machine"), 1));
  // an attempt recorded earlier for a pod this run can't see (it may be on the org's account)
  await w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'unseen', 1, ?)`, [w.clock.t - 1]);
  await assert.rejects(runContainerSweep(b.orgEnv()), /pod list couldn't be read/);
  assert.ok(rp.terminated.includes("ourorph"));
  assert.deepEqual((await w.db.all<{ provider_machine_id: string }>(`SELECT provider_machine_id FROM sweep_attempts WHERE provider_machine_id = 'unseen'`)).map((r) => r.provider_machine_id), ["unseen"]);
  assert.ok(alerts.some((a) => /can't be checked \(its pod list couldn't be read\)/.test(a)));
});

test("BYO sweep: without the org adapter or the store, only our account is swept (as before)", async () => {
  const b = await byok();
  b.org.add("orgorph", machineName("test", newId("machine"), 1));
  await runContainerSweep(b.orgEnv({ orgProvider: undefined }));
  await runContainerSweep(b.orgEnv({ credentialSecrets: undefined }));
  assert.deepEqual(b.org.terminated, []);
  assert.deepEqual(b.keysSeen, []);
});

test("BYO sweep: a pod named for another org's live launch but not its pod id is an orphan on the account it's on", async () => {
  const a = await byok("ok", "rpa_KEYAAAA0123456789abcdefghijklmnop");
  const b = await byok("ok", "rpa_KEYBBBB0123456789abcdefghijklmnop");
  const bm = await b.orgLaunch("bpod");
  a.org.add("bpod-on-a", machineName("test", bm, 1));
  const byKey = new Map([["rpa_KEYAAAA0123456789abcdefghijklmnop", a.org], ["rpa_KEYBBBB0123456789abcdefghijklmnop", b.org]]);
  await runContainerSweep(a.orgEnv({ orgProvider: (k) => byKey.get(k)! }));
  // (B's launch is live and holds "bpod", not this id: an orphan wherever it's listed)
  assert.deepEqual(a.org.terminated, ["bpod-on-a"]);
  assert.deepEqual(b.org.terminated, []);
  assert.ok(alerts.some((x) => /bpod-on-a on organization .*not-the-launch-pod; ended/.test(x)), alerts.join(" | "));
});

test("BYO sweep: more organizations than one batch: every one is listed (tests4 probe A)", async () => {
  const providers = new Map<string, FakeRunPod>();
  const opened: string[] = [];
  let base: Awaited<ReturnType<typeof byok>> | null = null;
  for (let i = 0; i < 52; i++) {
    const key = `rpa_ORGKEY${String(i).padStart(4, "0")}abcdefghijklmnopqrstuv`;
    const b = await byok("ok", key);
    base ??= b;
    providers.set(key, new FakeRunPod());
  }
  const e = base!.orgEnv({ orgProvider: (k) => { opened.push(k); return providers.get(k)!; } });
  for (let run = 0; run < 3; run++) {
    await runContainerSweep(e);
    w.clock.t += 600_000;
  }
  assert.equal(new Set(opened).size, 52);
});

test("BYO sweep: a run stopped before an org's list keeps that org's pods' back-off rows (tests4 probe B)", async () => {
  const b = await byok();
  b.org.add("orgorph", machineName("test", newId("machine"), 1));
  b.org.terminateFails.add("orgorph");
  await assert.rejects(runContainerSweep(b.orgEnv()));
  for (let i = 0; i <= SWEEP_END_BATCH; i++) rp.add(`ours${i}`, machineName("test", newId("machine"), 1));
  w.clock.t += 1;
  await assert.rejects(runContainerSweep(b.orgEnv()), /more orphans than one run ends/);
  assert.equal((await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id = 'orgorph'`)).length, 1);
});

test("BYO sweep: a run out of time before the org accounts sweeps none of them, alerts, and forgets nothing", async () => {
  const b = await byok();
  b.org.add("orgorph", machineName("test", newId("machine"), 1));
  await w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'orgorph', 1, ?)`, [w.clock.t - 3_600_000]);
  elapsed = 10 ** 9;
  await runContainerSweep(b.orgEnv()).catch(() => {});
  assert.deepEqual(b.keysSeen, []);
  assert.ok(alerts.some((a) => /1 organization account\(s\) not swept this run/.test(a)), alerts.join(" | "));
  assert.equal((await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id = 'orgorph'`)).length, 1);
});

test("BYO sweep: when the time runs out each run, the starting organization rotates, so none always waits (tests4 N1)", async () => {
  const providers = new Map<string, FakeRunPod>();
  const opened: string[] = [];
  let base: Awaited<ReturnType<typeof byok>> | null = null;
  for (let i = 0; i < 3; i++) {
    const key = `rpa_ROTKEY${i}0123456789abcdefghijklmnop`;
    const b = await byok("ok", key);
    base ??= b;
    providers.set(key, new FakeRunPod());
  }
  for (let run = 0; run < 3; run++) {
    elapsed = 0;
    const e = base!.orgEnv({
      // (one organization per run: the budget is spent as soon as one key is opened)
      orgProvider: (k) => { opened.push(k); elapsed = 10 ** 9; return providers.get(k)!; },
      randomBytes: (n) => Uint8Array.from({ length: n }, (_, i) => (i === n - 1 ? run : 0)),
    });
    await runContainerSweep(e).catch(() => {});
    w.clock.t += 600_000;
  }
  assert.equal(new Set(opened).size, 3);
});

test("BYO sweep: our list unreadable still sweeps the organizations' accounts, then fails the run by name, forgetting nothing (Codex 5)", async () => {
  const b = await byok();
  b.org.add("orgorph", machineName("test", newId("machine"), 1));
  rp.listFails = true;
  await w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'unseen', 1, ?)`, [w.clock.t - 1]);
  await assert.rejects(runContainerSweep(b.orgEnv()), /pod list couldn't be read/);
  assert.deepEqual(b.org.terminated, ["orgorph"]);
  assert.equal((await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id = 'unseen'`)).length, 1);
});

/** The world's database, with `after(sql)` run after each statement it answers (to spend the run's time there). */
const spendingDb = (after: (sql: string) => void | Promise<void>) =>
  new Proxy(w.db, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop !== "all" && prop !== "run") return v;
      return async (sql: string, params?: unknown[]) => {
        const r = await (v as (s: string, p?: unknown[]) => Promise<unknown>).call(target, sql, params);
        await after(sql);
        return r;
      };
    },
  });

test("no provider call once the run's time is spent: not an org's list after its key's read, nor a termination after the claim or its restamp (Codex 1)", async () => {
  // (the key's read spends the last millisecond: the org isn't listed, and is reported not swept)
  {
    const b = await byok();
    b.org.add("orgorph", machineName("test", newId("machine"), 1));
    let orgsRead = false;
    const db = spendingDb((sql) => {
      if (orgsRead) elapsed = WATCHDOG_BUDGET_MS;
      if (sql.includes("SELECT DISTINCT org_id")) orgsRead = true;
    });
    await runContainerSweep(b.orgEnv({ db })).catch(() => {});
    assert.deepEqual(b.keysSeen, []);
    assert.equal(b.org.listCalls, 0);
    assert.ok(alerts.some((a) => /1 organization account\(s\) not swept this run/.test(a)), alerts.join(" | "));
  }
  // (the claim, or the restamp after it, spends it: the attempt is counted, the pod not ended, the run fails by name)
  for (const [late, spender] of [["late1", SWEEP_CLAIM], ["late2", "UPDATE sweep_attempts SET last_ms"]] as const) {
    rp = new FakeRunPod();
    elapsed = 0;
    rp.add(late, machineName("test", newId("machine"), 1));
    const db = spendingDb((sql) => {
      if (sql.startsWith(spender)) elapsed = WATCHDOG_BUDGET_MS;
    });
    await assert.rejects(runContainerSweep({ ...env(), db }), /the run's time was spent with orphans left/);
    assert.equal(rp.calls, 0, spender);
    // (nothing was sent, so the attempt is given back: the next run, a second later, tries it at once; Codex at bb2e4df)
    assert.deepEqual(await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id = ?`, [late]), []);
    elapsed = 0;
    w.clock.t += 1000;
    await runContainerSweep(env());
    assert.deepEqual(rp.terminated, [late]);
  }
});

test("the run's time spent as the termination is sent (the last check passed): nothing sent, an earlier attempt's row given back as it was (Codex at bb2e4df)", async () => {
  rp.add("waited", machineName("test", newId("machine"), 1));
  await w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'waited', 2, ?)`, [w.clock.t - 3_600_000]);
  // (every check before the restamp reads 59,999 ms; the time runs out after it: the check made with the request sees it)
  let sawRestamp = false;
  const db = spendingDb((sql) => {
    if (sql.startsWith("UPDATE sweep_attempts SET last_ms")) sawRestamp = true;
  });
  const e = { ...env(), db, elapsedMs: () => (sawRestamp ? WATCHDOG_BUDGET_MS : WATCHDOG_BUDGET_MS - 1) };
  await assert.rejects(runContainerSweep(e), /the run's time was spent with orphans left/);
  assert.equal(rp.calls, 0);
  assert.deepEqual((await w.db.all<{ attempts: number; last_ms: number }>(`SELECT attempts, last_ms FROM sweep_attempts WHERE provider_machine_id = 'waited'`)).map((r) => [r.attempts, r.last_ms]), [[2, w.clock.t - 3_600_000]]);
});

test("an attempt another run has written since this run's claim (even in the same millisecond) isn't given back", async () => {
  for (const [id, prior] of [["busy-new", null], ["busy-old", 3]] as const) {
    rp = new FakeRunPod();
    elapsed = 0;
    rp.add(id, machineName("test", newId("machine"), 1));
    if (prior !== null) await w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', ?, ?, ?)`, [id, prior, w.clock.t - 7_200_000]);
    const db = spendingDb(async (sql) => {
      if (sql.startsWith("UPDATE sweep_attempts SET last_ms")) {
        elapsed = WATCHDOG_BUDGET_MS;
        // (another run's claim lands right after ours, stamped the same millisecond)
        await w.db.run(`UPDATE sweep_attempts SET attempts = attempts + 1 WHERE provider_machine_id = ?`, [id]);
      }
    });
    await assert.rejects(runContainerSweep({ ...env(), db }), /the run's time was spent/);
    assert.equal(rp.calls, 0);
    assert.deepEqual((await w.db.all<{ attempts: number }>(`SELECT attempts FROM sweep_attempts WHERE provider_machine_id = ?`, [id])).map((r) => r.attempts), [(prior ?? 0) + 2], id);
  }
});

test("a list's next page isn't asked for once the run's time is spent (Codex 2)", async () => {
  const b = await byok();
  const pages: number[] = [];
  // (two pages; the first spends the last millisecond)
  b.org.listMachines = async (opts) => {
    for (const page of [1, 2]) {
      if (opts?.shouldStop?.() === true) throw new Error("stopped before the request");
      pages.push(page);
      elapsed = WATCHDOG_BUDGET_MS;
    }
    return [];
  };
  await assert.rejects(runContainerSweep(b.orgEnv()), /pod list couldn't be read/);
  assert.deepEqual(pages, [1]);
  // (and our own list the same)
  pages.length = 0;
  elapsed = 0;
  rp.listMachines = b.org.listMachines;
  await assert.rejects(runContainerSweep(env()), /pod list couldn't be read/);
  assert.deepEqual(pages, [1]);
});

test("a live pod on one account listed through three keys is said once a run, never ended, never tried (Codex 3)", async () => {
  const shared = new FakeRunPod();
  await byok("ok", "rpa_KEYAAAA0123456789abcdefghijklmnop");
  const b = await byok("ok", "rpa_KEYBBBB0123456789abcdefghijklmnop");
  await byok("ok", "rpa_KEYCCCC0123456789abcdefghijklmnop");
  const bm = await b.orgLaunch("bpod");
  shared.add("bpod", machineName("test", bm, 1));
  rp.add("bpod", machineName("test", bm, 1));
  await runContainerSweep(b.orgEnv({ orgProvider: () => shared }));
  assert.deepEqual([shared.calls, rp.calls], [0, 0]);
  assert.equal(alerts.filter((a) => /pod bpod of a live launch .* left running/.test(a)).length, 1, alerts.join(" | "));
  assert.deepEqual(await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id = 'bpod'`), []);
});

test("a launch the watchdog is ending keeps a pod it doesn't name too: the watchdog ends it, by name (tests4 survivor)", async () => {
  const m = await launch("pod-a");
  await mark(m);
  rp.add("pod-b", name(m));
  await runContainerSweep(env());
  assert.deepEqual(rp.terminated, []);
});

test("a pod seen only through another account's key isn't proved kept: its back-off row stays while its own account goes unlisted (tests4 survivor)", async () => {
  const b = await byok();
  const bm = await b.orgLaunch("bpod");
  rp.add("bpod", machineName("test", bm, 1));
  b.org.listFails = true;
  await w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'bpod', 1, ?)`, [w.clock.t - 1]);
  await assert.rejects(runContainerSweep(b.orgEnv()), /pod list couldn't be read/);
  assert.equal((await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id = 'bpod'`)).length, 1);
});

test("an unsent attempt is given back though the clock moved between the claim and its restamp", async () => {
  rp.add("drift", machineName("test", newId("machine"), 1));
  const db = spendingDb((sql) => {
    if (sql.startsWith(SWEEP_CLAIM)) w.clock.t += 5;
    if (sql.startsWith("UPDATE sweep_attempts SET last_ms")) elapsed = WATCHDOG_BUDGET_MS;
  });
  await assert.rejects(runContainerSweep({ ...env(), db }), /the run's time was spent/);
  assert.equal(rp.calls, 0);
  assert.deepEqual(await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id = 'drift'`), []);
});

test("Codex at f4e9f08 (1): a sweep paused after its claim, whose row another sweep then cleared and a newer one re-claimed, sends nothing and leaves the newer attempt as it is", async () => {
  rp.add("rc", machineName("test", newId("machine"), 1));
  let newer = 0;
  const db = spendingDb(async (sql) => {
    if (sql.startsWith(SWEEP_CLAIM) && newer === 0) {
      // (another sweep clears the row (the pod read as gone), then a newer one claims it afresh and its request fails)
      newer = w.clock.t + 1000;
      await w.db.run(`DELETE FROM sweep_attempts WHERE provider_machine_id = 'rc'`);
      await w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'rc', 1, ?)`, [newer]);
    }
  });
  await runContainerSweep({ ...env(), db });
  assert.equal(rp.calls, 0, "the paused sweep sent nothing");
  assert.deepEqual((await w.db.all<{ attempts: number; last_ms: number }>(`SELECT attempts, last_ms FROM sweep_attempts WHERE provider_machine_id = 'rc'`)).map((r) => [r.attempts, r.last_ms]), [[1, newer]]);
  // (a sweep two seconds later is inside the newer attempt's back-off: nothing sent)
  w.clock.t = newer + 2000;
  await runContainerSweep(env());
  assert.equal(rp.calls, 0);
});

test("Codex at f4e9f08 (4): an unsent first attempt is given back though the row it read before was cleared meanwhile", async () => {
  rp.add("rc4", machineName("test", newId("machine"), 1));
  await w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'rc4', 2, ?)`, [w.clock.t - 7_200_000]);
  let cleared = false;
  const db = spendingDb(async (sql) => {
    if (!cleared && sql.startsWith("SELECT provider_machine_id, attempts, last_ms FROM sweep_attempts")) {
      cleared = true;
      await w.db.run(`DELETE FROM sweep_attempts WHERE provider_machine_id = 'rc4'`);
    }
    if (sql.startsWith("UPDATE sweep_attempts SET last_ms")) elapsed = WATCHDOG_BUDGET_MS;
  });
  await assert.rejects(runContainerSweep({ ...env(), db }), /the run's time was spent/);
  assert.equal(rp.calls, 0);
  assert.deepEqual(await w.db.all(`SELECT 1 FROM sweep_attempts WHERE provider_machine_id = 'rc4'`), []);
  elapsed = 0;
  w.clock.t += 1000;
  await runContainerSweep(env());
  assert.deepEqual(rp.terminated, ["rc4"]);
});

test("Codex at f4e9f08 (5): a sweep stalled after its claim, resuming after a newer sweep's failed request, doesn't move the newer attempt's time", async () => {
  rp.add("rc5", machineName("test", newId("machine"), 1));
  rp.terminateFails.add("rc5");
  let newerAt = 0;
  const db = spendingDb(async (sql) => {
    if (sql.startsWith(SWEEP_CLAIM) && newerAt === 0) {
      // (the stall: past the back-off, a newer sweep claims it and its request fails)
      w.clock.t += SWEEP_BACKOFF_BASE_MS + 1;
      newerAt = w.clock.t;
      await runContainerSweep(env()).catch(() => {});
      w.clock.t += 1000;
    }
  });
  const callsBefore = rp.calls;
  await runContainerSweep({ ...env(), db }).catch(() => {});
  assert.equal(rp.calls - callsBefore, 1, "only the newer sweep's request");
  assert.deepEqual((await w.db.all<{ attempts: number; last_ms: number }>(`SELECT attempts, last_ms FROM sweep_attempts WHERE provider_machine_id = 'rc5'`)).map((r) => [r.attempts, r.last_ms]), [[2, newerAt]]);
});

test("pins (tests4, sec2 N1): the restamp only on this run's own claim; a give-back neither backdates nor removes another run's attempt", async () => {
  // (1) the row replaced by an OLDER-stamped claim between the read-back and the restamp: no restamp, nothing sent
  rp = new FakeRunPod();
  rp.add("pin1", machineName("test", newId("machine"), 1));
  let n = 0;
  const older = w.clock.t - 10;
  let db = spendingDb(async (sql) => {
    if (sql.startsWith("SELECT attempts FROM sweep_attempts") && n++ === 0) {
      await w.db.run(`UPDATE sweep_attempts SET last_ms = ? WHERE provider_machine_id = 'pin1'`, [older]);
    }
  });
  await runContainerSweep({ ...env(), db });
  assert.equal(rp.calls, 0);
  assert.deepEqual((await w.db.all<{ last_ms: number }>(`SELECT last_ms FROM sweep_attempts WHERE provider_machine_id = 'pin1'`)).map((r) => r.last_ms), [older]);
  // (2) cleared and re-claimed between this run's read and its claim (so the claim counts from the other's 1, not the
  // read's 2), then out of time: the attempt isn't given back to the stale read, never backdated
  rp = new FakeRunPod();
  elapsed = 0;
  rp.add("pin2", machineName("test", newId("machine"), 1));
  const stale = w.clock.t - 7_200_000;
  await w.db.run(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'pin2', 2, ?)`, [stale]);
  let swapped = false;
  db = spendingDb(async (sql) => {
    if (!swapped && sql.startsWith("SELECT provider_machine_id, attempts, last_ms FROM sweep_attempts")) {
      swapped = true;
      await w.db.run(`UPDATE sweep_attempts SET attempts = 1, last_ms = ? WHERE provider_machine_id = 'pin2'`, [w.clock.t - 3_600_000]);
    }
    if (sql.startsWith("UPDATE sweep_attempts SET last_ms")) elapsed = WATCHDOG_BUDGET_MS;
  });
  await assert.rejects(runContainerSweep({ ...env(), db }), /the run's time was spent/);
  assert.equal(rp.calls, 0);
  const r2 = (await w.db.all<{ attempts: number; last_ms: number }>(`SELECT attempts, last_ms FROM sweep_attempts WHERE provider_machine_id = 'pin2'`))[0]!;
  assert.equal(r2.attempts, 2);
  assert.notEqual(r2.last_ms, stale, "never backdated to the stale read");
  // (3) a first attempt replaced by another run's first attempt after the restamp, then out of time: the other's row stays
  rp = new FakeRunPod();
  elapsed = 0;
  rp.add("pin3", machineName("test", newId("machine"), 1));
  const theirs = w.clock.t + 500;
  db = spendingDb(async (sql) => {
    if (sql.startsWith("UPDATE sweep_attempts SET last_ms")) {
      elapsed = WATCHDOG_BUDGET_MS;
      await w.db.run(`UPDATE sweep_attempts SET last_ms = ? WHERE provider_machine_id = 'pin3'`, [theirs]);
    }
  });
  await assert.rejects(runContainerSweep({ ...env(), db }), /the run's time was spent/);
  assert.deepEqual((await w.db.all<{ attempts: number; last_ms: number }>(`SELECT attempts, last_ms FROM sweep_attempts WHERE provider_machine_id = 'pin3'`)).map((r) => [r.attempts, r.last_ms]), [[1, theirs]]);
});

test("Codex at 5731282 (3): a slow read-back of the claim: the back-off runs from the restamp just before the request", async () => {
  rp.add("slow", machineName("test", newId("machine"), 1));
  rp.terminateFails.add("slow");
  const t0 = w.clock.t;
  let once = false;
  const db = spendingDb(async (sql) => {
    if (!once && sql.startsWith("SELECT attempts FROM sweep_attempts")) {
      once = true;
      w.clock.t += 2000;
    }
  });
  await assert.rejects(runContainerSweep({ ...env(), db }), /termination wasn't taken/);
  assert.deepEqual((await w.db.all<{ last_ms: number }>(`SELECT last_ms FROM sweep_attempts WHERE provider_machine_id = 'slow'`)).map((r) => r.last_ms), [t0 + 2000]);
  // (a sweep at 60 s is inside that back-off; one at 62 s isn't)
  w.clock.t = t0 + 60_000;
  await runContainerSweep(env()).catch(() => {});
  assert.equal(rp.callsById.get("slow"), 1);
  w.clock.t = t0 + 62_000;
  await runContainerSweep(env()).catch(() => {});
  assert.equal(rp.callsById.get("slow"), 2);
});
