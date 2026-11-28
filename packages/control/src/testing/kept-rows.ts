// The kept-row rule (0033, from the Codex P2 on #125), read from a database's own schema so the same check runs on
// node:sqlite and on D1: every kept table (one with a BEFORE DELETE trigger that aborts) must refuse an insert that
// names a kept row's identity, since REPLACE's delete fires no trigger:
// - a table whose rowid is implicit: a BEFORE INSERT trigger refusing NEW.rowid when a row has it, and an AFTER
//   INSERT trigger refusing NEW.rowid <= 0 (so no row sits at -1, the rowid an auto insert sees);
// - a table whose rowid is its INTEGER PRIMARY KEY k: a BEFORE INSERT trigger refusing when a row has NEW.k;
// - a WITHOUT ROWID table: nothing more (its key is its only identity).

export interface SchemaRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

export interface Column {
  name: string;
  type: string;
  pk: number;
}

const flat = (s: string) => s.replace(/\s+/g, " ");
const aborts = (s: string) => /\bBEGIN SELECT RAISE\(ABORT, '[^']/i.test(flat(s));

/** The kept tables, by name, in order. */
export function keptTables(schema: readonly SchemaRow[]): string[] {
  const t = schema.filter((r) => r.type === "trigger" && r.sql && /\bBEFORE DELETE ON\b/i.test(flat(r.sql)) && aborts(r.sql)).map((r) => r.tbl_name);
  return [...new Set(t)].sort();
}

/** What the rule finds missing, one line per table; empty when every kept table is guarded. */
export function keptRowProblems(schema: readonly SchemaRow[], columns: (table: string) => readonly Column[]): string[] {
  const problems: string[] = [];
  for (const t of keptTables(schema)) {
    const table = schema.find((r) => r.type === "table" && r.name === t);
    if (!table?.sql) {
      problems.push(`${t}: no table`);
      continue;
    }
    if (/\bWITHOUT ROWID\b/i.test(flat(table.sql))) continue;
    const triggers = schema.filter((r) => r.type === "trigger" && r.tbl_name === t && r.sql).map((r) => flat(r.sql!));
    const before = triggers.filter((s) => /\bBEFORE INSERT ON\b/i.test(s) && aborts(s));
    const pk = columns(t).filter((c) => c.pk > 0);
    if (pk.length === 1 && pk[0]!.type.toUpperCase() === "INTEGER") {
      const k = pk[0]!.name;
      const meets = new RegExp(`\\bWHERE ${k} = NEW\\.${k}\\)`, "i");
      if (!before.some((s) => meets.test(s))) problems.push(`${t}: no BEFORE INSERT guard on its key ${k}`);
      continue;
    }
    if (!before.some((s) => new RegExp(`\\bWHEN EXISTS \\(SELECT 1 FROM ${t} WHERE rowid = NEW\\.rowid\\)`, "i").test(s))) problems.push(`${t}: no BEFORE INSERT guard on its rowid`);
    if (!triggers.some((s) => /\bAFTER INSERT ON\b/i.test(s) && /\bWHEN NEW\.rowid <= 0\b/i.test(s) && aborts(s))) problems.push(`${t}: no AFTER INSERT guard keeping its rowid positive`);
  }
  return problems;
}
