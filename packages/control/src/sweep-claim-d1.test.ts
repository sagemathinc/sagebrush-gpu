// The D1 runtime contract for the orphan sweep's claim (Codex audit Y05 F1): on the repo's pinned local
// D1 (Miniflare), the conditional upsert claims a new orphan once, refuses a second claim at the same
// moment, and claims again once the back-off has passed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, type D1Like } from "./db.ts";
import { SWEEP_BACKOFF_BASE_MS, SWEEP_BACKOFF_CAP_MS, SWEEP_CLAIM } from "./sweep.ts";

let w: StartedWorker;
let d1: D1Like;

before(async () => {
  w = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  d1 = (await w.mf.getD1Database("DB")) as unknown as D1Like;
});
after(async () => w?.dispose());

test("on D1: an orphan is claimed once, a second claim at the same time is refused, and the next claim waits for the back-off", async () => {
  const db = d1Db(d1);
  const claim = (now: number) => db.run(SWEEP_CLAIM, ["runpod", "pod-d1", now, SWEEP_BACKOFF_CAP_MS, SWEEP_BACKOFF_BASE_MS, "mch_" + "d".repeat(20)]);
  const T = 1_800_000_000_000;
  assert.equal((await claim(T)).changes, 1, "a new orphan: claimed");
  assert.equal((await claim(T)).changes, 0, "a second run at the same time: refused");
  assert.equal((await claim(T + SWEEP_BACKOFF_BASE_MS - 1)).changes, 0, "within the back-off: refused");
  assert.equal((await claim(T + SWEEP_BACKOFF_BASE_MS)).changes, 1, "once it has passed: claimed");
  assert.equal((await claim(T + SWEEP_BACKOFF_BASE_MS + 2 * SWEEP_BACKOFF_BASE_MS - 1)).changes, 0, "the second wait doubles");
  const row = await db.all<{ attempts: number; last_ms: number; machine_id: string }>(`SELECT attempts, last_ms, machine_id FROM sweep_attempts WHERE provider_machine_id = 'pod-d1'`);
  assert.deepEqual(row.map((r) => ({ ...r })), [{ attempts: 2, last_ms: T + SWEEP_BACKOFF_BASE_MS, machine_id: "mch_" + "d".repeat(20) }], "with the pod's machine (0053)");
});
