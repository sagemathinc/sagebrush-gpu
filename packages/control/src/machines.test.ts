// The machine reads and stops (machines.ts): who sees which machine, the machine view, the stop's
// mark (one batch with the machine leaving running and the record of who asked), its
// idempotence and races, stop-all, and 0038. Mock-only: nothing calls a provider.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { entrySplit, newId, priceSplit, type Machine } from "@sbgpu/api";
import { stmt, type SqlValue } from "./db.ts";
import { closeAccrual, openAccrual } from "./ledger.ts";
import { SAVE_DEADLINE_BATCH, SAVE_DEADLINE_TICK_MS, endSavingStmts, finalSaveDeadline, runSaveDeadlines } from "./commands.ts";
import { DELETE_SETTLE_MS, JUPYTER_PATH, MACHINES_PAGE_SIZE, SSH_ENDPOINT_SHOWN, STOP_ALL_BATCH, hourlySplit, machineView, rowOf, startFailureOf, stopOne, stopReasonOf, stopRowOf, type Row } from "./machines.ts";
import { runContainerWatchdog, type ContainerProvider } from "./container.ts";
import type { ProviderMachineStatus } from "@sbgpu/providers";
import { T0, call, person, world, type World } from "./testing/world.ts";

let w: World;
beforeEach(async () => {
  w = await world();
});

const H = "a".repeat(64);
const allocOf = async (memberId: string) => (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [memberId]))[0]!.id;

type Stage = "none" | "admitted" | "creating" | "enrolled" | "vm-enrolled" | "terminating" | "stopped";

/** A machine of `memberId` at `stage`, built in the start path's order (admitted while starting, the intent with its rate, then the launch's progress). */
async function machine(memberId: string, stage: Stage = "enrolled", o: { rate?: number; legacy?: boolean; first?: boolean } = {}) {
  const id = newId("machine");
  const alloc = await allocOf(memberId);
  const rate = o.rate ?? 1_000_000;
  const vm = stage === "vm-enrolled";
  const provider = vm ? "shadeform" : "runpod";
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms, admitted_cost_per_hour, admitted_margin_bps)
       VALUES (?, ?, ?, ?, ?, ?, 'L4', 1, 'EU-SE-1', 'starting', 1, ?, ?, ?)`,
      `m:${w.projectId}:${memberId}`, id, w.projectId, alloc, memberId, provider, T0, o.legacy || vm ? null : rate, o.legacy || vm ? null : 3000,
    ),
  ]);
  // (a completed save on record, from an earlier incarnation's heartbeat: its final save isn't its first, unless `first`)
  if (!o.first) {
    await w.db.batch([stmt(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, save_last_ms, dirty_bytes) VALUES (?, 0, ?, 0, 'idle', ?, 0)`, id, T0 - 2, T0 - 2)]);
  }
  if (stage === "none" || stage === "admitted") return id;
  if (vm) {
    await w.db.batch([
      stmt(
        `INSERT INTO launches (machine_id, incarnation, mode, provider, nonce_sha256, boot_script_sha256, agent_sha256, account_kind, outcome, next_ms, created_ms)
         VALUES (?, 1, 'vm', 'shadeform', ?, ?, ?, 'platform', 'creating', ?, ?)`,
        id, H, H, H, T0, T0,
      ),
    ]);
  } else {
    await w.db.batch([
      stmt(
        `INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, outcome, next_ms, created_ms)
         VALUES (?, 1, 'container', 'runpod', ?, 'ours', 'platform', 'creating', ?, ?)`,
        id, H, T0, T0,
      ),
      stmt(`INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, 1, ?, 3000)`, id, rate),
    ]);
  }
  if (stage === "creating") return id;
  if (vm) await w.db.batch([stmt(`UPDATE launches SET provider_machine_id = ?, ipv4 = '203.0.113.7', first_active_ms = ?, outcome = 'launched' WHERE machine_id = ?`, `vm-${id}`, T0 + 1000, id)]);
  const set: Record<string, SqlValue> = vm
    ? { announce_ms: T0 + 1500, heartbeat_due_ms: T0 + 200_000, outcome: "enrolled", next_ms: null }
    : { provider_machine_id: `pod-${id.slice(4, 12)}`, first_running_ms: T0 + 1000, max_end_ms: T0 + 3_600_000, heartbeat_due_ms: T0 + 200_000, outcome: "enrolled", next_ms: null };
  await w.db.batch([
    { sql: `UPDATE launches SET ${Object.keys(set).map((k) => `${k} = ?`).join(", ")} WHERE machine_id = ?`, params: [...Object.values(set), id] },
    ...openAccrual(id, { incarnation: 1, provider, providerCostPerHour: rate, marginBps: 3000, startMs: vm ? T0 + 1000 : T0 }),
    stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, id),
  ]);
  if (stage === "terminating") await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'heartbeat-lost', next_ms = ? WHERE machine_id = ?`, T0, id)]);
  if (stage === "stopped")
    await w.db.batch([
      stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'member-stop', next_ms = ? WHERE machine_id = ?`, T0, id),
      stmt(`UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL WHERE machine_id = ?`, T0 + 60_000, id),
      stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id),
    ]);
  return id;
}

const launchOf = async (id: string) => ({ ...(await w.db.all<Record<string, SqlValue>>(`SELECT outcome, terminate_reason FROM launches WHERE machine_id = ?`, [id]))[0] });
const stateOf = async (id: string) => (await w.db.all<{ state: string }>(`SELECT state FROM machines WHERE id = ?`, [id]))[0]!.state;
const heldSince = async (id: string) => (await w.db.all<{ s: number }>(`SELECT since_ms AS s FROM save_holds WHERE machine_id = ?`, [id])).map((r) => r.s);
const stops = async (id: string) => w.db.all<Record<string, SqlValue>>(`SELECT by_staff, skip_save FROM machine_stops WHERE machine_id = ?`, [id]);
const finalSaves = async (id: string) =>
  (await w.db.all<Record<string, SqlValue>>(`SELECT op, incarnation, created_ms, done_ms FROM machine_commands WHERE machine_id = ? AND op = 'stop-after-save'`, [id])).map((r) => ({ ...r }));
const stop = (cookie: string, id: string, body: unknown = {}) => call(w, "POST", `/v1/machines/${id}/stop`, { cookie, body });

// ---------------------------------------------------------------- reads

test("view: a running machine as the contract shows it: price, spent, times, save, availability", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "enrolled", { rate: 2_000_000 });
  await w.db.batch([
    stmt(
      `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, machine_id, provider, period_start_ms, seconds, provider_cost_per_hour, margin_bps, provider_cost, margin, total, created_ms)
       VALUES (?, ?, ?, ?, 'compute', ?, 'runpod', ?, 60, 2000000, 3000, 33333, 10000, 43333, ?)`,
      newId("ledgerEntry"), w.orgId, w.projectId, await allocOf(a.memberId), id, T0, T0 + 60_000,
    ),
    stmt(
      `INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, save_last_ms, save_bytes_done, save_bytes_total, dirty_bytes)
       VALUES (?, 1, ?, 60, 'saving', ?, 5, 10, 0)`,
      id, T0 + 60_000, T0 + 30_000,
    ),
  ]);
  const r = await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie });
  assert.equal(r.res.status, 200);
  const m = r.json as unknown as Machine;
  assert.deepEqual(m, {
    id, projectId: w.projectId, memberId: a.memberId, allocationId: await allocOf(a.memberId), gpuType: "L4", gpuCount: 1, provider: "runpod", dataCenter: "EU-SE-1",
    pricePerHour: entrySplit(2_000_000, 3600, 3000), state: "running", incarnation: 1, stopReason: null, finalSaveIncomplete: false, saveHeldUntil: null, startStage: null, restorePercent: null, startFailure: null, team: null,
    save: { state: "saving", lastSavedAt: new Date(T0 + 30_000).toISOString(), progress: { bytesDone: 5, bytesTotal: 10 }, error: null, snapshotId: null },
    spent: { providerCost: 33333, margin: 10000, total: 43333 }, createdAt: new Date(T0).toISOString(), startedAt: new Date(T0 + 1000).toISOString(),
    stoppedAt: null, maxSessionEndsAt: new Date(T0 + 3_600_000).toISOString(), terminalAvailable: true, jupyterAvailable: false, error: null,
    pairing: null, paired: false, sshEndpoint: null,
  });
  // one not yet enrolled offers no terminal; a legacy one (no admitted rate) not yet accruing shows no price
  const b = await machine(a.memberId, "creating", { legacy: true });
  const v = (await call(w, "GET", `/v1/machines/${b}`, { cookie: a.cookie })).json as unknown as Machine;
  assert.deepEqual([v.pricePerHour, v.terminalAvailable, v.startedAt, v.maxSessionEndsAt], [{ providerCost: 0, margin: 0, total: 0 }, false, null, null]);
});

test("view: no Jupyter while its path doesn't exist (JUPYTER_PATH off): a ready machine offers the terminal only", async () => {
  assert.equal(JUPYTER_PATH, false, "off until the relay's jupyter channel, the agent's proxy and the machine origin ship");
  const a = await person(w, "a@example.com", "member");
  const running = await machine(a.memberId, "enrolled");
  const v = (await call(w, "GET", `/v1/machines/${running}`, { cookie: a.cookie })).json as unknown as Machine;
  assert.deepEqual([v.state, v.terminalAvailable, v.jupyterAvailable], ["running", true, false]);
});

test("view: the ssh line (0045): never shown while product pods run no sshd (SSH_ENDPOINT_SHOWN off); with it on, only while the machine runs with its agent enrolled", async () => {
  assert.equal(SSH_ENDPOINT_SHOWN, false, "off until pods run sshd (K1-K3)");
  const a = await person(w, "a@example.com", "member");
  const ssh = (id: string) => w.db.batch([stmt(`UPDATE launches SET ssh_host = '203.0.113.7', ssh_port = 40022 WHERE machine_id = ?`, id)]);
  const route = async (id: string) => ((await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).json as unknown as Machine).sshEndpoint;
  // (with the line on: the view itself, from the machine read's row)
  const view = async (id: string) => machineView((await rowOf(w.db, id))!, true, w.clock.t, true).sshEndpoint;
  const running = await machine(a.memberId, "enrolled");
  assert.equal(await view(running), null, "none recorded yet");
  await ssh(running);
  assert.deepEqual(await view(running), { host: "203.0.113.7", port: 40022 });
  assert.equal(await route(running), null, "the API never shows it while the line is off");
  // (nor the project list, nor a save's answer (Codex at c4204d6))
  const listed = ((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie: a.cookie })).json as { items: Machine[] }).items.find((m) => m.id === running);
  assert.equal(listed?.sshEndpoint, null, "list");
  const saved = await save(a.cookie, running);
  assert.equal(saved.res.status, 200, JSON.stringify(saved.json));
  assert.equal((saved.json as unknown as Machine).sshEndpoint, null, "save");
  // (an incomplete mapping, one part only, is no line even with the line on)
  const half = await machine(a.memberId, "enrolled");
  await w.db.batch([stmt(`UPDATE launches SET ssh_host = '203.0.113.7' WHERE machine_id = ?`, half)]);
  assert.equal(await view(half), null, "host without a port");
  const half2 = await machine(a.memberId, "enrolled");
  await w.db.batch([stmt(`UPDATE launches SET ssh_port = 40022 WHERE machine_id = ?`, half2)]);
  assert.equal(await view(half2), null, "port without a host");
  for (const stage of ["creating", "terminating", "stopped"] as const) {
    const id = await machine(a.memberId, stage);
    await ssh(id);
    assert.equal(await view(id), null, stage);
  }
  // (a machine saving before its stop, its launch still enrolled: no ssh line either (Codex at 222fa75))
  const saving = await machine(a.memberId, "enrolled");
  await ssh(saving);
  await w.db.batch([stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, saving)]);
  assert.equal(await view(saving), null, "saving");
});

test("reads: a member sees their own machines only; staff see any (list with all=1); a deleted machine is gone", async () => {
  const a = await person(w, "a@example.com", "member");
  const b = await person(w, "b@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const mine = await machine(a.memberId);
  const theirs = await machine(b.memberId, "stopped");
  const list = async (cookie: string, q = "") => (await call(w, "GET", `/v1/projects/${w.projectId}/machines${q}`, { cookie })).json;
  assert.deepEqual(((await list(a.cookie)).items as Machine[]).map((m) => m.id), [mine]);
  assert.deepEqual(((await list(staff.cookie, "?all=1")).items as Machine[]).map((m) => m.id).sort(), [mine, theirs].sort());
  assert.deepEqual((await list(staff.cookie)).items, [], "without all=1, staff see their own (none)");
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines?all=1`, { cookie: a.cookie })).res.status, 403);
  for (const q of ["?all=0", "?all=true", "?cursor=x", "?cursor=mch_short"]) assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines${q}`, { cookie: a.cookie })).res.status, 400, q);
  assert.equal((await call(w, "GET", `/v1/machines/${theirs}`, { cookie: a.cookie })).res.status, 404, "another member's: as if absent");
  assert.equal((await call(w, "GET", `/v1/machines/${theirs}`, { cookie: staff.cookie })).res.status, 200);
  await w.db.batch([stmt(`UPDATE machines SET state = 'deleted' WHERE id = ?`, theirs)]);
  assert.equal((await call(w, "GET", `/v1/machines/${theirs}`, { cookie: staff.cookie })).res.status, 404);
  assert.deepEqual(((await list(staff.cookie, "?all=1")).items as Machine[]).map((m) => m.id), [mine]);
});

test("reads: list pages of 100 by id, every machine once", async () => {
  const a = await person(w, "a@example.com", "member");
  const ids: string[] = [];
  for (let i = 0; i < MACHINES_PAGE_SIZE + 3; i++) ids.push(await machine(a.memberId, "none"));
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const r = await call(w, "GET", `/v1/projects/${w.projectId}/machines${cursor ? `?cursor=${cursor}` : ""}`, { cookie: a.cookie });
    for (const m of r.json.items as Machine[]) seen.push(m.id);
    cursor = r.json.next as string | null;
    pages++;
  } while (cursor);
  assert.equal(pages, 2);
  assert.equal(((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie: a.cookie })).json.items as Machine[]).length, 100);
  assert.deepEqual(seen, [...ids].sort());
  // (the machine just past the page, at sorted index 100, with a ledger sum that overflows SQLite's 64-bit integers
  // while summed: reading it at all fails the read, so the page must never select it with its sums)
  const sorted = [...ids].sort();
  const past = sorted[100]!;
  const alloc = await allocOf(a.memberId);
  const M = 5_000_000_000_000_000;
  for (let b = 0; b < 2; b++) await w.db.batch(Array.from({ length: 1000 }, (_, i) => stmt(
    `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, machine_id, period_start_ms, seconds, margin_bps, provider_cost, margin, total, created_ms)
     VALUES (?, ?, ?, ?, 'adjustment', ?, ?, 0, 0, ?, 0, ?, ?)`,
    newId("ledgerEntry"), w.orgId, w.projectId, alloc, past, T0 + b * 1000 + i, M, M, T0,
  )));
  const first = await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie: a.cookie });
  assert.deepEqual([first.res.status, (first.json.items as Machine[]).length, first.json.next], [200, 100, sorted[99]]);
  assert.equal((await call(w, "GET", `/v1/projects/${w.projectId}/machines?cursor=${first.json.next}`, { cookie: a.cookie })).res.status, 500);
});

test("reads: a page of exactly 100 has no next", async () => {
  const a = await person(w, "a@example.com", "member");
  for (let i = 0; i < MACHINES_PAGE_SIZE; i++) await machine(a.memberId, "none");
  const r = await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie: a.cookie });
  assert.deepEqual([(r.json.items as Machine[]).length, r.json.next], [100, null]);
});

test("stop: a running machine with no launch row (it predates launches) is invalidState, as a VM is; nothing recorded", async () => {
  const a = await person(w, "a@example.com", "member");
  const boss = await person(w, "m@example.com", "manager");
  const id = await machine(a.memberId, "none", { legacy: true });
  await w.db.batch([stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, id)]);
  const r = await stop(boss.cookie, id, { save: false });
  assert.deepEqual([r.res.status, (r.json as { error?: { code: string } }).error?.code], [409, "invalidState"]);
  assert.equal(await stateOf(id), "running");
  assert.equal((await stops(id)).length, 0);
});

// ---------------------------------------------------------------- stop

test("stop: the member's own running machine saves first: it moves to saving, its agent gets a stop-after-save, the stop is recorded; the launch isn't marked yet", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  const r = await stop(a.cookie, id);
  assert.equal(r.res.status, 200);
  assert.equal((r.json as unknown as Machine).state, "saving");
  assert.deepEqual(await launchOf(id), { outcome: "enrolled", terminate_reason: null }, "the agent token still authenticates");
  assert.equal(await stateOf(id), "saving");
  assert.deepEqual((await stops(id)).map((x) => ({ ...x })), [{ by_staff: 0, skip_save: 0 }]);
  assert.deepEqual(await finalSaves(id), [{ op: "stop-after-save", incarnation: 1, created_ms: T0, done_ms: null }]);
  // again: answered as it is, nothing more written
  const again = await stop(a.cookie, id);
  assert.deepEqual([again.res.status, (again.json as unknown as Machine).state], [200, "saving"]);
  assert.equal((await stops(id)).length, 1);
  assert.equal((await finalSaves(id)).length, 1);
  // the deadline (the stop's time plus the 10-minute reserve): held, never deleted (Dec 3); at the hold's end (an
  // unfunded machine's: the overdraft hour) the launch marked, the machine stopping, the save failed (deadline)
  assert.equal(await runSaveDeadlines(w.db, T0 + 10 * 60_000 - 1), 0, "not yet");
  assert.equal(await runSaveDeadlines(w.db, T0 + 10 * 60_000), 1);
  assert.deepEqual(await heldSince(id), [T0 + 10 * 60_000]);
  assert.equal(await stateOf(id), "saving");
  assert.equal(await runSaveDeadlines(w.db, T0 + 10 * 60_000 + 3_600_000), 1);
  assert.deepEqual(await launchOf(id), { outcome: "terminate", terminate_reason: "member-stop" });
  assert.equal(await stateOf(id), "stopping");
  assert.deepEqual((await w.db.all<Record<string, SqlValue>>(`SELECT outcome, error FROM machine_commands WHERE machine_id = ?`, [id])).map((x) => ({ ...x })), [{ outcome: "failed", error: "deadline" }]);
  assert.equal(await runSaveDeadlines(w.db, T0 + 20 * 60_000 + 3_600_000), 0, "ended once");
  // once ended, the view says why and when, and that the final save is incomplete
  await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL WHERE machine_id = ?`, T0 + 11 * 60_000, id), stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id)]);
  const v = (await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).json as unknown as Machine;
  assert.deepEqual([v.state, v.stopReason, v.stoppedAt, v.finalSaveIncomplete, v.maxSessionEndsAt, v.terminalAvailable], ["stopped", "user", new Date(T0 + 11 * 60_000).toISOString(), true, null, false]);
});

test("stop: a final save done ends the machine with its save complete; the deadline uses the project's reserve or the machine's estimate if longer, at most an hour", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  await stop(a.cookie, id);
  // (the agent's report, as save-status closes it: commands.ts)
  await w.db.batch([
    stmt(`UPDATE machine_commands SET done_ms = ?, outcome = 'done', snapshot_id = ? WHERE machine_id = ?`, T0 + 60_000, newId("snapshot"), id),
    ...endSavingStmts(id, 1, T0 + 60_000),
  ]);
  assert.deepEqual([await stateOf(id), (await launchOf(id)).outcome], ["stopping", "terminate"]);
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000), 0, "no longer saving");
  await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL WHERE machine_id = ?`, T0 + 90_000, id), stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id)]);
  assert.equal(((await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).json as unknown as Machine).finalSaveIncomplete, false);
  assert.equal(finalSaveDeadline(T0, 10, 0), T0 + 600_000);
  assert.equal(finalSaveDeadline(T0, 10, 900), T0 + 900_000, "the estimate, when longer");
  assert.equal(finalSaveDeadline(T0, 1440, 0), T0 + 3_600_000, "at most an hour");
  assert.equal(finalSaveDeadline(T0, 0, 0), T0, "no reserve: at once");
});
test("stop: staff may stop any machine (the manager's stop); skipping the save needs manager; another member's is notFound", async () => {
  const a = await person(w, "a@example.com", "member");
  const b = await person(w, "b@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const boss = await person(w, "m@example.com", "manager");
  const id = await machine(a.memberId);
  assert.equal((await stop(b.cookie, id)).res.status, 404);
  assert.equal((await stop(b.cookie, id, { save: false })).res.status, 404, "visibility before the save flag");
  const gone = await machine(b.memberId);
  await w.db.batch([stmt(`UPDATE machines SET state = 'deleted' WHERE id = ?`, gone)]);
  assert.equal((await stop(b.cookie, gone, { save: false })).res.status, 404, "a deleted machine, whatever the save flag");
  assert.equal((await stop(b.cookie, newId("machine"), { save: false })).res.status, 404, "no such machine");
  assert.equal((await stop(a.cookie, id, { save: false })).res.status, 403);
  assert.equal((await stop(staff.cookie, id, { save: false })).res.status, 403);
  for (const save of ["no", 0, null]) assert.equal((await stop(a.cookie, id, { save })).res.status, 400, String(save));
  assert.equal(await stateOf(id), "running", "nothing written by a refusal");
  const r = await stop(staff.cookie, id);
  assert.equal((r.json as unknown as Machine).state, "saving", "staff's stop saves first too");
  assert.deepEqual((await stops(id)).map((x) => ({ ...x })), [{ by_staff: 1, skip_save: 0 }]);
  const id2 = await machine(a.memberId);
  await stop(boss.cookie, id2, { save: false });
  assert.deepEqual((await stops(id2)).map((x) => ({ ...x })), [{ by_staff: 1, skip_save: 1 }]);
  // (skipping the save marks the launch at once: no saving, no stop-after-save)
  assert.deepEqual([await stateOf(id2), await launchOf(id2), await finalSaves(id2)], ["stopping", { outcome: "terminate", terminate_reason: "member-stop" }, []]);
});

test("stop: a start admitted but never launched fails at once (its liability released); one being created is marked, and fails once the watchdog ends it", async () => {
  const a = await person(w, "a@example.com", "member");
  const admitted = await machine(a.memberId, "admitted");
  const r = await stop(a.cookie, admitted);
  assert.equal((r.json as unknown as Machine).state, "failed");
  assert.equal((await stops(admitted)).length, 0);
  const creating = await machine(a.memberId, "creating");
  await stop(a.cookie, creating);
  assert.deepEqual(await launchOf(creating), { outcome: "terminate", terminate_reason: "member-stop" });
  assert.equal(await stateOf(creating), "starting", "until its launch is confirmed ended");
  // the container watchdog ends it (the provider shows no pod with its name): the terminated batch
  // fails the machine, so its liability is released; it never ran, so no save was lost, and it isn't
  // a start failure (a person stopped it)
  w.clock.t = T0 + 5000;
  const noPods: ContainerProvider = {
    async launch() { throw new Error("no launch here"); },
    async status(id) { return { provider: "runpod", providerMachineId: id, machineId: null, parsedName: null, state: "terminated" } as unknown as ProviderMachineStatus; },
    async terminate() {},
    async listMachines() { return []; },
  };
  await runContainerWatchdog({ installation: "test", db: w.db, clock: () => w.clock.t, provider: noPods, expect: { image: "i", launcher: ["l"], bootEnv: "B" }, randomBytes: (n) => new Uint8Array(n), elapsedMs: () => 0 });
  assert.deepEqual(await launchOf(creating), { outcome: "terminated", terminate_reason: "member-stop" });
  assert.equal(await stateOf(creating), "failed");
  const v = (await call(w, "GET", `/v1/machines/${creating}`, { cookie: a.cookie })).json as unknown as Machine;
  assert.deepEqual([v.state, v.stopReason, v.finalSaveIncomplete, v.startFailure, v.startedAt, v.stoppedAt], ["failed", "user", false, null, null, new Date(T0 + 5000).toISOString()]);
});

test("stop: a launch intent recorded between the stop's read and its write is stopped as a launch (one mark, one record), for one stop and for stop-all", async () => {
  const a = await person(w, "a@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  for (const route of ["one", "all"] as const) {
    const id = await machine(a.memberId, "admitted");
    const real = w.deps.db;
    let landed = false;
    w.deps.db = {
      ...real,
      async run(sql, p) {
        // (the intent commits just before the stop's abandon, which then finds it)
        if (!landed && sql.includes("UPDATE machines SET state = 'failed'")) {
          landed = true;
          await real.batch([
            stmt(
              `INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, outcome, next_ms, created_ms)
               VALUES (?, 1, 'container', 'runpod', ?, 'ours', 'platform', 'creating', ?, ?)`,
              id, H, T0, T0,
            ),
            stmt(`INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, 1, 1000000, 3000)`, id),
          ]);
        }
        return real.run(sql, p);
      },
    };
    const r = route === "one" ? await stop(a.cookie, id) : await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} });
    w.deps.db = real;
    assert.ok(landed, route);
    assert.equal(r.res.status, 200, route);
    assert.deepEqual(await launchOf(id), { outcome: "terminate", terminate_reason: "member-stop" }, route);
    assert.equal(await stateOf(id), "starting", `${route}: until its launch is confirmed ended`);
    assert.equal((await stops(id)).length, 1, route);
    if (route === "all") assert.ok((r.json.stopping as string[]).includes(id));
  }
});

test("view: a legacy machine's hourly price from its accrual's rate, exact at a rate whose seconds would pass the safe range", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "none", { legacy: true });
  await w.db.batch(openAccrual(id, { incarnation: 1, provider: "runpod", providerCostPerHour: 3_000_000_000_000, marginBps: 3000, startMs: T0 + 1000 }));
  const r = await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.deepEqual((r.json as unknown as Machine).pricePerHour, { providerCost: 3_000_000_000_000, margin: 900_000_000_000, total: 3_900_000_000_000 });
  // (a rate whose margin product passes the safe range, though its split doesn't: list, get and stop split it exactly)
  const big = await machine(a.memberId, "none", { legacy: true });
  await w.db.batch(openAccrual(big, { incarnation: 1, provider: "runpod", providerCostPerHour: 4_000_000_000_000, marginBps: 3000, startMs: T0 + 1000 }));
  const split = { providerCost: 4_000_000_000_000, margin: 1_200_000_000_000, total: 5_200_000_000_000 };
  const got = await call(w, "GET", `/v1/machines/${big}`, { cookie: a.cookie });
  assert.deepEqual([got.res.status, (got.json as unknown as Machine).pricePerHour], [200, split]);
  const list = await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie: a.cookie });
  assert.equal(list.res.status, 200, JSON.stringify(list.json));
  assert.deepEqual((list.json.items as Machine[]).find((m) => m.id === big)?.pricePerHour, split);
  // (a stop's answer splits it too: an enrolled legacy machine, its rate only in its accrual)
  const enrolled = await machine(a.memberId, "enrolled", { legacy: true, rate: 4_000_000_000_000 });
  const stopped = await stop(a.cookie, enrolled);
  assert.deepEqual([stopped.res.status, (stopped.json as unknown as Machine).pricePerHour], [200, split]);
});

test("stop: a starting machine already accruing with no launch row (it predates launches) is invalidState on a stop and left out of stop-all; nothing changes", async () => {
  const a = await person(w, "a@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const id = await machine(a.memberId, "none", { legacy: true });
  await w.db.batch(openAccrual(id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }));
  const r = await stop(a.cookie, id);
  assert.deepEqual([r.res.status, (r.json as { error?: { code: string } }).error?.code], [409, "invalidState"]);
  const all = await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} });
  assert.deepEqual([all.res.status, all.json.stopping], [200, []]);
  assert.equal(await stateOf(id), "starting");
  assert.equal((await w.db.all(`SELECT 1 FROM machine_accruals WHERE machine_id = ? AND end_ms IS NULL`, [id])).length, 1, "its accrual still open, as it was");
});

test("hourlySplit: priceSplit's half-up rounding, exact past priceSplit's product range", () => {
  for (const [rate, bps] of [[0, 3000], [1, 5000], [1, 4999], [3, 5000], [440_000, 3000], [123_457, 1], [999_999, 1_000_000]] as const) assert.deepEqual(hourlySplit(rate, bps), priceSplit(rate, bps), `${rate} ${bps}`);
  assert.deepEqual(hourlySplit(9_007_199_254_740, 5), { providerCost: 9_007_199_254_740, margin: 4_503_599_627, total: 9_011_702_854_367 });
  assert.deepEqual(hourlySplit(4_000_000_000_001, 5000), { providerCost: 4_000_000_000_001, margin: 2_000_000_000_001, total: 6_000_000_000_002 }, "half rounds up");
  assert.throws(() => hourlySplit(9_007_199_254_740_991, 3000), RangeError);
});

test("stop: a launch another mark ended first is left as it is (no second mark, no record); a VM is refused; an ended machine answers as it is", async () => {
  const a = await person(w, "a@example.com", "member");
  const ending = await machine(a.memberId, "terminating");
  const r = await stop(a.cookie, ending);
  assert.equal(r.res.status, 200);
  assert.deepEqual(await launchOf(ending), { outcome: "terminate", terminate_reason: "heartbeat-lost" });
  assert.equal((await stops(ending)).length, 0);
  assert.equal((r.json as unknown as Machine).stopReason, null, "still running until the watchdog moves it");
  assert.equal((r.json as unknown as Machine).terminalAvailable, false, "a launch marked to end offers no terminal");
  const vm = await machine(a.memberId, "vm-enrolled");
  assert.equal((await stop(a.cookie, vm)).res.status, 409);
  assert.deepEqual(await launchOf(vm), { outcome: "enrolled", terminate_reason: null });
  const done = await machine(a.memberId, "stopped");
  assert.equal((await stop(a.cookie, done)).res.status, 200);
  assert.equal((await stops(done)).length, 0);
});

test("stop: a mark that loses a race to the watchdog's (between the read and the batch) writes nothing", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  const real = w.deps.db;
  w.deps.db = {
    ...real,
    async batch(ss) {
      if (ss.some((s) => s.sql.includes("INSERT INTO machine_stops"))) {
        w.deps.db = real;
        await real.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'heartbeat-lost', next_ms = ? WHERE machine_id = ?`, T0, id)]);
      }
      return real.batch(ss);
    },
  };
  assert.equal((await stop(a.cookie, id)).res.status, 200);
  w.deps.db = real;
  assert.deepEqual(await launchOf(id), { outcome: "terminate", terminate_reason: "heartbeat-lost" });
  assert.equal((await stops(id)).length, 0);
});

test("stop-all: staff only; marks every live machine of the project, skipping the ended, the ending and VMs", async () => {
  const a = await person(w, "a@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const running = await machine(a.memberId);
  const admitted = await machine(a.memberId, "admitted");
  await machine(a.memberId, "stopped");
  await machine(a.memberId, "terminating");
  // (a machine from before launches were recorded: running, with no launch to mark; left alone, and not reported)
  const legacy = await machine(a.memberId, "none", { legacy: true });
  await w.db.batch([stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, legacy)]);
  const vm = await machine(a.memberId, "vm-enrolled");
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: a.cookie, body: {} })).res.status, 403);
  const r = await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} });
  assert.equal(r.res.status, 200);
  assert.deepEqual([...(r.json.stopping as string[])].sort(), [running, admitted].sort());
  assert.deepEqual([await stateOf(running), await stateOf(admitted), await stateOf(vm)], ["saving", "failed", "running"]);
  assert.equal(await stateOf(legacy), "running");
  assert.deepEqual((await stops(running)).map((x) => ({ ...x })), [{ by_staff: 1, skip_save: 0 }]);
  assert.equal((await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: { save: false } })).res.status, 403);
  assert.deepEqual((await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} })).json.stopping, [], "again: nothing left to stop");
});

test("stop-all: machines already saving before their stop never fill a batch, so the next call reaches the rest; a manager's skip still takes them", async () => {
  const a = await person(w, "a@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const boss = await person(w, "m@example.com", "manager");
  const ids: string[] = [];
  for (let i = 0; i < STOP_ALL_BATCH + 1; i++) ids.push(await machine(a.memberId));
  const all = async (body = {}, cookie = staff.cookie) => (await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie, body })).json.stopping as string[];
  const first = await all();
  assert.equal(first.length, STOP_ALL_BATCH);
  const second = await all();
  assert.deepEqual([...first, ...second].sort(), [...ids].sort());
  assert.deepEqual(await all(), [], "again: nothing left to stop");
  const cut = await all({ save: false }, boss.cookie);
  assert.equal(cut.length, STOP_ALL_BATCH, "a skip takes machines already saving");
  assert.equal(await stateOf(cut[0]!), "stopping");
});

test("schema (0038): a stop record is never changed, removed or replaced; a skipped save needs staff", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  const ins = (staff: number, skip: number) => w.db.batch([stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, ?, ?, ?)`, id, staff, skip, T0)]);
  await assert.rejects(ins(0, 1), /CHECK/);
  await assert.rejects(ins(2, 0), /CHECK/);
  await ins(0, 0);
  await assert.rejects(ins(1, 0), /a kept row is never replaced/);
  await assert.rejects(w.db.batch([stmt(`UPDATE machine_stops SET by_staff = 1 WHERE machine_id = ?`, id)]), /never changed/);
  await assert.rejects(w.db.batch([stmt(`DELETE FROM machine_stops WHERE machine_id = ?`, id)]), /never removed/);
  await assert.rejects(w.db.batch([stmt(`INSERT OR REPLACE INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, 1, 1, ?)`, id, T0)]), /a kept row is never replaced/);
});

test("view: why it stopped, from the launch's reason and who asked; why it never started, only for a machine that failed before it enrolled", () => {
  const reason = (terminate_reason: string | null, by_staff: number | null = null) => stopReasonOf({ terminate_reason, by_staff });
  assert.deepEqual(
    [reason(null), reason("member-stop"), reason("member-stop", 0), reason("member-stop", 1), reason("idle-stop"), reason("max-session"), reason("hard-stop"),
     reason("provider-facts"), reason("provider-unavailable"), reason("pod-exited"), reason("heartbeat-lost"), reason("create-deadline")],
    [null, "user", "user", "manager", "idle", "maxSession", "budget", "provider", "provider", "provider", "watchdog", "watchdog"],
  );
  const failure = (state: string, terminate_reason: string | null, enrolled = false) =>
    startFailureOf({ state: state as Machine["state"], terminate_reason, max_end_ms: enrolled ? T0 : null, first_active_ms: null, setup_state: null });
  assert.deepEqual(
    [failure("failed", "create-deadline"), failure("failed", "pod-exited"), failure("failed", "abort"), failure("failed", "pod-exited", true), failure("stopped", "pod-exited"),
     startFailureOf({ state: "failed", terminate_reason: "pod-exited", max_end_ms: null, first_active_ms: T0, setup_state: null })],
    ["createDeadline", "podExited", null, null, null, null],
  );
  // (a failed host install after enroll, 0049: setupFailed only when it's what ended the launch and the machine failed)
  const setup = (state: string, terminate_reason: string | null, setup_state: Row["setup_state"]) =>
    startFailureOf({ state: state as Machine["state"], terminate_reason, max_end_ms: T0, first_active_ms: null, setup_state });
  assert.deepEqual(
    [setup("failed", "gate-failed", "failed"), setup("stopped", "gate-failed", "failed"), setup("failed", "member-stop", "failed"), setup("failed", "gate-failed", "done"),
     setup("failed", "gate-failed", "installing"), setup("failed", "gate-failed", null)],
    ["setupFailed", null, null, null, null, null],
  );
});

test("view: a pod the provider reported running that exited before its agent enrolled never started (podExited), and had no session to save", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "creating");
  await w.db.batch([
    stmt(`UPDATE launches SET provider_machine_id = ?, first_running_ms = ?, outcome = 'issued' WHERE machine_id = ?`, `pod-${id.slice(4, 12)}`, T0 + 1000, id),
    stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'pod-exited', next_ms = ? WHERE machine_id = ?`, T0 + 2000, id),
    stmt(`UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL WHERE machine_id = ?`, T0 + 3000, id),
    stmt(`UPDATE machines SET state = 'failed' WHERE id = ?`, id),
  ]);
  const v = (await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).json as unknown as Machine;
  assert.deepEqual([v.state, v.startFailure, v.finalSaveIncomplete, v.startedAt], ["failed", "podExited", false, null]);
});

test("stop-all: a mark that loses a race to the watchdog's (after the selection, before the batch) isn't reported as stopping", async () => {
  const a = await person(w, "a@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const id = await machine(a.memberId);
  const real = w.deps.db;
  let raced = false;
  w.deps.db = {
    ...real,
    async batch(ss) {
      if (ss.some((s) => s.sql.includes("INSERT INTO machine_stops"))) {
        raced = true;
        w.deps.db = real;
        await real.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'heartbeat-lost', next_ms = ? WHERE machine_id = ?`, T0, id)]);
      }
      return real.batch(ss);
    },
  };
  const r = await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} });
  w.deps.db = real;
  assert.ok(raced);
  assert.equal(r.res.status, 200);
  assert.deepEqual(await launchOf(id), { outcome: "terminate", terminate_reason: "heartbeat-lost" });
  assert.equal((await stops(id)).length, 0);
  assert.deepEqual(r.json.stopping, [], "the watchdog won: this call didn't stop it");
});

test("stop-all: machines admitted before launches existed, past starting, never fill the batch (a full batch of them, then a container)", async () => {
  const a = await person(w, "legacy@example.com", "member");
  const staff = await person(w, "staff@example.com", "assistant");
  const alloc = await allocOf(a.memberId);
  // (ids that sort before any random one, so they'd take the whole first batch)
  const ids = Array.from({ length: STOP_ALL_BATCH }, (_, i) => `mch_${String(i).padStart(20, "0")}`);
  await w.db.batch(ids.map((id) => stmt(
    `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
     VALUES (?, ?, ?, ?, ?, 'runpod', 'L4', 1, 'X', 'running', 1, ?)`,
    `m:${w.projectId}:${a.memberId}`, id, w.projectId, alloc, a.memberId, T0,
  )));
  const target = await machine(a.memberId, "enrolled");
  assert.ok(ids.every((id) => id < target));
  const r = await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} });
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.json.stopping, [target]);
  assert.equal(await stateOf(target), "saving");
  assert.equal(await stateOf(ids[0]!), "running", "a legacy machine is left as it is");
});

test("stop-all: a batch at a time, VMs never filling it; the next call carries on", async () => {
  const a = await person(w, "a@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  for (let i = 0; i < 2; i++) await machine(a.memberId, "vm-enrolled");
  const ids: string[] = [];
  for (let i = 0; i < STOP_ALL_BATCH + 2; i++) ids.push(await machine(a.memberId, "admitted"));
  const all = async () => (await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} })).json.stopping as string[];
  const first = await all();
  assert.equal(first.length, STOP_ALL_BATCH);
  assert.deepEqual([...first, ...(await all())].sort(), [...ids].sort());
});

test("view: a machine's spent past the safe integer range is refused, not rounded", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "stopped");
  const alloc = await allocOf(a.memberId);
  // (each entry in range, and so are the cost and margin sums; the total's, 10^16 + 2, is not)
  const cost = 3_000_000_000_000_001;
  const margin = 2_000_000_000_000_000;
  await w.db.batch([0, 1].map((i) => stmt(
    `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, machine_id, period_start_ms, seconds, margin_bps, provider_cost, margin, total, created_ms)
     VALUES (?, ?, ?, ?, 'adjustment', ?, ?, 0, 0, ?, ?, ?, ?)`,
    newId("ledgerEntry"), w.orgId, w.projectId, alloc, id, T0 + i, cost, margin, cost + margin, T0,
  )));
  assert.equal((await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).res.status, 500);
});

test("a ledger sum past the safe range never fails visibility or a stop: another's is notFound; a stop and stop-all still mark it", async () => {
  const a = await person(w, "a@example.com", "member");
  const b = await person(w, "b@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const alloc = await allocOf(a.memberId);
  const unsafe = async (id: string) => w.db.batch([0, 1].map((i) => stmt(
    `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, machine_id, period_start_ms, seconds, margin_bps, provider_cost, margin, total, created_ms)
     VALUES (?, ?, ?, ?, 'adjustment', ?, ?, 0, 0, ?, ?, ?, ?)`,
    newId("ledgerEntry"), w.orgId, w.projectId, alloc, id, T0 + i, 3_000_000_000_000_001, 2_000_000_000_000_000, 5_000_000_000_000_001, T0,
  )));
  const one = await machine(a.memberId);
  const two = await machine(a.memberId);
  await unsafe(one);
  await unsafe(two);
  assert.equal((await call(w, "GET", `/v1/machines/${one}`, { cookie: b.cookie })).res.status, 404, "hidden, whatever its ledger");
  assert.equal((await stop(b.cookie, one, { save: false })).res.status, 404);
  assert.equal((await call(w, "GET", `/v1/machines/${one}`, { cookie: a.cookie })).res.status, 500, "its own view still refuses the sum");
  // (the stop is written before its answer's view, which refuses the sum as Get does)
  await stop(a.cookie, one);
  assert.equal((await stops(one)).length, 1);
  const all = await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} });
  assert.deepEqual([all.res.status, all.json.stopping], [200, [two]]);
  assert.equal((await stops(two)).length, 1);
});

// ---------------------------------------------------------------- "Save now"

const save = (cookie: string, id: string, body: unknown = {}) => call(w, "POST", `/v1/machines/${id}/save`, { cookie, body });
const saves = async (id: string) =>
  (await w.db.all<Record<string, SqlValue>>(`SELECT incarnation, op, created_ms, name, done_ms FROM machine_commands WHERE machine_id = ? AND op = 'save' ORDER BY created_ms, id`, [id])).map((r) => ({ ...r }));

test("save now: the member's running machine queues one save for its incarnation (named or not), answered as the machine; a repeat while it's open queues nothing more", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  const r = await save(a.cookie, id, { name: "before the big run" });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.deepEqual([(r.json as unknown as Machine).id, (r.json as unknown as Machine).state], [id, "running"]);
  assert.deepEqual(await saves(id), [{ incarnation: 1, op: "save", created_ms: T0, name: "before the big run", done_ms: null }]);
  w.clock.t = T0 + 60_000;
  assert.equal((await save(a.cookie, id, { name: "another" })).res.status, 200, "idempotent while open");
  assert.equal((await save(a.cookie, id)).res.status, 200);
  assert.deepEqual(await saves(id), [{ incarnation: 1, op: "save", created_ms: T0, name: "before the big run", done_ms: null }], "the first one's name stands");
  // (once the agent closed it, the next "Save now" queues a new one, unnamed)
  await w.db.batch([stmt(`UPDATE machine_commands SET done_ms = ?, outcome = 'done', snapshot_id = ? WHERE machine_id = ?`, T0 + 60_000, newId("snapshot"), id)]);
  assert.equal((await save(a.cookie, id)).res.status, 200);
  assert.deepEqual((await saves(id)).map((x) => [x.created_ms, x.name, x.done_ms]), [[T0, "before the big run", T0 + 60_000], [T0 + 60_000, null, null]]);
});

test("save now: who may (their own machine; staff any; another member's, a deleted or an absent one is notFound, whatever the body)", async () => {
  const a = await person(w, "a@example.com", "member");
  const b = await person(w, "b@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const id = await machine(a.memberId);
  for (const body of [{}, { name: 1 }]) assert.equal((await save(b.cookie, id, body)).res.status, 404, JSON.stringify(body));
  const gone = await machine(b.memberId);
  await w.db.batch([stmt(`UPDATE machines SET state = 'deleted' WHERE id = ?`, gone)]);
  assert.equal((await save(b.cookie, gone)).res.status, 404);
  assert.equal((await save(b.cookie, newId("machine"))).res.status, 404);
  assert.deepEqual(await saves(id), []);
  assert.equal((await save(staff.cookie, id)).res.status, 200);
  assert.equal((await saves(id)).length, 1);
});

test("save now: the body is {} or { name } with a snapshot name; anything else is badRequest and queues nothing", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  for (const body of [{ name: "" }, { name: " padded" }, { name: "x".repeat(65) }, { name: null }, { name: 7 }, { label: "x" }, { name: "ok", extra: 1 }, [], "save"]) {
    const r = await save(a.cookie, id, body);
    assert.deepEqual([r.res.status, (r.json as { error?: { code: string } }).error?.code], [400, "badRequest"], JSON.stringify(body));
  }
  assert.equal((await save(a.cookie, id, { name: "x".repeat(64) })).res.status, 200, "64 characters is the limit");
  assert.deepEqual((await saves(id)).map((x) => x.name), ["x".repeat(64)]);
});

test("save now: only a running machine on an enrolled container launch; any other is invalidState and queues nothing", async () => {
  const a = await person(w, "a@example.com", "member");
  for (const stage of ["admitted", "creating", "terminating", "stopped", "vm-enrolled"] as const) {
    const id = await machine(a.memberId, stage);
    const r = await save(a.cookie, id);
    assert.deepEqual([r.res.status, (r.json as { error?: { code: string } }).error?.code], [409, "invalidState"], stage);
    assert.deepEqual(await saves(id), [], stage);
  }
  // (running on an enrolled launch, but saving before a stop: no "Save now")
  const id = await machine(a.memberId);
  await w.db.batch([stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, id)]);
  assert.equal((await save(a.cookie, id)).res.status, 409);
  assert.deepEqual(await saves(id), []);
});

test("save now: a stop marked between the read and the insert queues nothing (invalidState)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    if (ss.some((s) => s.sql.includes("INSERT INTO machine_commands"))) {
      await real.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'member-stop', next_ms = ? WHERE machine_id = ?`, T0, id)]);
    }
    return real.batch(ss);
  } };
  try {
    assert.equal((await save(a.cookie, id)).res.status, 409);
  } finally {
    w.deps.db = real;
  }
  assert.deepEqual(await saves(id), []);
});

test("save now: the guard is the target machine at the incarnation read: an eligible running peer beside it, or a new incarnation enrolled between the read and the insert, queues nothing (invalidState)", async () => {
  const a = await person(w, "a@example.com", "member");
  await machine(a.memberId); // (an eligible peer, running on an enrolled launch)
  const unstarted = await machine(a.memberId, "admitted");
  assert.equal((await save(a.cookie, unstarted)).res.status, 409, "the peer's eligibility isn't the target's");
  assert.deepEqual(await saves(unstarted), []);
  // (incarnation 2 enrolls between visibility and the insert)
  const id = await machine(a.memberId);
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    if (ss.some((s) => s.sql.includes("INSERT INTO machine_commands"))) {
      await real.batch([
        stmt(`UPDATE machines SET incarnation = 2, state = 'starting' WHERE id = ?`, id),
        stmt(`INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, outcome, next_ms, created_ms)
              VALUES (?, 2, 'container', 'runpod', ?, 'ours', 'platform', 'creating', ?, ?)`, id, H, T0, T0),
        stmt(`INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, 2, 1000000, 3000)`, id),
        stmt(`UPDATE launches SET provider_machine_id = ?, first_running_ms = ?, max_end_ms = ?, heartbeat_due_ms = ?, outcome = 'enrolled', next_ms = NULL WHERE machine_id = ? AND incarnation = 2`, `pod2-${id.slice(4, 12)}`, T0 + 1000, T0 + 3_600_000, T0 + 200_000, id),
        stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, id),
      ]);
    }
    return real.batch(ss);
  } };
  try {
    assert.equal((await save(a.cookie, id)).res.status, 409);
  } finally {
    w.deps.db = real;
  }
  assert.deepEqual(await saves(id), []);
});

test("save now: an open save answers a repeat only while the machine is still running; after a stop it's invalidState", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  assert.equal((await save(a.cookie, id, { name: "first" })).res.status, 200);
  assert.equal((await stop(a.cookie, id)).res.status, 200);
  const r = await save(a.cookie, id);
  assert.deepEqual([r.res.status, (r.json as { error?: { code: string } }).error?.code], [409, "invalidState"]);
  assert.deepEqual((await saves(id)).map((x) => [x.name, x.done_ms]), [["first", null]]);
});

test("save now: a repeat whose open save the agent closes between the skipped insert and the re-read still answers ok", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  assert.equal((await save(a.cookie, id)).res.status, 200);
  w.clock.t = T0 + 60_000;
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    const out = await real.batch(ss);
    if (ss.some((s) => s.sql.includes("INSERT INTO machine_commands"))) {
      // (the agent's report began 1 ms before this request: its close is stamped then)
      await real.batch([stmt(`UPDATE machine_commands SET done_ms = ?, outcome = 'done', snapshot_id = ? WHERE machine_id = ? AND done_ms IS NULL`, T0 + 59_999, newId("snapshot"), id)]);
    }
    return out;
  } };
  try {
    const r = await save(a.cookie, id);
    assert.equal(r.res.status, 200, JSON.stringify(r.json));
  } finally {
    w.deps.db = real;
  }
  assert.deepEqual((await saves(id)).map((x) => x.done_ms), [T0 + 59_999], "nothing more queued");
});

test("save now: the open-save check is the target machine's at its incarnation: another machine's open save, or an older incarnation's, doesn't stop a new one", async () => {
  const a = await person(w, "a@example.com", "member");
  const peer = await machine(a.memberId);
  assert.equal((await save(a.cookie, peer)).res.status, 200);
  const id = await machine(a.memberId);
  assert.equal((await save(a.cookie, id)).res.status, 200, "a peer's open save");
  assert.equal((await saves(id)).length, 1);
  // (an older incarnation's open save stays open; the current incarnation gets its own)
  const old = await machine(a.memberId);
  await w.db.batch([stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, 1, 'save', ?)`, newId("command"), old, T0)]);
  await w.db.batch([
    stmt(`UPDATE machines SET incarnation = 2, state = 'starting' WHERE id = ?`, old),
    stmt(`INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, outcome, next_ms, created_ms)
          VALUES (?, 2, 'container', 'runpod', ?, 'ours', 'platform', 'creating', ?, ?)`, old, H, T0, T0),
    stmt(`INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, 2, 1000000, 3000)`, old),
    stmt(`UPDATE launches SET provider_machine_id = ?, first_running_ms = ?, max_end_ms = ?, heartbeat_due_ms = ?, outcome = 'enrolled', next_ms = NULL WHERE machine_id = ? AND incarnation = 2`, `pod2-${old.slice(4, 12)}`, T0 + 1000, T0 + 3_600_000, T0 + 200_000, old),
    stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, old),
  ]);
  assert.equal((await save(a.cookie, old)).res.status, 200, "an older incarnation's open save");
  assert.deepEqual((await saves(old)).map((x) => [x.incarnation, x.done_ms]).sort(), [[1, null], [2, null]]);
});

test("stop: a skipped save's mark that loses a race to the watchdog's writes nothing (the immediate path's guard)", async () => {
  const a = await person(w, "a@example.com", "member");
  const boss = await person(w, "m@example.com", "manager");
  const id = await machine(a.memberId);
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    if (ss.some((s) => s.sql.includes("SET outcome = 'terminate', terminate_reason = ?, next_ms"))) {
      w.deps.db = real;
      await real.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'heartbeat-lost', next_ms = ? WHERE machine_id = ?`, T0, id)]);
    }
    return real.batch(ss);
  } };
  assert.equal((await stop(boss.cookie, id, { save: false })).res.status, 200);
  w.deps.db = real;
  assert.deepEqual(await launchOf(id), { outcome: "terminate", terminate_reason: "heartbeat-lost" });
  assert.equal((await stops(id)).length, 0);
});

test("the deadline job ends only machines still saving (a running machine with a stop record is left alone)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  await w.db.batch([stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, 0, 0, ?)`, id, T0)]);
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000), 0);
  assert.deepEqual([await stateOf(id), (await launchOf(id)).outcome], ["running", "enrolled"]);
});

test("stop: a manager's stop skipping the save cuts a save under way short: the launch marked at once, the machine stopping, the stop-after-save left open (incomplete)", async () => {
  const a = await person(w, "a@example.com", "member");
  const boss = await person(w, "m@example.com", "manager");
  const staff = await person(w, "s@example.com", "assistant");
  const id = await machine(a.memberId);
  await stop(a.cookie, id);
  assert.equal((await stop(staff.cookie, id, { save: false })).res.status, 403, "skipping needs manager");
  const r = await stop(boss.cookie, id, { save: false });
  assert.deepEqual([r.res.status, (r.json as unknown as Machine).state], [200, "stopping"]);
  assert.deepEqual(await launchOf(id), { outcome: "terminate", terminate_reason: "member-stop" });
  assert.deepEqual(await finalSaves(id), [{ op: "stop-after-save", incarnation: 1, created_ms: T0, done_ms: null }]);
  assert.equal((await stops(id)).length, 1, "the member's stop record stands");
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000), 0, "no longer saving");
});

test("stop: a manager's skip that read the machine running, when the member's stop moves it to saving first, still cuts the save short", async () => {
  const a = await person(w, "a@example.com", "member");
  const boss = await person(w, "m@example.com", "manager");
  const id = await machine(a.memberId);
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    if (ss.some((s) => s.sql.includes("SET outcome = 'terminate', terminate_reason = ?, next_ms"))) {
      w.deps.db = real;
      assert.equal((await stop(a.cookie, id)).res.status, 200);
      assert.equal(await stateOf(id), "saving");
    }
    return real.batch(ss);
  } };
  const r = await stop(boss.cookie, id, { save: false });
  w.deps.db = real;
  assert.deepEqual([r.res.status, (r.json as unknown as Machine).state], [200, "stopping"], JSON.stringify(r.json));
  assert.deepEqual(await launchOf(id), { outcome: "terminate", terminate_reason: "member-stop" });
  assert.deepEqual(await finalSaves(id), [{ op: "stop-after-save", incarnation: 1, created_ms: T0, done_ms: null }]);
  assert.equal((await stops(id)).length, 1, "the member's stop record stands");
});

test("stop: a start that enrolls between the stop's read and its write is stopped as it now is: saved first, or cut short by a manager's skip", async () => {
  const a = await person(w, "a@example.com", "member");
  const boss = await person(w, "m@example.com", "manager");
  for (const [cookie, body, state, skip] of [[a.cookie, {}, "saving", 0], [boss.cookie, { save: false }, "stopping", 1]] as const) {
    const id = await machine(a.memberId, "creating");
    const real = w.deps.db;
    let raced = false;
    w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
      if (!raced && ss.some((s) => s.sql.includes("SET outcome = 'terminate', terminate_reason = ?, next_ms"))) {
        raced = true;
        // (it enrolls, as the fixture's enrolled stage does)
        await real.batch([
          stmt(`UPDATE launches SET provider_machine_id = ?, first_running_ms = ?, max_end_ms = ?, heartbeat_due_ms = ?, outcome = 'enrolled', next_ms = NULL WHERE machine_id = ?`, `pod-${id.slice(4, 12)}`, T0 + 1000, T0 + 3_600_000, T0 + 200_000, id),
          ...openAccrual(id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }),
          stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, id),
        ]);
      }
      return real.batch(ss);
    } };
    const r = await stop(cookie, id, body);
    w.deps.db = real;
    assert.deepEqual([r.res.status, (r.json as unknown as Machine).state], [200, state], JSON.stringify(r.json));
    assert.deepEqual((await stops(id)).map((x) => x.skip_save), [skip]);
  }
});

test("the deadline job selects only machines saving: a full batch of stop records on running machines never starves one", async () => {
  const a = await person(w, "a@example.com", "member");
  for (let i = 0; i < SAVE_DEADLINE_BATCH; i++) {
    const id = await machine(a.memberId);
    await w.db.batch([stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, 0, 0, ?)`, id, T0 - 1000)]);
  }
  const saving = await machine(a.memberId);
  await stop(a.cookie, saving);
  assert.equal(await runSaveDeadlines(w.db, T0 + 600_000), 1);
  assert.deepEqual(await heldSince(saving), [T0 + 600_000]);
});

test("the deadline job, a full batch due: the soonest deadline goes first, whenever its stop was asked", async () => {
  const a = await person(w, "a@example.com", "member");
  const long: string[] = [];
  for (let i = 0; i < SAVE_DEADLINE_BATCH; i++) {
    const id = await machine(a.memberId);
    long.push(id);
    await w.db.batch([stmt(`UPDATE machines SET save_estimate_seconds = 1200 WHERE id = ?`, id)]);
    await stop(a.cookie, id);
  }
  w.clock.t = T0 + 1000;
  const soonest = await machine(a.memberId);
  await stop(a.cookie, soonest);
  assert.equal(await runSaveDeadlines(w.db, T0 + 1_200_000), SAVE_DEADLINE_BATCH);
  assert.equal((await heldSince(soonest)).length, 1, "due at 10 minutes, asked last");
  assert.equal((await Promise.all(long.map(heldSince))).filter((h) => h.length === 0).length, 1);
});

test("the deadline job leaves alone a machine a manager's skip ended after it was selected: its save stays open, not counted", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  await stop(a.cookie, id);
  let skipped = false;
  const db = { ...w.db, async batch(ss: Parameters<typeof w.db.batch>[0]) {
    if (!skipped) {
      skipped = true;
      await w.db.batch(endSavingStmts(id, 1, T0 + 1));
    }
    return w.db.batch(ss);
  } };
  assert.equal(await runSaveDeadlines(db, T0 + 600_000), 0);
  assert.equal(await stateOf(id), "stopping");
  assert.deepEqual(await finalSaves(id), [{ op: "stop-after-save", incarnation: 1, created_ms: T0, done_ms: null }]);
});

test("the deadline job takes machines already due, soonest first: one due behind a full batch of long saves still ends", async () => {
  const a = await person(w, "a@example.com", "member");
  const long: string[] = [];
  for (let i = 0; i < SAVE_DEADLINE_BATCH; i++) {
    const id = await machine(a.memberId);
    long.push(id);
    await w.db.batch([stmt(`UPDATE machines SET save_estimate_seconds = 3600 WHERE id = ?`, id)]);
    await stop(a.cookie, id);
  }
  w.clock.t = T0 + 1000;
  const due = await machine(a.memberId);
  await stop(a.cookie, due);
  assert.equal(await runSaveDeadlines(w.db, T0 + 1000 + 600_000), 1);
  assert.deepEqual(await heldSince(due), [T0 + 1000 + 600_000]);
  assert.deepEqual(await heldSince(long[0]!), []);
});

test("the deadline job caps a long save estimate at an hour (ended by the last run before it)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId);
  await w.db.batch([stmt(`UPDATE machines SET save_estimate_seconds = 7200 WHERE id = ?`, id)]);
  await stop(a.cookie, id);
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000 - 1), 0);
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000), 1);
});

test("view: a first save held after its deadline shows until when its pod is kept; once it has ended, null (finalSaveIncomplete says the rest)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "enrolled", { first: true });
  const until = T0 + 600_000 + 86_400_000;
  await w.db.batch([
    stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, id),
    stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, 0, 0, ?)`, id, T0),
    stmt(`INSERT INTO save_holds (machine_id, incarnation, since_ms, until_ms) VALUES (?, 1, ?, ?)`, id, T0 + 600_000, until),
  ]);
  const view = async () => (await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).json as Record<string, unknown>;
  assert.equal((await view()).saveHeldUntil, new Date(until).toISOString());
  await w.db.batch(endSavingStmts(id, 1, T0 + 700_000));
  assert.equal((await view()).saveHeldUntil, null);
});

test("view: a held first save whose retry completed within its hold is complete, though its stop-after-save failed; one completed only after the hold's end, or asked for before the stop, isn't (Codex 3 on #222 at 653ad5b; Codex 2 at 0139043)", async () => {
  const a = await person(w, "a@example.com", "member");
  const since = T0 + 600_000;
  const until = since + 3_600_000;
  // (when the save was asked for, when it was done, and whether the final save is incomplete)
  const cases: Array<[string, number, number | null, boolean]> = [
    ["retried within", since + 1000, since + 60_000, false],
    ["retried after", since + 1000, until, true],
    ["never retried", since + 1000, null, true],
    // (a save done before the hold isn't its retry. One asked for before the stop can't report during the hold: the
    // hold closed it when written (Codex 1 on #248). Any save done within the hold is its retry (Codex 3 on #248))
    ["done before the hold", T0 - 10_000, since - 1, true],
    ["asked a moment before the hold, done within", since - 1, since + 60_000, false],
  ];
  for (const [why, createdMs, doneMs, incomplete] of cases) {
    const id = await machine(a.memberId, "enrolled", { first: true });
    await w.db.batch([
      stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, id),
      stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, 0, 0, ?)`, id, T0),
      // (the agent reported the first save failed: closed failed, and held)
      stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, done_ms, outcome, error) VALUES (?, ?, 1, 'stop-after-save', ?, ?, 'failed', 'network')`, newId("command"), id, T0, since),
      stmt(`INSERT INTO save_holds (machine_id, incarnation, since_ms, until_ms) VALUES (?, 1, ?, ?)`, id, since, until),
      ...(doneMs === null ? [] : [stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, done_ms, outcome, snapshot_id) VALUES (?, ?, 1, 'save', ?, ?, 'done', ?)`, newId("command"), id, createdMs, doneMs, newId("snapshot"))]),
      ...endSavingStmts(id, 1, doneMs ?? until),
    ]);
    await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL WHERE machine_id = ?`, until + 60_000, id), stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, id)]);
    const v = (await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).json as unknown as Machine;
    assert.deepEqual([v.state, v.finalSaveIncomplete], ["stopped", incomplete], why);
  }
});

test("view: the start stage (G13r): provisioning, then booting, before enroll; after it, awaiting_key and restoring from the agent's report (not ready: no terminal or Jupyter), with the restore's percent; then ready", async () => {
  const a = await person(w, "a@example.com", "member");
  const view = async (id: string) => (await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).json as unknown as Machine;
  const id = await machine(a.memberId, "creating");
  assert.deepEqual([(await view(id)).startStage, (await view(id)).restorePercent], ["provisioning", null]);
  await w.db.batch([stmt(`UPDATE launches SET provider_machine_id = 'pod-x', first_running_ms = ?, outcome = 'issued' WHERE machine_id = ?`, T0 + 1000, id)]);
  assert.equal((await view(id)).startStage, "booting");
  const r = await machine(a.memberId, "enrolled", { first: true });
  const report = (state: string, done: number | null, total: number | null, at: number) =>
    w.db.batch([stmt(
      `INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, save_bytes_done, save_bytes_total, dirty_bytes) VALUES (?, 1, ?, 0, ?, ?, ?, 0)
       ON CONFLICT (machine_id, incarnation) DO UPDATE SET last_ms = excluded.last_ms, save_state = excluded.save_state, save_bytes_done = excluded.save_bytes_done, save_bytes_total = excluded.save_bytes_total`,
      r, at, state, done, total,
    )]);
  const cases: Array<[string, number | null, number | null, Machine["startStage"], number | null, boolean]> = [
    ["awaiting_key", null, null, "awaiting_key", null, false],
    ["restoring", 5, null, "restoring", null, false],
    ["restoring", 50, 200, "restoring", 25, false],
    ["restoring", 199, 200, "restoring", 99, false],
    // (exact: a byte short of the total is 99%, never a float's 100: Codex 4 on #252)
    ["restoring", 9007199254740989, 9007199254740990, "restoring", 99, false],
    ["restoring", 0, 0, "restoring", 100, false],
    ["idle", null, null, null, null, true],
  ];
  let at = T0 + 10_000;
  for (const [state, done, total, stage, pct, ready] of cases) {
    await report(state, done, total, at++);
    const v = await view(r);
    assert.deepEqual([v.state, v.startStage, v.restorePercent, v.terminalAvailable, v.jupyterAvailable], ["running", stage, pct, ready, false], `${state} ${done}/${total}`);
    assert.deepEqual(v.save.progress, done === null ? null : { bytesDone: done, bytesTotal: total }, `the progress, its total unknown or not: ${done}/${total}`);
  }
});

test("Codex at f590d0a (2, 3): a start whose launch is already ending (its create refused) is in stop-all and its stop recorded once; a retried stop answers 200, no second record", async () => {
  const a = await person(w, "a@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const ending = async () => {
    const id = await machine(a.memberId, "creating");
    await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'create-failed', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, T0, id)]);
    return id;
  };
  const all = await ending();
  const r = await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} });
  assert.equal(r.res.status, 200);
  assert.deepEqual((r.json as { stopping: string[] }).stopping, [all]);
  assert.equal((await stops(all)).length, 1);
  // (and a second stop-all leaves it out: its stop is recorded)
  assert.deepEqual(((await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} })).json as { stopping: string[] }).stopping, []);
  const one = await ending();
  for (let i = 0; i < 2; i++) assert.equal((await stop(a.cookie, one)).res.status, 200, `stop ${i + 1}`);
  assert.equal((await stops(one)).length, 1);
});

test("Codex at f5d38b4 (1): a stop that read creating, whose mark loses to a refused create's claim, records the stop in its own batch; a running machine ending for another reason records none", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "creating");
  const stale = (await w.db.all<Record<string, unknown>>(`SELECT m.id, m.incarnation, m.state, l.outcome, l.mode AS launch_mode FROM machines m JOIN launches l ON l.machine_id = m.id WHERE m.id = ?`, [id]))[0]!;
  // (the refusal's claim commits after the stop's read)
  await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'create-failed', next_ms = ?, watchdog_version = watchdog_version + 1 WHERE machine_id = ?`, T0, id)]);
  assert.equal(await stopOne(w.db, stale as never, T0 + 1, false, false), true);
  assert.equal((await stops(id)).length, 1);
  // (a running machine whose launch is ending for another reason (its heartbeat lost): the stop records nothing)
  const run = await machine(a.memberId, "terminating");
  const st = (await w.db.all<Record<string, unknown>>(`SELECT m.id, m.incarnation, m.state, 'enrolled' AS outcome, l.mode AS launch_mode FROM machines m JOIN launches l ON l.machine_id = m.id WHERE m.id = ?`, [run]))[0]!;
  assert.equal(await stopOne(w.db, st as never, T0 + 1, false, false), false);
  assert.equal((await stops(run)).length, 0);
});

test("a home not yet restored (G13r: restoring, awaiting the key, or its restore failed) is never saved: Save now is refused, and a stop ends it with no final save, so the last good snapshot stays the newest", async () => {
  const a = await person(w, "a@example.com", "member");
  const report = (id: string, state: string, error: string | null) =>
    w.db.batch([stmt(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, save_error, dirty_bytes) VALUES (?, 1, ?, 0, ?, ?, 0)`, id, T0 + 5000, state, error)]);
  const commands = async (id: string) => (await w.db.all<{ op: string }>(`SELECT op FROM machine_commands WHERE machine_id = ? ORDER BY created_ms`, [id])).map((c) => c.op);
  const state = async (id: string) => (await w.db.all<{ s: string; o: string }>(`SELECT m.state AS s, l.outcome AS o FROM machines m JOIN launches l ON l.machine_id = m.id WHERE m.id = ?`, [id]))[0]!;
  for (const [st, error] of [["restoring", null], ["awaiting_key", null], ["failed", "restoring"]] as const) {
    const id = await machine(a.memberId, "enrolled", { first: true });
    await report(id, st, error);
    const r = await save(a.cookie, id);
    assert.equal(r.res.status, 409, `${st}: ${JSON.stringify(r.json)}`);
    assert.match(JSON.stringify(r.json), /aren't restored/);
    assert.equal((await stop(a.cookie, id)).res.status, 200, st);
    assert.deepEqual(await commands(id), [], `${st}: no save of any kind`);
    assert.deepEqual({ ...(await state(id)) }, { s: "stopping", o: "terminate" }, st);
    assert.deepEqual((await stops(id)).map((x) => ({ ...x })), [{ by_staff: 0, skip_save: 0 }], `${st}: the member's stop, recorded`);
  }
  // (restored, or a save that failed for another reason: saved as ever)
  for (const [st, error] of [["idle", null], ["failed", "network"]] as const) {
    const id = await machine(a.memberId, "enrolled", { first: true });
    await report(id, st, error);
    assert.equal((await save(a.cookie, id)).res.status, 200, st);
    assert.equal((await stop(a.cookie, id)).res.status, 200, st);
    assert.deepEqual(await commands(id), ["save", "stop-after-save"], st);
    assert.equal((await state(id)).s, "saving", st);
  }
});

test("a stop whose read says restored, losing to a restore report committed before its write, still stops the machine (as a mark, no final save): never 200 with nothing stopped (Codex 2 on #252)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "enrolled", { first: true });
  const db = w.deps.db;
  let raced = false;
  w.deps.db = { ...db, batch: async (ss) => {
    if (!raced && ss.some((x) => x.sql.includes("SET state = 'saving'"))) {
      raced = true;
      await db.batch([stmt(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, dirty_bytes) VALUES (?, 1, ?, 0, 'restoring', 0)`, id, T0 + 5000)]);
    }
    return db.batch(ss);
  } } as typeof db;
  try {
    assert.equal((await stop(a.cookie, id)).res.status, 200);
  } finally {
    w.deps.db = db;
  }
  assert.ok(raced);
  const st = (await w.db.all<{ s: string; o: string }>(`SELECT m.state AS s, l.outcome AS o FROM machines m JOIN launches l ON l.machine_id = m.id WHERE m.id = ?`, [id]))[0]!;
  assert.deepEqual({ ...st }, { s: "stopping", o: "terminate" });
  assert.deepEqual((await w.db.all(`SELECT op FROM machine_commands WHERE machine_id = ?`, [id])).length, 0, "no final save");
  assert.equal((await stops(id)).length, 1);
});

test("a stop whose read says not restored, losing to a ready report committed before its write, saves first: never a stop with no final save of a ready home (Codex 3 on #252 at ce048e1)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "enrolled", { first: true });
  await w.db.batch([stmt(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, dirty_bytes) VALUES (?, 1, ?, 0, 'restoring', 0)`, id, T0 + 1000)]);
  const db = w.deps.db;
  let raced = false;
  w.deps.db = { ...db, batch: async (ss) => {
    if (!raced && ss.some((x) => x.sql.includes("SET outcome = 'terminate', terminate_reason = ?"))) {
      raced = true;
      await db.batch([stmt(`UPDATE machine_heartbeats SET last_ms = ?, save_state = 'idle' WHERE machine_id = ? AND incarnation = 1`, T0 + 2000, id)]);
    }
    return db.batch(ss);
  } } as typeof db;
  try {
    assert.equal((await stop(a.cookie, id)).res.status, 200);
  } finally {
    w.deps.db = db;
  }
  assert.ok(raced);
  const st = (await w.db.all<{ s: string; o: string }>(`SELECT m.state AS s, l.outcome AS o FROM machines m JOIN launches l ON l.machine_id = m.id WHERE m.id = ?`, [id]))[0]!;
  assert.deepEqual({ ...st }, { s: "saving", o: "enrolled" });
  assert.deepEqual((await w.db.all<{ op: string }>(`SELECT op FROM machine_commands WHERE machine_id = ?`, [id])).map((x) => x.op), ["stop-after-save"]);
  assert.equal((await stops(id)).length, 1);
});

test("a stop whose restore state flips twice under it (between each read and its write) is never answered as done: a conflict with nothing stopped, then a stop goes through (Codex on #252 at 8216a85; SEC's N10, the one-retry bound)", async () => {
  for (const first of ["restoring", "idle"] as const) {
    const a = await person(w, `${first}@example.com`, "member");
    const id = await machine(a.memberId, "enrolled", { first: true });
    if (first === "idle") await w.db.batch([stmt(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, dirty_bytes) VALUES (?, 1, ?, 0, 'restoring', 0)`, id, T0 + 1000)]);
    const flips = first === "restoring" ? ["restoring", "idle"] : ["idle", "restoring"];
    const db = w.deps.db;
    let n = 0;
    let writes = 0;
    w.deps.db = { ...db, batch: async (ss) => {
      if (ss.some((x) => x.sql.includes("SET state = 'saving'") || x.sql.includes("SET outcome = 'terminate', terminate_reason = ?"))) {
        writes++;
        if (n < flips.length) {
          const st = flips[n++]!;
          await db.batch([stmt(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, dirty_bytes) VALUES (?, 1, ?, 0, ?, 0)
            ON CONFLICT (machine_id, incarnation) DO UPDATE SET last_ms = excluded.last_ms, save_state = excluded.save_state`, id, T0 + 2000 + n, st)]);
        }
      }
      return db.batch(ss);
    } } as typeof db;
    let status: number;
    try {
      status = (await stop(a.cookie, id)).res.status;
    } finally {
      w.deps.db = db;
    }
    assert.deepEqual([status, writes], [409, 2], `${first}: a conflict after two attempts, never a third`);
    const st = (await w.db.all<{ s: string; o: string }>(`SELECT m.state AS s, l.outcome AS o FROM machines m JOIN launches l ON l.machine_id = m.id WHERE m.id = ?`, [id]))[0]!;
    assert.deepEqual([{ ...st }, (await stops(id)).length, (await w.db.all(`SELECT 1 FROM machine_commands WHERE machine_id = ?`, [id])).length], [{ s: "running", o: "enrolled" }, 0, 0], `${first}: nothing stopped`);
    // (asked again, as it now is)
    assert.equal((await stop(a.cookie, id)).res.status, 200);
    assert.equal((await stops(id)).length, 1, `${first}: stopped`);
  }
});

test("stop-all: a machine whose restore state flips twice under its stop is left out (not stopping, nothing stopped); the others are stopped", async () => {
  const a = await person(w, "a@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const flipped = await machine(a.memberId, "enrolled", { first: true });
  const other = await machine(a.memberId, "enrolled", { first: true });
  const db = w.deps.db;
  let n = 0;
  w.deps.db = { ...db, batch: async (ss) => {
    if (n < 2 && ss.some((x) => (x.sql.includes("SET state = 'saving'") || x.sql.includes("SET outcome = 'terminate', terminate_reason = ?")) && x.params.includes(flipped))) {
      const st = ["restoring", "idle"][n++]!;
      await db.batch([stmt(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, dirty_bytes) VALUES (?, 1, ?, 0, ?, 0)
        ON CONFLICT (machine_id, incarnation) DO UPDATE SET last_ms = excluded.last_ms, save_state = excluded.save_state`, flipped, T0 + 2000 + n, st)]);
    }
    return db.batch(ss);
  } } as typeof db;
  let r: Awaited<ReturnType<typeof call>>;
  try {
    r = await call(w, "POST", `/v1/projects/${w.projectId}/stop-all`, { cookie: staff.cookie, body: {} });
  } finally {
    w.deps.db = db;
  }
  assert.equal(r.res.status, 200);
  assert.deepEqual((r.json as { stopping: string[] }).stopping, [other]);
  assert.deepEqual([(await stops(flipped)).length, (await stops(other)).length], [0, 1]);
});

test("a hold on a time limit's stop is visible: the machine says it was stopped by its time limit while it saves and is held, and the hold's alert says so (the coordinator's ruling on SEC's N1, #276)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "enrolled");
  const row = (await stopRowOf(w.db, id))!;
  assert.equal(await stopOne(w.db, row, T0, false, false, "max-session"), true);
  const view = async () => (await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).json as unknown as Machine;
  assert.deepEqual([(await view()).state, (await view()).stopReason], ["saving", "maxSession"], "saving, and why");
  // (its final save never completes: held at its deadline, the alert naming the time limit)
  const alerts: string[] = [];
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000, (l) => alerts.push(l)), 1);
  const v = await view();
  assert.deepEqual([v.state, v.stopReason, v.saveHeldUntil !== null], ["saving", "maxSession", true]);
  assert.ok(alerts.some((l) => l.includes("stopped by its time limit")), alerts.join("\n"));
});

// ---------------------------------------------------------------- delete

const del = (cookie: string, id: string) => call(w, "DELETE", `/v1/machines/${id}`, { cookie });
/** A machine ended the way a real stop ends it: its launch terminated (at T0 + 1 min) and its accrual closed; the clock past the settle. */
async function ended(memberId: string, state: "stopped" | "failed" = "stopped") {
  const id = await machine(memberId, "stopped");
  await w.db.batch([...closeAccrual(id, 1, T0 + 60_000), stmt(`UPDATE machines SET state = ? WHERE id = ?`, state, id)]);
  w.clock.t = Math.max(w.clock.t, T0 + 60_000 + DELETE_SETTLE_MS);
  return id;
}

test("delete: the member's own stopped (or failed) machine, its pod gone, is deleted: ok, then gone from reads; the record and its ledger stay", async () => {
  const a = await person(w, "a@example.com", "member");
  const b = await person(w, "b@example.com", "member");
  // (bystanders, each deletable: the member's own other machine and another member's; a delete touches only its target: tests4 on #476)
  const ownOther = await ended(a.memberId);
  const theirs = await ended(b.memberId);
  for (const state of ["stopped", "failed"] as const) {
    const id = await ended(a.memberId, state);
    const accruals = await w.db.all(`SELECT * FROM machine_accruals WHERE machine_id = ?`, [id]);
    const r = await del(a.cookie, id);
    assert.equal(r.res.status, 200, state);
    assert.deepEqual(r.json, { ok: true });
    assert.equal(await stateOf(id), "deleted");
    assert.equal((await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).res.status, 404);
    assert.deepEqual(await w.db.all(`SELECT * FROM machine_accruals WHERE machine_id = ?`, [id]), accruals, "the ledger is kept");
    assert.equal((await del(a.cookie, id)).res.status, 404, "a second delete: already gone");
  }
  assert.equal(await stateOf(ownOther), "stopped");
  assert.equal(await stateOf(theirs), "stopped");
});

test("delete: who may (their own; staff any in the project; another member's or an absent one is notFound and changes nothing)", async () => {
  const a = await person(w, "a@example.com", "member");
  const b = await person(w, "b@example.com", "member");
  const staff = await person(w, "s@example.com", "assistant");
  const theirs = await ended(b.memberId);
  assert.equal((await del(a.cookie, theirs)).res.status, 404);
  assert.equal(await stateOf(theirs), "stopped");
  assert.equal((await del(a.cookie, newId("machine"))).res.status, 404);
  assert.equal((await del(staff.cookie, theirs)).res.status, 200);
  assert.equal(await stateOf(theirs), "deleted");
});

test("delete: anything with something left at the provider is invalidState and stays: live, ending, or failed with its pod not confirmed gone", async () => {
  const a = await person(w, "a@example.com", "member");
  const live: [string, string][] = [];
  for (const stage of ["admitted", "creating", "enrolled", "terminating"] as const) live.push([stage, await machine(a.memberId, stage)]);
  // (failed while its terminate is still going: its pod may still run and bill)
  const failedLive = await machine(a.memberId, "terminating");
  await w.db.batch([stmt(`UPDATE machines SET state = 'failed' WHERE id = ?`, failedLive)]);
  live.push(["failed, terminate pending", failedLive]);
  // (failed, its accrual closed (billing ended at its cap), but its terminate still not confirmed: the pod may run)
  const failedClosed = await machine(a.memberId, "terminating");
  await w.db.batch([...closeAccrual(failedClosed, 1, T0 + 60_000), stmt(`UPDATE machines SET state = 'failed' WHERE id = ?`, failedClosed)]);
  live.push(["failed, accrual closed, terminate pending", failedClosed]);
  // (stopped, its launch terminated, but its accrual still open)
  const openTime = await machine(a.memberId, "stopped");
  live.push(["stopped, accrual open", openTime]);
  // (a failed machine whose launch is still being created: its pod may yet appear)
  const creating = await machine(a.memberId, "creating");
  await w.db.batch([stmt(`UPDATE machines SET state = 'failed' WHERE id = ?`, creating)]);
  live.push(["failed, its launch still creating", creating]);
  for (const [what, id] of live) {
    const before = await stateOf(id);
    const r = await del(a.cookie, id);
    assert.equal(r.res.status, 409, what);
    assert.equal((r.json as { error: { code: string } }).error.code, "invalidState", what);
    assert.equal(await stateOf(id), before, what);
  }
});

test("delete: a restart between the read and the write deletes nothing (the guard is in the write)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await ended(a.memberId);
  const real = w.deps.db.run.bind(w.deps.db);
  let once = false;
  w.deps.db.run = async (sql, params) => {
    if (!once && sql.includes("SET state = 'deleted'")) {
      once = true;
      await w.db.batch([stmt(`UPDATE machines SET state = 'starting', incarnation = 2 WHERE id = ?`, id)]);
    }
    return real(sql, params);
  };
  try {
    assert.equal((await del(a.cookie, id)).res.status, 409);
  } finally {
    w.deps.db.run = real;
  }
  assert.equal(await stateOf(id), "starting");
});

test("delete: of two deletes racing past visibility, the loser answers notFound (already gone), not invalidState", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await ended(a.memberId);
  const real = w.deps.db.run.bind(w.deps.db);
  let once = false;
  w.deps.db.run = async (sql, params) => {
    if (!once && sql.includes("SET state = 'deleted'")) {
      once = true;
      await w.db.batch([stmt(`UPDATE machines SET state = 'deleted' WHERE id = ?`, id)]);  // (the other delete won)
    }
    return real(sql, params);
  };
  try {
    assert.equal((await del(a.cookie, id)).res.status, 404);
  } finally {
    w.deps.db.run = real;
  }
});

test("delete: within the settle after its launch ended it's invalidState and stays (a late create's pod, which no row records, may still run: Codex on #476); after it, deleted", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await ended(a.memberId);
  for (const t of [T0 + 60_000, T0 + 60_000 + DELETE_SETTLE_MS - 1]) {
    w.clock.t = t;
    const r = await del(a.cookie, id);
    assert.equal(r.res.status, 409, String(t - T0));
    assert.equal((r.json as { error: { code: string } }).error.code, "invalidState");
    assert.equal(await stateOf(id), "stopped");
  }
  // (the latest launch's end counts, whatever its incarnation: an earlier one long ended doesn't let it through)
  w.clock.t = T0 + 60_000 + DELETE_SETTLE_MS;
  assert.equal((await del(a.cookie, id)).res.status, 200);
  assert.equal(await stateOf(id), "deleted");
});

test("get, save and stop: a delete committed between the visibility read and the response's read answers notFound, never the deleted machine (Codex on #476)", async () => {
  const a = await person(w, "a@example.com", "member");
  // (a save is queued only for a running machine, which a delete refuses: its row is the response read's alone, forced)
  const routes: [string, (id: string) => Promise<Awaited<ReturnType<typeof call>>>, () => Promise<string>][] = [
    ["get", (id) => call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie }), () => ended(a.memberId)],
    ["stop", (id) => stop(a.cookie, id, {}), () => ended(a.memberId)],
    ["save", (id) => save(a.cookie, id), () => machine(a.memberId, "enrolled")],
  ];
  for (const [what, go, make] of routes) {
    const id = await make();
    const real = w.deps.db.all.bind(w.deps.db);
    let reads = 0;
    w.deps.db.all = (async (sql: string, params?: SqlValue[]) => {
      // (the first read of the full row, after visibility: the delete commits just before it)
      // (the view's select alone sums the ledger; visibility's doesn't)
      if (reads === 0 && params?.[0] === id && sql.includes("AS spent_provider")) {
        reads++;
        await w.db.batch([stmt(`UPDATE machines SET state = 'deleted' WHERE id = ?`, id)]);
      }
      return real(sql, params);
    }) as typeof w.deps.db.all;
    let r: Awaited<ReturnType<typeof call>>;
    try {
      r = await go(id);
    } finally {
      w.deps.db.all = real;
    }
    assert.equal(reads, 1, `${what}: the response's read was reached`);
    assert.equal(r.res.status, 404, what);
  }
});

test("delete: while the orphan sweep is still ending a pod of the machine (its attempt row names it, 0054) it's invalidState and stays, past the settle; once the sweep forgets the row, deleted (Codex on #476 at 796de50)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await ended(a.memberId);
  const other = await ended(a.memberId);
  // (the sweep's attempt on a late pod of `id`, its back-off grown past the settle; another pod with no machine (from
  // before 0054), and one of another machine: neither holds `id`'s delete)
  await w.db.batch([
    stmt(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms, machine_id) VALUES ('runpod', 'pod-late', 4, ?, ?)`, T0, id),
    stmt(`INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms) VALUES ('runpod', 'pod-old', 1, ?)`, T0),
  ]);
  w.clock.t = T0 + 60_000 + DELETE_SETTLE_MS + 60 * 60_000;
  const r = await del(a.cookie, id);
  assert.equal(r.res.status, 409);
  assert.equal((r.json as { error: { code: string } }).error.code, "invalidState");
  assert.equal(await stateOf(id), "stopped");
  assert.equal((await call(w, "GET", `/v1/machines/${id}`, { cookie: a.cookie })).res.status, 200, "still visible");
  assert.equal((await del(a.cookie, other)).res.status, 200, "another machine, with no attempt naming it: deleted");
  // (the sweep proved the pod gone and forgot it)
  await w.db.batch([stmt(`DELETE FROM sweep_attempts WHERE provider_machine_id = 'pod-late'`)]);
  assert.equal((await del(a.cookie, id)).res.status, 200);
  assert.equal(await stateOf(id), "deleted");
});

test("delete: a stopped machine past the settle with an accrual still open is invalidState and stays (the accrual guard alone: Codex backlog on #476 at 796de50)", async () => {
  const a = await person(w, "a@example.com", "member");
  const id = await machine(a.memberId, "stopped");  // (launch terminated at T0 + 1 min; its accrual left open)
  w.clock.t = T0 + 60_000 + DELETE_SETTLE_MS + 60_000;
  const r = await del(a.cookie, id);
  assert.equal(r.res.status, 409);
  assert.equal(await stateOf(id), "stopped");
});

