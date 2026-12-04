// The agent's save reports against the real Worker routes (Codex on sagebrush-gpu#253): every heartbeat save
// field and every command answer the agent can send (packages/machine/agent/sbgpu-agent/tests/fixtures/
// agent-save-reports.json, made by the agent's own code and checked against it there) is taken, never a
// badRequest. A save time is moved to control's now (the heartbeat takes none from before the incarnation began).
// Mock-only.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { newId, signToken, toIso, type AgentClaims, type Key } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { loadAgentPublicKeys, loadAgentSigner } from "./signer.ts";
import { ORIGIN, T0, addMember, world, type World } from "./testing/world.ts";

const FIXTURE = new URL("../../machine/agent/sbgpu-agent/tests/fixtures/agent-save-reports.json", import.meta.url);
const REPORTS = JSON.parse(readFileSync(FIXTURE, "utf8")) as { heartbeat: Record<string, unknown>[]; saveStatus: Record<string, unknown>[] };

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

let w: World;
beforeEach(async () => {
  w = await world({ agentSigner: async () => SIGNER, agentPublicKeys: async () => KEYS });
});

/** An enrolled, running container machine of a new member, and its agent token. */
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
  return { status: res.status, text: await res.text() };
}
// (the clock past the enroll, T0 + 1 s: the heartbeat takes no time from before it)
const atNow = (save: Record<string, unknown>) => (save.lastSavedAt === null ? save : { ...save, lastSavedAt: toIso(w.clock.t) });

test("the agent's fixture covers its shapes: the restore's states, a save's unknown total, an engine snapshot, control's words", () => {
  const states = new Set(REPORTS.heartbeat.map((s) => s.state));
  for (const s of ["idle", "saving", "failed", "restoring", "awaiting_key"]) assert.ok(states.has(s), s);
  assert.ok(REPORTS.heartbeat.some((s) => (s.progress as { bytesTotal: unknown } | null)?.bytesTotal === null));
  assert.ok(REPORTS.saveStatus.some((s) => typeof s.snapshotId === "string" && /^[0-9a-f]{64}$/.test(s.snapshotId)));
  assert.ok(REPORTS.saveStatus.filter((s) => s.state === "failed").length >= 5);
});

test("every heartbeat save field the agent sends is taken by the heartbeat route", async () => {
  const m = await machine();
  w.clock.t = T0 + 5000;
  for (const save of REPORTS.heartbeat) {
    const r = await post(m.token, "/v1/agent/heartbeat", {
      incarnation: 1, uptimeS: 10, idleSince: null,
      activity: { lastTerminalInputAt: null, lastJupyterActivityAt: null, gpuUtilPct: null, gpuMemUsedMiB: null },
      save: atNow(save),
    });
    assert.equal(r.status, 200, `${JSON.stringify(save)}: ${r.text}`);
  }
});

test("every command answer the agent sends closes its command (control sends save and stop-after-save)", async () => {
  for (const op of ["stop-after-save", "save"]) {
    for (const save of REPORTS.saveStatus) {
      w.clock.t = T0;
      const m = await machine();
      w.clock.t = T0 + 5000;
      const commandId = newId("command");
      await w.db.batch([stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, 1, ?, ?)`, commandId, m.id, op, T0)]);
      const r = await post(m.token, "/v1/agent/save-status", { incarnation: 1, commandId, save: atNow(save) });
      assert.equal(r.status, 200, `${op} ${JSON.stringify(save)}: ${r.text}`);
      const done = await w.db.all<{ outcome: string; error: string | null }>(`SELECT outcome, error FROM machine_commands WHERE id = ?`, [commandId]);
      assert.equal(done[0]!.outcome, save.state === "idle" ? "done" : "failed", `${op} ${JSON.stringify(save)}`);
      assert.equal(done[0]!.error, save.error);
    }
  }
});

test("#258: a never-served stop's answer (failed, restoring) ends a stop-after-save with no first-save hold", async () => {
  const save = REPORTS.saveStatus.find((s) => s.state === "failed" && s.error === "restoring");
  assert.ok(save, "the agent sends it");
  w.clock.t = T0;
  const m = await machine();
  w.clock.t = T0 + 5000;
  const commandId = newId("command");
  await w.db.batch([
    stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, m.id),
    stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, 1, 'stop-after-save', ?)`, commandId, m.id, T0),
  ]);
  const r = await post(m.token, "/v1/agent/save-status", { incarnation: 1, commandId, save });
  assert.equal(r.status, 200, r.text);
  const holds = await w.db.all(`SELECT 1 FROM save_holds WHERE machine_id = ?`, [m.id]);
  assert.equal(holds.length, 0);
});
