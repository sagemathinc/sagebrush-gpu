// The D1 runtime contract for 0027's kept rows (Codex P2 on #125): on the repo's pinned local D1 (Miniflare), a raw
// INSERT OR REPLACE naming a kept row's rowid is refused for the org Customer, the balance transaction and the credit
// event; the kept rows are unchanged; the ordinary writer, given the same payment again, credits nothing more; and an
// insert that lets SQLite choose the rowid (NEW.rowid is -1 in the guard) still works there.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import { d1Db, stmt, type D1Like, type Db } from "./db.ts";
import { creditOrgPayment, recordOrgCustomer } from "./org-payments.ts";

const T = 1_800_000_000_000;
const ORG = `org_${"a".repeat(20)}`;
let mf: StartedWorker;
let db: Db;

before(async () => {
  mf = await startWorker({ entry: "packages/control/src/entry.ts", d1Databases: ["DB"], migrations: { DB: ["packages/control/migrations"] }, bindings: { APP_ORIGIN: "https://gpu.example.com", MACHINE_DOMAIN: "m.example.com" } });
  db = d1Db((await mf.mf.getD1Database("DB")) as unknown as D1Like);
  await db.batch([stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, unassigned_credit, total_credit) VALUES (?, 'Course', 'resold', 0, ?, 0, 0)`, ORG, T)]);
  await recordOrgCustomer(db, ORG, "cus_OrgA", T);
});
after(async () => mf?.dispose());

let n = 0;
const pay = () => creditOrgPayment(db, { eventId: `evt_${++n}d`, type: "payment_intent.succeeded", nowMs: T }, { customerId: "cus_OrgA", kind: "card", stripeKey: "pi_1", txns: [{ id: "txn_1", amountMicros: 100, feeMicros: 3 }], courseFeeMicros: 0, via: "event" });
const one = async <R>(sql: string, ...a: Array<string | number>) => (await db.all<R>(sql, a))[0]!;
const balances = () => one<{ unassigned: number; total: number }>(`SELECT unassigned_credit AS unassigned, total_credit AS total FROM orgs WHERE id = ?`, ORG);

test("D1: no kept row is replaced through its rowid, and the payment still credits once", async () => {
  await pay();
  assert.deepEqual({ ...(await balances()) }, { unassigned: 97, total: 97 });
  const cus = (await one<{ r: number }>(`SELECT rowid AS r FROM stripe_org_customers WHERE org_id = ?`, ORG)).r;
  const txn = (await one<{ r: number }>(`SELECT rowid AS r FROM org_payment_txns WHERE txn_id = 'txn_1'`)).r;
  const cre = (await one<{ r: number }>(`SELECT rowid AS r FROM credit_events WHERE reference = 'stripe:pi_1'`)).r;
  await assert.rejects(db.batch([stmt(`INSERT OR REPLACE INTO stripe_org_customers (rowid, org_id, customer_id, created_ms) VALUES (?, 'org_${"c".repeat(20)}', 'cus_Other', ?)`, cus, T)]), /org Customer row is never replaced/);
  await assert.rejects(db.batch([stmt(`INSERT OR REPLACE INTO org_payment_txns (rowid, txn_id, org_id, stripe_key, amount, fee, created_ms) VALUES (?, 'txn_other', ?, 'pi_other', 5, 0, ?)`, txn, ORG, T)]), /balance transaction row is never replaced/);
  await assert.rejects(db.batch([stmt(`REPLACE INTO credit_events (oid, id, org_id, kind, amount, reference, created_ms) VALUES (?, 'cre_other', ?, 'credit', 1, 'PO 9', ?)`, cre, ORG, T)]), /credit event row is never replaced/);
  assert.equal((await one<{ k: number }>(`SELECT count(*) AS k FROM credit_events WHERE rowid = ? AND reference = 'stripe:pi_1' AND amount = 97`, cre)).k, 1);
  assert.equal((await one<{ k: number }>(`SELECT count(*) AS k FROM org_payment_txns WHERE rowid = ? AND txn_id = 'txn_1'`, txn)).k, 1);
  assert.equal((await one<{ k: number }>(`SELECT count(*) AS k FROM stripe_org_customers WHERE rowid = ? AND customer_id = 'cus_OrgA'`, cus)).k, 1);
  await pay().catch(() => undefined);
  assert.deepEqual({ ...(await balances()) }, { unassigned: 97, total: 97 });
  assert.equal((await one<{ k: number }>(`SELECT count(*) AS k FROM credit_events WHERE kind = 'credit'`)).k, 1);
});

test("D1: no kept row sits at rowid -1 (TESTS H1 on #125), and the writers still work for another organization", async () => {
  const ORG_C = `org_${"c".repeat(20)}`;
  await db.batch([stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, unassigned_credit, total_credit) VALUES (?, 'Other', 'resold', 0, ?, 0, 0)`, ORG_C, T)]);
  await assert.rejects(db.batch([stmt(`INSERT INTO stripe_org_customers (rowid, org_id, customer_id, created_ms) VALUES (-1, ?, 'cus_OrgNeg', ?)`, ORG_C, T)]), /a row's rowid is positive \(stripe_org_customers\)/);
  await assert.rejects(db.batch([stmt(`INSERT INTO org_payment_txns (rowid, txn_id, org_id, stripe_key, amount, fee, created_ms) VALUES (-1, 'txn_neg', ?, 'pi_neg', 10, 0, ?)`, ORG, T)]), /a row's rowid is positive \(org_payment_txns\)/);
  await assert.rejects(db.batch([stmt(`INSERT INTO credit_events (rowid, id, org_id, kind, amount, reference, created_ms) VALUES (-1, 'cre_neg', ?, 'credit', 1, 'PO neg', ?)`, ORG, T)]), /a row's rowid is positive \(credit_events\)/);
  await recordOrgCustomer(db, ORG_C, "cus_OrgC", T);
  await creditOrgPayment(db, { eventId: "evt_c", type: "payment_intent.succeeded", nowMs: T }, { customerId: "cus_OrgC", kind: "card", stripeKey: "pi_c", txns: [{ id: "txn_c", amountMicros: 100, feeMicros: 3 }], courseFeeMicros: 0, via: "event" });
  assert.deepEqual({ ...(await one<{ unassigned: number; total: number }>(`SELECT unassigned_credit AS unassigned, total_credit AS total FROM orgs WHERE id = ?`, ORG_C)) }, { unassigned: 97, total: 97 });
});

test("D1: Codex B09-F1: a 193-character payment key credits (its reference is 0006's full 200), a 194-character one is refused before any write", async () => {
  const ORG_D = `org_${"d".repeat(20)}`;
  await db.batch([stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, unassigned_credit, total_credit) VALUES (?, 'Long', 'resold', 0, ?, 0, 0)`, ORG_D, T)]);
  await recordOrgCustomer(db, ORG_D, "cus_OrgD", T);
  const k193 = "pi_" + "x".repeat(190);
  await creditOrgPayment(db, { eventId: "evt_d1", type: "payment_intent.succeeded", nowMs: T }, { customerId: "cus_OrgD", kind: "card", stripeKey: k193, txns: [{ id: "txn_d1", amountMicros: 100, feeMicros: 3 }], courseFeeMicros: 0, via: "event" });
  assert.deepEqual({ ...(await one<{ total: number }>(`SELECT total_credit AS total FROM orgs WHERE id = ?`, ORG_D)) }, { total: 97 });
  assert.equal((await one<{ n: number }>(`SELECT length(reference) AS n FROM credit_events WHERE org_id = ?`, ORG_D)).n, 200);
  await assert.rejects(creditOrgPayment(db, { eventId: "evt_d2", type: "payment_intent.succeeded", nowMs: T }, { customerId: "cus_OrgD", kind: "card", stripeKey: k193 + "y", txns: [{ id: "txn_d2", amountMicros: 100, feeMicros: 3 }], courseFeeMicros: 0, via: "event" }), /not a Stripe/);
  assert.deepEqual({ ...(await one<{ total: number }>(`SELECT total_credit AS total FROM orgs WHERE id = ?`, ORG_D)) }, { total: 97 });
});
