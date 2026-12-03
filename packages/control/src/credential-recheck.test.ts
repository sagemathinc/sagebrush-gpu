// The scheduled re-check of the organizations' own provider keys (credential-recheck.ts): a definite answer is
// recorded on the exact key read, and never over a newer one; an indefinite one records nothing (one alert a run);
// each key at most every RECHECK_EVERY_MS, RECHECK_BATCH a run in fair turns; bounded in time; run after the
// cleanup; and the job does nothing without its check and store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { newId, type ProviderId } from "@sbgpu/api";
import { stmt, type Db, type SqlValue } from "./db.ts";
import { sqliteDb } from "./testing/sqlite.ts";
import { T0 } from "./testing/world.ts";
import { credentialFingerprint, credentialKeys, sealCredential } from "./credential-seal.ts";
import type { CredentialSecrets } from "./credentials.ts";
import type { CredentialCheck } from "./credential-routes.ts";
import { recordCheck } from "./credential-routes.ts";
import { RECHECK_BATCH, RECHECK_BUDGET_MS, RECHECK_EVERY_MS, runCredentialRecheck } from "./credential-recheck.ts";
import { AFTER_CLEANUP_JOBS, SCHEDULED_JOBS, credentialRecheck } from "./jobs.ts";

const KEY = "rpa_TESTKEY0123456789abcdefghijklmnop";
const b64key = () => randomBytes(32).toString("base64");
const S: CredentialSecrets = { env: "test", CREDENTIAL_KEKS: `k1:${b64key()}`, CREDENTIAL_FINGERPRINT_KEY: b64key() };
const LATER = T0 + RECHECK_EVERY_MS;

/** A check answering `answers` in turn (the last repeats), recording each key it was given. */
function checker(...answers: Array<"ok" | "rejected" | "revoked" | "error" | "throw">): CredentialCheck & { seen: string[] } {
  const seen: string[] = [];
  let i = 0;
  return {
    seen,
    providers: ["runpod"] as const,
    async check(_p: ProviderId, key: string) {
      seen.push(key);
      const a = answers[Math.min(i++, answers.length - 1)]!;
      if (a === "throw") throw new Error("provider down");
      return a;
    },
  };
}

/** A database with `n` byok organizations, each with a sealed RunPod key (status, last checked). */
async function setup(n = 1, o: { status?: string; checkedMs?: number | null; key?: (i: number) => string } = {}) {
  const db = sqliteDb();
  const userId = newId("user");
  await db.batch([stmt(`INSERT INTO users (id, email, created_ms) VALUES (?, ?, ?)`, userId, `${userId}@example.com`, T0)]);
  const keys = (await credentialKeys(S.CREDENTIAL_KEKS, S.CREDENTIAL_FINGERPRINT_KEY))!;
  const rows: Array<{ orgId: string; id: string }> = [];
  for (let i = 0; i < n; i++) {
    const orgId = newId("org");
    const id = newId("credential");
    const value = o.key?.(i) ?? KEY;
    const sealed = await sealCredential(keys, { env: S.env, orgId, provider: "runpod", credentialId: id, version: 1 }, value);
    const status = o.status ?? "ok";
    const checked = o.checkedMs === undefined ? T0 + i : o.checkedMs;
    await db.batch([
      stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms) VALUES (?, 'O', 'byok', 0, ?)`, orgId, T0),
      {
        sql: `INSERT INTO provider_credentials (id, org_id, provider, version, sealed, nonce, kek_version, fingerprint, status, last_checked_ms, set_by, set_ms)
              VALUES (?, ?, 'runpod', 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [id, orgId, sealed.sealed, sealed.nonce, sealed.kekVersion, await credentialFingerprint(keys, value), status, status === "unchecked" ? null : checked, userId, T0] as SqlValue[],
      },
    ]);
    rows.push({ orgId, id });
  }
  return { db, rows };
}
const keyOf = async (db: Db, id: string) => (await db.all<{ status: string; last_checked_ms: number | null; version: number }>(`SELECT status, last_checked_ms, version FROM provider_credentials WHERE id = ?`, [id]))[0]!;
const checks = (db: Db) => db.all<{ credential_id: string; status: string }>(`SELECT credential_id, status FROM credential_events WHERE kind = 'check' ORDER BY id`);

test("a key the provider now refuses turns rejected (new launches stop on it), recorded with a check event; one the provider takes again turns ok", async () => {
  const { db, rows } = await setup();
  const c = checker("rejected");
  assert.equal(await runCredentialRecheck({ db, now: LATER, credentialCheck: c, credentialSecrets: S }), 1);
  assert.deepEqual(c.seen, [KEY], "the organization's own key, opened for the check");
  assert.deepEqual({ ...(await keyOf(db, rows[0]!.id)) }, { status: "rejected", last_checked_ms: LATER, version: 1 });
  assert.deepEqual((await checks(db)).map((e) => [e.credential_id, e.status]), [[rows[0]!.id, "rejected"]]);
  // (fixed at the provider: the next due check takes it again)
  assert.equal(await runCredentialRecheck({ db, now: LATER + RECHECK_EVERY_MS, credentialCheck: checker("ok"), credentialSecrets: S }), 1);
  assert.equal((await keyOf(db, rows[0]!.id)).status, "ok");
});

test("a key checked within RECHECK_EVERY_MS isn't checked again; an unchecked one is due at once", async () => {
  const { db } = await setup(1, { checkedMs: T0 });
  const c = checker("rejected");
  assert.equal(await runCredentialRecheck({ db, now: T0 + RECHECK_EVERY_MS - 1, credentialCheck: c, credentialSecrets: S }), 0);
  assert.deepEqual(c.seen, []);
  const u = await setup(1, { status: "unchecked" });
  assert.equal(await runCredentialRecheck({ db: u.db, now: T0, credentialCheck: checker("ok"), credentialSecrets: S }), 1);
});

test("an answer that isn't definite (the provider unreachable, a check that throws) records nothing: the status stands, staff are alerted", async () => {
  for (const a of ["error", "throw"] as const) {
    const { db, rows } = await setup();
    const alerts: string[] = [];
    assert.equal(await runCredentialRecheck({ db, now: LATER, credentialCheck: checker(a), credentialSecrets: S, alert: (l) => alerts.push(l) }), 0, a);
    assert.deepEqual({ ...(await keyOf(db, rows[0]!.id)) }, { status: "ok", last_checked_ms: T0, version: 1 }, a);
    assert.deepEqual(await checks(db), [], a);
    assert.ok(alerts.length === 1 && alerts[0]!.includes(rows[0]!.orgId), JSON.stringify(alerts));
  }
});

test("RECHECK_BATCH a run; the rest wait for the next run, and every due key is checked once", async () => {
  const n = RECHECK_BATCH + 5;
  const { db, rows } = await setup(n);
  // (a minute whose window starts partway down the due keys: it wraps to the start for a full batch)
  let at = LATER + n;
  while ((Math.floor(at / 60_000) * RECHECK_BATCH) % n === 0) at += 60_000;
  assert.equal(await runCredentialRecheck({ db, now: at, credentialCheck: checker("ok"), credentialSecrets: S }), RECHECK_BATCH);
  assert.equal(await runCredentialRecheck({ db, now: at + 60_000, credentialCheck: checker("ok"), credentialSecrets: S }), 5);
  const checked = (await checks(db)).map((e) => e.credential_id);
  assert.deepEqual([...checked].sort(), rows.map((r) => r.id).sort(), "each once");
  // with no more than a batch due, the oldest checked first
  const few = await setup(3);
  await runCredentialRecheck({ db: few.db, now: LATER + 3, credentialCheck: checker("ok"), credentialSecrets: S });
  assert.deepEqual((await checks(few.db)).map((e) => e.credential_id), few.rows.map((r) => r.id));
});

test("fair turns: keys that never answer can't hold the batch; the next key gets its turn, with one alert line a run (Codex HOLD 3)", async () => {
  const n = RECHECK_BATCH + 1;
  // (the RECHECK_BATCH oldest keys never answer; the newest is refused)
  const { db, rows } = await setup(n, { key: (i) => `rpa_KEY${String(i).padStart(30, "0")}` });
  const last = `rpa_KEY${String(n - 1).padStart(30, "0")}`;
  const c: CredentialCheck = { providers: ["runpod"], check: async (_p, key) => (key === last ? "rejected" : "error") };
  const alerts: string[] = [];
  for (let m = 0; m < 3; m++) await runCredentialRecheck({ db, now: LATER + n + m * 60_000, credentialCheck: c, credentialSecrets: S, alert: (l) => alerts.push(l) });
  assert.equal((await keyOf(db, rows[n - 1]!.id)).status, "rejected", "its turn came");
  for (const r of rows.slice(0, RECHECK_BATCH)) assert.deepEqual({ ...(await keyOf(db, r.id)) }, { status: "ok", last_checked_ms: T0 + rows.indexOf(r), version: 1 });
  assert.equal(alerts.length, 3, "one line a run");
});

test("crossing runs: an answer older than the one recorded never replaces it (Codex HOLD 2)", async () => {
  const { db, rows } = await setup();
  const k = { orgId: rows[0]!.orgId, provider: "runpod", id: rows[0]!.id, version: 1 };
  assert.equal(await recordCheck(db, k, "rejected", LATER + 60_000), true, "the newer run's refusal");
  assert.equal(await recordCheck(db, k, "ok", LATER), false, "the older run's answer, returning late");
  assert.deepEqual({ ...(await keyOf(db, rows[0]!.id)) }, { status: "rejected", last_checked_ms: LATER + 60_000, version: 1 });
  assert.deepEqual((await checks(db)).map((e) => e.status), ["rejected"], "no event for the stale answer");
  assert.equal(await recordCheck(db, k, "ok", LATER + 60_000), false, "nor one at the same time");
});

test("bounded: no check begun past the run's budget; a check past its deadline isn't definite (Codex HOLD 1)", async () => {
  const { db } = await setup(3);
  const c = checker("rejected");
  let t = 0;
  // (each check takes the whole budget)
  const slow: CredentialCheck = { providers: ["runpod"], check: async (p, key) => ((t += RECHECK_BUDGET_MS), c.check(p, key)) };
  assert.equal(await runCredentialRecheck({ db, now: LATER + 3, credentialCheck: slow, credentialSecrets: S, elapsedMs: () => t }), 1);
  assert.equal(c.seen.length, 1, "one check, then the budget is spent");
  const hung = await setup(1);
  const alerts: string[] = [];
  const never: CredentialCheck = { providers: ["runpod"], check: () => new Promise(() => {}) };
  assert.equal(await runCredentialRecheck({ db: hung.db, now: LATER, credentialCheck: never, credentialSecrets: S, alert: (l) => alerts.push(l), callDeadlineMs: 20 }), 0);
  assert.equal((await keyOf(hung.db, hung.rows[0]!.id)).status, "ok");
  assert.equal(alerts.length, 1);
});

test("no credential store (its secrets unset): nothing read, checked or alerted (Codex HOLD 4)", async () => {
  const { db } = await setup();
  const reads: string[] = [];
  const counting: Db = { ...db, all: (sql, p) => (reads.push(sql), db.all(sql, p)) } as Db;
  const c = checker("rejected");
  const alerts: string[] = [];
  for (const secrets of [{ env: "test", CREDENTIAL_KEKS: undefined, CREDENTIAL_FINGERPRINT_KEY: S.CREDENTIAL_FINGERPRINT_KEY }, { env: "test", CREDENTIAL_KEKS: S.CREDENTIAL_KEKS, CREDENTIAL_FINGERPRINT_KEY: undefined }]) {
    assert.equal(await runCredentialRecheck({ db: counting, now: LATER, credentialCheck: c, credentialSecrets: secrets as CredentialSecrets, alert: (l) => alerts.push(l) }), 0);
  }
  assert.deepEqual([reads, c.seen, alerts], [[], [], []]);
});

test("a key replaced while it's checked: the old version's answer never marks the new key", async () => {
  const { db, rows } = await setup();
  const c: CredentialCheck = {
    providers: ["runpod"],
    async check() {
      await db.batch([stmt(`UPDATE provider_credentials SET version = 2, nonce = ? WHERE id = ?`, "B".repeat(16), rows[0]!.id)]);
      return "rejected";
    },
  };
  assert.equal(await runCredentialRecheck({ db, now: LATER, credentialCheck: c, credentialSecrets: S }), 0);
  assert.deepEqual({ ...(await keyOf(db, rows[0]!.id)) }, { status: "ok", last_checked_ms: T0, version: 2 });
});

test("the job: run after the cleanup, and does nothing without its check or the credential store", async () => {
  assert.ok(AFTER_CLEANUP_JOBS.includes(credentialRecheck) && !SCHEDULED_JOBS.includes(credentialRecheck));
  const { db, rows } = await setup();
  assert.equal(await credentialRecheck.run({ db, now: LATER, vm: null, elapsedMs: () => 0 }), 0);
  assert.equal(await credentialRecheck.run({ db, now: LATER, vm: null, elapsedMs: () => 0, credentialCheck: checker("rejected") }), 0);
  assert.equal((await keyOf(db, rows[0]!.id)).status, "ok");
  assert.equal(await credentialRecheck.run({ db, now: LATER, vm: null, elapsedMs: () => 0, credentialCheck: checker("rejected"), credentialSecrets: S }), 1);
});
