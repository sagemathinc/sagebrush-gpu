// The kept-row rule (0033, from the Codex P2 on #125 and SEC's H1/H2 on #143), read from a database's own schema so
// the same check runs on node:sqlite and on D1. A kept table refuses DELETE (a BEFORE DELETE abort), but a delete
// made by conflict resolution (INSERT OR REPLACE, REPLACE, UPDATE OR REPLACE) fires no trigger. So every kept table
// must refuse each way a statement can meet a kept row's identity:
// - its rowid, on insert: a BEFORE INSERT guard (NEW.rowid is -1 for an insert that lets SQLite choose), and an AFTER
//   INSERT guard keeping rowids positive; or, when the rowid is an INTEGER PRIMARY KEY k, a guard on NEW.k and an AFTER
//   INSERT guard keeping k positive (NEW.k is -1 for an auto insert in a BEFORE trigger, AUTOINCREMENT or not);
// - each declared unique key (a PRIMARY KEY or UNIQUE constraint, or a unique index, partial or on expressions), on
//   insert: a guard refusing when a row has the key, unless an older reviewed trigger already refuses it (COVERED);
// - unless the table refuses every update: its rowid on update (never changes), and each unique key on update (no
//   other row has the new key).
// The key and update guards' text is generated here (keyGuards), 0033 carries exactly that text, and the rule checks
// it is present verbatim.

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

/** One unique key of a table: its index's name, its terms (columns or expressions, as written) and a partial WHERE. */
export interface Key {
  index: string;
  terms: string[];
  where: string | null;
}

/** The database's indexes for a table, as PRAGMA index_list and index_xinfo give them. */
export interface IndexReader {
  list(table: string): readonly { name: string; unique: number }[];
  terms(index: string): readonly string[];
}

/**
 * Keys already refused by an older reviewed trigger (named here), which a new guard must not pre-empt: triggers
 * fire newest first, and these tables' writers use INSERT OR IGNORE with a replay trigger (RAISE(IGNORE)) and a
 * conflict trigger (RAISE(ABORT)), so a new guard would refuse their replays or hide their conflicts.
 */
export const COVERED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  allocations: { "id": "allocations_never_replaced", "id, project_id": "allocations_never_replaced", "project_id, holder_kind, holder_id": "allocations_never_replaced" },
  balance_entries: { "kind, stripe_key": "balance_entries_conflict", "kind, ref": "balance_entries_conflict" },
  stripe_customers: { "iss, sub": "stripe_customers_conflict", "customer_id": "stripe_customers_conflict" },
  stripe_events: { "event_id": "stripe_events_conflict" },
  // (0027's tables: their replay and conflict triggers refuse every key, and credit_events' reserved references are
  // refused by credit_events_never_replaced, as SEC verified on #125)
  // (and 0039's one credit per organization and reference: credit_events_reference_once refuses it)
  credit_events: { "reference": "credit_events_never_replaced", "org_id, reference": "credit_events_reference_once" },
  org_payment_txns: { "txn_id": "org_payment_txns_conflict" },
  org_payments: { "kind, stripe_key": "org_payments_conflict" },
  stripe_org_customers: { "org_id": "stripe_org_customers_conflict", "customer_id": "stripe_org_customers_conflict" },
};

// (whitespace folded, and the final semicolon dropped: sqlite_master keeps a statement without it)
const flat = (s: string) => s.replace(/\s+/g, " ").trim().replace(/;$/, "");
const aborts = (s: string) => /\bBEGIN SELECT RAISE\(ABORT, '[^']/i.test(flat(s));

/** The kept tables, by name, in order. */
export function keptTables(schema: readonly SchemaRow[]): string[] {
  const t = schema.filter((r) => r.type === "trigger" && r.sql && /\bBEFORE DELETE ON\b/i.test(flat(r.sql)) && aborts(r.sql)).map((r) => r.tbl_name);
  return [...new Set(t)].sort();
}

/** Split a list at its top-level commas. */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim() !== "") out.push(cur.trim());
  return out;
}

/** A unique index's terms and WHERE from its CREATE text (an explicit index), or null for an automatic one. */
function parseIndex(sql: string | null): { terms: string[]; where: string | null } | null {
  if (!sql) return null;
  const s = flat(sql);
  const on = /\bON \w+ ?\(/i.exec(s);
  if (!on) return null;
  let i = on.index + on[0].length;
  let depth = 1;
  const start = i;
  for (; i < s.length && depth > 0; i++) {
    if (s[i] === "(") depth++;
    if (s[i] === ")") depth--;
  }
  const terms = splitTop(s.slice(start, i - 1));
  const where = /^WHERE (.+)$/i.exec(s.slice(i).trim());
  return { terms, where: where ? where[1]!.trim() : null };
}

/** Every unique key of a table (its INTEGER PRIMARY KEY, the rowid, is not one: the rowid guards cover it). */
export function uniqueKeys(table: string, schema: readonly SchemaRow[], idx: IndexReader): Key[] {
  const keys: Key[] = [];
  for (const ix of idx.list(table)) {
    if (!ix.unique) continue;
    const parsed = parseIndex(schema.find((r) => r.type === "index" && r.name === ix.name)?.sql ?? null);
    keys.push(parsed ? { index: ix.name, ...parsed } : { index: ix.name, terms: [...idx.terms(ix.name)], where: null });
  }
  return keys.sort((a, b) => a.terms.join(", ").localeCompare(b.terms.join(", ")) || (a.where ?? "").localeCompare(b.where ?? ""));
}

/** The term with each of the table's columns read from NEW (outside string literals). */
function onNew(term: string, columns: readonly Column[]): string {
  const names = new Set(columns.map((c) => c.name));
  return term
    .split(/('(?:[^']|'')*')/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/(?<![.\w])([A-Za-z_]\w*)\b(?!\s*\()/g, (m) => (names.has(m) ? `NEW.${m}` : m))))
    .join("");
}

/** A trigger name for a key: the explicit index's name, or the table and its terms. */
function keyName(table: string, k: Key): string {
  if (!k.index.startsWith("sqlite_autoindex_")) return k.index;
  return `${table}_${k.terms.join("_").replace(/[^A-Za-z0-9]+/g, "_").replace(/_+$/, "")}`;
}

/** Whether the table refuses every update (an unconditional BEFORE UPDATE abort: no column list, no WHEN). */
export function refusesEveryUpdate(table: string, schema: readonly SchemaRow[]): boolean {
  const re = new RegExp(`\\bBEFORE UPDATE ON ${table} BEGIN SELECT RAISE\\(ABORT, '`, "i");
  return schema.some((r) => r.type === "trigger" && r.tbl_name === table && r.sql !== null && re.test(flat(r.sql)));
}

/** The key and update guards a kept table must have, as the exact CREATE TRIGGER text 0033 carries. */
export function keyGuards(table: string, columns: readonly Column[], keys: readonly Key[], everyUpdateRefused: boolean, withoutRowid = false): string[] {
  const out: string[] = [];
  // ("another row": by rowid, or, without one, by the primary key, which an update guard keeps fixed)
  const pk = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  const other = withoutRowid ? `NOT (${pk.map((c) => `${c} = OLD.${c}`).join(" AND ")})` : "rowid <> OLD.rowid";
  const quoted = (s: string) => s.replace(/'/g, "''");
  for (const k of keys) {
    const name = keyName(table, k);
    // (the message names the key, as the UNIQUE error it pre-empts did: writers map it, as teams.ts maps teams_live_name)
    const label = quoted(`${name}: ${k.terms.join(", ")}`);
    const meet = k.terms.map((t) => `${t} = ${onNew(t, columns)}`).join(" AND ") + (k.where ? ` AND (${k.where})` : "");
    const when = k.where ? `(${onNew(k.where, columns)}) AND ` : "";
    if (!COVERED[table]?.[k.terms.join(", ")])
      out.push(`CREATE TRIGGER ${name}_kept BEFORE INSERT ON ${table}\nWHEN ${when}EXISTS (SELECT 1 FROM ${table} WHERE ${meet})\nBEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (${label})'); END;`);
    if (!everyUpdateRefused)
      out.push(`CREATE TRIGGER ${name}_moved BEFORE UPDATE ON ${table}\nWHEN ${when}EXISTS (SELECT 1 FROM ${table} WHERE ${meet} AND ${other})\nBEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (${label})'); END;`);
  }
  if (!everyUpdateRefused && withoutRowid)
    out.push(`CREATE TRIGGER ${table}_key_fixed BEFORE UPDATE ON ${table} WHEN ${pk.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(" OR ")}\nBEGIN SELECT RAISE(ABORT, 'a row''s primary key never changes (${table})'); END;`);
  else if (!everyUpdateRefused)
    out.push(`CREATE TRIGGER ${table}_rowid_fixed BEFORE UPDATE ON ${table} WHEN NEW.rowid IS NOT OLD.rowid\nBEGIN SELECT RAISE(ABORT, 'a row''s rowid never changes (${table})'); END;`);
  return out;
}

/** What the rule finds missing, one line per guard; empty when every kept table is guarded. */
export function keptRowProblems(schema: readonly SchemaRow[], columns: (table: string) => readonly Column[], idx: IndexReader): string[] {
  const problems: string[] = [];
  const have = new Set(schema.filter((r) => r.type === "trigger" && r.sql).map((r) => flat(r.sql!)));
  const named = new Set(schema.filter((r) => r.type === "trigger").map((r) => r.name));
  for (const t of keptTables(schema)) {
    const table = schema.find((r) => r.type === "table" && r.name === t);
    if (!table?.sql) {
      problems.push(`${t}: no table`);
      continue;
    }
    const cols = columns(t);
    const triggers = schema.filter((r) => r.type === "trigger" && r.tbl_name === t && r.sql).map((r) => flat(r.sql!));
    const pk = cols.filter((c) => c.pk > 0);
    const withoutRowid = /\bWITHOUT ROWID\b/i.test(flat(table.sql));
    if (withoutRowid) {
      // (no rowid: its key is its only identity, guarded below)
    } else if (pk.length === 1 && pk[0]!.type.toUpperCase() === "INTEGER") {
      const k = pk[0]!.name;
      const meets = new RegExp(`\\bWHERE ${k} = NEW\\.${k}\\)`, "i");
      if (!triggers.some((s) => /\bBEFORE INSERT ON\b/i.test(s) && aborts(s) && meets.test(s))) problems.push(`${t}: no BEFORE INSERT guard on its key ${k}`);
      // (an auto insert sees NEW.<key> as -1 in a BEFORE trigger, AUTOINCREMENT or not: no row may sit at a key <= 0)
      if (!triggers.some((s) => /\bAFTER INSERT ON\b/i.test(s) && new RegExp(`\\bWHEN NEW\\.${k} <= 0\\b`, "i").test(s) && aborts(s))) problems.push(`${t}: no AFTER INSERT guard keeping its key ${k} positive`);
    } else {
      if (!triggers.some((s) => /\bBEFORE INSERT ON\b/i.test(s) && aborts(s) && new RegExp(`\\bWHEN EXISTS \\(SELECT 1 FROM ${t} WHERE rowid = NEW\\.rowid\\)`, "i").test(s)))
        problems.push(`${t}: no BEFORE INSERT guard on its rowid`);
      if (!triggers.some((s) => /\bAFTER INSERT ON\b/i.test(s) && /\bWHEN NEW\.rowid <= 0\b/i.test(s) && aborts(s))) problems.push(`${t}: no AFTER INSERT guard keeping its rowid positive`);
    }
    const keys = uniqueKeys(t, schema, idx);
    for (const k of keys) {
      const by = COVERED[t]?.[k.terms.join(", ")];
      if (by && !named.has(by)) problems.push(`${t}: key (${k.terms.join(", ")}) is listed as covered by ${by}, which doesn't exist`);
    }
    for (const g of keyGuards(t, cols, keys, refusesEveryUpdate(t, schema), withoutRowid))
      if (!have.has(flat(g))) problems.push(`${t}: missing ${/^CREATE TRIGGER (\w+)/.exec(g)![1]}`);
  }
  return problems;
}
