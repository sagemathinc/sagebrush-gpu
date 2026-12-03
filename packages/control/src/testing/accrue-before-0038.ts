// The minute-ledger over a schema older than 0038 (no machine_stops, no save_holds), for the tests that fill one
// through the app: accrueAll's own plan and writes, with no stop cap to read (none can exist there).
import type { Db } from "../db.ts";
import { accrualStatements, planAccrual, type LedgerMachine } from "../ledger.ts";

export async function accrueBefore0038(db: Db, nowMs: number): Promise<void> {
  const rows = await db.all<{ machine_id: string; org_id: string; project_id: string; allocation_id: string; billed_through_ms: number; incarnation: number; provider: string; provider_cost_per_hour: number; margin_bps: number; start_ms: number; end_ms: number | null }>(
    `SELECT a.machine_id, p.org_id, m.project_id, m.allocation_id, m.billed_through_ms, a.incarnation, a.provider, a.provider_cost_per_hour, a.margin_bps, a.start_ms, a.end_ms
     FROM machine_accruals a JOIN machines m ON m.id = a.machine_id JOIN projects p ON p.id = m.project_id
     WHERE m.billed_through_ms IS NOT NULL AND (a.end_ms IS NULL OR a.end_ms > m.billed_through_ms) ORDER BY a.machine_id, a.incarnation`,
  );
  const byMachine = new Map<string, LedgerMachine>();
  for (const r of rows) {
    const m = byMachine.get(r.machine_id) ?? { id: r.machine_id, orgId: r.org_id, projectId: r.project_id, allocationId: r.allocation_id, billedThroughMs: r.billed_through_ms, intervals: [] };
    m.intervals.push({ incarnation: r.incarnation, provider: r.provider, providerCostPerHour: r.provider_cost_per_hour, marginBps: r.margin_bps, startMs: r.start_ms, endMs: r.end_ms });
    byMachine.set(r.machine_id, m);
  }
  for (const m of byMachine.values()) await db.batch(accrualStatements(m, planAccrual(m, nowMs), nowMs));
}
