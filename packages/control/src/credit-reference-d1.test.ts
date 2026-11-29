// The D1 runtime contract for migration 0034's reference guard (G02-2): on the repo's pinned local D1
// (Miniflare), with the migrations before 0034 applied and a legacy operator credit seeded, 0034
// refuses a reference with an embedded NUL (GLOB and SQLite's text functions stop at it, so the tail,
// here a non-ASCII é, can't be checked or normalized like addOrgCredit's), and changes nothing. A
// clean ASCII legacy reference is normalized, and replaying it credits nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { startWorker, splitSql } from "@sbgpu/testing/worker";
import { d1Db, type D1Like } from "./db.ts";
import { addOrgCredit, creditStatements } from "./projects.ts";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa";
const DIR = new URL("../migrations/", import.meta.url);
const file = (f: string) => splitSql(readFileSync(new URL(f, DIR), "utf8"));

/** A D1 at the migrations before 0034, with one legacy operator credit of $5,000 under `reference`. */
async function before0034(reference: string) {
  const w = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  const d1 = (await w.mf.getD1Database("DB")) as unknown as D1Like & { batch(s: unknown[]): Promise<unknown>; prepare(s: string): unknown };
  for (const f of readdirSync(DIR).filter((f) => f.endsWith(".sql") && f < "0034").sort()) {
    const sql = file(f);
    if (sql.length) await d1.batch(sql.map((s) => d1.prepare(s)));
  }
  const db = d1Db(d1);
  await db.run(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms) VALUES (?, 'Legacy', 'resold', 0, 0)`, [ORG]);
  await db.run(`INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms) VALUES ('cre_old', ?, 'credit', 5000000000, ?, 0)`, [ORG, reference]);
  await db.run(`UPDATE orgs SET unassigned_credit = 5000000000, total_credit = 5000000000 WHERE id = ?`, [ORG]);
  const apply0034 = () => d1.batch(file("0034_credit_reference_once.sql").map((s) => d1.prepare(s)));
  return { w, db, apply0034 };
}

test("on D1: 0034 refuses a legacy reference with an embedded NUL, and changes nothing", async () => {
  const { w, db, apply0034 } = await before0034("ab\u0000é");
  try {
    await assert.rejects(apply0034(), /malformed JSON/);
    const index = await db.all(`SELECT 1 FROM sqlite_master WHERE name = 'credit_events_by_org_reference'`);
    assert.equal(index.length, 0, "0034 left nothing behind");
    const kept = await db.all<{ h: string }>(`SELECT hex(reference) AS h FROM credit_events WHERE id = 'cre_old'`);
    assert.deepEqual(kept.map((r) => r.h), ["616200C3A9"], "the stored reference is untouched");
  } finally {
    await w.dispose();
  }
});

test("on D1: a clean ASCII legacy reference is normalized by 0034, and typing it again is a replay", async () => {
  const { w, db, apply0034 } = await before0034(" wire\t 7 ");
  try {
    await apply0034();
    const stored = await db.all<{ r: string }>(`SELECT reference AS r FROM credit_events WHERE id = 'cre_old'`);
    assert.deepEqual(stored.map((x) => x.r), ["WIRE 7"]);
    const o = await addOrgCredit(db, ORG, 5_000_000_000, "wire 7", 1_800_000_000_000);
    assert.equal(o.totalCredit, 5_000_000_000, "$5,000 once, not $10,000");
  } finally {
    await w.dispose();
  }
});

test("on D1: a new credit moves both balances once; an id that names an existing event moves nothing", async () => {
  const { w, db, apply0034 } = await before0034("WIRE 1");
  try {
    await apply0034();
    const bal = async () => (await db.all<{ u: number; t: number }>(`SELECT unassigned_credit AS u, total_credit AS t FROM orgs WHERE id = ?`, [ORG]))[0];
    await addOrgCredit(db, ORG, 7, "WIRE 2", 1_800_000_000_000);
    assert.deepEqual(await bal(), { u: 5_000_000_007, t: 5_000_000_007 }, "the batch's changes() saw its own insert");
    for (const amount of [5_000_000_000, 9]) {
      const r = await db.batch(creditStatements("cre_old", ORG, amount, "WIRE 1", 1_800_000_000_001));
      assert.deepEqual(r.map((x) => x.changes), [0, 0], String(amount));
    }
    assert.deepEqual(await bal(), { u: 5_000_000_007, t: 5_000_000_007 });
  } finally {
    await w.dispose();
  }
});
