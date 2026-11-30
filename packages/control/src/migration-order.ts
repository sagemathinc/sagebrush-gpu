// Migration order (the ruling of Nov 28, 2026): D1 applies migrations in name order, and a database that has
// applied later files refuses an earlier one (the D1 scripts' prefix rule). So a change that adds a migration
// must number it strictly above every migration its base already has, and a late one is renumbered before it
// merges; a number below the base's highest is skipped for good. Pure: the CLI (scripts/check-migration-order.ts)
// gives it the file names at the base and at the head.

const NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

/**
 * What is wrong with the migrations a change adds, one line each; empty when it may merge. `edited`: the files the
 * base has whose content the change alters (an applied migration is never changed, SEC's N2 on #143).
 */
export function migrationOrderProblems(base: readonly string[], head: readonly string[], edited: readonly string[] = []): string[] {
  const problems: string[] = [];
  const num = (f: string) => Number(NAME.exec(f)![1]);
  for (const f of head) if (!NAME.test(f)) problems.push(`${f}: not NNNN_name.sql (four digits, then lowercase, digits and _)`);
  const ok = head.filter((f) => NAME.test(f));
  const seen = new Map<number, string>();
  for (const f of ok) {
    const n = num(f);
    if (seen.has(n)) problems.push(`${f}: number ${String(n).padStart(4, "0")} is also ${seen.get(n)}`);
    else seen.set(n, f);
  }
  const baseSet = new Set(base);
  for (const f of base) if (!head.includes(f)) problems.push(`${f}: removed or renamed, but the base has it (an applied migration is never changed)`);
  for (const f of edited) if (baseSet.has(f) && head.includes(f)) problems.push(`${f}: edited, but the base has it (an applied migration is never changed; add a new one)`);
  const highest = Math.max(0, ...base.filter((f) => NAME.test(f)).map(num));
  for (const f of ok.filter((f) => !baseSet.has(f)))
    if (num(f) <= highest) problems.push(`${f}: added at or below the base's highest migration (${String(highest).padStart(4, "0")}); renumber it above, and its PROD-CHECKLIST row`);
  return problems;
}
