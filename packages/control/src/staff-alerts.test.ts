import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { newId, type StaffAlertsResponse } from "@sbgpu/api";
import { stmt, type Db } from "./db.ts";
import { ALERT_PREFIX, READER_POLLS_PER_MINUTE, STAFF_ALERTS_KEPT_MS, STAFF_ALERTS_PAGE, STAFF_ALERTS_PRUNE_BATCH, normalizeAlert, parseAlert, pruneStaffAlerts, recordingAlert } from "./staff-alerts.ts";
import { ORIGIN, T0, addMember, person, signIn, world, type World } from "./testing/world.ts";

let w: World;
beforeEach(async () => {
  w = await world();
});

const MCH = "mch_" + "a".repeat(20);
const MBR = "mbr_" + "b".repeat(20);
const TOKEN = "t".repeat(43);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Control's own alert lines, as their sources write them (commands.ts, heartbeat.ts, hard-stop.ts). */
const LINES = {
  hold: `control: alert: machine ${MCH}/3 (member ${MBR}) (stopped by its time limit: the pod runs past it while held): its final save failed (network); the pod is kept running only until 2027-02-01T10:00:00.000Z (its allocation covers it at $1.30 an hour, plus an hour), not a day: staff may extend it, else the changes since its last save are lost then`,
  holdDay: `control: alert: machine ${MCH}/3 (member ${MBR}): its final save didn't finish by its deadline; the pod is kept running (billed at its rate) until 2027-02-02T09:00:00.000Z for a retry or a skip`,
  ended: `control: alert: machine ${MCH}/3 (member ${MBR}): its hold ended with its final save never completed; the pod is being stopped and the changes since its last save are lost`,
  silent: `control: alert: machine ${MCH}/3: its agent is silent; the pod is kept running (billed) until 2027-02-01T09:30:00.000Z in case it comes back, then ended`,
  lost: `control: alert: machine ${MCH}/3: its agent stayed silent past its grace; the pod is being stopped (any final save can't complete) and the changes since its last save are lost`,
  other: `container launch is on but the release isn't pinned: launches not started`,
};

test("alert lines parse to their kind and ids only: a hold with its end, a hold ended, a grace begun, a pod ended at its grace's end, anything else other", () => {
  assert.deepEqual(parseAlert(LINES.hold), { kind: "hold", machineId: MCH, incarnation: 3, memberId: MBR, untilMs: Date.parse("2027-02-01T10:00:00.000Z") });
  assert.deepEqual(parseAlert(LINES.holdDay), { kind: "hold", machineId: MCH, incarnation: 3, memberId: MBR, untilMs: Date.parse("2027-02-02T09:00:00.000Z") });
  assert.deepEqual(parseAlert(LINES.ended), { kind: "hold-ended", machineId: MCH, incarnation: 3, memberId: MBR, untilMs: null });
  // (a grace begun says "the pod is kept running ... until" too: never a hold, and no end recorded)
  assert.deepEqual(parseAlert(LINES.silent), { kind: "agent-silent", machineId: MCH, incarnation: 3, memberId: null, untilMs: null });
  assert.deepEqual(parseAlert(LINES.lost), { kind: "heartbeat-lost", machineId: MCH, incarnation: 3, memberId: null, untilMs: null });
  assert.deepEqual(parseAlert(LINES.other), { kind: "other", machineId: null, incarnation: null, memberId: null, untilMs: null });
  // (the machine in the other formats: a launch's, the sweep's "(mch incarnation n)", and a 16-digit incarnation: Codex 6 on #285)
  assert.deepEqual(parseAlert(`control: alert: launch ${MCH}/2 (pod p1) is running with advisories: x`), { kind: "other", machineId: MCH, incarnation: 2, memberId: null, untilMs: null });
  assert.deepEqual(parseAlert(`orphan pod p1 (${MCH} incarnation 4): gone; ended`), { kind: "other", machineId: MCH, incarnation: 4, memberId: null, untilMs: null });
  assert.equal(parseAlert(`control: alert: machine ${MCH}/9007199254740991: its agent stayed silent past its grace; x`).incarnation, 9007199254740991);
  // (one prefix, however many the callers added)
  assert.equal(normalizeAlert(`${ALERT_PREFIX}${ALERT_PREFIX}x`), `${ALERT_PREFIX}x`);
  assert.equal(normalizeAlert("x"), `${ALERT_PREFIX}x`);
});

test("the sink logs each alert once (one prefix) and records its row, ids only; a recording that fails is logged by its kind, never failing the caller", async () => {
  const logs: string[] = [];
  const pending: Promise<unknown>[] = [];
  const sink = recordingAlert((l) => logs.push(l), w.db, () => T0 + 5, (p) => void pending.push(p));
  sink(`${ALERT_PREFIX}${LINES.hold}`);
  await Promise.all(pending);
  assert.deepEqual(logs, [LINES.hold]);
  const rows = await w.db.all<Record<string, unknown>>(`SELECT at_ms, kind, machine_id, incarnation, member_id, until_ms FROM staff_alerts`);
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ at_ms: T0 + 5, kind: "hold", machine_id: MCH, incarnation: 3, member_id: MBR, until_ms: Date.parse("2027-02-01T10:00:00.000Z") }]);
  // (no column holds the alert's text)
  const cols = (await w.db.all<{ name: string }>(`SELECT name FROM pragma_table_info('staff_alerts')`)).map((c) => c.name);
  assert.deepEqual(cols, ["id", "at_ms", "kind", "machine_id", "incarnation", "member_id", "until_ms"]);
  const failing = { ...w.db, batch: async () => { throw new Error("D1 down: secret detail"); } } as Db;
  const logs2: string[] = [];
  const pending2: Promise<unknown>[] = [];
  recordingAlert((l) => logs2.push(l), failing, () => T0, (p) => void pending2.push(p))(LINES.lost);
  await Promise.all(pending2);
  assert.deepEqual(logs2, [LINES.lost, "control: an alert wasn't recorded"]);
});

async function read(o: { auth?: string; cookie?: string; since?: string } = {}) {
  const url = `${ORIGIN}/v1/staff/alerts${o.since !== undefined ? `?since=${o.since}` : ""}`;
  const headers: Record<string, string> = {};
  if (o.auth !== undefined) headers.authorization = o.auth;
  if (o.cookie !== undefined) headers.cookie = o.cookie;
  const res = await w.app.fetch(new Request(url, { method: "GET", headers }));
  return { status: res.status, json: JSON.parse(await res.text()) as StaffAlertsResponse & { error?: { code: string } }, cache: res.headers.get("cache-control") };
}
async function seed(kind: string, machineId: string | null, n = 1) {
  for (let i = 0; i < n; i++) {
    await w.db.batch([stmt(`INSERT INTO staff_alerts (at_ms, kind, machine_id, incarnation, member_id, until_ms) VALUES (?, ?, ?, 1, NULL, NULL)`, T0 + i, kind, machineId)]);
  }
}

test("the alerts-reader token lists every alert, ids only, oldest first, from its cursor; refused alike when unset, wrong or malformed", async () => {
  await seed("hold", MCH);
  await seed("other", null);
  // (no reader set: refused, whatever the token)
  assert.equal((await read({ auth: `Bearer ${TOKEN}` })).status, 401);
  w.deps.config.alertsReaderSha256 = sha(TOKEN);
  // (a wrong token whose digest starts like the right one's: compared in full, not on a prefix)
  let near = "";
  for (let i = 0; !near; i++) {
    const c = `n${String(i).padStart(42, "0")}`;
    if (c !== TOKEN && sha(c)[0] === sha(TOKEN)[0] && sha(c).slice(0, 2) !== sha(TOKEN).slice(0, 2)) near = c;
  }
  for (const auth of [`Bearer ${near}`, `Bearer ${"u".repeat(43)}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, `bearer ${TOKEN}`, TOKEN, `Bearer ${sha(TOKEN)}`]) {
    assert.equal((await read({ auth })).status, 401, auth);
  }
  const r = await read({ auth: `Bearer ${TOKEN}` });
  assert.equal(r.status, 200);
  assert.equal(r.cache, "no-store");
  assert.deepEqual(r.json.alerts.map((a) => [a.kind, a.machineId]), [["hold", MCH], ["other", null]]);
  assert.deepEqual(Object.keys(r.json.alerts[0]!).sort(), ["at", "id", "incarnation", "kind", "machineId", "memberId", "until"]);
  // (from its cursor)
  const next = await read({ auth: `Bearer ${TOKEN}`, since: String(r.json.next) });
  assert.deepEqual([next.json.alerts, next.json.next], [[], r.json.next]);
  for (const since of ["-1", "x", "1.5", "9".repeat(16)]) assert.equal((await read({ auth: `Bearer ${TOKEN}`, since })).status, 400, since);
});

test("the reader token is rate-limited: at most 30 reads a minute, then 429 until the next minute", async () => {
  w.deps.config.alertsReaderSha256 = sha(TOKEN);
  w.clock.t = T0 + 5_000;
  for (let i = 0; i < READER_POLLS_PER_MINUTE; i++) assert.equal((await read({ auth: `Bearer ${TOKEN}` })).status, 200, `read ${i + 1}`);
  const over = await read({ auth: `Bearer ${TOKEN}` });
  assert.deepEqual([over.status, over.json.error?.code], [429, "rateLimited"]);
  w.clock.t = T0 + 60_000;
  assert.equal((await read({ auth: `Bearer ${TOKEN}` })).status, 200, "the next minute");
});

test("a page is at most 100 alerts; the next read continues after it", async () => {
  w.deps.config.alertsReaderSha256 = sha(TOKEN);
  await seed("other", null, STAFF_ALERTS_PAGE + 5);
  const a = await read({ auth: `Bearer ${TOKEN}` });
  assert.equal(a.json.alerts.length, STAFF_ALERTS_PAGE);
  const b = await read({ auth: `Bearer ${TOKEN}`, since: String(a.json.next) });
  assert.equal(b.json.alerts.length, 5);
});

test("a staff session lists only its own projects' machines' alerts; a member's lists none; no session and no token is unauthenticated", async () => {
  const staff = await person(w, "staff@example.com", "assistant");
  const student = await person(w, "student@example.com", "member");
  const alloc = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [student.memberId]))[0]!.id;
  const ours = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'L4', 1, 'EU-SE-1', 'stopped', 1, ?)`,
      `m:${w.projectId}:${student.memberId}`, ours, w.projectId, alloc, student.memberId, T0,
    ),
  ]);
  await seed("hold", ours);
  await seed("hold", MCH); // (another project's machine: unknown here)
  await seed("other", null);
  const s = await read({ cookie: staff.cookie });
  assert.equal(s.status, 200);
  assert.deepEqual(s.json.alerts.map((a) => a.machineId), [ours]);
  assert.deepEqual((await read({ cookie: student.cookie })).json.alerts, []);
  // (an assistant of another project: none of this project's)
  const other = newId("project");
  await w.db.batch([stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Other', ?, ?, 0, ?)`, other, w.orgId, T0, T0 + 86_400_000, T0)]);
  await addMember(w, "elsewhere@example.com", "assistant", { projectId: other });
  const elsewhere = await signIn(w, "elsewhere@example.com");
  assert.deepEqual((await read({ cookie: elsewhere })).json.alerts, []);
  assert.equal((await read()).status, 401);
});

test("the phrases the kinds rest on are still the sources' own words (a reworded alert would silently become other)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
  const commands = src("./commands.ts");
  const heartbeat = src("./heartbeat.ts");
  const hardStop = src("./hard-stop.ts");
  for (const [text, phrase] of [
    [commands, "its final save ${why}"], [commands, "the pod is kept running only until ${until}"], [commands, "the pod is kept running (billed at its rate) until ${until}"],
    [hardStop, "its hold ended with its final save never completed"], [commands, "its hold ended with its final save never completed"],
    [heartbeat, "its agent is silent; the pod is kept running (billed) until"], [heartbeat, "its agent stayed silent past its grace"],
  ] as const) assert.ok(text.includes(phrase), phrase);
});

test("the Worker records the scheduled jobs' alerts for staff (and awaits them before the run ends); the request path's too", async () => {
  const { createWorker, apiDeps } = await import("./worker.ts");
  const prepared: string[] = [];
  let written = 0;
  const d1 = {
    prepare: (sql: string) => (prepared.push(sql), { bind: () => ({ all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }) }) }),
    // (written a moment later: the run must wait for it)
    batch: async () => (await new Promise((r) => setTimeout(r, 20)), written++, []),
  };
  const logs: string[] = [];
  await createWorker({ log: (l) => logs.push(l), jobs: [{ name: "a", run: async (env) => (env.alert?.(LINES.hold), 0) }] })
    .scheduled({ scheduledTime: 0, cron: "" }, { DB: d1 } as never, { waitUntil() {} });
  assert.ok(prepared.some((s) => s.startsWith("INSERT INTO staff_alerts")), prepared.join("\n"));
  assert.equal(written, 1, "recorded before the run ended");
  assert.ok(logs.includes(LINES.hold));
  // (the request path: apiDeps' alert records through waitUntil)
  prepared.length = 0;
  const waited: Promise<unknown>[] = [];
  const deps = apiDeps({ DB: d1 } as never, w.deps.config, () => T0, (p) => void waited.push(p), () => {});
  deps.alert(LINES.ended);
  await Promise.all(waited);
  assert.ok(prepared.some((s) => s.startsWith("INSERT INTO staff_alerts")));
});

test("the reader's hash is taken only as 64 lowercase hex; anything else leaves the token path closed", async () => {
  const { configFromEnv } = await import("./app.ts");
  const base = { APP_ORIGIN: "https://gpu.example.test", MACHINE_DOMAIN: "m.example.test" };
  assert.equal(configFromEnv({ ...base, ALERTS_READER_SHA256: sha(TOKEN) }).alertsReaderSha256, sha(TOKEN));
  for (const v of ["", "abc", sha(TOKEN).toUpperCase(), sha(TOKEN) + "0", sha(TOKEN).slice(1), 42]) {
    assert.equal(configFromEnv({ ...base, ALERTS_READER_SHA256: v }).alertsReaderSha256, undefined, String(v));
  }
  assert.equal(configFromEnv(base).alertsReaderSha256, undefined);
});

test("SEC's N4 on #285: a removed assistant's session sees nothing; the session's answer is no-store too; the three refusals are one and the same 401; poll windows older than an hour are pruned", async () => {
  // (a removed assistant of this project, signed in: none)
  const student = await person(w, "s2@example.com", "member");
  const alloc = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [student.memberId]))[0]!.id;
  const ours = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'L4', 1, 'EU-SE-1', 'stopped', 1, ?)`,
      `m:${w.projectId}:${student.memberId}`, ours, w.projectId, alloc, student.memberId, T0,
    ),
  ]);
  await seed("hold", ours);
  await addMember(w, "gone@example.com", "assistant", { status: "removed" });
  const gone = await signIn(w, "gone@example.com");
  assert.deepEqual((await read({ cookie: gone })).json.alerts, []);
  const staff = await person(w, "st2@example.com", "assistant");
  const s = await read({ cookie: staff.cookie });
  assert.deepEqual([s.json.alerts.length, s.cache], [1, "no-store"]);
  // (unset, wrong and malformed: the same answer, so none tells them apart)
  const bodies: string[] = [];
  bodies.push(JSON.stringify((await read({ auth: `Bearer ${TOKEN}` })).json));
  w.deps.config.alertsReaderSha256 = sha(TOKEN);
  bodies.push(JSON.stringify((await read({ auth: `Bearer ${"u".repeat(43)}` })).json));
  bodies.push(JSON.stringify((await read({ auth: "Bearer short" })).json));
  assert.equal(new Set(bodies).size, 1, bodies.join("\n"));
  // (a window older than an hour is pruned at the next read)
  w.clock.t = T0;
  assert.equal((await read({ auth: `Bearer ${TOKEN}` })).status, 200);
  w.clock.t = T0 + 2 * 3_600_000;
  assert.equal((await read({ auth: `Bearer ${TOKEN}` })).status, 200);
  const windows = (await w.db.all<{ w: number }>(`SELECT window_ms AS w FROM alerts_feed_polls ORDER BY window_ms`)).map((r) => r.w);
  assert.deepEqual(windows, [T0 + 2 * 3_600_000 - ((T0 + 2 * 3_600_000) % 60_000)]);
});

test("SEC's N1 on #285: alerts older than 90 days are pruned, a batch a run, the newer kept; an other alert with no machine is recorded at most once a minute (every one still logged)", async () => {
  const at = (ms: number) => stmt(`INSERT INTO staff_alerts (at_ms, kind, machine_id) VALUES (?, 'hold', ?)`, ms, MCH);
  const now = T0 + STAFF_ALERTS_KEPT_MS + 10_000;
  await w.db.batch([at(T0), at(T0 + 5_000), at(T0 + 20_000)]);
  const job = { db: w.db, now, vm: null, elapsedMs: () => 0 };
  assert.equal(await pruneStaffAlerts.run(job), 2);
  assert.deepEqual((await w.db.all<{ a: number }>(`SELECT at_ms AS a FROM staff_alerts`)).map((r) => r.a), [T0 + 20_000]);
  assert.ok(STAFF_ALERTS_PRUNE_BATCH >= 1);
  // (the throttle: an other alert with no machine, then a second within the minute: one row, two log lines)
  await w.db.batch([stmt(`DELETE FROM staff_alerts`)]);
  const logs: string[] = [];
  const pending: Promise<unknown>[] = [];
  let t = T0;
  const sink = recordingAlert((l) => logs.push(l), w.db, () => t, (p) => void pending.push(p));
  sink(LINES.other);
  await Promise.all(pending);
  t = T0 + 59_000;
  sink(LINES.other);
  await Promise.all(pending);
  assert.equal(logs.length, 2);
  assert.equal((await w.db.all(`SELECT 1 FROM staff_alerts`)).length, 1, "once a minute");
  // (a minute on: recorded again; and an alert with a machine is never throttled)
  t = T0 + 61_000;
  sink(LINES.other);
  sink(LINES.lost);
  sink(LINES.lost);
  await Promise.all(pending);
  assert.equal((await w.db.all(`SELECT 1 FROM staff_alerts WHERE kind = 'other'`)).length, 2);
  assert.equal((await w.db.all(`SELECT 1 FROM staff_alerts WHERE kind = 'heartbeat-lost'`)).length, 2);
});

test("Codex on #285: a pruned id is never reused (a reader's cursor never skips a new hold); an organization's owner sees its projects' alerts; a bad cursor without auth is 401, not 400; the 30th of overlapping reads is let through", async () => {
  w.deps.config.alertsReaderSha256 = sha(TOKEN);
  // (4) ids: read to the cursor, prune everything, a new hold: a fresh id, returned
  await seed("hold", MCH);
  const first = await read({ auth: `Bearer ${TOKEN}` });
  await w.db.batch([stmt(`DELETE FROM staff_alerts`)]);
  await seed("hold", MCH);
  const after = await read({ auth: `Bearer ${TOKEN}`, since: String(first.json.next) });
  assert.equal(after.json.alerts.length, 1, "the new hold is seen");
  assert.ok(after.json.alerts[0]!.id > first.json.next);
  // (12) authentication first
  delete w.deps.config.alertsReaderSha256;
  assert.equal((await read({ since: "-1" })).status, 401);
  assert.equal((await read({ auth: `Bearer ${TOKEN}`, since: "-1" })).status, 401);
  // (11) the organization's owner, with no membership in the project
  const student = await person(w, "s3@example.com", "member");
  const alloc = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [student.memberId]))[0]!.id;
  const ours = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'L4', 1, 'EU-SE-1', 'stopped', 1, ?)`,
      `m:${w.projectId}:${student.memberId}`, ours, w.projectId, alloc, student.memberId, T0,
    ),
  ]);
  await seed("hold", ours);
  const cookie = await signIn(w, "boss@example.com");
  const uid = (await w.db.all<{ id: string }>(`SELECT id FROM users WHERE email = ?`, ["boss@example.com"]))[0]!.id;
  assert.deepEqual((await read({ cookie })).json.alerts, [], "no role: none");
  await w.db.batch([stmt(`INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, 'owner')`, w.orgId, uid)]);
  assert.deepEqual((await read({ cookie })).json.alerts.map((a) => a.machineId), [ours], "the owner of its organization: its alerts");
  // (10) after 29 reads, two overlapping reads: one 200, one 429
  w.deps.config.alertsReaderSha256 = sha(TOKEN);
  w.clock.t = T0 + 10 * 60_000;
  for (let i = 0; i < READER_POLLS_PER_MINUTE - 1; i++) assert.equal((await read({ auth: `Bearer ${TOKEN}` })).status, 200);
  const both = await Promise.all([read({ auth: `Bearer ${TOKEN}` }), read({ auth: `Bearer ${TOKEN}` })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
});

test("enroll's container calls alert through the app's sink, so their lines are recorded too (a launch's advisories at first running: Codex 3 on #285)", async () => {
  const { containerEnvFor } = await import("./enroll.ts");
  const lines: string[] = [];
  const e = containerEnvFor({
    db: null, now: () => 0, randomBytes: (n: number) => new Uint8Array(n), config: { appOrigin: "https://gpu.example.com", installation: "test" },
    container: { provider: {}, expect: { image: "", launcher: [], bootEnv: "B" } }, alert: (l: string) => lines.push(l),
  } as never)!;
  e.alert!("control: alert: launch mch_aaaaaaaaaaaaaaaaaaaa/1 (pod p) is running with advisories: low-memory");
  assert.deepEqual(lines, ["control: alert: launch mch_aaaaaaaaaaaaaaaaaaaa/1 (pod p) is running with advisories: low-memory"]);
});
