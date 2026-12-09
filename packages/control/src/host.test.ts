// The agent host's control side (host.ts, migration 0041): each user's own fleet and SSH keys (/v1/me), the pod
// getting its own member's (SEC's C2 on #181), the pairing route's checks (C4), and the pairing code shown to the
// machine's own member only (C1). Mock-only.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isMachinePairing, newId, signToken, verifyToken, type AgentClaims, type Key, type Machine } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { hostOf } from "./host.ts";
import { loadAgentPublicKeys, loadAgentSigner } from "./signer.ts";
import { CONFIG } from "./testing/fake-workos.ts";
import { ORIGIN, T0, call, nextIncarnationStmts, person, world, type World } from "./testing/world.ts";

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
const FLEET = { fingerprint: "SHA256:student", serviceOrigin: "https://fleet.example.com" };
const ED = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
// (another distinct ed25519 key: its wire form, a length and the type, then 32 bytes)
const ed = (n: number) => `ssh-ed25519 ${btoa(String.fromCharCode(0, 0, 0, 11, ...[..."ssh-ed25519"].map((c) => c.charCodeAt(0)), 0, 0, 0, 32, ...Array.from({ length: 32 }, (_, i) => (n * 7 + i) & 255)))}`;

let w: World;
beforeEach(async () => {
  w = await world({ agentSigner: async () => SIGNER, agentPublicKeys: async () => KEYS });
});

/** An enrolled container machine of `memberId`, running (or `state`), and its agent token. */
async function machine(memberId: string, state = "running") {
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
    stmt(`UPDATE machines SET state = ? WHERE id = ?`, state, id),
  ]);
  const now = Math.floor(w.clock.t / 1000);
  const claims: AgentClaims = { v: 1, kind: "agent", jti: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"), iat: now, exp: now + 3600, mch: id, inc: 1 };
  return { id, token: await signToken(claims, SIGNER.privateKey, SIGNER.kid) };
}
async function pair(token: string, body: unknown) {
  const res = await w.app.fetch(new Request(`${ORIGIN}/v1/agent/pairing`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { status: res.status, json: JSON.parse(await res.text()) as Record<string, unknown> & { error?: { code: string } } };
}
const iso = (ms: number) => new Date(ms).toISOString();
const codeBody = (over: Record<string, unknown> = {}) => ({ incarnation: 1, code: "AB12-CD34", hostFingerprint: "host:fp", expiresAt: iso(w.clock.t + 10 * 60_000), ...over });

test("/v1/me/fleet: each user's own; set, read, cleared with null; a malformed body is badRequest and changes nothing", async () => {
  const a = await person(w, "a@example.com", "member");
  const b = await person(w, "b@example.com", "member");
  const get = async (cookie: string) => (await call(w, "GET", "/v1/me/fleet", { cookie })).json;
  assert.deepEqual(await get(a.cookie), { fleet: null });
  const put = await call(w, "PUT", "/v1/me/fleet", { cookie: a.cookie, body: { fleet: FLEET } });
  assert.deepEqual([put.res.status, put.json], [200, { fleet: FLEET }]);
  assert.deepEqual([await get(a.cookie), await get(b.cookie)], [{ fleet: FLEET }, { fleet: null }], "another user's is their own");
  const other = { fingerprint: "SHA256:other", serviceOrigin: "https://other.example.com:8443" };
  assert.deepEqual((await call(w, "PUT", "/v1/me/fleet", { cookie: a.cookie, body: { fleet: other } })).json, { fleet: other }, "replaced");
  for (const body of [{}, { fleet: { ...FLEET, serviceOrigin: "http://fleet.example.com" } }, { fleet: FLEET, x: 1 }]) {
    const r = await call(w, "PUT", "/v1/me/fleet", { cookie: a.cookie, body });
    assert.deepEqual([r.res.status, r.json.error?.code], [400, "badRequest"], JSON.stringify(body));
  }
  assert.deepEqual(await get(a.cookie), { fleet: other });
  assert.deepEqual((await call(w, "PUT", "/v1/me/fleet", { cookie: a.cookie, body: { fleet: null } })).json, { fleet: null });
  assert.deepEqual(await get(a.cookie), { fleet: null });
  assert.equal((await call(w, "GET", "/v1/me/fleet", {})).res.status, 401, "signed in only");
});

test("/v1/me/ssh-keys: each user's own; replaced whole; a malformed body is badRequest and changes nothing", async () => {
  const a = await person(w, "a@example.com", "member");
  const b = await person(w, "b@example.com", "member");
  const get = async (cookie: string) => (await call(w, "GET", "/v1/me/ssh-keys", { cookie })).json;
  assert.deepEqual(await get(a.cookie), { keys: [] });
  const keys = [ED, `${ed(1)} laptop`];
  assert.deepEqual((await call(w, "PUT", "/v1/me/ssh-keys", { cookie: a.cookie, body: { keys } })).json, { keys });
  assert.deepEqual([await get(a.cookie), await get(b.cookie)], [{ keys }, { keys: [] }]);
  for (const body of [{ keys: [`command="x" ${ED}`] }, { keys: [ED, ED] }, { keys: Array.from({ length: 17 }, (_, i) => `${ed(i)} k${i}`) }, { keys: [`${ED} a`, `${ED} b`] }, {}]) {
    const r = await call(w, "PUT", "/v1/me/ssh-keys", { cookie: a.cookie, body });
    assert.deepEqual([r.res.status, r.json.error?.code], [400, "badRequest"], JSON.stringify(body).slice(0, 60));
  }
  assert.deepEqual(await get(a.cookie), { keys });
  assert.deepEqual((await call(w, "PUT", "/v1/me/ssh-keys", { cookie: a.cookie, body: { keys: [] } })).json, { keys: [] });
});

test("C2: a pod gets its own member's fleet and keys, never another member's or staff's", async () => {
  const student = await person(w, "s@example.com", "member");
  const teacher = await person(w, "t@example.com", "manager");
  await call(w, "PUT", "/v1/me/fleet", { cookie: teacher.cookie, body: { fleet: { fingerprint: "SHA256:teacher", serviceOrigin: "https://teacher.example.com" } } });
  await call(w, "PUT", "/v1/me/ssh-keys", { cookie: teacher.cookie, body: { keys: [`${ED} teacher`] } });
  const m = await machine(student.memberId);
  assert.deepEqual(await hostOf(w.db, m.id), { fleet: null, sshPublicKeys: [] }, "the student has none: nothing of the teacher's");
  await call(w, "PUT", "/v1/me/fleet", { cookie: student.cookie, body: { fleet: FLEET } });
  await call(w, "PUT", "/v1/me/ssh-keys", { cookie: student.cookie, body: { keys: [`${ED} student`] } });
  assert.deepEqual(await hostOf(w.db, m.id), { fleet: FLEET, sshPublicKeys: [`${ED} student`] });
  assert.deepEqual(await hostOf(w.db, newId("machine")), { fleet: null, sshPublicKeys: [] }, "no such machine: none");
});

test("C4: pairing is the token's own machine at its incarnation, while starting, running or saving, with an expiry ahead within the hour", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  const rows = async () => (await w.db.all<Record<string, unknown>>(`SELECT machine_id, incarnation, code, host_fingerprint, expires_ms, paired_ms FROM machine_pairings`)).map((r) => ({ ...r }));
  assert.deepEqual(await pair(m.token, codeBody()), { status: 200, json: { ok: true } });
  assert.deepEqual(await rows(), [{ machine_id: m.id, incarnation: 1, code: "AB12-CD34", host_fingerprint: "host:fp", expires_ms: w.clock.t + 10 * 60_000, paired_ms: null }]);
  // (a new code replaces the old; paired clears it)
  assert.equal((await pair(m.token, codeBody({ code: "ZZZZ-9999" }))).status, 200);
  assert.equal((await rows())[0]!.code, "ZZZZ-9999");
  assert.deepEqual(await pair(m.token, { incarnation: 1, paired: true }), { status: 200, json: { ok: true } });
  assert.deepEqual(await rows(), [{ machine_id: m.id, incarnation: 1, code: null, host_fingerprint: null, expires_ms: null, paired_ms: w.clock.t }]);
  // refused, nothing written
  for (const [why, body, code] of [
    ["another incarnation", codeBody({ incarnation: 2 }), "invalidState"],
    ["an expiry past the hour", codeBody({ expiresAt: iso(w.clock.t + 3_600_001) }), "badRequest"],
    ["an expiry passed", codeBody({ expiresAt: iso(w.clock.t) }), "badRequest"],
    ["a malformed code", codeBody({ code: "ab12-cd34" }), "badRequest"],
  ] as const) {
    const r = await pair(m.token, body);
    assert.equal(r.json.error?.code, code, why);
  }
  assert.equal((await rows())[0]!.paired_ms, w.clock.t, "unchanged");
  assert.equal((await pair(m.token, codeBody({ expiresAt: iso(w.clock.t + 3_600_000) }))).status, 200, "the hour's last millisecond");
  // (a machine stopping or stopped: the token itself no longer authenticates, or the state refuses)
  const s = await machine(a.memberId, "saving");
  assert.equal((await pair(s.token, codeBody())).status, 200, "saving");
  const t = await machine(a.memberId, "stopping");
  assert.ok([401, 409].includes((await pair(t.token, codeBody())).status), "stopping");
  assert.deepEqual((await w.db.all(`SELECT 1 FROM machine_pairings WHERE machine_id = ?`, [t.id])), []);
});

test("C4: a machine that starts stopping between the token's check and the write is refused, nothing written", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    w.deps.db = real;
    await real.batch([stmt(`UPDATE machines SET state = 'stopping' WHERE id = ?`, m.id)]);
    return real.batch(ss);
  } };
  try {
    const r = await pair(m.token, codeBody());
    assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"]);
  } finally {
    w.deps.db = real;
  }
  assert.deepEqual(await w.db.all(`SELECT 1 FROM machine_pairings WHERE machine_id = ?`, [m.id]), []);
});

test("paired with no code before it (the host restarted on its own pod) is recorded; paired again keeps the first time", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  assert.deepEqual(await pair(m.token, { incarnation: 1, paired: true }), { status: 200, json: { ok: true } });
  const first = w.clock.t;
  w.clock.t += 5000;
  assert.deepEqual(await pair(m.token, { incarnation: 1, paired: true }), { status: 200, json: { ok: true } }, "a resend");
  assert.deepEqual((await w.db.all<Record<string, unknown>>(`SELECT code, paired_host_fingerprint, paired_ms FROM machine_pairings WHERE machine_id = ?`, [m.id])).map((r) => ({ ...r })), [{ code: null, paired_host_fingerprint: null, paired_ms: first }]);
  // (a new code after paired unpairs it; paired after that is a new time)
  assert.equal((await pair(m.token, codeBody())).status, 200);
  assert.equal((await pair(m.token, { incarnation: 1, paired: true })).status, 200);
  assert.deepEqual((await w.db.all<{ paired_ms: number }>(`SELECT paired_ms FROM machine_pairings WHERE machine_id = ?`, [m.id]))[0]!.paired_ms, w.clock.t);
});

test("stored SSH keys are checked again on read: only one-line keys reach a pod, whoever wrote the row", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  const user = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [a.memberId]))[0]!.user_id;
  await w.db.batch([stmt(`INSERT INTO user_ssh_keys (user_id, keys_json, updated_ms) VALUES (?, ?, ?)`, user, JSON.stringify([ED, `${ED}\nssh-rsa AAAA`, `command="x" ${ED}`, 5]), T0)]);
  assert.deepEqual((await hostOf(w.db, m.id)).sshPublicKeys, [ED]);
});

test("C1: the pairing code is shown to the machine's own member only; staff see paired only", async () => {
  const s = await person(w, "s@example.com", "member");
  const roles = await Promise.all((["assistant", "manager", "owner"] as const).map((r, i) => person(w, `${r}${i}@example.com`, r)));
  const m = await machine(s.memberId);
  await pair(m.token, codeBody());
  const view = async (cookie: string) => (await call(w, "GET", `/v1/machines/${m.id}`, { cookie })).json as unknown as Machine;
  const list = async (cookie: string, all = false) => ((await call(w, "GET", `/v1/projects/${w.projectId}/machines${all ? "?all=1" : ""}`, { cookie })).json.items as Machine[]).find((x) => x.id === m.id)!;
  const shown = { code: "AB12-CD34", expiresAt: iso(w.clock.t + 10 * 60_000), hostFingerprint: "host:fp", attestation: null };
  assert.deepEqual([(await view(s.cookie)).pairing, (await view(s.cookie)).paired], [shown, false], "its member");
  assert.deepEqual((await list(s.cookie)).pairing, shown, "its member's own list");
  for (const r of roles) {
    const v = await view(r.cookie);
    assert.deepEqual([v.pairing, v.paired], [null, false], "staff: the view");
    assert.deepEqual((await list(r.cookie, true)).pairing, null, "staff: every machine");
  }
  // (no host id before paired)
  assert.equal((await view(s.cookie)).hostId, null);
  await pair(m.token, { incarnation: 1, paired: true });
  assert.deepEqual([(await view(s.cookie)).pairing, (await view(s.cookie)).paired, (await view(roles[1]!.cookie)).paired], [null, true, true]);
  // (paired: the host key the code was shown with is the host's id, to its own member only, in the view and the list)
  assert.equal((await view(s.cookie)).hostId, "host:fp");
  assert.equal((await list(s.cookie)).hostId, "host:fp");
  for (const r of roles) assert.deepEqual([(await view(r.cookie)).hostId, (await list(r.cookie, true)).hostId], [null, null], "staff");
  // (a resend of paired keeps it)
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal((await view(s.cookie)).hostId, "host:fp");
  // (a new code unpairs: no host id until paired again, and the stored one is cleared, not kept for later)
  await pair(m.token, codeBody({ hostFingerprint: "host:other" }));
  assert.equal((await view(s.cookie)).hostId, null);
  assert.deepEqual((await w.db.all<{ f: string | null }>(`SELECT paired_host_fingerprint AS f FROM machine_pairings WHERE machine_id = ?`, [m.id]))[0]!.f, null);
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal((await view(s.cookie)).hostId, "host:other", "the new code's host");
  await pair(m.token, codeBody());
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal((await view(s.cookie)).hostId, "host:fp");
  // (stopped: no code and no host id, whoever asks)
  await w.db.batch([stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, m.id)]);
  assert.deepEqual([(await view(s.cookie)).pairing, (await view(s.cookie)).hostId], [null, null]);
  await w.db.batch([stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, m.id)]);
  await pair(m.token, codeBody());
  await w.db.batch([stmt(`UPDATE machines SET state = 'stopped' WHERE id = ?`, m.id)]);
  assert.equal((await view(s.cookie)).pairing, null);
});

test("C1: a code is shown only before its expiry; a staff member's own machine shows its code to them (the rule is the machine's own member)", async () => {
  const s = await person(w, "s@example.com", "member");
  const m = await machine(s.memberId);
  await pair(m.token, codeBody());
  const view = async (cookie: string, id = m.id) => (await call(w, "GET", `/v1/machines/${id}`, { cookie })).json as unknown as Machine;
  const at = w.clock.t + 10 * 60_000;
  w.clock.t = at - 1;
  assert.notEqual((await view(s.cookie)).pairing, null, "its last millisecond");
  w.clock.t = at;
  assert.equal((await view(s.cookie)).pairing, null, "at its expiry");
  const own = (await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie: s.cookie })).json.items as Machine[];
  assert.equal(own.find((x) => x.id === m.id)!.pairing, null, "the list too");
  // (a manager's own machine: the manager is its member)
  w.clock.t = T0;
  const boss = await person(w, "boss@example.com", "manager");
  const b = await machine(boss.memberId);
  await pair(b.token, codeBody());
  assert.deepEqual((await view(boss.cookie, b.id)).pairing, { code: "AB12-CD34", expiresAt: iso(T0 + 10 * 60_000), hostFingerprint: "host:fp", attestation: null });
  assert.equal((await view(s.cookie, b.id)).pairing ?? null, null, "another member never sees it");
});


test("a save or a stop reads whose machine it is before its commit: a membership read failing after the commit can't answer an error for an action taken", async () => {
  const s = await person(w, "s@example.com", "member");
  const real = w.deps.db;
  for (const action of ["save", "stop"] as const) {
    const m = await machine(s.memberId);
    let committed = false;
    w.deps.db = {
      ...real,
      async batch(ss: Parameters<typeof real.batch>[0]) {
        const out = await real.batch(ss);
        committed = true;
        return out;
      },
      async all<T>(sql: string, p?: (string | number | null)[]) {
        if (committed && sql.includes("FROM members WHERE project_id = ? AND user_id = ?")) throw new Error("injected");
        return real.all<T>(sql, p);
      },
    };
    try {
      const r = await call(w, "POST", `/v1/machines/${m.id}/${action}`, { cookie: s.cookie, body: {} });
      assert.equal(r.res.status, 200, `${action}: ${JSON.stringify(r.json)}`);
      assert.equal(committed, true, action);
    } finally {
      w.deps.db = real;
    }
  }
});

test("C2: with two members' settings set, each machine gets its own member's, whichever member came first", async () => {
  const first = await person(w, "first@example.com", "member");
  const second = await person(w, "second@example.com", "member");
  const fleet = (n: string) => ({ fingerprint: `SHA256:${n}`, serviceOrigin: `https://${n}.example.com` });
  for (const [p, n, k] of [[first, "first", 1], [second, "second", 2]] as const) {
    await call(w, "PUT", "/v1/me/fleet", { cookie: p.cookie, body: { fleet: fleet(n) } });
    await call(w, "PUT", "/v1/me/ssh-keys", { cookie: p.cookie, body: { keys: [ed(k)] } });
  }
  const a = await machine(first.memberId);
  const b = await machine(second.memberId);
  assert.deepEqual(await hostOf(w.db, b.id), { fleet: fleet("second"), sshPublicKeys: [ed(2)] });
  assert.deepEqual(await hostOf(w.db, a.id), { fleet: fleet("first"), sshPublicKeys: [ed(1)] });
});

test("C4: a launch that leaves enrolled between the token's check and the write is refused, nothing written", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  const real = w.deps.db;
  w.deps.db = { ...real, async batch(ss: Parameters<typeof real.batch>[0]) {
    w.deps.db = real;
    await real.batch([stmt(`UPDATE launches SET outcome = 'terminate', terminate_reason = 'heartbeat-lost', next_ms = ? WHERE machine_id = ?`, w.clock.t, m.id)]);
    return real.batch(ss);
  } };
  try {
    const r = await pair(m.token, codeBody());
    assert.deepEqual([r.status, r.json.error?.code], [409, "invalidState"]);
  } finally {
    w.deps.db = real;
  }
  assert.deepEqual(await w.db.all(`SELECT 1 FROM machine_pairings WHERE machine_id = ?`, [m.id]), []);
});

test("0041: a checked text with a NUL (and anything after it) is refused, though length() and GLOB stop at the NUL", async () => {
  const s = await person(w, "s@example.com", "member");
  const m = await machine(s.memberId);
  const userId = (await w.db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE id = ?`, [s.memberId]))[0]!.user_id;
  const refused = async (sql: string, ...p: (string | number | null)[]) => assert.rejects(w.db.batch([stmt(sql, ...p)]), /CHECK/, `${sql} ${JSON.stringify(p)}`);
  const pairing = `INSERT INTO machine_pairings (machine_id, incarnation, code, host_fingerprint, expires_ms, updated_ms) VALUES (?, 1, ?, ?, 1, 1)`;
  await refused(pairing, m.id, "AB12-CD34\0ABCDE", "host:fp");
  await refused(pairing, m.id, "AB12-CD34", "host:fp\0x");
  await refused(pairing, m.id, "AB12-CD3É", "host:fp");
  const fleet = `INSERT INTO user_fleets (user_id, fingerprint, service_origin, updated_ms) VALUES (?, ?, ?, 1)`;
  await refused(fleet, userId, "SHA256:x\0y", "https://fleet.example.com");
  await refused(fleet, userId, "SHA256:x", "https://fleet.example.com\0/x");
  // (the same rows without the NUL are taken)
  await w.db.batch([stmt(pairing, m.id, "AB12-CD34", "host:fp"), stmt(fleet, userId, "SHA256:x", "https://fleet.example.com")]);
});

test("P1': the member's own pairing carries control's pair attestation (code, host key, machine, incarnation, the member's WorkOS sub, the verifier's origin), verifiable with the pinned public key; none for staff, without the member's identity, or without the key", async () => {
  const AK = await keyPair();
  const APINS = JSON.stringify({ att1: AK.pub });
  const AUD = "https://dev.sagebrush.space";
  const ASIGNER = { ...(await loadAgentSigner(JSON.stringify(AK.priv), "att1", APINS))!, aud: AUD };
  const AKEYS = (await loadAgentPublicKeys(APINS))!;
  w = await world({ agentSigner: async () => SIGNER, agentPublicKeys: async () => KEYS, pairSigner: async () => ASIGNER });
  // (the configured WorkOS issuer, set after the sessions so they need no revalidation round trip)
  const s = await person(w, "s@example.com", "member");
  const staff = await person(w, "boss@example.com", "manager");
  w.deps.config = { ...w.deps.config, auth: { workos: CONFIG, stateKey: "s".repeat(40), refreshKeys: `v1:${btoa("k".repeat(32))}` } };
  const m = await machine(s.memberId);
  await pair(m.token, codeBody());
  const view = async (cookie: string) => (await call(w, "GET", `/v1/machines/${m.id}`, { cookie })).json as unknown as Machine;
  // (no identity yet for the member: no attestation, the hand-typed flow)
  assert.equal((await view(s.cookie)).pairing!.attestation, null);
  const SUB = "user_01HXYZABCDEFGHJKMNPQRSTVWX";
  await w.db.batch([stmt(`INSERT INTO identities (iss, sub, user_id, email, email_ticket, created_ms) SELECT ?, ?, id, email, 0, 0 FROM users WHERE email = 's@example.com'`, CONFIG.issuer, SUB)]);
  const p = (await view(s.cookie)).pairing!;
  assert.ok(p.attestation);
  // (the owner's answer is the API's own pairing shape)
  assert.equal(isMachinePairing(p), true, JSON.stringify(p));
  // (the configured issuer switched: the identity is the earlier issuer's, so its subject is never attested)
  const auth = w.deps.config.auth!;
  w.deps.config = { ...w.deps.config, auth: { ...auth, workos: { ...auth.workos, issuer: `${CONFIG.issuer}_next` } } };
  assert.equal((await view(s.cookie)).pairing!.attestation, null, "an earlier issuer's subject");
  w.deps.config = { ...w.deps.config, auth };
  const now = Math.floor(w.clock.t / 1000);
  const r = await verifyToken(p.attestation, AKEYS, "pair-attestation", now);
  assert.ok(r.ok, JSON.stringify(r));
  const c = r.ok ? r.claims : null;
  assert.deepEqual([c!.code, c!.hfp, c!.mch, c!.inc, c!.sub, c!.aud, c!.iat], ["AB12-CD34", "host:fp", m.id, 1, SUB, AUD, now]);
  assert.equal(c!.exp, Math.floor((w.clock.t + 10 * 60_000) / 1000), "never past the code's own expiry");
  // (five minutes on, the code has five left: the attestation ends with it, not ten minutes on)
  const codeEnds = w.clock.t + 10 * 60_000;
  w.clock.t += 5 * 60_000;
  const later = await verifyToken((await view(s.cookie)).pairing!.attestation, AKEYS, "pair-attestation", Math.floor(w.clock.t / 1000));
  assert.equal(later.ok && later.claims.exp, Math.floor(codeEnds / 1000));
  // (the agent key can't verify it, nor the pair key an agent token: separate keys)
  assert.equal((await verifyToken(p.attestation, KEYS, "pair-attestation", now)).ok, false);
  // (the list carries it too; staff never get the pairing, so never an attestation)
  const listed = ((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie: s.cookie })).json.items as Machine[]).find((x) => x.id === m.id)!;
  assert.ok(listed.pairing?.attestation);
  assert.equal((await view(staff.cookie)).pairing, null);
  // (the identity read failing: no attestation, the code still shown, with the key or without it)
  const all = w.deps.db.all.bind(w.deps.db);
  w.deps.db.all = (async (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM identities")) throw new Error("injected identity read failure");
    return all(sql, params as never);
  }) as typeof w.deps.db.all;
  for (const signer of [async () => ASIGNER, async () => null]) {
    w.deps.pairSigner = signer;
    const r = await call(w, "GET", `/v1/machines/${m.id}`, { cookie: s.cookie });
    assert.equal(r.res.status, 200);
    assert.deepEqual([(r.json as unknown as Machine).pairing!.code, (r.json as unknown as Machine).pairing!.attestation], ["AB12-CD34", null]);
  }
  w.deps.db.all = all;
  // (no attestation key: none, the code still shown)
  w.deps.pairSigner = async () => null;
  assert.deepEqual([(await view(s.cookie)).pairing!.code, (await view(s.cookie)).pairing!.attestation], ["AB12-CD34", null]);
  assert.equal(isMachinePairing((await view(s.cookie)).pairing), true);
});

test("0057: a paired host id is stored only in 0041's fingerprint shape (printable ASCII, no space, 1-128 bytes)", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  const put = (f: string) => w.db.batch([stmt(`INSERT INTO machine_pairings (machine_id, incarnation, paired_ms, updated_ms, paired_host_fingerprint) VALUES (?, 1, ?, ?, ?)
    ON CONFLICT (machine_id, incarnation) DO UPDATE SET paired_host_fingerprint = excluded.paired_host_fingerprint`, m.id, T0, T0, f)]);
  await put("SHA256:abc");
  for (const bad of ["", "a b", "a\tb", "x".repeat(129), "é", "a\u0000b"]) await assert.rejects(put(bad), /CHECK constraint failed/, JSON.stringify(bad));
  await put("x".repeat(128));
});

test("hostId is the current incarnation's paired host only (a restart that pairs again links the new host, never the old), and shows while starting and saving too", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  const view = async () => ((await call(w, "GET", `/v1/machines/${m.id}`, { cookie: a.cookie })).json as unknown as Machine).hostId;
  await pair(m.token, codeBody({ hostFingerprint: "host:A" }));
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal(await view(), "host:A");
  // (while starting and while saving, as while running)
  for (const st of ["starting", "saving"]) {
    await w.db.batch([stmt(`UPDATE machines SET state = ? WHERE id = ?`, st, m.id)]);
    assert.equal(await view(), "host:A", st);
  }
  await w.db.batch([stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, m.id)]);
  // a restart: incarnation 2, enrolled; inc 1's pairing row stays in the table
  await w.db.batch([
    ...nextIncarnationStmts(m.id, "starting"),
    stmt(`INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, outcome, next_ms, created_ms)
          VALUES (?, 2, 'container', 'runpod', ?, 'ours', 'platform', 'creating', ?, ?)`, m.id, H, T0, T0),
    stmt(`INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, 2, 1000000, 3000)`, m.id),
    stmt(`UPDATE launches SET provider_machine_id = ?, first_running_ms = ?, max_end_ms = ?, heartbeat_due_ms = ?, outcome = 'enrolled', next_ms = NULL WHERE machine_id = ? AND incarnation = 2`,
      `pod2-${m.id.slice(4, 12)}`, T0 + 1000, T0 + 3_600_000, T0 + 200_000, m.id),
    stmt(`UPDATE machines SET state = 'running' WHERE id = ?`, m.id),
  ]);
  assert.equal((await w.db.all(`SELECT 1 FROM machine_pairings WHERE machine_id = ? AND incarnation = 1 AND paired_host_fingerprint = 'host:A'`, [m.id])).length, 1, "inc 1's row is still there");
  // (inc 2 not paired yet: no host id, never the old one)
  assert.equal(await view(), null);
  const now = Math.floor(w.clock.t / 1000);
  const t2 = await signToken({ v: 1, kind: "agent", jti: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"), iat: now, exp: now + 3600, mch: m.id, inc: 2 } as AgentClaims, SIGNER.privateKey, SIGNER.kid);
  assert.equal((await pair(t2, codeBody({ incarnation: 2, hostFingerprint: "host:B" }))).status, 200);
  assert.equal(await view(), null, "a code, not yet paired");
  assert.equal((await pair(t2, { incarnation: 2, paired: true })).status, 200);
  assert.equal(await view(), "host:B");
});

test("hostId after a code written by an older Worker (deploy skew, which leaves paired_host_fingerprint alone) is the latest code's host, not the first (Codex on #862)", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  const view = async () => ((await call(w, "GET", `/v1/machines/${m.id}`, { cookie: a.cookie })).json as unknown as Machine).hostId;
  await pair(m.token, codeBody({ hostFingerprint: "key-A" }));
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal(await view(), "key-A");
  // (the previous Worker's own upsert for a new code: code, fingerprint, expiry and paired_ms only)
  await w.db.batch([stmt(`UPDATE machine_pairings SET code = 'WX12-YZ34', host_fingerprint = 'key-B', expires_ms = ?, paired_ms = NULL, updated_ms = ? WHERE machine_id = ? AND incarnation = 1`, w.clock.t + 600_000, w.clock.t, m.id)]);
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal(await view(), "key-B");
  // (and a resend after it keeps key-B)
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal(await view(), "key-B");
});

test("hostId after an older Worker wrote both a new code and its paired (deploy skew): no host id, never the previous host's, until a pairing this Worker records (Codex on #885)", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  const view = async () => ((await call(w, "GET", `/v1/machines/${m.id}`, { cookie: a.cookie })).json as unknown as Machine).hostId;
  await pair(m.token, codeBody({ hostFingerprint: "key-A" }));
  w.clock.t += 1000;
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal(await view(), "key-A");
  // (the previous Worker's own upserts: its new code for key-B, then its paired, neither touching 0057's or 0058's columns)
  w.clock.t += 1000;
  await w.db.batch([stmt(`UPDATE machine_pairings SET code = 'WX12-YZ34', host_fingerprint = 'key-B', expires_ms = ?, paired_ms = NULL, updated_ms = ? WHERE machine_id = ? AND incarnation = 1`, w.clock.t + 600_000, w.clock.t, m.id)]);
  w.clock.t += 1000;
  await w.db.batch([stmt(`UPDATE machine_pairings SET code = NULL, host_fingerprint = NULL, expires_ms = NULL, paired_ms = ?, updated_ms = ? WHERE machine_id = ? AND incarnation = 1`, w.clock.t, w.clock.t, m.id)]);
  assert.equal(await view(), null, "key-B is lost to this Worker: no id, so the card falls back to the hosts list");
  // (a resend through this Worker can't recover it either: still none, never key-A)
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal(await view(), null);
  // (the next code and pairing this Worker records show its host)
  w.clock.t += 1000;
  await pair(m.token, codeBody({ hostFingerprint: "key-C" }));
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal(await view(), "key-C");
});

test("0058 over a populated 0057: a paired row keeps its host fingerprint but gets no host id time, so it shows no host id until the machine pairs again (Codex on #897)", async () => {
  const org = newId("org"), P = newId("project"), M = newId("member"), mch = newId("machine");
  const u = await world({
    upgrade: {
      at: "0058",
      seed(raw) {
        raw.prepare(`INSERT INTO orgs (id, name, margin_bps, created_ms, billing_mode) VALUES (?, 'old', 0, 0, 'resold')`).run(org);
        raw.prepare(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'old', 0, 1, 0, 0)`).run(P, org);
        raw.prepare(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES ('alc_x', ?, 'member', ?, 0, 0)`).run(P, M);
        raw.prepare(
          `INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
           VALUES (?, ?, 'alc_x', ?, 'runpod', 'L4', 1, 'X', 'stopped', 1, 0)`,
        ).run(mch, P, M);
        // (paired on 0057: the code cleared, the paired host's fingerprint kept)
        raw.prepare(`INSERT INTO machine_pairings (machine_id, incarnation, paired_ms, updated_ms, paired_host_fingerprint) VALUES (?, 1, 5, 5, 'key-A')`).run(mch);
      },
    },
  });
  const rows = await u.db.all<Record<string, unknown>>(`SELECT paired_ms, paired_host_fingerprint, paired_host_ms FROM machine_pairings WHERE machine_id = ?`, [mch]);
  // (no backfill: the id's time stays NULL, which the view never equals to paired_ms)
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ paired_ms: 5, paired_host_fingerprint: "key-A", paired_host_ms: null }]);
});

test("a row paired before 0058 (its id time NULL) shows no host id, even on a paired resend; the next pairing shows its host", async () => {
  const a = await person(w, "a@example.com", "member");
  const m = await machine(a.memberId);
  const view = async () => ((await call(w, "GET", `/v1/machines/${m.id}`, { cookie: a.cookie })).json as unknown as Machine).hostId;
  await pair(m.token, codeBody({ hostFingerprint: "key-A" }));
  await pair(m.token, { incarnation: 1, paired: true });
  // (the state 0058's ADD COLUMN leaves a row paired on 0057 in)
  await w.db.batch([stmt(`UPDATE machine_pairings SET paired_host_ms = NULL WHERE machine_id = ?`, m.id)]);
  assert.equal(await view(), null);
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal(await view(), null, "a resend doesn't revive it");
  w.clock.t += 1000;
  await pair(m.token, codeBody({ hostFingerprint: "key-B" }));
  await pair(m.token, { incarnation: 1, paired: true });
  assert.equal(await view(), "key-B");
});

