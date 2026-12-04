// The storage credentials route (storage.ts): an enrolled agent's credentials for its own member's
// prefix, per purpose and state; each refusal with nothing minted or recorded; the mint record (P4,
// never a secret: P3); no storage wired; a stop marked during the mint; and 0036's schema. Mock-only:
// the mint is mockStorage's.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { STORAGE_CREDENTIAL_TTL_MS, newId, signToken, storagePrefix, type AgentClaims, type Key } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { loadAgentPublicKeys, loadAgentSigner } from "./signer.ts";
import { endSavingStmts } from "./commands.ts";
import { FINAL_MINT_SLACK_MS, RENEW_WITHIN_MS, mockStorage, type MintRequest, type StorageDeps } from "./storage.ts";
import { r2Storage } from "./r2.ts";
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

let w: World;
let minted: number;
let asked: MintRequest[] = [];
function storage(o: { during?: () => Promise<unknown> } = {}): StorageDeps {
  const m = mockStorage((n) => crypto.getRandomValues(new Uint8Array(n)));
  return { ...m, async mint(r) {
    minted++;
    asked.push(r);
    await o.during?.();
    return m.mint(r);
  } };
}
async function setup(s: StorageDeps | null = storage()) {
  minted = 0;
  asked = [];
  w = await world({ agentSigner: async () => SIGNER, agentPublicKeys: async () => KEYS, ...(s ? { storage: s } : {}) });
}
beforeEach(() => setup());

/** An enrolled container machine of a new member, running (or `state`), and its agent token. */
async function machine(state = "running") {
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
    stmt(`UPDATE launches SET provider_machine_id = ?, first_running_ms = ?, max_end_ms = ?, heartbeat_due_ms = ?, outcome = 'enrolled', next_ms = NULL WHERE machine_id = ?`, `pod-${id.slice(4, 12)}`, T0 + 1000, T0 + 3_600_000, T0 + 200_000, id),
    stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, id),
    ...(state === "running" ? [] : [stmt(`UPDATE machines SET state = ? WHERE id = ?`, state, id)]),
  ]);
  const now = Math.floor(w.clock.t / 1000);
  const claims: AgentClaims = { v: 1, kind: "agent", jti: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"), iat: now, exp: now + 3600, mch: id, inc: 1 };
  return { id, memberId, token: await signToken(claims, SIGNER.privateKey, SIGNER.kid) };
}
async function ask(token: string, body: unknown) {
  const res = await w.app.fetch(new Request(`${ORIGIN}/v1/agent/storage-credentials`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown> & { error?: { code: string } } };
}
const mints = async () => (await w.db.all<Record<string, unknown>>(`SELECT * FROM storage_mints ORDER BY rowid`)).map((r) => ({ ...r }));

test("restore and save: the machine's own prefix, the purpose's actions, 15 minutes; each mint recorded, without its secret", async () => {
  const m = await machine();
  const r = await ask(m.token, { incarnation: 1, purpose: "restore" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const prefix = storagePrefix(w.projectId, m.memberId, m.id);
  assert.deepEqual(
    { prefix: r.json.prefix, purpose: r.json.purpose, actions: r.json.actions, expiresAt: r.json.expiresAt, endpoint: r.json.endpoint, bucket: r.json.bucket },
    { prefix, purpose: "restore", actions: ["get", "head", "list"], expiresAt: new Date(T0 + STORAGE_CREDENTIAL_TTL_MS).toISOString(), endpoint: "http://127.0.0.1:9000", bucket: "sbgpu-local" },
  );
  for (const k of ["accessKeyId", "secretAccessKey", "sessionToken"]) assert.equal(typeof r.json[k], "string", k);
  const s = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([s.status, s.json.purpose, s.json.actions, s.json.prefix], [200, "save", ["get", "head", "list", "put"], prefix]);
  // (what the mint was asked for: the member's prefix, exactly the purpose's actions, 15 minutes)
  assert.deepEqual(asked, [
    { prefix, actions: ["get", "head", "list"], ttlMs: STORAGE_CREDENTIAL_TTL_MS },
    { prefix, actions: ["get", "head", "list", "put"], ttlMs: STORAGE_CREDENTIAL_TTL_MS },
  ]);
  const rows = await mints();
  assert.deepEqual(rows, [
    { machine_id: m.id, incarnation: 1, purpose: "restore", access_key_id: r.json.accessKeyId, minted_ms: T0, expires_ms: T0 + STORAGE_CREDENTIAL_TTL_MS },
    { machine_id: m.id, incarnation: 1, purpose: "save", access_key_id: s.json.accessKeyId, minted_ms: T0, expires_ms: T0 + STORAGE_CREDENTIAL_TTL_MS },
  ]);
  const text = JSON.stringify(rows);
  assert.ok(!text.includes(r.json.secretAccessKey as string) && !text.includes(r.json.sessionToken as string), "no secret recorded");
  // (another member's machine gets its own prefix)
  const n = await machine();
  assert.equal((await ask(n.token, { incarnation: 1, purpose: "save" })).json.prefix, storagePrefix(w.projectId, n.memberId, n.id));
});

test("a slow mint (two minutes): recorded and answered from when it returned, so the record's window covers the credential's", async () => {
  await setup(storage({ during: async () => {
    w.clock.t += 120_000;
  } }));
  const m = await machine();
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.equal(r.status, 200);
  assert.equal(r.json.expiresAt, new Date(T0 + 120_000 + STORAGE_CREDENTIAL_TTL_MS).toISOString());
  assert.deepEqual((await mints()).map((x) => [x.minted_ms, x.expires_ms]), [[T0 + 120_000, T0 + 120_000 + STORAGE_CREDENTIAL_TTL_MS]]);
});

test("refusals, nothing minted or recorded: a final save while running, another incarnation, a state without the purpose, a bad body", async () => {
  const m = await machine();
  const refusedWith = async (token: string, body: unknown, status: number, code: string, label: string) => {
    const r = await ask(token, body);
    assert.deepEqual([r.status, r.json.error?.code], [status, code], label);
  };
  await refusedWith(m.token, { incarnation: 1, purpose: "final" }, 409, "invalidState", "a final save while running");
  await refusedWith(m.token, { incarnation: 2, purpose: "save" }, 409, "invalidState", "another incarnation");
  for (const body of [{}, { incarnation: 1 }, { incarnation: 1, purpose: "delete" }, { incarnation: 1, purpose: "save", prefix: "p/" }, { incarnation: 0, purpose: "save" }, []]) {
    await refusedWith(m.token, body, 400, "badRequest", JSON.stringify(body));
  }
  // (saving: the agent token still authenticates, but neither a restore nor a periodic save is minted)
  const saving = await machine("saving");
  await refusedWith(saving.token, { incarnation: 1, purpose: "save" }, 409, "invalidState", "saving: save");
  await refusedWith(saving.token, { incarnation: 1, purpose: "restore" }, 409, "invalidState", "saving: restore");
  await refusedWith(saving.token, { incarnation: 1, purpose: "final" }, 409, "invalidState", "saving with no recorded stop");
  // (a stop's mark ends the agent token itself)
  const stopped = await machine();
  await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'member-stop', next_ms = ? WHERE machine_id = ?`, T0, stopped.id)]);
  assert.equal((await ask(stopped.token, { incarnation: 1, purpose: "save" })).status, 401);
  assert.equal(minted, 0);
  assert.deepEqual(await mints(), []);
});

test("no storage wired: unavailable, nothing minted", async () => {
  await setup(null);
  const m = await machine();
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([r.status, r.json.error?.code], [503, "unavailable"]);
  assert.deepEqual(await mints(), []);
});

test("a stop marked during the mint: invalidState, and the credential is neither recorded nor answered", async () => {
  let id = "";
  await setup(storage({ during: () => w.db.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'member-stop', next_ms = ? WHERE machine_id = ?`, T0, id)]) }));
  const m = await machine();
  id = m.id;
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([r.status, r.json.error?.code, "accessKeyId" in r.json], [409, "invalidState", false]);
  assert.equal(minted, 1);
  assert.deepEqual(await mints(), []);
});

test("a state change during the mint (running to saving, the launch still enrolled): invalidState, nothing recorded or answered", async () => {
  let id = "";
  await setup(storage({ during: () => w.db.batch([stmt(`UPDATE machines SET state = 'saving' WHERE id = ?`, id)]) }));
  const m = await machine();
  id = m.id;
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([r.status, r.json.error?.code, "accessKeyId" in r.json], [409, "invalidState", false]);
  assert.deepEqual(await mints(), []);
});

test("one live credential per purpose (SEC C1): a repeat is rateLimited with nothing minted; one within the renewal window is minted", async () => {
  const m = await machine();
  assert.equal((await ask(m.token, { incarnation: 1, purpose: "save" })).status, 200);
  // (the renewal window, as a literal: 15 minutes less 90 s is 13 min 30 s)
  assert.equal(RENEW_WITHIN_MS, 90_000);
  for (const at of [T0, T0 + 60_000, T0 + 810_000 - 1]) {
    w.clock.t = at;
    const r = await ask(m.token, { incarnation: 1, purpose: "save" });
    assert.deepEqual([r.status, r.json.error?.code], [429, "rateLimited"], String(at - T0));
  }
  assert.equal(minted, 1, "a refused repeat mints nothing");
  // (another purpose has its own)
  assert.equal((await ask(m.token, { incarnation: 1, purpose: "restore" })).status, 200);
  w.clock.t = T0 + 810_000;
  const renewed = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.equal(renewed.status, 200, "within the renewal window");
  assert.deepEqual((await mints()).map((x) => x.purpose), ["save", "restore", "save"]);
});

test("the machine moved to another member during the mint: invalidState, nothing recorded or answered (the prefix read is no longer its own)", async () => {
  let id = "";
  let to = "";
  await setup(storage({ during: () => w.db.batch([stmt(`UPDATE machines SET member_id = ? WHERE id = ?`, to, id)]) }));
  const other = await machine();
  const m = await machine();
  id = m.id;
  to = other.memberId;
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([r.status, r.json.error?.code, "accessKeyId" in r.json], [409, "invalidState", false]);
  assert.equal(minted, 1);
  assert.deepEqual(await mints(), []);
});

test("the machine moved to another project during the mint (same member, incarnation and launch): invalidState, nothing recorded; the next ask is for the new prefix", async () => {
  let id = "";
  const to = newId("project");
  let moved = false;
  await setup(storage({ during: async () => {
    // (a project move carries its allocation, by the machine's foreign key: the member and the launch stay)
    if (!moved) await w.db.batch([stmt(`UPDATE machines SET project_id = ?, allocation_id = ? WHERE id = ?`, to, alloc, id)]);
    moved = true;
  } }));
  const alloc = newId("allocation");
  const m = await machine();
  id = m.id;
  await w.db.batch([
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Other', ?, ?, 0, ?)`, to, w.orgId, T0, T0 + 86_400_000, T0),
    stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'member', ?, 0, ?)`, alloc, to, m.memberId, T0),
  ]);
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([r.status, r.json.error?.code, "accessKeyId" in r.json], [409, "invalidState", false]);
  assert.deepEqual(await mints(), []);
  const again = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([again.status, again.json.prefix], [200, storagePrefix(to as never, m.memberId as never, m.id as never)]);
});

test("a minter's empty access key id is never recorded or answered", async () => {
  await setup({ ...mockStorage((n) => new Uint8Array(n)), async mint() {
    minted++;
    return { accessKeyId: "", secretAccessKey: "s", sessionToken: "t" };
  } });
  const m = await machine();
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([r.status, "accessKeyId" in r.json, "secretAccessKey" in r.json], [500, false, false]);
  assert.deepEqual(await mints(), []);
});

test("the answer carries the mint's own values, each in its own field, and nothing else the minter returned", async () => {
  const fixed = { accessKeyId: "AKfixed0001", secretAccessKey: "SKfixed0002", sessionToken: "STfixed0003" };
  await setup({ ...mockStorage((n) => new Uint8Array(n)), async mint() {
    minted++;
    return { ...fixed, expiration: "2027-02-01T09:15:00Z", accountId: "x" };
  } });
  const m = await machine();
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual(Object.keys(r.json).sort(), ["accessKeyId", "actions", "bucket", "endpoint", "expiresAt", "prefix", "purpose", "secretAccessKey", "sessionToken"], "exactly the contract's fields, whatever else the minter returned");
  assert.deepEqual([r.status, r.json.accessKeyId, r.json.secretAccessKey, r.json.sessionToken], [200, fixed.accessKeyId, fixed.secretAccessKey, fixed.sessionToken]);
  assert.equal((await mints())[0]?.access_key_id, fixed.accessKeyId);
});

test("one live credential per incarnation (SEC C1): another incarnation's live record doesn't refuse this one's", async () => {
  const m = await machine();
  await w.db.batch([stmt(`INSERT INTO storage_mints (machine_id, incarnation, purpose, access_key_id, minted_ms, expires_ms) VALUES (?, 2, 'save', 'other', ?, ?)`, m.id, T0, T0 + STORAGE_CREDENTIAL_TTL_MS)]);
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual((await mints()).map((x) => [x.incarnation, x.access_key_id]), [[2, "other"], [1, r.json.accessKeyId]]);
});

test("one live credential per purpose, racing (SEC C1): a mint recorded meanwhile refuses the other, nothing recorded twice", async () => {
  let token = "";
  let raced = false;
  await setup(storage({ during: async () => {
    if (raced) return;
    raced = true;
    assert.equal((await ask(token, { incarnation: 1, purpose: "save" })).status, 200, "the rival");
  } }));
  const m = await machine();
  token = m.token;
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([r.status, r.json.error?.code, "accessKeyId" in r.json], [429, "rateLimited", false]);
  assert.equal((await mints()).length, 1);
});

test("a stop marked during the mint while another request records its own: invalidState, not rateLimited (the machine moved on)", async () => {
  let token = "";
  let id = "";
  let raced = false;
  await setup(storage({ during: async () => {
    if (raced) return;
    raced = true;
    assert.equal((await ask(token, { incarnation: 1, purpose: "save" })).status, 200, "the other request");
    await w.db.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'member-stop', next_ms = ? WHERE machine_id = ?`, T0, id)]);
  } }));
  const m = await machine();
  [token, id] = [m.token, m.id];
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"]);
});

test("schema (0036): a mint record is never changed or removed, lives at most an hour, and holds no secret column", async () => {
  const m = await machine();
  const ins = (expires: number, purpose = "save") => w.db.batch([stmt(
    `INSERT INTO storage_mints (machine_id, incarnation, purpose, access_key_id, minted_ms, expires_ms) VALUES (?, 1, ?, 'k', ?, ?)`, m.id, purpose, T0, expires,
  )]);
  await assert.rejects(ins(T0 + 3_600_001), /CHECK/, "past an hour");
  await assert.rejects(ins(T0), /CHECK/, "already expired");
  await assert.rejects(ins(T0 + 1, "delete"), /CHECK/);
  await ins(T0 + 3_600_000);
  await assert.rejects(w.db.batch([stmt(`UPDATE storage_mints SET expires_ms = ?`, T0 + 1)]), /never changed/);
  await assert.rejects(w.db.batch([stmt(`DELETE FROM storage_mints`)]), /never removed/);
  await assert.rejects(w.db.batch([stmt(`INSERT OR REPLACE INTO storage_mints (rowid, machine_id, incarnation, purpose, access_key_id, minted_ms, expires_ms) VALUES (1, ?, 1, 'save', 'k2', ?, ?)`, m.id, T0, T0 + 1)]), /a kept row is never replaced/);
  const cols = (await w.db.all<{ name: string }>(`SELECT name FROM pragma_table_info('storage_mints')`)).map((c) => c.name);
  assert.deepEqual(cols, ["machine_id", "incarnation", "purpose", "access_key_id", "minted_ms", "expires_ms"]);
});

// ---------------------------------------------------------------- the final save (design r1 C; SEC R1, R2)

async function savingAfterStop(atMs = T0, skipSave = 0, estimate = 0) {
  const m = await machine("saving");
  await w.db.batch([
    stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms) VALUES (?, 1, ?, ?, ?)`, m.id, skipSave, skipSave, atMs),
    stmt(`UPDATE machines SET save_estimate_seconds = ? WHERE id = ?`, estimate, m.id),
  ]);
  return m;
}

test("final: minted only while saving after a stop, living until the stop's hard ceiling (its time plus an hour, SEC's (a): a moving save may run to it) and never past it", async () => {
  const m = await savingAfterStop();
  const r = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.purpose, r.json.actions, r.json.expiresAt], ["final", ["get", "head", "list", "put"], new Date(T0 + 3_600_000).toISOString()]);
  assert.deepEqual(asked.at(-1), { prefix: storagePrefix(w.projectId, m.memberId, m.id), actions: ["get", "head", "list", "put"], ttlMs: 3_600_000, notAfterMs: T0 + 3_600_000 });
  // (asked again within the renewal window: the same deadline, never stretched)
  w.clock.t = T0 + 59 * 60_000;
  const again = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.deepEqual([again.status, again.json.expiresAt], [200, new Date(T0 + 3_600_000).toISOString()]);
  assert.equal(asked.at(-1)!.ttlMs, 60_000);
  // (at or past the ceiling: refused, nothing minted; the agent's token, an hour old, may refuse it first)
  w.clock.t = T0 + 3_600_000;
  const late = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.ok([401, 409].includes(late.status), JSON.stringify(late.json));
  assert.equal(minted, 2);
  assert.deepEqual((await mints()).map((x) => [x.purpose, x.expires_ms]), [["final", T0 + 3_600_000], ["final", T0 + 3_600_000]]);
});

test("final: a mint answering past the deadline by more than the slack is refused and never recorded; within it, answered and recorded as ending at the deadline (no signed expiry: Codex 7 on #222)", async () => {
  let delay = FINAL_MINT_SLACK_MS;
  await setup(storage({ during: async () => {
    w.clock.t += delay;
  } }));
  const m = await savingAfterStop();
  w.clock.t = T0 + 59 * 60_000;
  const ok = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.deepEqual([ok.status, ok.json.expiresAt], [200, new Date(T0 + 3_600_000).toISOString()], JSON.stringify(ok.json));
  const other = await savingAfterStop();
  delay = FINAL_MINT_SLACK_MS + 1;
  w.clock.t = T0 + 59 * 60_000;
  const late = await ask(other.token, { incarnation: 1, purpose: "final" });
  assert.deepEqual([late.status, late.json.error?.code], [409, "invalidState"]);
  assert.deepEqual((await mints()).map((x) => [x.machine_id, x.expires_ms]), [[m.id, T0 + 3_600_000]]);
});

test("final: the stop's hour, whatever the reserve or the agent's estimate (from the stop row only, SEC's (a)); a stop that skips the save is refused", async () => {
  for (const est of [0, 1200, 86_400]) {
    const m = await savingAfterStop(T0, 0, est);
    assert.equal((await ask(m.token, { incarnation: 1, purpose: "final" })).json.expiresAt, new Date(T0 + 3_600_000).toISOString(), String(est));
  }
  const skipped = await savingAfterStop(T0, 1);
  const r = await ask(skipped.token, { incarnation: 1, purpose: "final" });
  assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"]);
  assert.equal(minted, 3);
});

test("final: once the saving is cut short (a manager's skip, or the end of saving), no final credential is minted", async () => {
  const m = await savingAfterStop();
  await w.db.batch(endSavingStmts(m.id, 1, T0));
  const r = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.notEqual(r.status, 200);
  assert.equal(minted, 0);
});

test("the answer's expiresAt is the earlier of the record's window and the credential's own expiry (a minter's signed whole-second exp); the record keeps the later", async () => {
  const m0 = mockStorage((n) => crypto.getRandomValues(new Uint8Array(n)));
  await setup({ ...m0, async mint(r) {
    return { ...(await m0.mint(r)), expiresMs: Math.floor((w.clock.t + r.ttlMs) / 1000) * 1000 - 1000 };
  } });
  w.clock.t = T0 + 999;
  const m = await machine();
  const r = await ask(m.token, { incarnation: 1, purpose: "restore" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const signed = Math.floor((T0 + 999 + STORAGE_CREDENTIAL_TTL_MS) / 1000) * 1000 - 1000;
  assert.equal(r.json.expiresAt, new Date(signed).toISOString());
  assert.deepEqual((await mints()).map((x) => x.expires_ms), [T0 + 999 + STORAGE_CREDENTIAL_TTL_MS], "the record covers the credential");
});

test("final: under a second left of the window is refused (invalidState), never an internal error", async () => {
  const m = await savingAfterStop();
  w.clock.t = T0 + 3_600_000 - 999;
  const r = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"]);
  assert.equal(minted, 0);
  w.clock.t = T0 + 3_600_000 - 1000;
  assert.equal((await ask(m.token, { incarnation: 1, purpose: "final" })).status, 200, "a second left is enough");
});

// (R2's own minter, on the world's clock, and a delay before it runs: a slow read before the mint)
const R2 = { accountId: "0123456789abcdef0123456789abcdef", bucket: "sbgpu-dev", parentAccessKeyId: "parent-key", parentSecretAccessKey: "parent-secret" };
function r2Slow(o: { delayMs: number }): StorageDeps {
  const r2 = r2Storage(R2, () => w.clock.t);
  return { ...r2, async mint(r) {
    minted++;
    asked.push(r);
    w.clock.t += o.delayMs;
    return r2.mint(r);
  } };
}
const signedExp = (sessionToken: string) => (JSON.parse(atob(atob(sessionToken).slice(4).split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { exp: number }).exp;

test("final, R2's minter: a second left of the window late in a second signs a credential with under a second to live: refused, nothing recorded", async () => {
  await setup(r2Slow({ delayMs: 0 }));
  // (the deadline 999 ms into a second: a second before it, the last whole second within the window is 1 ms away)
  const m = await savingAfterStop(T0 - 1);
  w.clock.t = T0 + 3_600_000 - 1 - 1000;
  const r = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"], JSON.stringify(r.json));
  assert.equal(minted, 1);
  assert.deepEqual(await mints(), []);
});

test("final, R2's minter: a slow read before the mint never stretches the signed expiry past the deadline", async () => {
  const delay = { delayMs: 1000 };
  await setup(r2Slow(delay));
  // (asked with a second left, minted at the deadline: refused, nothing recorded)
  const m = await savingAfterStop();
  w.clock.t = T0 + 3_600_000 - 1000;
  const r = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"], JSON.stringify(r.json));
  assert.deepEqual(await mints(), []);
  // (asked with five seconds left, minted 1.5 s later: answered, the signed expiry exactly the deadline)
  delay.delayMs = 1500;
  const other = await savingAfterStop();
  w.clock.t = T0 + 3_600_000 - 5000;
  const ok = await ask(other.token, { incarnation: 1, purpose: "final" });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(signedExp(ok.json.sessionToken as string) * 1000, T0 + 3_600_000, "signed to the deadline, not past it");
  assert.equal(ok.json.expiresAt, new Date(T0 + 3_600_000).toISOString());
});

test("forget (the only purpose that deletes) is never minted, in any state: refused with nothing minted or recorded (the G3b ruling)", async () => {
  for (const state of ["running", "saving"]) {
    const m = await machine(state);
    const r = await ask(m.token, { incarnation: 1, purpose: "forget" });
    assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"], state);
  }
  assert.deepEqual([minted, await mints()], [0, []]);
});

test("restore and save, R2's minter: never bounded by a deadline (no notAfterMs asked)", async () => {
  await setup(r2Slow({ delayMs: 0 }));
  const m = await machine();
  const r = await ask(m.token, { incarnation: 1, purpose: "restore" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal("notAfterMs" in asked.at(-1)!, false);
  assert.equal(signedExp(r.json.sessionToken as string) * 1000, w.clock.t + STORAGE_CREDENTIAL_TTL_MS);
});

test("final: a minter that ignores the deadline and reports a signed expiry past it is refused, nothing recorded", async () => {
  const m0 = mockStorage((n) => crypto.getRandomValues(new Uint8Array(n)));
  await setup({ ...m0, async mint(r) {
    minted++;
    return { ...(await m0.mint(r)), expiresMs: w.clock.t + r.ttlMs + 1000 };
  } });
  const m = await savingAfterStop();
  w.clock.t = T0 + 59 * 60_000;
  const r = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"], JSON.stringify(r.json));
  assert.equal(minted, 1);
  assert.deepEqual(await mints(), []);
});

test("final, under a first-save hold: past the stop's hour, credentials until the hold's end, at most an hour each; none once it has ended", async () => {
  // (the agent's token is fresh at the time asked; the stop was two hours before, its hold since its 10-minute deadline)
  w.clock.t = T0 + 2 * 3_600_000;
  const m = await savingAfterStop(T0);
  const until = T0 + 600_000 + 86_400_000;
  await w.db.batch([stmt(`INSERT INTO save_holds (machine_id, incarnation, since_ms, until_ms) VALUES (?, 1, ?, ?)`, m.id, T0 + 600_000, until)]);
  const r = await ask(m.token, { incarnation: 1, purpose: "final" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.expiresAt, new Date(w.clock.t + 3_600_000).toISOString(), "an hour at most, within the hold");
  assert.equal(asked.at(-1)!.notAfterMs, until);
  // (without the hold, past the stop's hour: refused)
  const plain = await savingAfterStop(T0);
  const p = await ask(plain.token, { incarnation: 1, purpose: "final" });
  assert.deepEqual([p.status, p.json.error?.code], [409, "invalidState"]);
  // (the hold's machine ended: none)
  await w.db.batch(endSavingStmts(m.id, 1, w.clock.t));
  assert.notEqual((await ask(m.token, { incarnation: 1, purpose: "final" })).status, 200);
});

test("final: a record written so slowly that the ceiling has passed (stop or hold, 2 s left, a 3 s write) is never answered (Codex 6 on #222 at 653ad5b)", async () => {
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    if (ss.some((x) => x.sql.includes("INSERT INTO storage_mints"))) w.clock.t += 3000;
    return real.batch(ss);
  } };
  try {
    // (each machine stopped, and its token issued, at `at`)
    const at = async (stopMs: number) => {
      w.clock.t = stopMs;
      return savingAfterStop(stopMs);
    };
    const m = await at(T0);
    w.clock.t = T0 + 3_600_000 - 2000;
    const r = await ask(m.token, { incarnation: 1, purpose: "final" });
    assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"], "the stop's hour");
    const S = T0 + 4_000_000;
    const held = await at(S);
    const until = S + 3_000_000;
    await real.batch([stmt(`INSERT INTO save_holds (machine_id, incarnation, since_ms, until_ms) VALUES (?, 1, ?, ?)`, held.id, S + 600_000, until)]);
    w.clock.t = until - 2000;
    const h = await ask(held.token, { incarnation: 1, purpose: "final" });
    assert.deepEqual([h.status, h.json.error?.code], [409, "invalidState"], "the hold's end");
    // (the same write with time to spare: answered)
    const S2 = T0 + 8_000_000;
    const ok = await at(S2);
    w.clock.t = S2 + 3_600_000 - 5000;
    const o = await ask(ok.token, { incarnation: 1, purpose: "final" });
    assert.deepEqual([o.status, o.json.expiresAt], [200, new Date(S2 + 3_600_000).toISOString()]);
  } finally {
    w.deps.db = real;
  }
});

async function restorePoint(token: string, body: unknown) {
  const res = await w.app.fetch(new Request(`${ORIGIN}/v1/agent/restore-point`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  return { status: res.status, json: JSON.parse(await res.text()) as Record<string, unknown> & { error?: { code: string } } };
}

test("restore point (SEC's P2): the machine's latest save control recorded done, never a newer one not recorded done; null for a fresh machine; refused while not running, for another incarnation, or a bad body", async () => {
  const fresh = await machine();
  assert.deepEqual(await restorePoint(fresh.token, { incarnation: 1 }), { status: 200, json: { snapshotId: null } }, "never saved: nothing to restore");
  const m = await machine();
  const [older, recorded] = [newId("snapshot"), newId("snapshot")];
  const cmd = (op: string, created: number, done: number | null, outcome: string | null, snap: string | null, error: string | null = null) =>
    stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, done_ms, outcome, snapshot_id, error) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)`, newId("command"), m.id, op, created, done, outcome, snap, error);
  await w.db.batch([
    cmd("save", T0 + 10, T0 + 20, "done", older),
    // (the latest recorded done: the restore point)
    cmd("save", T0 + 30, T0 + 40, "done", recorded),
    // (newer, but not recorded done: a failed one, and one still open; another host's newer snapshot in the repository
    // is never seen here at all)
    cmd("save", T0 + 50, T0 + 60, "failed", null, "network"),
    cmd("stop-after-save", T0 + 70, null, null, null),
  ]);
  assert.deepEqual(await restorePoint(m.token, { incarnation: 1 }), { status: 200, json: { snapshotId: recorded } });
  // (the backup engine's own id (#252), recorded done later: returned exactly)
  const engine = "0123456789abcdef".repeat(4);
  await w.db.batch([cmd("save", T0 + 80, T0 + 90, "done", engine)]);
  assert.deepEqual(await restorePoint(m.token, { incarnation: 1 }), { status: 200, json: { snapshotId: engine } });
  for (const body of [{}, { incarnation: 0 }, { incarnation: 1, purpose: "restore" }, [], { incarnation: "1" }]) {
    assert.equal((await restorePoint(m.token, body)).status, 400, JSON.stringify(body));
  }
  const other = await restorePoint(m.token, { incarnation: 2 });
  assert.deepEqual([other.status, other.json.error?.code], [409, "invalidState"], "another incarnation");
  const saving = await machine("saving");
  const s = await restorePoint(saving.token, { incarnation: 1 });
  assert.deepEqual([s.status, s.json.error?.code], [409, "invalidState"], "not running");
});

test("restore point: only the token's own machine's saves, and a tie in done time picks the row written last (TESTS on #272 at ff10a8d, its row)", async () => {
  const a = await machine();
  const b = await machine();
  const fresh = await machine();
  const [first, last, other] = [newId("snapshot"), newId("snapshot"), newId("snapshot")];
  const done = (id: string, snapshot: string, at: number) => stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, done_ms, outcome, snapshot_id) VALUES (?, ?, 1, 'save', ?, ?, 'done', ?)`, newId("command"), id, T0, at, snapshot);
  await w.db.batch([done(a.id, first, T0 + 20), done(a.id, last, T0 + 20), done(b.id, other, T0 + 100)]);
  assert.deepEqual(await restorePoint(a.token, { incarnation: 1 }), { status: 200, json: { snapshotId: last } });
  assert.deepEqual(await restorePoint(b.token, { incarnation: 1 }), { status: 200, json: { snapshotId: other } });
  assert.deepEqual(await restorePoint(fresh.token, { incarnation: 1 }), { status: 200, json: { snapshotId: null } });
});

test("restore point: the close time orders, not the row order: a save written later but closed earlier is never the restore point (SEC's N2 on #272)", async () => {
  const m = await machine();
  const [newer, older] = [newId("snapshot"), newId("snapshot")];
  const done = (inc: number, snapshot: string, at: number) => stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, done_ms, outcome, snapshot_id) VALUES (?, ?, ?, 'save', ?, ?, 'done', ?)`, newId("command"), m.id, inc, T0, at, snapshot);
  // (the save closed later is written first (the smaller rowid); the one closed earlier second (the larger rowid))
  await w.db.batch([done(1, newer, T0 + 200), done(1, older, T0 + 100)]);
  assert.deepEqual(await restorePoint(m.token, { incarnation: 1 }), { status: 200, json: { snapshotId: newer } });
});
