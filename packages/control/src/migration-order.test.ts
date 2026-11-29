// Migration order (migration-order.ts): a change adds migrations only above its base's highest, renames or
// removes none, and keeps names well formed and numbers unique. The repo's own migrations pass as a whole.
import { test } from "node:test";
import assert from "node:assert/strict";
import { migrationOrderProblems } from "./migration-order.ts";
import { migrationFiles } from "./testing/sqlite.ts";

const BASE = ["0001_ledger.sql", "0028_pending_checks.sql", "0032_d1_patterns.sql"];

test("a migration added above the base's highest may merge; gaps below are fine", () => {
  assert.deepEqual(migrationOrderProblems(BASE, [...BASE, "0033_rowid_kept.sql"]), []);
  assert.deepEqual(migrationOrderProblems(BASE, [...BASE, "0033_a.sql", "0034_b.sql"]), []);
  assert.deepEqual(migrationOrderProblems(BASE, BASE), []);
  assert.deepEqual(migrationOrderProblems([], ["0001_ledger.sql"]), []);
});

test("a late migration (at or below the base's highest) is refused, however far below", () => {
  assert.deepEqual(migrationOrderProblems(BASE, [...BASE, "0029_credit_reference_once.sql"]), [
    "0029_credit_reference_once.sql: added at or below the base's highest migration (0032); renumber it above, and its PROD-CHECKLIST row",
  ]);
  assert.equal(migrationOrderProblems(BASE, [...BASE, "0032_other.sql"]).length, 2, "the same number as the highest: below, and a duplicate");
  assert.match(migrationOrderProblems(BASE, [...BASE, "0002_early.sql"])[0]!, /at or below the base's highest/);
});

test("an applied migration is never renamed or removed, names are NNNN_name.sql, numbers are unique", () => {
  assert.match(migrationOrderProblems(BASE, ["0001_ledger.sql", "0032_d1_patterns.sql"]).join("\n"), /0028_pending_checks\.sql: removed or renamed/);
  assert.match(migrationOrderProblems(BASE, [...BASE, "33_short.sql"]).join("\n"), /not NNNN_name\.sql/);
  assert.match(migrationOrderProblems(BASE, [...BASE, "0033_Upper.sql"]).join("\n"), /not NNNN_name\.sql/);
  assert.match(migrationOrderProblems(BASE, [...BASE, "0033_a.sql", "0033_b.sql"]).join("\n"), /number 0033 is also 0033_a\.sql/);
});

test("an applied migration is never edited (SEC's N2 on #143); a new one's content is the change's own", () => {
  assert.match(migrationOrderProblems(BASE, BASE, ["0028_pending_checks.sql"]).join("\n"), /0028_pending_checks\.sql: edited, but the base has it/);
  assert.deepEqual(migrationOrderProblems(BASE, [...BASE, "0033_new.sql"], []), []);
});

test("the repo's migrations, as a whole, have unique well-formed numbers", () => {
  const files = migrationFiles().map((p) => p.split("/").pop()!);
  assert.ok(files.length > 0);
  assert.deepEqual(migrationOrderProblems([], files), []);
});
