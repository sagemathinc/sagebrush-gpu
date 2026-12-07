// The agent host's control side (host.ts, migration 0041): each user's own fleet and SSH keys (/v1/me), the pod
// getting its own member's (SEC's C2 on #181), the pairing route's checks (C4), and the pairing code shown to the
// machine's own member only (C1). Mock-only.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { newId, signToken, type AgentClaims, type Key, type Machine } from "@sbgpu/api";
import { stmt } from "./db.ts";
import { hostOf } from "./host.ts";
import { loadAgentPublicKeys, loadAgentSigner } from "./signer.ts";
import { ORIGIN, T0, call, person, world, type World } from "./testing/world.ts";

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
    ["an expiry past ten minutes and the allowed skew", codeBody({ expiresAt: iso(w.clock.t + 720_001) }), "badRequest"],
    ["an expiry passed", codeBody({ expiresAt: iso(w.clock.t) }), "badRequest"],
    ["a malformed code", codeBody({ code: "ab12-cd34" }), "badRequest"],
  ] as const) {
    const r = await pair(m.token, body);
    assert.equal(r.json.error?.code, code, why);
  }
  assert.equal((await rows())[0]!.paired_ms, w.clock.t, "unchanged");
  assert.equal((await pair(m.token, codeBody({ expiresAt: iso(w.clock.t + 600_000) }))).status, 200, "the ten minutes' last millisecond");
  // (sec2's H1: an agent clock 1 s ahead of ours, its expiry its own now + 10 min, is clamped to our now + 10 min, not
  // refused; so is one at the very end of the allowed skew)
  for (const ahead of [1_000, 120_000]) {
    assert.equal((await pair(m.token, codeBody({ expiresAt: iso(w.clock.t + 600_000 + ahead) }))).status, 200, `${ahead} ms ahead`);
    assert.equal((await rows())[0]!.expires_ms, w.clock.t + 600_000, `${ahead} ms ahead: stored clamped`);
  }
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
  assert.deepEqual((await w.db.all<Record<string, unknown>>(`SELECT code, paired_ms FROM machine_pairings WHERE machine_id = ?`, [m.id])).map((r) => ({ ...r })), [{ code: null, paired_ms: first }]);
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
  const shown = { code: "AB12-CD34", expiresAt: iso(w.clock.t + 10 * 60_000) };
  assert.deepEqual([(await view(s.cookie)).pairing, (await view(s.cookie)).paired], [shown, false], "its member");
  assert.deepEqual((await list(s.cookie)).pairing, shown, "its member's own list");
  for (const r of roles) {
    const v = await view(r.cookie);
    assert.deepEqual([v.pairing, v.paired], [null, false], "staff: the view");
    assert.deepEqual((await list(r.cookie, true)).pairing, null, "staff: every machine");
  }
  await pair(m.token, { incarnation: 1, paired: true });
  assert.deepEqual([(await view(s.cookie)).pairing, (await view(s.cookie)).paired, (await view(roles[1]!.cookie)).paired], [null, true, true]);
  // (stopped: no code, whoever asks)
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
  assert.deepEqual((await view(boss.cookie, b.id)).pairing, { code: "AB12-CD34", expiresAt: iso(T0 + 10 * 60_000) });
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

test("G4 (Codex on #503): a resent code never outlives ten minutes from its first report, nor does a row stored with a longer expiry", async () => {
  const s = await person(w, "s@example.com", "member");
  const m = await machine(s.memberId);
  const view = async () => (await call(w, "GET", `/v1/machines/${m.id}`, { cookie: s.cookie })).json as unknown as Machine;
  const listed = async () => ((await call(w, "GET", `/v1/projects/${w.projectId}/machines`, { cookie: s.cookie })).json.items as Machine[]).find((x) => x.id === m.id)!;
  const t0 = w.clock.t;
  // (reported with the skew's longest expiry, then the identical report resent a minute later)
  assert.equal((await pair(m.token, codeBody({ expiresAt: iso(t0 + 12 * 60_000) }))).status, 200);
  w.clock.t = t0 + 60_000;
  assert.equal((await pair(m.token, codeBody({ expiresAt: iso(t0 + 12 * 60_000) }))).status, 200);
  assert.deepEqual((await view()).pairing, { code: "AB12-CD34", expiresAt: iso(t0 + 10 * 60_000) }, "the resend kept the first expiry");
  assert.deepEqual((await w.db.all<{ e: number; u: number }>(`SELECT expires_ms AS e, updated_ms AS u FROM machine_pairings WHERE machine_id = ?`, [m.id])).map((r) => ({ ...r }))[0], { e: t0 + 10 * 60_000, u: t0 }, "stored: the first expiry and report time, not re-clamped");
  w.clock.t = t0 + 10 * 60_000;
  assert.equal((await view()).pairing, null, "gone at ten minutes from the first report");
  assert.equal((await listed()).pairing, null, "the list too");
  // (a new code is a new ten minutes)
  assert.equal((await pair(m.token, codeBody({ code: "ZZZZ-9999", expiresAt: iso(w.clock.t + 10 * 60_000) }))).status, 200);
  assert.deepEqual((await view()).pairing, { code: "ZZZZ-9999", expiresAt: iso(w.clock.t + 10 * 60_000) });
  // (a row stored before the ten-minute limit, with an hour: served at most ten minutes past its report)
  const t1 = w.clock.t;
  await w.db.batch([stmt(`UPDATE machine_pairings SET expires_ms = ?, updated_ms = ? WHERE machine_id = ?`, t1 + 60 * 60_000, t1, m.id)]);
  assert.deepEqual((await view()).pairing, { code: "ZZZZ-9999", expiresAt: iso(t1 + 10 * 60_000) });
  w.clock.t = t1 + 10 * 60_000;
  assert.equal((await view()).pairing, null, "a stored hour is still served for ten minutes only");
  assert.equal((await listed()).pairing, null);
});

test("G4: an expiry just ahead is kept as it is, not raised to ten minutes", async () => {
  const s = await person(w, "s@example.com", "member");
  const m = await machine(s.memberId);
  assert.equal((await pair(m.token, codeBody({ expiresAt: iso(w.clock.t + 1) }))).status, 200);
  assert.equal((await w.db.all<{ e: number }>(`SELECT expires_ms AS e FROM machine_pairings WHERE machine_id = ?`, [m.id]))[0]!.e, w.clock.t + 1);
});
