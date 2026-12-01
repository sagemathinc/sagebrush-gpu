// The D1 runtime contract for 0036 and the storage credentials route: on the repo's pinned local D1
// (Miniflare), an enrolled agent's mint is recorded by the route's guarded insert, and a mint record
// refuses what its CHECKs refuse, is never changed or removed, and can't be replaced through its rowid,
// with the texts reaching the caller from D1 as from the sqlite harness.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { newId, signToken, storagePrefix, type AgentClaims, type Key } from "@sbgpu/api";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like, type Db } from "./db.ts";
import { loadAgentPublicKeys, loadAgentSigner } from "./signer.ts";
import { mockStorage } from "./storage.ts";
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
let mf: StartedWorker;
let db: Db;
before(async () => {
  mf = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: {
    APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com",
    AGENT_SIGNING_JWK: JSON.stringify(KP.priv), AGENT_SIGNING_KID: "k1", AGENT_PUBLIC_KEYS: PINS,
  } });
  db = d1Db((await mf.mf.getD1Database("DB")) as unknown as D1Like);
  // (a test world for its app, helpers and clock, its database D1; its org and project seeded there as world() seeds them)
  w = await world({ agentSigner: async () => SIGNER, agentPublicKeys: async () => KEYS, storage: mockStorage((n) => crypto.getRandomValues(new Uint8Array(n))) });
  w.db = db as World["db"];
  w.deps.db = db;
  await db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Org', 'resold', 3000, ?, 0)`, w.orgId, T0),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Proj', ?, ?, 0, ?)`, w.projectId, w.orgId, T0, T0 + 86_400_000, T0),
  ]);
});
after(async () => mf?.dispose());

/** An enrolled container machine of a new member, running (or `state`), and its agent token. */
async function machine(state = "running", issuedMs = w.clock.t) {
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
  const now = Math.floor(issuedMs / 1000);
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

const failure = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return "(no failure)";
};

test("on D1: a save credential is minted and recorded for the machine's member; the record holds 0036's rules", async () => {
  const m = await machine();
  const r = await ask(m.token, { incarnation: 1, purpose: "save" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.prefix, storagePrefix(w.projectId, m.memberId));
  const rows = (await db.all<{ purpose: string; access_key_id: string }>(`SELECT purpose, access_key_id FROM storage_mints WHERE machine_id = ?`, [m.id])).map((x) => ({ ...x }));
  assert.deepEqual(rows, [{ purpose: "save", access_key_id: r.json.accessKeyId }]);
  const ins = (expires: number, purpose = "save") => db.batch([stmt(
    `INSERT INTO storage_mints (machine_id, incarnation, purpose, access_key_id, minted_ms, expires_ms) VALUES (?, 1, ?, 'k', ?, ?)`, m.id, purpose, T0, expires,
  )]);
  assert.match(await failure(ins(T0 + 3_600_001)), /CHECK constraint failed/, "past an hour");
  assert.match(await failure(ins(T0 + 1, "delete")), /CHECK constraint failed/);
  assert.match(await failure(db.batch([stmt(`UPDATE storage_mints SET expires_ms = ?`, T0 + 1)])), /a storage mint record is never changed/);
  assert.match(await failure(db.batch([stmt(`DELETE FROM storage_mints`)])), /a storage mint record is never removed/);
  assert.match(await failure(db.batch([stmt(`INSERT OR REPLACE INTO storage_mints (rowid, machine_id, incarnation, purpose, access_key_id, minted_ms, expires_ms) VALUES (1, ?, 1, 'save', 'k2', ?, ?)`, m.id, T0, T0 + 1)])), /a kept row is never replaced/);
});

test("through the deployed Worker, where no storage is wired: unavailable, nothing minted or recorded", async () => {
  // (the Worker's own clock is the real one: a token issued now)
  const m = await machine("running", Date.now());
  const res = (await mf.mf.dispatchFetch("https://gpu.example.com/v1/agent/storage-credentials", {
    method: "POST", headers: { authorization: `Bearer ${m.token}`, "content-type": "application/json" }, body: JSON.stringify({ incarnation: 1, purpose: "save" }),
  })) as unknown as Response;
  const body = JSON.parse(await res.text()) as Record<string, unknown> & { error?: { code: string } };
  assert.deepEqual([res.status, body.error?.code, "accessKeyId" in body], [503, "unavailable", false]);
  assert.deepEqual(await db.all(`SELECT 1 FROM storage_mints WHERE machine_id = ?`, [m.id]), []);
});
