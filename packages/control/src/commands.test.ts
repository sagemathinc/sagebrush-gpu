// Commands to a machine's agent and its answers (commands.ts, migration 0037): delivery in the
// heartbeat's answer (oldest first, the incarnation's open ones only, marked delivered once); save-status
// closing a command exactly once (D1), progress reports any number of times, the fixed failure words,
// refusals for another machine's or incarnation's command and for malformed reports; a report with no
// command; and 0037's rules (D2). Mock-only.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { finalSaveReserveSeconds, newId, signToken, type AgentClaims, type Key } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { SAVE_FAILURES, runSaveDeadlines } from "./commands.ts";
import { loadAgentPublicKeys, loadAgentSigner } from "./signer.ts";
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
async function machine() {
  const memberId = await addMember(w, `${newId("user").slice(4, 12)}@example.com`, "member", { allocation: 0 });
  const alloc = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [memberId]))[0]!.id;
  const id = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms, admitted_cost_per_hour, admitted_margin_bps)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'L4', 1, 'EU-SE-1', 'starting', 1, ?, 1000000, 3000)`,
      `m:${w.projectId}:${memberId}`, id, w.projectId, alloc, memberId, T0,
    ),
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

test("delivery: a command marked by another heartbeat between the read and the mark keeps its mark, and the other is still marked", async () => {
  const m = await machine();
  const a = await command(m.id, "save", T0);
  const b = await command(m.id, "stop-after-save", T0);
  const real = w.deps.db;
  let raced = false;
  w.deps.db = { ...real, async all<T>(sql: string, p?: (string | number | null)[]) {
    const out = await real.all<T>(sql, p);
    if (!raced && sql.includes("FROM machine_commands WHERE machine_id = ? AND incarnation = ? AND done_ms IS NULL")) {
      raced = true;
      await real.batch([stmt(`UPDATE machine_commands SET delivered_ms = ? WHERE id = ?`, T0 + 5, a)]);
    }
    return out;
  } };
  try {
    assert.equal((await heartbeat(m.token)).status, 200);
  } finally {
    w.deps.db = real;
  }
  assert.ok(raced);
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

test("delivery: a failed delivery mark never fails its heartbeat; a later heartbeat marks it", async () => {
  const m = await machine();
  const id = await command(m.id);
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    if (ss.some((s) => s.sql.includes("SET delivered_ms"))) throw new Error("injected delivery mark failure");
    return real.batch(ss);
  } };
  try {
    const reply = await heartbeat(m.token);
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    assert.deepEqual(reply.json.commands, [{ id, op: "save" }]);
    assert.equal((await row(id)).delivered_ms, null);
  } finally {
    w.deps.db = real;
  }
  assert.equal((await heartbeat(m.token)).status, 200);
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

async function saving(m: { id: string }) {
  await w.db.batch([
    stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, m.id),
    stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, 0, 0, ?)`, m.id, T0),
  ]);
  return command(m.id, "stop-after-save");
}
const launch = async (id: string) => ({ ...(await w.db.all<Record<string, unknown>>(`SELECT l.outcome, l.terminate_reason, m.state FROM launches l JOIN machines m ON m.id = l.machine_id WHERE l.machine_id = ?`, [id]))[0] });

test("save-status: the stop-after-save closed, done or failed, ends the machine's saving in the same batch: its launch marked (member-stop), the machine stopping", async () => {
  for (const save of [{ snapshotId: newId("snapshot") }, { state: "failed", error: "network" }]) {
    const m = await machine();
    const id = await saving(m);
    const r = await status(m.token, id, save);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(await launch(m.id), { outcome: "terminate", terminate_reason: "member-stop", state: "stopping" }, JSON.stringify(save));
    const closed = await row(id);
    assert.deepEqual([closed.done_ms, closed.outcome], [T0, "snapshotId" in save ? "done" : "failed"], "the command closed in the same batch");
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
  assert.deepEqual([(await row(id)).outcome, (await row(id)).error], ["failed", "deadline"]);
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

test("save-status: once the deadline ended the saving, the agent's late report is refused (its token ended with the launch's mark) and nothing changes", async () => {
  const m = await machine();
  const id = await saving(m);
  assert.equal(await runSaveDeadlines(w.db, T0 + 600_000), 1);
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
