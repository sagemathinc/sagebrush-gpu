// A Db over node:sqlite, for tests: the same SQL as D1 (both are SQLite), with batches
// in a transaction, and D1's limit of 100 SQL variables (bound parameters) per statement,
// set in SQLite itself (node:sqlite's default is 32,766), so a query that would fail on D1
// fails here too, at prepare, with SQLite's own "too many SQL variables".

import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db, SqlValue, Stmt } from "../db.ts";

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
}

/** One migration file in one transaction, as D1 runs it (so PRAGMA defer_foreign_keys holds to its end). */
function applyMigration(raw: DatabaseSync, file: string): void {
  raw.exec("BEGIN");
  try {
    raw.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
    raw.exec("COMMIT");
  } catch (e) {
    raw.exec("ROLLBACK");
    throw e;
  }
}

/**
 * The migrations from `at` on (a file name prefix), up to but not including `before` if given, each in its own
 * transaction: the rest of a `before` database. An upgrade test of one migration passes both, so a later
 * migration never changes what it compares.
 */
export function applyMigrationsFrom(raw: DatabaseSync, at: string, before?: string): void {
  for (const f of migrationFiles()) if (f >= at && (before === undefined || f < before)) applyMigration(raw, f);
}

/** D1's limit: SQL variables (bound parameters) in one statement. */
export const D1_MAX_VARIABLES = 100;

/** D1's limit: bytes in one LIKE or GLOB pattern (a longer one fails with "LIKE or GLOB pattern too complex"). */
export const D1_MAX_PATTERN_BYTES = 50;

export interface TestDb extends Db {
  raw: DatabaseSync;
}

/**
 * A fresh database with every migration applied. `upgrade` tests a migration over existing
 * data: the files before `upgrade.at` (a file name prefix such as "0006") are applied, then
 * `seed` runs on that older schema, then the rest. `before` stops short: only the files before it
 * are applied, so a test can fill the older schema through the app and then apply the rest itself
 * (applyMigrationsFrom). Each file runs in its own transaction, as D1 runs a migration.
 *
 * The database has D1's limits, so a statement D1 can't run fails here too. `longPatterns` lifts the pattern
 * limit, only for a test that fills a schema from before 0032 (whose area-key CHECKs D1 can't evaluate).
 */
export function sqliteDb(o: { upgrade?: { at: string; seed(raw: DatabaseSync): void }; before?: string; longPatterns?: true } = {}): TestDb {
  const raw = new DatabaseSync(":memory:", { limits: { variableNumber: D1_MAX_VARIABLES, ...(o.longPatterns ? {} : { likePatternLength: D1_MAX_PATTERN_BYTES }) } });
  raw.exec("PRAGMA foreign_keys = ON");
  let seeded = false;
  for (const f of migrationFiles()) {
    if (o.before !== undefined && f >= o.before) break;
    if (o.upgrade && !seeded && f >= o.upgrade.at) {
      o.upgrade.seed(raw);
      seeded = true;
    }
    applyMigration(raw, f);
  }
  if (o.upgrade && !seeded) throw new Error(`no migration at or after ${o.upgrade.at}`);
  return {
    raw,
    async all<T>(sql: string, params: SqlValue[] = []) {
      return raw.prepare(sql).all(...params) as T[];
    },
    async run(sql: string, params: SqlValue[] = []) {
      return { changes: Number(raw.prepare(sql).run(...params).changes) };
    },
    async batch(stmts: Stmt[]) {
      raw.exec("BEGIN");
      try {
        const out: { changes: number }[] = [];
        for (const s of stmts) out.push({ changes: Number(raw.prepare(s.sql).run(...s.params).changes) });
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
