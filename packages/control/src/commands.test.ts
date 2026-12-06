// Commands to a machine's agent and its answers (commands.ts, migration 0037): delivery in the
// heartbeat's answer (oldest first, the incarnation's open ones only, marked delivered once); save-status
// closing a command exactly once (D1), progress reports any number of times, the fixed failure words,
// refusals for another machine's or incarnation's command and for malformed reports; a report with no
// command; and 0037's rules (D2). Mock-only.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { STORAGE_FINAL_TTL_MAX_MS, finalSaveReserveSeconds, newId, signToken, type AgentClaims, type Key } from "@sbgpu/api";
import { stmt, type Db } from "./db.ts";
import { HOLD_RETRY_EVERY_MS, SAVE_DEADLINE_TICK_MS, endSavingStmts, SAVE_FAILURES, SAVE_HOLD_MS, SAVE_HOLD_OVERDRAFT_MS, effectiveFinalSaveDeadline, queueSave, runSaveDeadlines } from "./commands.ts";
import { HARD_STOP_PERIODS, runContainerHardStop } from "./hard-stop.ts";
import { saveProgressStmt } from "./heartbeat.ts";
import { loadAgentPublicKeys, loadAgentSigner } from "./signer.ts";
import { accrueAll, closeAccrual, findHardStops, fullMinuteCharge, openAccrual } from "./ledger.ts";
import { ORIGIN, T0, addMember, world, type World } from "./testing/world.ts";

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
const H = "a".repeat(64);
const MIN = 60_000;

let w: World;
beforeEach(async () => {
  w = await world({ agentSigner: async () => SIGNER, agentPublicKeys: async () => KEYS });
});

/** An enrolled container machine of a new member, running, and its agent token. */
async function machine(o: { first?: boolean; sharing?: { id: string } } = {}) {
  // (a new member's, or on the same member and allocation as `sharing`)
  const memberId = o.sharing
    ? (await w.db.all<{ m: string }>(`SELECT member_id AS m FROM machines WHERE id = ?`, [o.sharing.id]))[0]!.m
    : await addMember(w, `${newId("user").slice(4, 12)}@example.com`, "member", { allocation: 0 });
  const alloc = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [memberId]))[0]!.id;
  const id = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms, admitted_cost_per_hour, admitted_margin_bps)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'L4', 1, 'EU-SE-1', 'starting', 1, ?, 1000000, 3000)`,
      `m:${w.projectId}:${memberId}`, id, w.projectId, alloc, memberId, T0,
    ),
    // (a completed save on record, from an earlier incarnation: its final save isn't its first, unless `first`)
    ...(o.first ? [] : [stmt(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, save_last_ms, dirty_bytes) VALUES (?, 0, ?, 0, 'idle', ?, 0)`, id, T0 - 2, T0 - 2)]),
    stmt(
      `INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, outcome, next_ms, created_ms)
       VALUES (?, 1, 'container', 'runpod', ?, 'ours', 'platform', 'creating', ?, ?)`,
      id, H, T0, T0,
    ),
    stmt(`INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, 1, 1000000, 3000)`, id),
    stmt(`INSERT INTO boot_tokens (token_sha256, machine_id, incarnation, mode) VALUES (?, ?, 1, 'container')`, createHash("sha256").update(id).digest("hex"), id),
    stmt(`UPDATE boot_tokens SET used_ms = ? WHERE machine_id = ?`, T0 + 1000, id),
    stmt(`UPDATE launches SET provider_machine_id = ?, first_running_ms = ?, max_end_ms = ?, heartbeat_due_ms = ?, outcome = 'enrolled', next_ms = NULL WHERE machine_id = ?`, `pod-${id.slice(4, 12)}`, T0 + 1000, T0 + 3_600_000, T0 + 200_000, id),
    stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, id),
  ]);
  const now = Math.floor(w.clock.t / 1000);
  const claims: AgentClaims = { v: 1, kind: "agent", jti: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"), iat: now, exp: now + 3600, mch: id, inc: 1 };
  return { id, token: await signToken(claims, SIGNER.privateKey, SIGNER.kid) };
}
async function post(token: string, path: string, body: unknown) {
  const res = await w.app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { status: res.status, json: JSON.parse(await res.text()) as Record<string, unknown> & { error?: { code: string } } };
}
const heartbeat = (token: string) => post(token, "/v1/agent/heartbeat", {
  incarnation: 1, uptimeS: 10, idleSince: null,
  activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
  save: { state: "idle", lastSavedAt: null, progress: null, error: null, snapshotId: null, dirtyBytes: 0 },
});
const status = (token: string, commandId: string | null, save: Record<string, unknown>, incarnation = 1) =>
  post(token, "/v1/agent/save-status", { incarnation, commandId, save: { state: "idle", lastSavedAt: null, progress: null, error: null, snapshotId: null, ...save } });
async function command(machineId: string, op = "save", at = T0, incarnation = 1) {
  const id = newId("command");
  await w.db.batch([stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, ?, ?, ?)`, id, machineId, incarnation, op, at)]);
  return id;
}
const row = async (id: string) => ({ ...(await w.db.all<Record<string, unknown>>(`SELECT delivered_ms, done_ms, outcome, error, snapshot_id FROM machine_commands WHERE id = ?`, [id]))[0] });

test("delivery: the incarnation's open commands, oldest first, in every heartbeat until closed; marked delivered once", async () => {
  const m = await machine();
  const other = await machine();
  const save = await command(m.id, "save", T0);
  const stop = await command(m.id, "stop-after-save", T0 + 1);
  await command(other.id, "save", T0);
  await command(m.id, "save", T0, 2); // (another incarnation's)
  const first = await heartbeat(m.token);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.commands, [{ id: save, op: "save" }, { id: stop, op: "stop-after-save" }]);
  assert.equal((await row(save)).delivered_ms, T0);
  assert.equal((await row(stop)).delivered_ms, T0 + 1, "never marked before it was created");
  w.clock.t = T0 + MIN;
  assert.deepEqual((await heartbeat(m.token)).json.commands, [{ id: save, op: "save" }, { id: stop, op: "stop-after-save" }], "delivered again until closed");
  assert.equal((await row(save)).delivered_ms, T0, "the first delivery's time stays");
  await status(m.token, save, { snapshotId: newId("snapshot") });
  assert.deepEqual((await heartbeat(m.token)).json.commands, [{ id: stop, op: "stop-after-save" }], "a closed command isn't delivered");
});

test("save-status: progress any number of times; done with its snapshot, or failed in a fixed word, closes it once; a replay changes nothing", async () => {
  const m = await machine();
  const save = await command(m.id);
  for (let i = 0; i < 3; i++) {
    const p = await status(m.token, save, { state: "saving", progress: { bytesDone: i, bytesTotal: 10 } });
    assert.deepEqual([p.status, p.json], [200, { ok: true }]);
  }
  assert.deepEqual(await row(save), { delivered_ms: null, done_ms: null, outcome: null, error: null, snapshot_id: null }, "still open");
  const snap = newId("snapshot");
  w.clock.t = T0 + MIN;
  assert.equal((await status(m.token, save, { snapshotId: snap, lastSavedAt: new Date(T0 + MIN).toISOString() })).status, 200);
  assert.deepEqual(await row(save), { delivered_ms: null, done_ms: T0 + MIN, outcome: "done", error: null, snapshot_id: snap });
  // (a replay, or a late failure, lands on a closed command: ok, nothing changes)
  assert.equal((await status(m.token, save, { state: "failed", error: "network" })).status, 200);
  assert.equal((await row(save)).outcome, "done");
  // (the fixed words as literals: the list itself can't shrink unnoticed)
  const words = ["quota", "credentials", "network", "conflict", "too-large", "deadline", "unreadable", "restoring"];
  assert.deepEqual([...SAVE_FAILURES], words);
  for (const word of words) {
    const c = await machine();
    const id = await command(c.id);
    assert.equal((await status(c.token, id, { state: "failed", error: word })).status, 200, word);
    assert.deepEqual([(await row(id)).outcome, (await row(id)).error], ["failed", word], word);
  }
});

test("save-status racing another answer (closed between the read and the update): ok, and the first close stands", async () => {
  const m = await machine();
  const save = await command(m.id);
  const snap = newId("snapshot");
  const real = w.deps.db;
  let raced = false;
  w.deps.db = { ...real, async all<T>(sql: string, p?: (string | number | null)[]) {
    const out = await real.all<T>(sql, p);
    if (!raced && sql.includes("SELECT done_ms, op FROM machine_commands")) {
      raced = true;
      await real.batch([stmt(`UPDATE machine_commands SET done_ms = ?, outcome = 'done', snapshot_id = ? WHERE id = ?`, T0, snap, save)]);
    }
    return out;
  } };
  const r = await status(m.token, save, { state: "failed", error: "network" });
  w.deps.db = real;
  assert.ok(raced);
  assert.deepEqual([r.status, r.json], [200, { ok: true }]);
  assert.deepEqual([(await row(save)).outcome, (await row(save)).snapshot_id], ["done", snap]);
});

test("save-status refusals (D1): another machine's command or another incarnation's is invalidState; malformed reports are badRequest; nothing changes", async () => {
  const m = await machine();
  const other = await machine();
  const theirs = await command(other.id);
  const r = await status(m.token, theirs, { snapshotId: newId("snapshot") });
  assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"]);
  assert.equal((await row(theirs)).done_ms, null, "another machine's command is never closed");
  assert.deepEqual([(await status(m.token, newId("command"), { snapshotId: newId("snapshot") })).status], [409], "no such command");
  const mine = await command(m.id);
  for (const [save, label] of [
    [{ snapshotId: null }, "done without its snapshot"],
    [{ snapshotId: "snp_x" }, "a malformed snapshot id"],
    [{ state: "failed", error: null }, "failed without its word"],
    [{ state: "failed", error: "oops" }, "a word outside the fixed set"],
    [{ state: "failed", error: "network", snapshotId: newId("snapshot") }, "failed with a snapshot"],
    [{ state: "saving", snapshotId: newId("snapshot") }, "saving with a snapshot"],
    [{ state: "done" }, "a state outside the contract's"],
    [{ state: "saving", progress: { bytesDone: 5, bytesTotal: 4 } }, "progress past its total"],
    [{ extra: 1 }, "an extra field"],
    [{ snapshotId: newId("snapshot"), lastSavedAt: "-000001-01-01T00:00:00.000Z" }, "a lastSavedAt outside the contract's time format (an expanded year)"],
    [{ snapshotId: newId("snapshot"), lastSavedAt: "2026-02-30T00:00:00.000Z" }, "an impossible date"],
    [{ snapshotId: newId("snapshot"), lastSavedAt: new Date(T0 + 30_001).toISOString() }, "a save past the clocks' slack"],
  ] as const) {
    const x = await status(m.token, mine, save as Record<string, unknown>);
    assert.deepEqual([x.status, x.json.error?.code], [400, "badRequest"], label);
  }
  assert.equal((await status(m.token, mine, { snapshotId: newId("snapshot") }, 2)).status, 400, "another incarnation in the body");
  assert.equal((await status(m.token, "cmd_x", { snapshotId: newId("snapshot") })).status, 400, "a malformed command id");
  assert.deepEqual(await row(mine), { delivered_ms: null, done_ms: null, outcome: null, error: null, snapshot_id: null });
});

test("save-status: a replay on a closed command is ok even once control's clock has stepped back past the slack; an open one is refused", async () => {
  const m = await machine();
  const id = await command(m.id);
  const at = new Date(T0 + 30_000).toISOString();
  assert.equal((await status(m.token, id, { snapshotId: newId("snapshot"), lastSavedAt: at })).status, 200, "at the slack's edge");
  const closed = await row(id);
  w.clock.t = T0 - 1;
  const replay = await status(m.token, id, { snapshotId: newId("snapshot"), lastSavedAt: at });
  assert.deepEqual([replay.status, replay.json], [200, { ok: true }], JSON.stringify(replay.json));
  assert.deepEqual(await row(id), closed, "nothing changes");
  const open = await command(m.id, "stop-after-save");
  assert.equal((await status(m.token, open, { snapshotId: newId("snapshot"), lastSavedAt: at })).status, 400);
  assert.equal((await row(open)).done_ms, null);
  w.clock.t = T0;
});

test("save-status with no command (a periodic save, or the best effort on SIGTERM): ok, nothing closed", async () => {
  const m = await machine();
  const save = await command(m.id);
  assert.equal((await status(m.token, null, { snapshotId: newId("snapshot"), lastSavedAt: new Date(T0 + 30_001).toISOString() })).status, 400, "a save past the clocks' slack");
  assert.deepEqual((await status(m.token, null, { snapshotId: newId("snapshot") })).json, { ok: true });
  assert.deepEqual((await status(m.token, null, { state: "failed", error: "deadline" })).json, { ok: true });
  assert.equal((await row(save)).done_ms, null);
});

test("save-status: a command delivered and answered with control's clock before its creation (a 1 ms skew) is still closed, never before it was created", async () => {
  const m = await machine();
  const id = await command(m.id, "save", T0 + 1);
  const delivery = await heartbeat(m.token);
  assert.equal(delivery.status, 200);
  assert.equal((await row(id)).delivered_ms, T0 + 1);
  const reply = await status(m.token, id, { snapshotId: newId("snapshot") });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  assert.equal((await row(id)).done_ms, T0 + 1);
});

test("save-status: a command of another incarnation of the same machine is refused, and never closed", async () => {
  const m = await machine();
  const id = await command(m.id, "save", T0, 2);
  const reply = await status(m.token, id, { snapshotId: newId("snapshot") });
  assert.deepEqual([reply.status, reply.json.error?.code], [409, "invalidState"]);
  assert.equal((await row(id)).done_ms, null);
});

test("delivery: oldest first by creation, whatever the rows' order or ids", async () => {
  const m = await machine();
  // (the newer one written first and with the lower id, so neither row order nor id order is creation order)
  const [save, stop] = ["cmd_00000000000000000001", "cmd_00000000000000000002"];
  await w.db.batch([
    stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, 1, 'save', ?)`, save, m.id, T0 + 1),
    stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, 1, 'stop-after-save', ?)`, stop, m.id, T0),
  ]);
  assert.deepEqual((await heartbeat(m.token)).json.commands, [{ id: stop, op: "stop-after-save" }, { id: save, op: "save" }]);
});

test("delivery: a command already marked keeps its mark when delivered again, and the other is marked now (read and marked in one statement: Codex on #252 at ce048e1)", async () => {
  const m = await machine();
  const a = await command(m.id, "save", T0);
  const b = await command(m.id, "stop-after-save", T0);
  await w.db.batch([stmt(`UPDATE machine_commands SET delivered_ms = ? WHERE id = ?`, T0 + 5, a)]);
  // (oldest first, the id breaking a tie)
  assert.deepEqual((await heartbeat(m.token)).json.commands, [{ id: a, op: "save" }, { id: b, op: "stop-after-save" }].sort((x, y) => (x.id < y.id ? -1 : 1)));
  assert.deepEqual([(await row(a)).delivered_ms, (await row(b)).delivered_ms], [T0 + 5, T0]);
});
test("save-status: a replay on a closed command after control's clock steps back writes nothing (a failing database is never asked)", async () => {
  const m = await machine();
  const id = await command(m.id);
  assert.equal((await status(m.token, id, { snapshotId: newId("snapshot") })).status, 200);
  const real = w.deps.db;
  let writes = 0;
  w.deps.db = { ...real, async batch() {
    writes++;
    throw new Error("injected write failure");
  } };
  w.clock.t = T0 - 1;
  try {
    const replay = await status(m.token, id, { snapshotId: newId("snapshot") });
    assert.deepEqual([replay.status, writes], [200, 0]);
  } finally {
    w.deps.db = real;
    w.clock.t = T0;
  }
});

test("delivery: a failed delivery never fails its heartbeat: it answers with no commands, and a later heartbeat delivers and marks them", async () => {
  const m = await machine();
  const id = await command(m.id);
  const real = w.deps.db;
  w.deps.db = { ...real, async all<T>(sql: string, p?: (string | number | null)[]) {
    if (sql.includes("SET delivered_ms")) throw new Error("injected delivery failure");
    return real.all<T>(sql, p);
  } };
  try {
    const reply = await heartbeat(m.token);
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    assert.deepEqual(reply.json.commands, []);
    assert.equal((await row(id)).delivered_ms, null);
  } finally {
    w.deps.db = real;
  }
  assert.deepEqual((await heartbeat(m.token)).json.commands, [{ id, op: "save" }]);
  assert.equal((await row(id)).delivered_ms, T0);
});
test("schema (0037): one open command per op per incarnation; delivered once and closed once, nothing else changes; never removed; the answer's fields by outcome", async () => {
  const m = await machine();
  const save = await command(m.id, "save");
  await assert.rejects(command(m.id, "save"), /a kept row is never replaced \(machine_commands_open/, "a second open save");
  const run = (sql: string, ...p: (string | number | null)[]) => w.db.batch([stmt(sql, ...p)]);
  await assert.rejects(run(`UPDATE machine_commands SET op = 'stop-after-save' WHERE id = ?`, save), /delivered once and closed once/);
  await assert.rejects(run(`UPDATE machine_commands SET name = 'x' WHERE id = ?`, save), /delivered once and closed once/, "a name never changes");
  await assert.rejects(run(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, name) VALUES (?, ?, 2, 'stop-after-save', ?, 'n')`, newId("command"), m.id, T0), /CHECK/, "only a save is named");
  await assert.rejects(run(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, name) VALUES (?, ?, 2, 'save', ?, '')`, newId("command"), m.id, T0), /CHECK/);
  await command(m.id, "stop-after-save");
  await run(`UPDATE machine_commands SET delivered_ms = ? WHERE id = ?`, T0, save);
  await assert.rejects(run(`UPDATE machine_commands SET delivered_ms = ? WHERE id = ?`, T0 + 1, save), /delivered once and closed once/);
  await assert.rejects(run(`UPDATE machine_commands SET done_ms = ?, outcome = 'done' WHERE id = ?`, T0, save), /CHECK/, "done needs its snapshot");
  await assert.rejects(run(`UPDATE machine_commands SET done_ms = ?, outcome = 'failed', error = 'oops' WHERE id = ?`, T0, save), /CHECK/);
  await run(`UPDATE machine_commands SET done_ms = ?, outcome = 'failed', error = 'quota' WHERE id = ?`, T0, save);
  await assert.rejects(run(`UPDATE machine_commands SET outcome = 'done', error = NULL, snapshot_id = ? WHERE id = ?`, newId("snapshot"), save), /delivered once and closed once/);
  await command(m.id, "save"); // (the first one closed: a new one may open)
  await assert.rejects(run(`DELETE FROM machine_commands WHERE id = ?`, save), /never removed/);
  await assert.rejects(run(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES ('cmd_x', ?, 2, 'save', ?)`, m.id, T0), /CHECK/);
  await assert.rejects(run(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, 2, 'revoke', ?)`, newId("command"), m.id, T0), /CHECK/);
});

// ---------------------------------------------------------------- stop after save (design r1 C)

async function saving(m: { id: string }, stopMs = T0) {
  await w.db.batch([
    stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, m.id),
    stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, 0, 0, ?)`, m.id, stopMs),
  ]);
  return command(m.id, "stop-after-save");
}
const launch = async (id: string) => ({ ...(await w.db.all<Record<string, unknown>>(`SELECT l.outcome, l.terminate_reason, m.state FROM launches l JOIN machines m ON m.id = l.machine_id WHERE l.machine_id = ?`, [id]))[0] });
/** When each hold of the machine began (none: []). Every final save that fails or runs past its deadline is held (Dec 3). */
const heldSince = async (id: string) => (await w.db.all<{ s: number }>(`SELECT since_ms AS s FROM save_holds WHERE machine_id = ?`, [id])).map((r) => r.s);

test("save-status: the stop-after-save closed done ends the machine's saving in the same batch (its launch marked member-stop, the machine stopping); closed failed, the pod is held for a retry, never deleted (Dec 3)", async () => {
  for (const save of [{ snapshotId: newId("snapshot") }, { state: "failed", error: "network" }]) {
    const m = await machine();
    const id = await saving(m);
    const r = await status(m.token, id, save);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const done = "snapshotId" in save;
    assert.deepEqual(await launch(m.id), done ? { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" } : { outcome: "enrolled", terminate_reason: null, state: "saving" }, JSON.stringify(save));
    assert.deepEqual(await heldSince(m.id), done ? [] : [T0]);
    const closed = await row(id);
    assert.deepEqual([closed.done_ms, closed.outcome], [T0, done ? "done" : "failed"], "the command closed in the same batch");
  }
});

test("heartbeat: once saving before a stop, a new save estimate is ignored, so the final-save deadline stays where the stop fixed it", async () => {
  const m = await machine();
  await w.db.batch([stmt(`UPDATE machines SET save_estimate_seconds = 0 WHERE id = ?`, m.id)]);
  const id = await saving(m);
  const dirtyBytes = 10 ** 12;
  assert.ok(finalSaveReserveSeconds(dirtyBytes) > 600, "the estimate asked would stretch the 10-minute reserve");
  w.clock.t = T0 + 9 * 60_000;
  const r = await post(m.token, "/v1/agent/heartbeat", {
    incarnation: 1, uptimeS: 10, idleSince: null,
    activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
    save: { state: "saving", lastSavedAt: null, progress: { bytesDone: 0, bytesTotal: dirtyBytes }, error: null, snapshotId: null, dirtyBytes },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((await w.db.all<{ s: number }>(`SELECT save_estimate_seconds AS s FROM machines WHERE id = ?`, [m.id]))[0]!.s, 0);
  assert.equal(await runSaveDeadlines(w.db, T0 + 600_000), 1);
  assert.deepEqual([(await row(id)).outcome, await heldSince(m.id)], [null, [T0 + 600_000]], "held at the deadline the stop fixed");
});

test("save-status: the close and the end are one batch: a failure ending the saving leaves the command open (500), so the report can be retried", async () => {
  const m = await machine();
  const id = await saving(m);
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    if (ss.some((s) => s.sql.includes("'member-stop'"))) throw new Error("injected");
    return real.batch(ss);
  } };
  try {
    assert.equal((await status(m.token, id, { snapshotId: newId("snapshot") })).status, 500);
  } finally {
    w.deps.db = real;
  }
  assert.equal((await row(id)).done_ms, null);
  assert.deepEqual(await launch(m.id), { outcome: "enrolled", terminate_reason: null, state: "saving" });
  assert.equal((await status(m.token, id, { snapshotId: newId("snapshot") })).status, 200, "retried");
  assert.equal((await row(id)).outcome, "done");
});

test("save-status: a save (Save now) closed while saving before a stop doesn't end it; progress on the stop-after-save doesn't either", async () => {
  const m = await machine();
  const save = await command(m.id, "save");
  const stopSave = await saving(m);
  assert.equal((await status(m.token, save, { snapshotId: newId("snapshot") })).status, 200);
  assert.equal((await status(m.token, stopSave, { state: "saving", progress: { bytesDone: 1, bytesTotal: 2 } })).status, 200);
  assert.deepEqual(await launch(m.id), { outcome: "enrolled", terminate_reason: null, state: "saving" });
  assert.equal((await row(stopSave)).done_ms, null);
});

test("save-status: once its hold's end ended the saving, the agent's late report is refused (its token ended with the launch's mark) and nothing changes", async () => {
  const m = await machine();
  const id = await saving(m);
  assert.equal(await runSaveDeadlines(w.db, T0 + 600_000), 1, "held");
  // (an unfunded machine's hold: the overdraft hour)
  assert.equal(await runSaveDeadlines(w.db, T0 + 600_000 + SAVE_HOLD_OVERDRAFT_MS), 1, "ended at the hold's end");
  assert.deepEqual([(await row(id)).outcome, (await row(id)).error], ["failed", "deadline"]);
  assert.equal((await status(m.token, id, { snapshotId: newId("snapshot") })).status, 401, "the launch is marked to end: its token no longer authenticates");
  assert.deepEqual([(await row(id)).outcome, (await row(id)).error], ["failed", "deadline"]);
  assert.deepEqual(await launch(m.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" });
});

test("save-status: a stop-after-save closed for a machine that isn't saving (never, by the stop path) ends nothing", async () => {
  const m = await machine();
  const id = await command(m.id, "stop-after-save");
  assert.equal((await status(m.token, id, { snapshotId: newId("snapshot") })).status, 200);
  assert.deepEqual(await launch(m.id), { outcome: "enrolled", terminate_reason: null, state: "running" });
});

// ---------------------------------------------------------------- the final save's progress and hold (the ruling, Dec 3)

/** A heartbeat while saving, with `bytesDone` uploaded (and an optional measured rate), at the world's time. */
const beat = (token: string, bytesDone: number, o: { measured?: unknown; state?: string } = {}) =>
  post(token, "/v1/agent/heartbeat", {
    incarnation: 1, uptimeS: 10, idleSince: null,
    activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
    save: { state: o.state ?? "saving", lastSavedAt: null, progress: { bytesDone, bytesTotal: 10 ** 12 }, error: null, snapshotId: null, dirtyBytes: 10 ** 12,
      ...(o.measured !== undefined ? { measuredBytesPerSecond: o.measured } : {}) },
  });
const progress = async (id: string) => (await w.db.all<{ b: number; m: number; i: number }>(`SELECT bytes_done AS b, moved_ms AS m, incarnation AS i FROM save_progress WHERE machine_id = ?`, [id])).map((r) => [r.i, r.b, r.m]);
/** The machine's base deadline here: its stop at T0 plus the project's 10-minute reserve (its estimate 0). */
const BASE = T0 + 600_000;
/** What a machine at the fixtures' rate ($1/h at 30%) is charged a minute. */
const PER_MIN = fullMinuteCharge({ providerCostPerHour: 1_000_000, marginBps: 3000 });
/** The machine accruing from its launch (T0), its allocation holding `amount` more than its first 10 minutes (to BASE) cost. */
async function fund(m: { id: string }, amount: number) {
  await w.db.batch([
    stmt(`UPDATE allocations SET amount = ? WHERE id = (SELECT allocation_id FROM machines WHERE id = ?)`, amount + 10 * PER_MIN, m.id),
    ...openAccrual(m.id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }),
  ]);
}
const holdOf = async (id: string) => (await w.db.all<{ u: number }>(`SELECT until_ms AS u FROM save_holds WHERE machine_id = ?`, [id])).map((r) => r.u);

test("the effective deadline: the base with no movement; a minute past the last movement while it's later; never past the stop's hour", () => {
  assert.equal(effectiveFinalSaveDeadline(T0, 10, 0, null), BASE);
  assert.equal(effectiveFinalSaveDeadline(T0, 10, 0, T0 + 100_000), BASE, "moved early: the base stands");
  assert.equal(effectiveFinalSaveDeadline(T0, 10, 0, T0 + 590_000), T0 + 650_000);
  assert.equal(effectiveFinalSaveDeadline(T0, 10, 0, T0 + 3_590_000), T0 + 3_600_000, "never past the hour");
  assert.equal(effectiveFinalSaveDeadline(T0, 10, 7200, null), T0 + 3_600_000);
});

test("progress: a save that keeps moving runs past its base deadline, ended a minute after it stops moving; a report after that never revives it", async () => {
  const m = await machine();
  await w.db.batch([stmt(`UPDATE machines SET save_estimate_seconds = 0 WHERE id = ?`, m.id)]);
  const id = await saving(m);
  w.clock.t = T0 + 570_000;
  assert.equal((await beat(m.token, 5_000_000)).status, 200);
  assert.deepEqual(await progress(m.id), [[1, 5_000_000, T0 + 570_000]], "when it moved is control's clock");
  assert.equal(await runSaveDeadlines(w.db, BASE), 0, "moving at the base deadline: not ended");
  assert.equal((await w.db.all<{ s: string }>(`SELECT state AS s FROM machines WHERE id = ?`, [m.id]))[0]!.s, "saving");
  // (past the extension, a report with more bytes is never written)
  w.clock.t = T0 + 630_000;
  assert.equal((await beat(m.token, 50_000_000)).status, 200);
  assert.deepEqual(await progress(m.id), [[1, 5_000_000, T0 + 570_000]], "after the effective deadline: no revival");
  assert.equal(await runSaveDeadlines(w.db, T0 + 630_000), 1);
  assert.deepEqual([(await row(id)).outcome, await heldSince(m.id)], [null, [T0 + 630_000]], "held a minute after it stopped moving");
});

test("progress: bytes that stand still, go back, or grow by under a megabyte never move it; per incarnation; only while saving after a stop", async () => {
  const m = await machine();
  // (running, not saving: nothing recorded)
  w.clock.t = T0 + 1000;
  await beat(m.token, 9_000_000);
  assert.deepEqual(await progress(m.id), []);
  await saving(m);
  w.clock.t = T0 + 10_000;
  await beat(m.token, 3_000_000);
  assert.deepEqual(await progress(m.id), [[1, 3_000_000, T0 + 10_000]]);
  for (const [at, bytes, why] of [[T0 + 20_000, 3_000_000, "unchanged"], [T0 + 30_000, 1_000_000, "backwards"], [T0 + 40_000, 3_999_999, "under a megabyte more"]] as const) {
    w.clock.t = at;
    assert.equal((await beat(m.token, bytes)).status, 200, why);
    assert.deepEqual(await progress(m.id), [[1, 3_000_000, T0 + 10_000]], why);
  }
  w.clock.t = T0 + 50_000;
  await beat(m.token, 4_000_000);
  assert.deepEqual(await progress(m.id), [[1, 4_000_000, T0 + 50_000]], "a megabyte more: moved");
  // (the record is the incarnation's own, and only moves forward)
  await assert.rejects(w.db.batch([stmt(`UPDATE save_progress SET bytes_done = 1 WHERE machine_id = ?`, m.id)]), /only moves forward/);
});

test("the hour: a save still moving is ended at the stop's hour, and the progress can't carry it past", async () => {
  const m = await machine();
  const id = await saving(m);
  await w.db.batch([stmt(`INSERT INTO save_progress (machine_id, incarnation, bytes_done, moved_ms, window_ms) VALUES (?, 1, ?, ?, ?)`, m.id, 10 ** 9, T0 + 3_599_000, T0 + 3_599_000)]);
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000 - 1), 0);
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000), 1);
  assert.deepEqual([(await row(id)).outcome, await heldSince(m.id)], [null, [T0 + 3_600_000]], "held at the hour");
});

/** A save stopped 15 s past a tick (T0 + 15 s; its hour ends at T0 + 3,615 s, between the ticks at 3,600 s and 3,660 s), moving at the hour. */
async function stoppedOffTick(o: { first?: boolean } = {}) {
  // (its agent token signed near the hour, as a refreshing agent's is)
  w.clock.t = T0 + 3_000_000;
  const m = await machine(o);
  const id = await saving(m, T0 + 15_000);
  await w.db.batch([
    stmt(`INSERT INTO save_progress (machine_id, incarnation, bytes_done, moved_ms, window_ms) VALUES (?, 1, ?, ?, ?)`, m.id, 10 ** 9, T0 + 3_590_000, T0 + 3_590_000),
  ]);
  return { m, id };
}

test("the hour, off the tick (the amended condition 2, Dec 3): a final save running at the hour finishes if it can before the first tick at or after it (a save done at 3,610 s completes)", async () => {
  assert.equal(SAVE_DEADLINE_TICK_MS, 60_000, "the Worker's cron: every minute");
  const { m, id } = await stoppedOffTick();
  // (the tick before the hour: not yet due, the save runs on)
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000), 0);
  assert.equal((await launch(m.id)).state, "saving");
  // (it completes at 3,610 s, before the hour (3,615 s): the final save, done)
  w.clock.t = T0 + 3_610_000;
  const snap = newId("snapshot");
  assert.equal((await status(m.token, id, { snapshotId: snap })).status, 200);
  assert.deepEqual([(await row(id)).outcome, (await row(id)).snapshot_id], ["done", snap]);
  assert.deepEqual(await launch(m.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" });
});

test("the hour, off the tick: a final save still running at the first tick at or after the hour is held there (at most 60 s past the hour, measured from the hour), never deleted; a retry may be asked under the hold", async () => {
  const { m, id } = await stoppedOffTick();
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_600_000), 0, "before the hour");
  // (the next tick, 45 s past the hour: cut)
  assert.equal(await runSaveDeadlines(w.db, T0 + 3_660_000), 1);
  assert.ok(T0 + 3_660_000 - (T0 + 3_615_000) <= SAVE_DEADLINE_TICK_MS, "at most one tick past the hour");
  assert.deepEqual([(await row(id)).outcome, await heldSince(m.id)], [null, [T0 + 3_660_000]]);
  assert.deepEqual(await launch(m.id), { outcome: "enrolled", terminate_reason: null, state: "saving" });
  // (a retry under the hold: a fresh save, on the hold's own credential)
  await queueSave(w.db, m.id, 1, T0 + 3_670_000, null);
  assert.equal((await w.db.all(`SELECT 1 FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id])).length, 1);
});

test("a save asked for BEFORE the stop whose success arrives during a first-save hold never closes the final save; a retry asked for during the hold does (Codex 2 on #222 at 0139043)", async () => {
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const early = await command(m.id, "save", T0 - 10_000);
  const stop = await saving(m);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1, "held");
  // (the early save reports success during the hold: its snapshot predates the stop)
  w.clock.t = BASE + 1000;
  assert.equal((await status(m.token, early, { snapshotId: newId("snapshot") })).status, 200);
  assert.deepEqual([(await row(stop)).outcome, (await launch(m.id)).state], [null, "saving"], "the final save stays open; the pod is kept");
  // (a retry asked for during the hold completes: the final save)
  await queueSave(w.db, m.id, 1, BASE + 2000, null);
  const retry = (await w.db.all<{ id: string }>(`SELECT id FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id]))[0]!.id;
  const snap = newId("snapshot");
  assert.equal((await status(m.token, retry, { snapshotId: snap })).status, 200);
  assert.deepEqual([(await row(stop)).outcome, (await row(stop)).snapshot_id, (await launch(m.id)).state], ["done", snap, "stopping"]);
});



test("a hold closes any save asked for before it (failed, deadline): a Save now, the stop and the failed final save in one millisecond, then that save's success, keep the pod for a retry; a named Save now during the hold queues the retry, which is the final save (Codex 1 and 2 on #248 at 7dd91d1)", async () => {
  for (const via of ["report", "deadline"] as const) {
    const m = await machine({ first: true });
    await fund(m, 100_000_000);
    const at = via === "report" ? T0 : BASE;
    w.clock.t = T0;
    await queueSave(w.db, m.id, 1, T0, null);
    const early = (await w.db.all<{ id: string }>(`SELECT id FROM machine_commands WHERE machine_id = ? AND op = 'save'`, [m.id]))[0]!.id;
    const stop = await saving(m, T0);
    w.clock.t = at;
    if (via === "report") assert.equal((await status(m.token, stop, { state: "failed", error: "network" })).status, 200);
    else assert.equal(await runSaveDeadlines(w.db, at), 1);
    assert.equal((await holdOf(m.id)).length, 1, `${via}: held`);
    assert.deepEqual([(await row(early)).outcome, (await row(early)).error], ["failed", "deadline"], `${via}: the save asked before the stop is closed by the hold`);
    // (its success arrives after: a replay on a closed command, nothing changes)
    w.clock.t = at + 1;
    assert.equal((await status(m.token, early, { snapshotId: newId("snapshot") })).status, 200);
    assert.deepEqual([(await row(stop)).outcome, (await launch(m.id)).state], [via === "report" ? "failed" : null, "saving"], `${via}: the pod is kept for a retry`);
    const view = async () => (await w.db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id]))[0]!.n;
    // (a named Save now during the hold: queued, not answered as a repeat of the early one)
    await queueSave(w.db, m.id, 1, at + 2, "retry");
    assert.equal(await view(), 1, `${via}: the retry is queued`);
    const retry = (await w.db.all<{ id: string; name: string }>(`SELECT id, name FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id]))[0]!;
    assert.equal(retry.name, "retry");
    const snap = newId("snapshot");
    w.clock.t = at + 3;
    assert.equal((await status(m.token, retry.id, { snapshotId: snap })).status, 200);
    assert.equal((await launch(m.id)).state, "stopping", `${via}: the retry is the final save`);
    if (via === "deadline") assert.deepEqual([(await row(stop)).outcome, (await row(stop)).snapshot_id], ["done", snap]);
  }
});

test("every final save past its deadline is held, whatever saves completed before: one that completed while the deadline job ran (between its read and the hold) changes nothing (Dec 3; was Codex 4 on #248)", async () => {
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const stop = await saving(m);
  let raced = false;
  const racing: Db = {
    ...w.db,
    all: async (sql: string, p?: unknown[]) => {
      const r = await w.db.all(sql, p as never);
      if (!raced && sql.includes("ORDER BY")) {
        raced = true;
        await w.db.batch([stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, done_ms, outcome, snapshot_id) VALUES (?, ?, 1, 'save', ?, ?, 'done', ?)`, newId("command"), m.id, T0 - 10, BASE - 1, newId("snapshot"))]);
      }
      return r;
    },
  } as Db;
  assert.equal(await runSaveDeadlines(racing, BASE), 1);
  assert.ok(raced);
  assert.deepEqual([await heldSince(m.id), (await row(stop)).outcome, (await launch(m.id)).state], [[BASE], null, "saving"]);
});

test("overlapping hold writers can't cancel a newly queued same-ms retry: only the writer whose insert wrote the hold closes saves (TESTS' P2 on #248 at 9b5bdc8)", async () => {
  const m = await machine({ first: true });
  await fund(m, 120 * PER_MIN);
  await saving(m);
  let raced = false;
  let retry = "";
  const db: Db = { ...w.db, batch: async (ss) => {
    if (!raced && ss.some(s => s.sql.includes("INSERT INTO save_holds"))) {
      raced = true;
      assert.equal(await runSaveDeadlines(w.db, BASE), 1);
      await queueSave(w.db, m.id, 1, BASE, null);
      retry = (await w.db.all<{id: string}>(`SELECT id FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id]))[0]!.id;
    }
    return w.db.batch(ss);
  }};
  await runSaveDeadlines(db, BASE);
  assert.ok(raced && retry);
  assert.deepEqual([(await row(retry)).outcome, (await row(retry)).done_ms], [null, null], "a retry queued under the committed hold stays open when another writer inserts no hold");
});

test("a stopping machine accrued before its end is confirmed is billed to the cap at most, and its close succeeds (TESTS' P1 on #248 at 9b5bdc8)", async () => {
  const m = await machine();
  await fund(m, 120 * PER_MIN);
  await saving(m);
  // (its final save done at the hour plus 50 s: stopping, not held; its pod's end confirmed late)
  await w.db.batch(endSavingStmts(m.id, 1, T0 + 3_650_000));
  assert.deepEqual(await holdOf(m.id), []);
  assert.deepEqual((await accrueAll(w.db, T0 + 3_720_000)).failed, []);
  await w.db.batch(closeAccrual(m.id, 1, T0 + 3_780_000));
  await accrueAll(w.db, T0 + 3_780_000);
  const a = (await w.db.all<{end_ms:number}>(`SELECT end_ms FROM machine_accruals WHERE machine_id = ?`, [m.id]))[0]!;
  const b = (await w.db.all<{seconds:number}>(`SELECT SUM(seconds) AS seconds FROM ledger_entries WHERE machine_id = ?`, [m.id]))[0]!;
  assert.equal(a.end_ms, T0 + 3_660_000);
  assert.ok(b.seconds <= 3660, `charged ${b.seconds} seconds despite a 3660-second cap`);
});

test("a stop off the minute: the minute-ledger bills the open interval only to the cap (to the second), stops at the cap's minute, and the close lands on the billed minutes (TESTS' P1 on #248, off the minute)", async () => {
  const m = await machine();
  await fund(m, 120 * PER_MIN);
  await saving(m, T0 + 15_000);
  // (its final save done at the hour plus 50 s: stopping, not held; its pod's end confirmed late)
  await w.db.batch(endSavingStmts(m.id, 1, T0 + 15_000 + 3_650_000));
  const cap = T0 + 15_000 + 3_660_000;
  assert.deepEqual((await accrueAll(w.db, T0 + 3_780_000)).failed, []);
  const seconds = async () => (await w.db.all<{ s: number }>(`SELECT SUM(seconds) AS s FROM ledger_entries WHERE machine_id = ?`, [m.id]))[0]!.s;
  assert.equal(await seconds(), 3_660, "while open, billed only through the whole minutes before the cap");
  await w.db.batch(closeAccrual(m.id, 1, T0 + 3_800_000));
  const end = (await w.db.all<{ e: number }>(`SELECT end_ms AS e FROM machine_accruals WHERE machine_id = ?`, [m.id]))[0]!.e;
  assert.equal(end, cap, "closed at the cap");
  await accrueAll(w.db, T0 + 3_800_000);
  assert.equal(await seconds(), (cap - T0) / 1000, "closed: billed to the cap, to the second");
  await accrueAll(w.db, T0 + 3_900_000);
  assert.equal(await seconds(), (cap - T0) / 1000, "nothing more");
});

test("a hold committed after accrual read the cap loses nothing: the cap's own minute waits for the close, then bills in full (Codex 1 on #248 at b17a134)", async () => {
  const m = await machine();
  await fund(m, 120 * PER_MIN);
  await saving(m, T0 + 15_000);
  await w.db.batch([saveProgressStmt(m.id, 1, 10 ** 9, T0 + 15_000 + 3_590_000)]);
  const seconds = async () => (await w.db.all<{ s: number }>(`SELECT SUM(seconds) AS s FROM ledger_entries WHERE machine_id = ?`, [m.id]))[0]!.s;
  // (accrual reads the cap; the hold commits before its batch writes)
  const real = w.db;
  let raced = false;
  const racing: Db = { ...real, batch: async (ss: Parameters<Db["batch"]>[0]) => {
    if (!raced && ss.some((x) => x.sql.includes("INSERT INTO ledger_entries"))) {
      raced = true;
      await real.batch([stmt(`INSERT INTO save_holds (machine_id, incarnation, since_ms, until_ms) VALUES (?, 1, ?, ?)`, m.id, T0 + 3_700_000, T0 + 7_200_000)]);
    }
    return real.batch(ss);
  } } as Db;
  assert.deepEqual((await accrueAll(racing, T0 + 3_780_000)).failed, []);
  assert.ok(raced);
  assert.equal(await seconds(), 3_660);
  assert.deepEqual((await accrueAll(w.db, T0 + 3_780_000)).failed, []);
  assert.equal(await seconds(), 3_780, "as main: every second to now");
});

test("a hold already written: a second hold writer (another failed report) leaves a retry asked during the hold open (SEC's T1 on #248)", async () => {
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const stop = await saving(m);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1, "held");
  await queueSave(w.db, m.id, 1, BASE, null);
  const retry = (await w.db.all<{ id: string }>(`SELECT id FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id]))[0]!.id;
  // (the final save's failure reported in the hold's own millisecond: its batch runs the hold statements again)
  w.clock.t = BASE;
  assert.equal((await status(m.token, stop, { state: "failed", error: "network" })).status, 200);
  assert.deepEqual([(await row(retry)).outcome, (await launch(m.id)).state], [null, "saving"], "the retry stays open; the pod is kept");
});

test("a 3 GiB first save at 14 MB/s completes: heartbeats every 30 s move it, the deadline job never ends or holds it, and its done ends the machine normally (SEC's row)", async () => {
  const m = await machine({ first: true });
  const id = await saving(m);
  const total = 3 * 2 ** 30;
  let done = 0;
  for (let t = 30_000; done < total; t += 30_000) {
    done = Math.min(total, done + 14_000_000 * 30);
    w.clock.t = T0 + t;
    assert.equal((await beat(m.token, done)).status, 200);
    assert.equal(await runSaveDeadlines(w.db, T0 + t), 0, `at ${t / 1000} s`);
  }
  assert.ok(w.clock.t - T0 < 300_000, "about 230 s");
  const r = await status(m.token, id, { snapshotId: newId("snapshot") });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(await launch(m.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" });
  assert.deepEqual(await w.db.all(`SELECT 1 FROM save_holds WHERE machine_id = ?`, [m.id]), []);
});

test("a final save past its deadline is held, not ended: the pod kept for a day, an alert, its retry allowed; at the day's end it's ended; a machine with an earlier save is held the same (Dec 3: never deleted with its final save failed)", async () => {
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const id = await saving(m);
  const alerts: string[] = [];
  assert.equal(await runSaveDeadlines(w.db, BASE, (l) => alerts.push(l)), 1);
  assert.deepEqual(await w.db.all<Record<string, unknown>>(`SELECT since_ms, until_ms FROM save_holds WHERE machine_id = ?`, [m.id]).then((r) => r.map((x) => ({ ...x }))), [{ since_ms: BASE, until_ms: BASE + SAVE_HOLD_MS }]);
  assert.equal((await w.db.all<{ s: string }>(`SELECT state AS s FROM machines WHERE id = ?`, [m.id]))[0]!.s, "saving", "still saving: the pod kept");
  assert.equal((await row(id)).outcome, null, "its stop-after-save still open");
  assert.ok(alerts.length === 1 && alerts[0]!.includes(m.id) && alerts[0]!.includes("final save"), JSON.stringify(alerts));
  // (held: not ended again, nor alerted again, before its day's end; a retry may be queued)
  assert.equal(await runSaveDeadlines(w.db, BASE + SAVE_HOLD_MS - 1, (l) => alerts.push(l)), 0);
  assert.equal(alerts.length, 1);
  await queueSave(w.db, m.id, 1, BASE + 1000, null);
  assert.equal((await w.db.all(`SELECT 1 FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id])).length, 1, "the retry queued");
  // (its day ends: ended, with the "changes since its last save are lost" alert)
  assert.equal(await runSaveDeadlines(w.db, BASE + SAVE_HOLD_MS, (l) => alerts.push(l)), 1);
  const ended = alerts.slice(1);
  assert.ok(ended.length === 1 && ended[0]!.includes(m.id) && ended[0]!.includes("changes since its last save are lost"), JSON.stringify(alerts));
  assert.deepEqual([(await row(id)).outcome, (await row(id)).error], ["failed", "deadline"]);
  assert.deepEqual(await launch(m.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" });
  // (a machine with a completed save on record: held the same, its newer changes kept for a retry)
  const later = await machine();
  await saving(later);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1);
  assert.deepEqual(await heldSince(later.id), [BASE]);
  assert.equal((await w.db.all<{ s: string }>(`SELECT state AS s FROM machines WHERE id = ?`, [later.id]))[0]!.s, "saving");
});

test("a held save that completes its retry ends normally; a hold is written once and never changed", async () => {
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const id = await saving(m);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1);
  const r = await status(m.token, id, { snapshotId: newId("snapshot") });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(await launch(m.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" });
  await assert.rejects(w.db.batch([stmt(`UPDATE save_holds SET until_ms = until_ms + 1 WHERE machine_id = ?`, m.id)]), /never changed/);
  await assert.rejects(w.db.batch([stmt(`DELETE FROM save_holds WHERE machine_id = ?`, m.id)]), /never removed/);
  await assert.rejects(w.db.batch([stmt(`INSERT INTO save_holds (machine_id, incarnation, since_ms, until_ms) VALUES (?, 2, ?, ?)`, m.id, T0, T0 + SAVE_HOLD_MS + 1)]), /CHECK/, "at most a day");
});

const memberOf = async (id: string) => (await w.db.all<{ m: string }>(`SELECT member_id AS m FROM machines WHERE id = ?`, [id]))[0]!.m;

test("the hold's money bound (SEC's H1): $X left holds X/rate plus the hour, staff alerted at once with the cost an hour; a spent allocation gets the hour, then the home-may-be-lost alert", async () => {
  const m = await machine({ first: true });
  await fund(m, 120 * PER_MIN);
  await saving(m);
  const alerts: string[] = [];
  assert.equal(await runSaveDeadlines(w.db, BASE, (l) => alerts.push(l)), 1);
  assert.deepEqual(await holdOf(m.id), [BASE + 120 * MIN + SAVE_HOLD_OVERDRAFT_MS], "two hours' money, plus the hour");
  assert.ok(alerts.length === 1 && alerts[0]!.includes("only until") && alerts[0]!.includes("$1.31 an hour") /* (1,300,020 micro-dollars, rounded up to the cent) */ && alerts[0]!.includes(await memberOf(m.id)), JSON.stringify(alerts));
  // a member who blocks their own upload past a spent allocation: the hour, no more
  assert.equal(SAVE_HOLD_OVERDRAFT_MS, 3_600_000, "the same hour as the extension's");
  // (overdrawn by five minutes: still the hour, never less)
  const spent = await machine({ first: true });
  await fund(spent, -5 * PER_MIN);
  await saving(spent);
  const more: string[] = [];
  assert.equal(await runSaveDeadlines(w.db, BASE, (l) => more.push(l)), 1);
  assert.deepEqual(await holdOf(spent.id), [BASE + SAVE_HOLD_OVERDRAFT_MS]);
  assert.equal(await runSaveDeadlines(w.db, BASE + SAVE_HOLD_OVERDRAFT_MS - 1, (l) => more.push(l)), 0);
  assert.equal(await runSaveDeadlines(w.db, BASE + SAVE_HOLD_OVERDRAFT_MS, (l) => more.push(l)), 1);
  assert.deepEqual(await launch(spent.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" });
  assert.ok(more.length === 2 && more[1]!.includes("changes since its last save are lost") && more[1]!.includes(await memberOf(spent.id)), JSON.stringify(more));
});

test("the hold's money bound: holds at once (an outage) each respect their own allocation; one whose balance can't be reckoned gets only the hour", async () => {
  const a = await machine({ first: true });
  const b = await machine({ first: true });
  const c = await machine({ first: true });
  await fund(a, 180 * PER_MIN);
  await fund(b, 30 * PER_MIN);
  await fund(c, 100_000_000);
  for (const x of [a, b, c]) await saving(x);
  // (their minutes to BASE billed: what's spent counts as what's pending did)
  await accrueAll(w.db, BASE);
  assert.equal(await runSaveDeadlines(w.db, BASE), 3);
  assert.deepEqual([await holdOf(a.id), await holdOf(b.id), await holdOf(c.id)], [[BASE + 180 * MIN + SAVE_HOLD_OVERDRAFT_MS], [BASE + 30 * MIN + SAVE_HOLD_OVERDRAFT_MS], [BASE + SAVE_HOLD_MS]]);
  // (the balance unreadable: fail closed to the overdraft)
  const d = await machine({ first: true });
  await fund(d, 100_000_000);
  await saving(d);
  const broken: Db = { ...w.db, all: (sql: string, p?: unknown[]) => (sql.includes("FROM ledger_entries") ? Promise.reject(new Error("down")) : w.db.all(sql, p as never)) } as Db;
  const alerts: string[] = [];
  assert.equal(await runSaveDeadlines(broken, BASE, (l) => alerts.push(l)), 1);
  assert.deepEqual(await holdOf(d.id), [BASE + SAVE_HOLD_OVERDRAFT_MS]);
  assert.ok(alerts[0]!.includes("couldn't be reckoned"), JSON.stringify(alerts));
});

test("the hold's money bound on a shared allocation (SEC's R1, R2): another machine's ended, unbilled interval is owed first; two running machines are covered at their summed rate", async () => {
  const accrue = (x: { id: string }) => openAccrual(x.id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 });
  // R1: a machine that ran 5 minutes on the same allocation, stopped, not yet billed
  const m = await machine({ first: true });
  const stopped = await machine({ sharing: m });
  await fund(m, 125 * PER_MIN);
  await w.db.batch([...accrue(stopped), ...closeAccrual(stopped.id, 1, T0 + 5 * MIN)]);
  await saving(m);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1);
  assert.deepEqual(await holdOf(m.id), [BASE + 120 * MIN + SAVE_HOLD_OVERDRAFT_MS], "its 5 minutes owed first");
  // R2: two running on one allocation, one held: the money lasts half as long
  const a = await machine({ first: true });
  const b = await machine({ sharing: a });
  await fund(a, 10 * PER_MIN + 240 * PER_MIN);
  await w.db.batch(accrue(b));
  await saving(a);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1);
  assert.deepEqual(await holdOf(a.id), [BASE + 120 * MIN + SAVE_HOLD_OVERDRAFT_MS], "at both machines' rate");
  // (N1: a held machine not accruing can't be reckoned: the hour alone, never the day)
  const n = await machine({ first: true });
  await w.db.batch([stmt(`UPDATE allocations SET amount = 100000000 WHERE id = (SELECT allocation_id FROM machines WHERE id = ?)`, n.id)]);
  await saving(n);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1);
  assert.deepEqual(await holdOf(n.id), [BASE + SAVE_HOLD_OVERDRAFT_MS]);
});

test("the hold's money bound with a peer whose final save is done but its end not yet confirmed (stopping, before its cap): reckoned running, as on main, never its remaining minutes to the cap reserved up front (Codex on #248 at 7542ab7)", async () => {
  const a = await machine({ first: true });
  const b = await machine({ sharing: a });
  await fund(a, 10 * PER_MIN + 240 * PER_MIN);
  await w.db.batch(openAccrual(b.id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }));
  // (b stopped at T0 and its final save done a minute later: stopping, its interval open, capped at T0 + 1 h + 60 s)
  await saving(b, T0);
  await w.db.batch(endSavingStmts(b.id, 1, T0 + MIN));
  assert.equal((await launch(b.id)).state, "stopping");
  await saving(a);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1);
  assert.deepEqual(await holdOf(a.id), [BASE + 120 * MIN + SAVE_HOLD_OVERDRAFT_MS], "as with both running (main's reckoning)");
});

test("the deadline job's writes re-read that the machine is still due: progress committed after its read keeps the save (no end, no hold) (TESTS' race on #222)", async () => {
  for (const first of [false, true]) {
    const m = await machine({ first });
    await fund(m, 100_000_000);
    // (a save asked for before the stop, still open: only a hold written closes it)
    const early = await command(m.id, "save", T0 - 10_000);
    const id = await saving(m);
    let raced = false;
    // (the job's due read, then a heartbeat's progress commits before its writes)
    const racing: Db = {
      ...w.db,
      all: async (sql: string, p?: unknown[]) => {
        const r = await w.db.all(sql, p as never);
        if (!raced && sql.includes("ORDER BY")) {
          raced = true;
          await w.db.batch([saveProgressStmt(m.id, 1, 2_000_000, BASE - 1)]);
        }
        return r;
      },
    } as Db;
    assert.equal(await runSaveDeadlines(racing, BASE), 0, `first: ${first}`);
    assert.ok(raced);
    assert.deepEqual([(await row(id)).outcome, (await launch(m.id)).state, await holdOf(m.id), (await row(early)).outcome], [null, "saving", [], null], `first: ${first}`);
    // (and once it stops moving, the job ends or holds it as before)
    assert.equal(await runSaveDeadlines(w.db, BASE - 1 + 60_000), 1);
  }
});

test("a held first save whose retried save completes is the final save: its stop-after-save closes done with that snapshot, and the pod is stopped (Codex 5 on #222)", async () => {
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const stop = await saving(m);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1, "held");
  await queueSave(w.db, m.id, 1, BASE + 1000, null);
  const retry = (await w.db.all<{ id: string }>(`SELECT id FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id]))[0]!.id;
  const snap = newId("snapshot");
  const r = await status(m.token, retry, { snapshotId: snap });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([(await row(stop)).outcome, (await row(stop)).snapshot_id], ["done", snap]);
  assert.deepEqual(await launch(m.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" });
  // (a save completing on a running machine, with no hold, stops nothing)
  const other = await machine();
  const save = await command(other.id, "save");
  assert.equal((await status(other.token, save, { snapshotId: newId("snapshot") })).status, 200);
  assert.deepEqual(await launch(other.id), { outcome: "enrolled", terminate_reason: null, state: "running" });
});

test("a FIRST save whose agent reports it failed is held, not ended (as at its deadline); a later save's failure ends it (Codex 6 on #222)", async () => {
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const stop = await saving(m);
  w.clock.t = BASE;
  const r = await status(m.token, stop, { state: "failed", error: "network" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([(await row(stop)).outcome, (await row(stop)).error], ["failed", "network"]);
  assert.deepEqual(await holdOf(m.id), [BASE + SAVE_HOLD_MS]);
  assert.deepEqual(await launch(m.id), { outcome: "enrolled", terminate_reason: null, state: "saving" }, "the pod kept for a retry");
  assert.ok(w.alerts.some((l) => l.includes(m.id) && l.includes("failed (network)")), JSON.stringify(w.alerts));
  await queueSave(w.db, m.id, 1, BASE + 1000, null);
  // (the deadline job leaves it to its hold, then ends it at the hold's end)
  assert.equal(await runSaveDeadlines(w.db, BASE + 60_000), 0);
  await runSaveDeadlines(w.db, BASE + SAVE_HOLD_MS);
  assert.equal((await launch(m.id)).state, "stopping");
  // (a machine with an earlier save: its failure is held the same, Dec 3)
  const later = await machine();
  const s2 = await saving(later);
  assert.equal((await status(later.token, s2, { state: "failed", error: "network" })).status, 200);
  assert.deepEqual([(await holdOf(later.id)).length, (await launch(later.id)).state], [1, "saving"]);
});

test("the hold's cover is reckoned twice and the larger kept; one failed reckoning is tolerated (the double-count race, TESTS' row on #248)", async () => {
  for (const scenario of ["short-first", "short-second", "fail-first", "fail-second"]) {
    const m = await machine({ first: true });
    await fund(m, 120 * PER_MIN);
    await saving(m);
    let reads = 0;
    const db: Db = { ...w.db, all: async (sql: string, p?: unknown[]) => {
      if (sql.includes("SELECT SUM(total) AS spent FROM ledger_entries")) {
        reads++;
        if ((scenario === "fail-first" && reads === 1) || (scenario === "fail-second" && reads === 2)) throw new Error("one reckoning unavailable");
        const rows = await w.db.all<{ spent: number | null }>(sql, p as never);
        if ((scenario === "short-first" && reads === 1) || (scenario === "short-second" && reads === 2)) return [{ spent: (rows[0]?.spent ?? 0) + 10 * PER_MIN }];
        return rows;
      }
      return w.db.all(sql, p as never);
    } } as Db;
    assert.equal(await runSaveDeadlines(db, BASE), 1, scenario);
    assert.equal(reads, 2, scenario + " performs two reckonings");
    assert.deepEqual(await holdOf(m.id), [BASE + 120 * MIN + SAVE_HOLD_OVERDRAFT_MS], scenario);
  }
});

test("heartbeat: the restore states (G13r) and the engine's snapshot ids, exactly; a done count with its total unknown; everything else a 400 (a user-owned pod's report is untrusted)", async () => {
  const m = await machine({ first: true });
  const hb = (save: Record<string, unknown>) =>
    post(m.token, "/v1/agent/heartbeat", {
      incarnation: 1, uptimeS: 10, idleSince: null,
      activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
      save: { state: "idle", lastSavedAt: null, progress: null, error: null, snapshotId: null, dirtyBytes: 0, ...save },
    });
  const stored = async () => ({ ...(await w.db.all<Record<string, unknown>>(`SELECT save_state, save_bytes_done, save_bytes_total, save_snapshot_id FROM machine_heartbeats WHERE machine_id = ? AND incarnation = 1`, [m.id]))[0] });
  const HEX = "0123456789abcdef".repeat(4);
  const ok: Array<[Record<string, unknown>, Record<string, unknown>]> = [
    [{ state: "awaiting_key" }, { save_state: "awaiting_key", save_bytes_done: null, save_bytes_total: null, save_snapshot_id: null }],
    [{ state: "restoring", progress: { bytesDone: 5, bytesTotal: null } }, { save_state: "restoring", save_bytes_done: 5, save_bytes_total: null, save_snapshot_id: null }],
    [{ state: "restoring", progress: { bytesDone: 50, bytesTotal: 200 } }, { save_state: "restoring", save_bytes_done: 50, save_bytes_total: 200, save_snapshot_id: null }],
    [{ state: "idle", snapshotId: HEX }, { save_state: "idle", save_bytes_done: null, save_bytes_total: null, save_snapshot_id: HEX }],
    [{ state: "failed", error: "restoring" }, { save_state: "failed", save_bytes_done: null, save_bytes_total: null, save_snapshot_id: null }],
  ];
  for (const [save, row] of ok) {
    w.clock.t += 1000;
    const r = await hb(save);
    assert.equal(r.status, 200, `${JSON.stringify(save)}: ${JSON.stringify(r.json)}`);
    assert.deepEqual(await stored(), row, JSON.stringify(save));
  }
  for (const save of [
    { state: "awaiting_key", progress: { bytesDone: 0, bytesTotal: null } },
    { state: "awaiting_key", error: "x" },
    { state: "restoring", snapshotId: HEX },
    { state: "restoring", error: "x" },
    { state: "restoring", progress: { bytesDone: 201, bytesTotal: 200 } },
    { state: "restoring", progress: { bytesDone: -1, bytesTotal: null } },
    { state: "restoring", progress: { bytesTotal: null } },
    { state: "RESTORING" },
    { state: "idle", snapshotId: HEX.slice(1) },
    { state: "idle", snapshotId: HEX + "0" },
    { state: "idle", snapshotId: HEX.toUpperCase() },
    { state: "idle", snapshotId: "g".repeat(64) },
  ]) {
    w.clock.t += 1000;
    assert.equal((await hb(save)).status, 400, JSON.stringify(save));
  }
});

test("a restore's bytes are never a final save's progress: reported while saving before a stop, they don't extend its deadline; a save's own do (Codex 1 on #252)", async () => {
  for (const state of ["restoring", "saving"] as const) {
    const m = await machine();
    await fund(m, 100_000_000);
    await saving(m);
    w.clock.t = BASE - 30_000;
    const r = await post(m.token, "/v1/agent/heartbeat", {
      incarnation: 1, uptimeS: 10, idleSince: null,
      activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
      save: { state, lastSavedAt: null, progress: { bytesDone: 5_000_000, bytesTotal: null }, error: null, snapshotId: null, dirtyBytes: 0 },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    // (a restore's report ends the stop at once, with no final save (there is none to make); a save's moving bytes
    // keep it past its base deadline)
    assert.equal(await runSaveDeadlines(w.db, BASE), 0, state);
    assert.equal((await launch(m.id)).state, state === "restoring" ? "stopping" : "saving", state);
    assert.deepEqual(await progress(m.id), state === "restoring" ? [] : [[1, 5_000_000, BASE - 30_000]], `${state}: only a save's bytes are progress`);
  }
});

test("a save queued before the first report isn't delivered while the home is restoring or awaiting its key; once restored, it is (Codex 3 on #252)", async () => {
  const m = await machine();
  await queueSave(w.db, m.id, 1, T0, null);
  const hb = (state: string) => post(m.token, "/v1/agent/heartbeat", {
    incarnation: 1, uptimeS: 10, idleSince: null,
    activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
    save: { state, lastSavedAt: null, progress: null, error: state === "failed" ? "restoring" : null, snapshotId: null, dirtyBytes: 0 },
  });
  for (const state of ["awaiting_key", "restoring", "failed"]) {
    w.clock.t += 1000;
    const r = await hb(state);
    assert.deepEqual((r.json as { commands: unknown[] }).commands, [], state);
  }
  w.clock.t += 1000;
  assert.deepEqual(((await hb("idle")).json as { commands: Array<{ op: string }> }).commands.map((c) => c.op), ["save"]);
});

test("0046 over a populated 0045: kept command rows and heartbeat rows keep their rowids (0033), with their values (Codex 6 on #252)", async () => {
  const org = newId("org"), P = newId("project"), M = newId("member"), mch = newId("machine");
  const [c41, c90] = [newId("command"), newId("command")];
  const u = await world({
    upgrade: {
      at: "0046",
      seed(raw) {
        raw.prepare(`INSERT INTO orgs (id, name, margin_bps, created_ms, billing_mode) VALUES (?, 'old', 0, 0, 'resold')`).run(org);
        raw.prepare(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'old', 0, 1, 0, 0)`).run(P, org);
        raw.prepare(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES ('alc_x', ?, 'member', ?, 0, 0)`).run(P, M);
        raw.prepare(
          `INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
           VALUES (?, ?, 'alc_x', ?, 'runpod', 'L4', 1, 'X', 'stopped', 1, 0)`,
        ).run(mch, P, M);
        raw.prepare(`INSERT INTO machine_commands (rowid, id, machine_id, incarnation, op, created_ms) VALUES (41, ?, ?, 1, 'save', 5)`).run(c41, mch);
        raw.prepare(`INSERT INTO machine_commands (rowid, id, machine_id, incarnation, op, created_ms) VALUES (90, ?, ?, 1, 'stop-after-save', 6)`).run(c90, mch);
        raw.prepare(`INSERT INTO machine_heartbeats (rowid, machine_id, incarnation, last_ms, uptime_s, save_state, dirty_bytes) VALUES (7, ?, 1, 9, 0, 'idle', 0)`).run(mch);
      },
    },
  });
  const cmds = await u.db.all<{ r: number; id: string; op: string; created_ms: number }>(`SELECT rowid AS r, id, op, created_ms FROM machine_commands WHERE machine_id = ? ORDER BY rowid`, [mch]);
  assert.deepEqual(cmds.map((x) => ({ ...x })), [{ r: 41, id: c41, op: "save", created_ms: 5 }, { r: 90, id: c90, op: "stop-after-save", created_ms: 6 }]);
  const hb = await u.db.all<{ r: number; last_ms: number }>(`SELECT rowid AS r, last_ms FROM machine_heartbeats WHERE machine_id = ?`, [mch]);
  assert.deepEqual(hb.map((x) => ({ ...x })), [{ r: 7, last_ms: 9 }]);
});

test("save-status: a save's snapshot may be the engine's id (64 lowercase hex), recorded on its command; a progress with its total unknown is accepted", async () => {
  const m = await machine();
  const id = await command(m.id, "save");
  const HEX = "fedcba9876543210".repeat(4);
  assert.equal((await status(m.token, id, { state: "saving", progress: { bytesDone: 7, bytesTotal: null } })).status, 200);
  assert.equal((await status(m.token, id, { snapshotId: HEX.toUpperCase() })).status, 400, "not lowercase hex");
  assert.equal((await status(m.token, id, { snapshotId: HEX })).status, 200);
  assert.deepEqual([(await row(id)).outcome, (await row(id)).snapshot_id], ["done", HEX]);
  // (the CHECK (0046), the same two shapes and nothing else)
  const set = (v: string) => w.db.batch([stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, done_ms, outcome, snapshot_id) VALUES (?, ?, 1, 'save', ?, ?, 'done', ?)`, newId("command"), m.id, T0 - 10, T0 - 5, v)]);
  for (const bad of [HEX.toUpperCase(), HEX.slice(1), HEX + "0", "g" + HEX.slice(1), "é" + HEX.slice(2), "snp_" + "x".repeat(19), "snp_" + "x".repeat(21)]) {
    await assert.rejects(set(bad), /CHECK/, bad);
  }
  await set(newId("snapshot"));
});

test("heartbeat: a measured save rate is optional; one out of range, or not a number, is ignored (never a 400)", async () => {
  const m = await machine();
  for (const x of [0, -1, Number.NaN, "fast", 10_000_000_001, 1, 5_000_000, 10_000_000_000]) {
    const r = await beat(m.token, 0, { measured: x, state: "idle" });
    assert.equal(r.status, 200, `${String(x)}: ${JSON.stringify(r.json)}`);
  }
});

test("a cut save never records a snapshot: the previous one stays the machine's last; a late done naming a new one is refused (SEC's N1 on #180)", async () => {
  const m = await machine();
  const prev = newId("snapshot");
  // (an earlier save of this machine committed prev)
  await w.db.batch([stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, done_ms, outcome, snapshot_id) VALUES (?, ?, 1, 'save', ?, ?, 'done', ?)`, newId("command"), m.id, T0 - 10, T0 - 5, prev)]);
  const id = await saving(m);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1, "held at its deadline");
  // (an unfunded machine's hold: the overdraft hour; at its end, cut)
  assert.equal(await runSaveDeadlines(w.db, BASE + SAVE_HOLD_OVERDRAFT_MS), 1, "cut at its hold's end");
  const late = newId("snapshot");
  assert.equal((await status(m.token, id, { snapshotId: late })).status, 401);
  const snaps = (await w.db.all<{ s: string | null }>(`SELECT snapshot_id AS s FROM machine_commands WHERE machine_id = ? AND outcome = 'done' ORDER BY done_ms`, [m.id])).map((r) => r.s);
  assert.deepEqual(snaps, [prev], "only the previous snapshot is on record");
});

test("progress: a first report under a megabyte doesn't count as movement (it starts at the stop)", async () => {
  const m = await machine();
  await saving(m);
  w.clock.t = T0 + 10_000;
  await beat(m.token, 999_999);
  assert.deepEqual(await progress(m.id), [[1, 999_999, T0]]);
});

test("heartbeat: the measured save rate (SEC's rows): unusable values are ignored (the floor); one above the floor never shortens the reserve; a lower one lengthens it, capped at the hour; another incarnation's report is refused", async () => {
  const m = await machine();
  const est = async () => (await w.db.all<{ s: number }>(`SELECT save_estimate_seconds AS s FROM machines WHERE id = ?`, [m.id]))[0]!.s;
  const dirty = 3 * 10 ** 9;
  const at = (measured: unknown, dirtyBytes = dirty, incarnation = 1) =>
    post(m.token, "/v1/agent/heartbeat", {
      incarnation, uptimeS: 10, idleSince: null,
      activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
      save: { state: "idle", lastSavedAt: null, progress: null, error: null, snapshotId: null, dirtyBytes, ...(measured === undefined ? {} : { measuredBytesPerSecond: measured }) },
    });
  let t = T0;
  const beatAt = async (measured: unknown, dirtyBytes = dirty) => {
    w.clock.t = t += 1000;
    assert.equal((await at(measured, dirtyBytes)).status, 200, String(measured));
    return est();
  };
  const floor = finalSaveReserveSeconds(dirty);
  for (const bad of [0, 0.5, -1, Number.NaN, "fast", 10_000_000_001, undefined]) assert.equal(await beatAt(bad), floor, `ignored: ${String(bad)}`);
  assert.equal(await beatAt(50_000_000), floor, "above the floor: never shorter");
  assert.equal(await beatAt(5_000_000), finalSaveReserveSeconds(dirty, 5_000_000));
  assert.ok(finalSaveReserveSeconds(dirty, 5_000_000) > floor);
  assert.equal(await beatAt(1, 10 ** 12), 3600, "capped at the hour");
  w.clock.t = t += 1000;
  assert.equal((await at(1, dirty, 2)).status, 400, "another incarnation's report is refused");
  assert.equal(await est(), 3600, "unchanged by it");
});

test("billing (SEC's condition 2): a save extended past its base deadline is billed, at its launch's pinned rate, to its own allocation", async () => {
  const m = await machine();
  const alloc = (await w.db.all<{ a: string }>(`SELECT allocation_id AS a FROM machines WHERE id = ?`, [m.id]))[0]!.a;
  await w.db.batch([stmt(`UPDATE machines SET save_estimate_seconds = 0 WHERE id = ?`, m.id), ...openAccrual(m.id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 })]);
  await saving(m);
  w.clock.t = T0 + 590_000;
  await beat(m.token, 5_000_000);
  assert.equal(await runSaveDeadlines(w.db, BASE), 0, "extended past the base");
  await accrueAll(w.db, T0 + 650_000);
  const charged = await w.db.all<{ allocation_id: string; seconds: number; provider_cost_per_hour: number; margin_bps: number }>(
    `SELECT allocation_id, SUM(seconds) AS seconds, provider_cost_per_hour, margin_bps FROM ledger_entries WHERE machine_id = ? AND kind = 'compute' GROUP BY allocation_id, provider_cost_per_hour, margin_bps`, [m.id]);
  assert.deepEqual(charged.map((c) => [c.allocation_id, c.provider_cost_per_hour, c.margin_bps]), [[alloc, 1_000_000, 3000]]);
  assert.ok(charged[0]!.seconds >= 600, `the extension's minutes billed: ${charged[0]!.seconds}`);
});

test("the budget hard stop leaves a held final save to its hold (a spent allocation's hour), and ends it after, with the changes-lost alert; one saving and not held is left to its deadline (Codex 1 on #222 at 653ad5b; Dec 3)", async () => {
  const m = await machine({ first: true });
  await fund(m, 0);
  const stop = await saving(m);
  const alerts: string[] = [];
  const job = (now: number) => runContainerHardStop({ db: w.db, now, vm: null, elapsedMs: () => 0, alert: (l) => alerts.push(l) });
  // (a second machine, with an earlier save: held the same, Dec 3)
  const plain = await machine();
  await fund(plain, 0);
  // (stopped by its time limit: the reason its launch keeps when the hard stop ends its hold, Codex 5 on #276)
  await w.db.batch([
    stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, plain.id),
    stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms, reason) VALUES (?, 1, 0, 0, ?, 'max-session')`, plain.id, T0),
  ]);
  await command(plain.id, "stop-after-save");
  assert.equal(await runSaveDeadlines(w.db, BASE, (l) => alerts.push(l)), 2, "both held");
  assert.deepEqual(await holdOf(m.id), [BASE + SAVE_HOLD_OVERDRAFT_MS]);
  // the same tick, then each minute of the hold: the hard stop leaves it
  for (const t of [BASE, BASE + 30 * MIN, BASE + SAVE_HOLD_OVERDRAFT_MS - 1]) {
    await job(t);
    assert.deepEqual(await launch(m.id), { outcome: "enrolled", terminate_reason: null, state: "saving" }, `at ${(t - BASE) / 1000} s`);
  }
  assert.equal(alerts.length, 2, JSON.stringify(alerts));
  // its hold over (the deadline job not yet run): the hard stop ends it (and the other, held as long), with the alerts
  assert.equal(await job(BASE + SAVE_HOLD_OVERDRAFT_MS), 2);
  // (it keeps its stop's reason, a person's here, as its saving's end would: Codex 5 on #276)
  assert.deepEqual(await launch(m.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" });
  assert.deepEqual(await launch(plain.id), { outcome: "terminate", terminate_reason: "max-session", state: "stopping" });
  assert.equal(alerts.length, 4 as number, JSON.stringify(alerts));
  assert.ok(alerts.slice(2).some((a) => a.includes(m.id) && a.includes("changes since its last save are lost")), JSON.stringify(alerts));
  assert.equal((await row(stop)).outcome, null, "its stop-after-save left as it was");
  // (a hold written between the hard stop's read and its mark: the mark changes nothing, and that's no failure)
  const raced = await machine({ first: true });
  await fund(raced, 0);
  await saving(raced);
  let wrote = false;
  const racing: Db = {
    ...w.db,
    all: async (sql: string, p?: unknown[]) => {
      const r = await w.db.all(sql, p as never);
      // (after the hard stop's read of the live launch, before its mark)
      if (!wrote && sql.includes("AS held_until") && sql.includes("FROM launches l") && p?.includes(raced.id)) {
        wrote = true;
        await w.db.batch([stmt(`INSERT INTO save_holds (machine_id, incarnation, since_ms, until_ms) VALUES (?, 1, ?, ?)`, raced.id, BASE, BASE + 2 * SAVE_HOLD_OVERDRAFT_MS)]);
      }
      return r;
    },
  } as Db;
  const marks: string[] = [];
  const counting: Db = { ...racing, batch: (ss: Parameters<Db["batch"]>[0]) => (marks.push(ss[0]!.sql), w.db.batch(ss)) } as Db;
  assert.equal(await runContainerHardStop({ db: counting, now: BASE + SAVE_HOLD_OVERDRAFT_MS + MIN, vm: null, elapsedMs: () => 0 }), 0);
  assert.ok(wrote);
  // (saving and not held when read: its final save's to end (the deadline job holds or ends it), so no mark is tried)
  assert.ok(!marks.some((x) => x.includes("'hard-stop'")), "no mark tried");
  assert.deepEqual(await launch(raced.id), { outcome: "enrolled", terminate_reason: null, state: "saving" });
});

test("progress: a megabyte exactly a minute after the baseline counts (2 MB at 530 s, 3 MB at 590 s: ended at 650 s, not 600 s) (Codex 5 on #222 at 653ad5b)", async () => {
  const m = await machine();
  const id = await saving(m);
  w.clock.t = T0 + 530_000;
  await beat(m.token, 2_000_000);
  w.clock.t = T0 + 590_000;
  await beat(m.token, 3_000_000);
  assert.deepEqual(await progress(m.id), [[1, 3_000_000, T0 + 590_000]], "moved at 590 s");
  assert.equal(await runSaveDeadlines(w.db, BASE), 0, "still moving at 600 s");
  assert.equal(await runSaveDeadlines(w.db, T0 + 650_000 - 1), 0);
  assert.equal(await runSaveDeadlines(w.db, T0 + 650_000), 1);
  assert.deepEqual([(await row(id)).outcome, await heldSince(m.id)], [null, [T0 + 650_000]]);
  // (a minute and a millisecond: a new baseline, not movement)
  w.clock.t = T0;
  const late = await machine();
  await saving(late);
  w.clock.t = T0 + 530_000;
  await beat(late.token, 2_000_000);
  w.clock.t = T0 + 590_001;
  await beat(late.token, 3_000_000);
  assert.deepEqual(await progress(late.id), [[1, 3_000_000, T0 + 530_000]]);
});

test("a final save is never first delivered at or past its stop's hour (nothing starts past the hour); before it, even past its reserve, it is, and completes as on main; one already delivered still is; under a live hold it is (Codex 1 on #248 at 3de7f6f; Codex on #248 at ba57201)", async () => {
  const ops = async (token: string) => { const r = await heartbeat(token); assert.equal(r.status, 200, JSON.stringify(r.json)); return (r.json as { commands: Array<{ op: string }> }).commands.map((c) => c.op); };
  // (Codex's case: a stop 15 s after a tick, its 10-minute reserve over at 615 s; the agent's first poll at 620 s
  // gets the final save, which completes at 625 s, before the deadline job's tick at 660 s)
  const polled = await machine();
  const s0 = await saving(polled, T0 + 15_000);
  w.clock.t = T0 + 620_000;
  assert.deepEqual(await ops(polled.token), ["stop-after-save"], "past its reserve, before its hour: delivered");
  w.clock.t = T0 + 625_000;
  const snap = newId("snapshot");
  assert.equal((await status(polled.token, s0, { snapshotId: snap })).status, 200);
  assert.deepEqual([(await row(s0)).outcome, (await row(s0)).snapshot_id, (await launch(polled.id)).state], ["done", snap, "stopping"]);
  // (never delivered, its hour come: held back, and never marked delivered; its token minted late enough to be live then)
  w.clock.t = T0 + 600_000;
  const late = await machine();
  const stop = await saving(late);
  w.clock.t = T0 + STORAGE_FINAL_TTL_MAX_MS;
  assert.deepEqual(await ops(late.token), []);
  assert.equal((await row(stop)).delivered_ms, null);
  w.clock.t = T0 + STORAGE_FINAL_TTL_MAX_MS - 1;
  assert.deepEqual(await ops(late.token), ["stop-after-save"], "a millisecond before its hour: delivered");
  // (delivered before the deadline: still answered after it, as it may be in flight)
  w.clock.t = T0;
  const early = await machine();
  const s2 = await saving(early);
  assert.deepEqual(await ops(early.token), ["stop-after-save"]);
  w.clock.t = BASE + 5000;
  assert.deepEqual(await ops(early.token), ["stop-after-save"]);
  assert.equal((await row(s2)).delivered_ms, T0);
  // (a first save held: its final save is delivered for the retry's sake)
  w.clock.t = T0;
  const held = await machine({ first: true });
  await fund(held, 100_000_000);
  await saving(held);
  await runSaveDeadlines(w.db, BASE);
  assert.equal((await holdOf(held.id)).length, 1, "held");
  w.clock.t = BASE + 5000;
  assert.deepEqual(await ops(held.token), ["stop-after-save"]);
});

test("a retry whose request read the clock a moment before the hold, inserted after it, is the final save when done (Codex 3 on #248 at 3de7f6f; the dropped created_ms guard)", async () => {
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const stop = await saving(m);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1, "held");
  // (stamped 1 ms before the hold's start, written after it: queued under the hold)
  await queueSave(w.db, m.id, 1, BASE - 1, null);
  const retry = (await w.db.all<{ id: string }>(`SELECT id FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id]))[0]!.id;
  const snap = newId("snapshot");
  w.clock.t = BASE + 1000;
  assert.equal((await status(m.token, retry, { snapshotId: snap })).status, 200);
  assert.deepEqual([(await row(stop)).outcome, (await row(stop)).snapshot_id, (await launch(m.id)).state], ["done", snap, "stopping"]);
});

test("the ORIGINAL final save reporting done during its hold ends the hold only with a valid snapshot, recorded on it as a retry's would be; a done with no or a malformed snapshot changes nothing (the ruling on Codex 5 on #248)", async () => {
  for (const snapshotId of [null, "invalid", "snp_" + "Z".repeat(20)]) {
    const m = await machine({ first: true });
    await fund(m, 100_000_000);
    const stop = await saving(m);
    assert.equal(await runSaveDeadlines(w.db, BASE), 1, "held");
    w.clock.t = BASE + 1000;
    assert.equal((await status(m.token, stop, { snapshotId })).status, 400, String(snapshotId));
    assert.deepEqual([(await row(stop)).outcome, (await launch(m.id)).state, (await holdOf(m.id)).length], [null, "saving", 1], String(snapshotId));
  }
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const stop = await saving(m);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1, "held");
  const snap = newId("snapshot");
  w.clock.t = BASE + 1000;
  assert.equal((await status(m.token, stop, { snapshotId: snap })).status, 200);
  assert.deepEqual([(await row(stop)).outcome, (await row(stop)).snapshot_id, (await launch(m.id)).state], ["done", snap, "stopping"]);
});

test("the hard stop: a machine billed through its stop's cap adds nothing to its allocation's threshold, so it never stops another machine there; on a spent allocation a capped one still is stopped (Codex 6 on #248 at 3de7f6f)", async () => {
  // (two machines on one allocation: one stopped, billed through its cap; one running)
  const pair = async () => {
    const capped = await machine();
    await fund(capped, 0);
    const running = await machine({ sharing: capped });
    await w.db.batch(openAccrual(running.id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }));
    await saving(capped);
    await w.db.batch([saveProgressStmt(capped.id, 1, 10 ** 9, T0 + 3_590_000)]);
    return { capped, running };
  };
  const a = await pair();
  const b = await pair();
  // (the reference: an allocation with only a running machine like a's, at the same rate since T0)
  const solo = await machine();
  await fund(solo, 0);
  // (billed through the cap's minute, its end not yet confirmed)
  assert.deepEqual((await accrueAll(w.db, T0 + 3_720_000)).failed, []);
  // (a's allocation raised to exactly what's billed plus the running machine's threshold: covered, and not if the capped
  // one were reckoned running too, at the same rate (its threshold would double))
  const allocOf = async (id: string) => (await w.db.all<{ a: string }>(`SELECT allocation_id AS a FROM machines WHERE id = ?`, [id]))[0]!.a;
  const aAlloc = await allocOf(a.running.id);
  const before = (await findHardStops(w.db, T0 + 3_720_000, HARD_STOP_PERIODS)).find((x) => x.allocationId === aAlloc)!;
  const reference = (await findHardStops(w.db, T0 + 3_720_000, HARD_STOP_PERIODS)).find((x) => x.allocationId === (null as unknown as string) || x.machineIds.includes(solo.id))!;
  assert.ok(before.threshold !== null && before.threshold > 0);
  assert.equal(before.threshold, reference.threshold, "the capped machine adds nothing: the threshold is the running machine's alone");
  await w.db.batch([stmt(`UPDATE allocations SET amount = (SELECT SUM(total) FROM ledger_entries WHERE allocation_id = allocations.id) + ? WHERE id = ?`, before.threshold!, aAlloc)]);
  await runContainerHardStop({ db: w.db, now: T0 + 3_720_000, vm: null, elapsedMs: () => 0 });
  assert.equal((await launch(a.running.id)).state, "running", "the capped machine's finished billing doesn't stop it");
  // (b's allocation spent: its running machine is stopped, its final save first (Dec 3), as its money's; the capped
  // one, already saving and not held, is left to its final save's deadline, its billing capped)
  assert.deepEqual(await launch(b.running.id), { outcome: "enrolled", terminate_reason: null, state: "saving" });
  assert.deepEqual((await w.db.all<{ r: string }>(`SELECT reason AS r FROM machine_stops WHERE machine_id = ?`, [b.running.id])).map((x) => x.r), ["hard-stop"]);
  assert.deepEqual(await launch(b.capped.id), { outcome: "enrolled", terminate_reason: null, state: "saving" });
});

test("the hard stop counts a capped interval only for what it can be charged in the window: a final save one minute in, beside a running peer, with 28 machine-minutes left, both keep going (Codex 1 on #248 at e137d5b)", async () => {
  const saver = await machine({ first: true });
  // (30 machine-minutes in all; the two accrue from T0, a minute each by T0 + 60 s: 28 left)
  await fund(saver, 20 * PER_MIN);
  const peer = await machine({ sharing: saver });
  await w.db.batch(openAccrual(peer.id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }));
  await saving(saver);
  await runContainerHardStop({ db: w.db, now: T0 + 60_000, vm: null, elapsedMs: () => 0 });
  assert.deepEqual([(await launch(saver.id)).state, (await launch(peer.id)).state], ["saving", "running"]);
});

test("the hard stop's final-save reserve is the running machines': a fully billed pod's long save estimate never widens a funded peer's window (Codex 3 on #248 at e137d5b)", async () => {
  const done = await machine();
  await fund(done, 0);
  const peer = await machine({ sharing: done });
  await w.db.batch(openAccrual(peer.id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }));
  await w.db.batch([stmt(`UPDATE machines SET save_estimate_seconds = 3600 WHERE id = ?`, done.id)]);
  await saving(done);
  // (its final save done at the hour plus 50 s: stopping, its end not yet confirmed; billed through its cap)
  await w.db.batch(endSavingStmts(done.id, 1, T0 + 3_650_000));
  assert.deepEqual((await accrueAll(w.db, T0 + 3_720_000)).failed, []);
  // (the peer covered for 13 more minutes)
  await w.db.batch([stmt(`UPDATE allocations SET amount = (SELECT SUM(total) FROM ledger_entries WHERE allocation_id = allocations.id) + ? WHERE id = (SELECT allocation_id FROM machines WHERE id = ?)`, 13 * PER_MIN, peer.id)]);
  await runContainerHardStop({ db: w.db, now: T0 + 3_720_000, vm: null, elapsedMs: () => 0 });
  assert.equal((await launch(peer.id)).state, "running");
});

test("under a hold a save is retried by itself every 10 minutes (Dec 3): not before the hold is 10 minutes old, never while a save is open, never within 10 minutes of the last one asked (by anyone)", async () => {
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  await saving(m);
  assert.equal(await runSaveDeadlines(w.db, BASE), 1, "held");
  const saves = async () => (await w.db.all<{ c: number; d: number | null }>(`SELECT created_ms AS c, done_ms AS d FROM machine_commands WHERE machine_id = ? AND op = 'save' ORDER BY created_ms`, [m.id])).map((x) => [x.c, x.d]);
  await runSaveDeadlines(w.db, BASE + HOLD_RETRY_EVERY_MS - 1);
  assert.deepEqual(await saves(), [], "not before the hold is ten minutes old");
  await runSaveDeadlines(w.db, BASE + HOLD_RETRY_EVERY_MS);
  assert.deepEqual(await saves(), [[BASE + HOLD_RETRY_EVERY_MS, null]], "retried by itself");
  await runSaveDeadlines(w.db, BASE + 3 * HOLD_RETRY_EVERY_MS);
  assert.equal((await saves()).length, 1, "never a second while one is open");
  // (it fails: the next retry ten minutes after it was asked, not sooner)
  const id = (await w.db.all<{ id: string }>(`SELECT id FROM machine_commands WHERE machine_id = ? AND op = 'save'`, [m.id]))[0]!.id;
  w.clock.t = BASE + 3 * HOLD_RETRY_EVERY_MS;
  assert.equal((await status(m.token, id, { state: "failed", error: "network" })).status, 200);
  // (a person's Save now meanwhile counts as the last one asked)
  await queueSave(w.db, m.id, 1, BASE + 3 * HOLD_RETRY_EVERY_MS + 1, "mine");
  const mine = (await w.db.all<{ id: string }>(`SELECT id FROM machine_commands WHERE machine_id = ? AND op = 'save' AND done_ms IS NULL`, [m.id]))[0]!.id;
  assert.equal((await status(m.token, mine, { state: "failed", error: "network" })).status, 200);
  await runSaveDeadlines(w.db, BASE + 4 * HOLD_RETRY_EVERY_MS);
  assert.equal((await saves()).length, 2, "within ten minutes of the person's: none");
  await runSaveDeadlines(w.db, BASE + 4 * HOLD_RETRY_EVERY_MS + 2);
  assert.equal((await saves()).length, 3, "ten minutes after it: retried");
});

test("the hard stop counts a capped pod's remaining charge: an allocation covering the running peer's window but not the peer plus the capped pod's remaining minutes stops the peer (SEC's N4 on #248)", async () => {
  const pair = async () => {
    const capped = await machine();
    await fund(capped, 0);
    const peer = await machine({ sharing: capped });
    await w.db.batch(openAccrual(peer.id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }));
    await saving(capped);
    return { capped, peer };
  };
  const p = await pair();
  // (the reference: an allocation with only a running machine like the peer)
  const solo = await machine();
  await fund(solo, 0);
  const at = T0 + 600_000;
  assert.deepEqual((await accrueAll(w.db, at)).failed, []);
  const stops = await findHardStops(w.db, at, HARD_STOP_PERIODS);
  const ref = stops.find((x) => x.machineIds.includes(solo.id))!;
  const pAlloc = (await w.db.all<{ a: string }>(`SELECT allocation_id AS a FROM machines WHERE id = ?`, [p.peer.id]))[0]!.a;
  // (covered for the peer's window alone, not for the capped pod's remaining minutes too)
  await w.db.batch([stmt(`UPDATE allocations SET amount = (SELECT SUM(total) FROM ledger_entries WHERE allocation_id = allocations.id) + ? WHERE id = ?`, ref.threshold!, pAlloc)]);
  await runContainerHardStop({ db: w.db, now: at, vm: null, elapsedMs: () => 0 });
  assert.deepEqual([(await launch(p.peer.id)).state, (await w.db.all<{ r: string }>(`SELECT reason AS r FROM machine_stops WHERE machine_id = ?`, [p.peer.id])).map((x) => x.r)], ["saving", ["hard-stop"]], "the peer stopped, its final save first");
});

test("the hard stop counts a capped save's minutes not yet billed (its accrual lagging, a write that failed): 20 owed beside a running peer's window, with 28 left, stops (Codex on #248 at 3f23149; SEC's N5)", async () => {
  const saver = await machine();
  await fund(saver, 0);
  const peer = await machine({ sharing: saver });
  await w.db.batch(openAccrual(peer.id, { incarnation: 1, provider: "runpod", providerCostPerHour: 1_000_000, marginBps: 3000, startMs: T0 }));
  await saving(saver);
  // (the saver's accrual write fails for its 20 minutes: only the peer is billed to T0 + 20 min)
  const at = T0 + 20 * MIN;
  const failing: Db = { ...w.db, batch: (ss: Parameters<Db["batch"]>[0]) => (ss.some((x) => x.sql.includes("INSERT INTO ledger_entries") && x.params.includes(saver.id)) ? Promise.reject(new Error("D1 down")) : w.db.batch(ss)) } as Db;
  assert.deepEqual((await accrueAll(failing, at)).failed, [saver.id]);
  const alloc = (await w.db.all<{ a: string }>(`SELECT allocation_id AS a FROM machines WHERE id = ?`, [peer.id]))[0]!.a;
  await w.db.batch([stmt(`UPDATE allocations SET amount = (SELECT COALESCE(SUM(total), 0) FROM ledger_entries WHERE allocation_id = allocations.id) + ? WHERE id = ?`, 28 * PER_MIN, alloc)]);
  const stop = (await findHardStops(w.db, at, HARD_STOP_PERIODS)).find((x) => x.allocationId === alloc);
  assert.ok(stop !== undefined, "the 20 minutes the saver owes count: the allocation is stopped");
  assert.ok(stop.threshold! > 28 * PER_MIN, `threshold ${stop.threshold}`);
});

test("a fresh home's first final save done with the host's snapshot (#258's fix A: the host always makes one, even of an unchanged tree) ends the stop with no hold; only a failed one is held", async () => {
  for (const outcome of ["done", "failed"] as const) {
    const m = await machine({ first: true });
    await fund(m, 100_000_000);
    const stop = await saving(m);
    w.clock.t = T0 + 1000;
    const snap = newId("snapshot");
    const save = outcome === "done" ? { snapshotId: snap } : { state: "failed", error: "unreadable" };
    assert.equal((await status(m.token, stop, save)).status, 200);
    await runSaveDeadlines(w.db, BASE);
    if (outcome === "done") {
      assert.deepEqual([(await row(stop)).outcome, (await row(stop)).snapshot_id, (await launch(m.id)).state, (await launch(m.id)).terminate_reason, await heldSince(m.id)], ["done", snap, "stopping", "member-stop", []], "ended, not held, nothing billed past the stop");
    } else {
      assert.deepEqual([(await row(stop)).outcome, (await launch(m.id)).state, (await heldSince(m.id)).length], ["failed", "saving", 1], "a failed first save is still held for a retry");
    }
  }
});

test("a stop asked before the first report, met by one saying the home isn't restored: no final save, no hold; the stop goes ahead at once, its stop-after-save never delivered; a failed 'restoring' report on it never holds (Codex on #252 at 72bc94f)", async () => {
  const hb = (token: string, state: string) => post(token, "/v1/agent/heartbeat", {
    incarnation: 1, uptimeS: 10, idleSince: null,
    activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
    save: { state, lastSavedAt: null, progress: null, error: null, snapshotId: null, dirtyBytes: 0 },
  });
  for (const report of ["restoring", "awaiting_key"]) {
    const m = await machine({ first: true });
    await fund(m, 100_000_000);
    const stop = await saving(m);
    w.clock.t += 1000;
    const r = await hb(m.token, report);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual((r.json as { commands: unknown[] }).commands, [], `${report}: nothing delivered`);
    assert.deepEqual([(await row(stop)).outcome, (await row(stop)).error], ["failed", "restoring"], report);
    assert.deepEqual(await launch(m.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" }, report);
    assert.deepEqual(await holdOf(m.id), [], `${report}: never held`);
  }
  // (the agent refusing the final save itself: failed, error restoring: ended, never held)
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  const stop = await saving(m);
  assert.equal((await status(m.token, stop, { state: "failed", error: "restoring" })).status, 200);
  assert.deepEqual([await holdOf(m.id), (await launch(m.id)).state], [[], "stopping"]);
  // (any other failure of a first save is still held)
  const n = await machine({ first: true });
  await fund(n, 100_000_000);
  const s2 = await saving(n);
  assert.equal((await status(n.token, s2, { state: "failed", error: "network" })).status, 200);
  assert.equal((await holdOf(n.id)).length, 1);
});

test("a delayed, older restoring report never cancels a final save a newer report made real; a first report of a failed restore ends an early stop at once, no hold, nothing delivered (Codex on #252 at 6176c7d)", async () => {
  const hb = (token: string, state: string, error: string | null = null) => post(token, "/v1/agent/heartbeat", {
    incarnation: 1, uptimeS: 10, idleSince: null,
    activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
    save: { state, lastSavedAt: null, progress: null, error, snapshotId: null, dirtyBytes: 0 },
  });
  // (1) the restoring report's write is delayed: meanwhile a newer idle report commits and the stop is asked
  const m = await machine({ first: true });
  await fund(m, 100_000_000);
  let stop = "";
  const real = w.deps.db;
  let delayed = false;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    if (!delayed && ss.some((x) => x.sql.includes("INSERT INTO machine_heartbeats") && x.params.includes("restoring"))) {
      delayed = true;
      // (newer: later in the agent's uptime too, as a real newer report is, 0049)
      await real.batch([stmt(`INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, save_state, dirty_bytes) VALUES (?, 1, ?, 20, 'idle', 0)`, m.id, w.clock.t + 1000)]);
      stop = await saving(m);
    }
    return real.batch(ss);
  } } as typeof real;
  try {
    assert.equal((await hb(m.token, "restoring")).status, 200);
  } finally {
    w.deps.db = real;
  }
  assert.ok(delayed);
  assert.deepEqual([(await row(stop)).outcome, (await launch(m.id)).state], [null, "saving"], "the final save stays open");
  // (2) a first report that the restore failed, after an early stop
  const n = await machine({ first: true });
  await fund(n, 100_000_000);
  const early = await saving(n);
  w.clock.t += 1000;
  const r = await hb(n.token, "failed", "restoring");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual((r.json as { commands: unknown[] }).commands, [], "nothing delivered");
  assert.deepEqual([(await row(early)).outcome, (await row(early)).error, (await launch(n.id)).state, await holdOf(n.id)], ["failed", "restoring", "stopping", []]);
});

test("a home not restored is never sent a save or a final save: not under a first-save hold, nor by a delayed request after a newer restore report committed (Codex 1 and 2 on #252 at ce048e1)", async () => {
  const hb = (token: string, state: string, error: string | null = null) => post(token, "/v1/agent/heartbeat", {
    incarnation: 1, uptimeS: 10, idleSince: null,
    activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
    save: { state, lastSavedAt: null, progress: null, error, snapshotId: null, dirtyBytes: 0 },
  });
  // (1) a stop before the first report, held at its deadline; then each not-restored report
  for (const [state, error] of [["restoring", null], ["awaiting_key", null], ["failed", "restoring"]] as const) {
    const m = await machine({ first: true });
    await fund(m, 100_000_000);
    const stop = await saving(m);
    w.clock.t = T0;
    assert.equal(await runSaveDeadlines(w.db, BASE), 1, `${state}: held`);
    w.clock.t = BASE + 1000;
    const r = await hb(m.token, state, error);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual([(r.json as { commands: unknown[] }).commands, (await row(stop)).delivered_ms, (await holdOf(m.id)).length], [[], null, 1], `${state}: nothing delivered, still held`);
    // (once restored, the final save goes out)
    w.clock.t = BASE + 2000;
    assert.deepEqual(((await hb(m.token, "idle")).json as { commands: unknown[] }).commands, [{ id: stop, op: "stop-after-save" }], `${state}: delivered once restored`);
  }
  // (2) a Save now queued; an idle request delivering after a newer restoring report committed
  w.clock.t = T0;
  const n = await machine();
  const save = await command(n.id, "save", T0);
  const real = w.deps.db;
  let raced = false;
  w.deps.db = { ...real, async all<T>(sql: string, p?: (string | number | null)[]) {
    if (!raced && sql.includes("SET delivered_ms")) {
      raced = true;
      await real.batch([stmt(`UPDATE machine_heartbeats SET last_ms = last_ms + 1000, save_state = 'restoring' WHERE machine_id = ? AND incarnation = 1`, n.id)]);
    }
    return real.all<T>(sql, p);
  } } as typeof real;
  try {
    const r = await hb(n.token, "idle");
    assert.deepEqual((r.json as { commands: unknown[] }).commands, [], "the delayed idle request answers with none");
  } finally {
    w.deps.db = real;
  }
  assert.ok(raced);
  assert.equal((await row(save)).delivered_ms, null, "the save stays queued, undelivered");
});
