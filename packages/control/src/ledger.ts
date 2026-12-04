// The ledger: per-minute accrual, and the hard-stop check that reads it.
//
// THE LEDGER RULE (the contract's; see the notes in @sbgpu/api budget.ts):
// - One compute entry per machine per UTC minute, keyed (machine, minute), written once
//   the minute has closed and never updated.
// - Its seconds are those of all the machine's accrual intervals in that minute, summed
//   and rounded up once (at most 60): a restart within the minute adds to the same entry.
// - Its rate is PINNED: the rate of the machine's first fragment in that minute. A new
//   placement's rate applies from the next UTC minute.
// - Its charge is entrySplit(pinned rate, seconds, pinned margin).
// Each machine's billed_through_ms (a minute boundary) moves forward in the same
// transaction as its entries, and the unique (machine, minute) index makes a concurrent
// second run of the same minutes fail as a whole.

import {
  LEDGER_MINUTE_SECONDS,
  STORAGE_FINAL_TTL_MAX_MS,
  checkedAdd,
  checkedMul,
  entrySplit,
  isBasisPoints,
  newId,
  reserveSeconds,
  type PriceSplit,
} from "@sbgpu/api";
import { stmt, type Db, type Stmt } from "./db.ts";

const MINUTE_MS = LEDGER_MINUTE_SECONDS * 1000;
/** At most this many minutes per machine per accrual run (a day): an enforced ceiling. */
export const MAX_MINUTES_PER_RUN = 24 * 60;

/** One placement of a machine, with its rate snapshot, while it accrued. */
export interface AccrualInterval {
  incarnation: number;
  provider: string;
  providerCostPerHour: number;
  marginBps: number;
  startMs: number;
  endMs: number | null;
  /**
   * Open, its stop's billing cap (stopCapSql): billed to there at most, however late the provider confirms the end.
   * Absent or null: none.
   */
  capMs?: number | null;
}

export interface LedgerMachine {
  id: string;
  orgId: string;
  projectId: string;
  allocationId: string;
  billedThroughMs: number;
  /** The intervals not yet fully billed, in incarnation order. */
  intervals: AccrualInterval[];
}

export interface PlannedEntry {
  periodStartMs: number;
  seconds: number;
  /** The pinned fragment's placement. */
  provider: string;
  providerCostPerHour: number;
  marginBps: number;
  split: PriceSplit;
}

export interface AccrualPlan {
  entries: PlannedEntry[];
  billedThroughMs: number;
}

const floorMinute = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
const ceilMinute = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

function checkMs(name: string, x: unknown): asserts x is number {
  if (typeof x !== "number" || !Number.isSafeInteger(x) || x < 0) throw new RangeError(`${name} must be a non-negative safe integer, got ${String(x)}`);
}

/** Refuses a machine whose intervals are malformed, unordered, overlapping, or open before the last. */
export function checkLedgerMachine(m: LedgerMachine): void {
  checkMs("billedThroughMs", m.billedThroughMs);
  if (m.billedThroughMs % MINUTE_MS !== 0) throw new RangeError("billedThroughMs is not a minute boundary");
  let prevEnd = -1;
  let prevInc = -1;
  m.intervals.forEach((iv, i) => {
    checkMs(`interval ${i} incarnation`, iv.incarnation);
    checkMs(`interval ${i} startMs`, iv.startMs);
    checkMs(`interval ${i} providerCostPerHour`, iv.providerCostPerHour);
    if (!isBasisPoints(iv.marginBps)) throw new RangeError(`interval ${i} marginBps is invalid`);
    if (iv.incarnation <= prevInc) throw new RangeError("intervals are not in incarnation order");
    if (iv.startMs < prevEnd) throw new RangeError("intervals overlap");
    if (iv.capMs != null) {
      checkMs(`interval ${i} capMs`, iv.capMs);
      if (iv.endMs !== null || iv.capMs < iv.startMs) throw new RangeError("a cap is for an open interval, after its start");
    }
    if (iv.endMs === null) {
      if (i !== m.intervals.length - 1) throw new RangeError("only the last interval may be open");
    } else {
      checkMs(`interval ${i} endMs`, iv.endMs);
      if (iv.endMs < iv.startMs) throw new RangeError("an interval ends before it starts");
      prevEnd = iv.endMs;
    }
    prevInc = iv.incarnation;
  });
}

/** The machine's fragments in the minute starting at `b`, in time order. */
function fragments(intervals: readonly AccrualInterval[], b: number, nowMs: number): Array<{ iv: AccrualInterval; ms: number }> {
  const out: Array<{ iv: AccrualInterval; ms: number }> = [];
  const e = b + MINUTE_MS;
  for (const iv of intervals) {
    const from = Math.max(b, iv.startMs);
    const to = Math.min(e, iv.endMs ?? Math.min(nowMs, iv.capMs ?? nowMs));
    if (to > from) out.push({ iv, ms: to - from });
  }
  return out;
}

/** The entry for one minute's fragments: seconds summed, rounded up once; the first fragment's rate. */
function minuteEntry(b: number, frags: Array<{ iv: AccrualInterval; ms: number }>): PlannedEntry | null {
  if (frags.length === 0) return null;
  let ms = 0;
  for (const f of frags) ms += f.ms;
  // fragments in a minute are disjoint, so ms <= 60_000 and seconds <= 60
  const seconds = Math.ceil(ms / 1000);
  const pin = frags[0]!.iv;
  return {
    periodStartMs: b,
    seconds,
    provider: pin.provider,
    providerCostPerHour: pin.providerCostPerHour,
    marginBps: pin.marginBps,
    split: entrySplit(pin.providerCostPerHour, seconds, pin.marginBps),
  };
}

/** The total a full minute at this placement's rate costs. */
export function fullMinuteCharge(iv: { providerCostPerHour: number; marginBps: number }): number {
  return entrySplit(iv.providerCostPerHour, LEDGER_MINUTE_SECONDS, iv.marginBps).total;
}

/**
 * The entries to write for one machine at `nowMs`: every CLOSED minute (minute end <=
 * now) from billedThroughMs on, up to `maxMinutes` (at most MAX_MINUTES_PER_RUN).
 * Minutes with no accrual get no entry but are passed; billing stops after the end of
 * the last closed interval when no interval is open.
 */
export function planAccrual(m: LedgerMachine, nowMs: number, maxMinutes = MAX_MINUTES_PER_RUN): AccrualPlan {
  checkMs("nowMs", nowMs);
  checkMs("maxMinutes", maxMinutes);
  if (maxMinutes > MAX_MINUTES_PER_RUN) throw new RangeError(`maxMinutes is capped at ${MAX_MINUTES_PER_RUN}`);
  checkLedgerMachine(m);
  const last = m.intervals[m.intervals.length - 1];
  // (an open interval with its stop's cap is billed only through the whole minutes before the cap until closed: the
  // cap's own minute is billed at the close, to the cap, or in full if a hold lifts the cap meanwhile, so a hold
  // committed after this read never loses the rest of that minute (Codex 1 on #248 at b17a134))
  const doneAt = last === undefined ? m.billedThroughMs : last.endMs !== null ? ceilMinute(last.endMs) : last.capMs != null ? Math.max(m.billedThroughMs, floorMinute(last.capMs)) : null;
  const entries: PlannedEntry[] = [];
  let b = m.billedThroughMs;
  for (let n = 0; n < maxMinutes; n++) {
    if (doneAt !== null && b >= doneAt) break;
    if (b + MINUTE_MS > nowMs) break;
    const e = minuteEntry(b, fragments(m.intervals, b, nowMs));
    if (e) entries.push(e);
    b += MINUTE_MS;
  }
  return { entries, billedThroughMs: b };
}

/**
 * Everything still to be charged for a machine with no open interval, independent of the
 * number of minutes: O(k) space and O(k^2) time for k intervals. The boundary minutes
 * (those containing an interval's unaligned start or end, at most 2k) are charged as the
 * ledger will charge them, each looking at every interval; every other minute is a full
 * minute of exactly one interval, counted with a checked multiplication.
 */
export function pendingCharge(m: LedgerMachine): number {
  checkLedgerMachine(m);
  if (m.intervals.some((iv) => iv.endMs === null)) throw new RangeError("pendingCharge needs every interval closed");
  const B = m.billedThroughMs;
  const ivs = m.intervals.filter((iv) => (iv.endMs as number) > B);
  const boundary = new Set<number>();
  let total = 0;
  for (const iv of ivs) {
    const s = Math.max(iv.startMs, B);
    const e = iv.endMs as number;
    if (s % MINUTE_MS !== 0) boundary.add(floorMinute(s));
    if (e % MINUTE_MS !== 0) boundary.add(floorMinute(e));
    // whole minutes inside [s, e) that hold no other fragment
    const full = Math.max(0, (floorMinute(e) - ceilMinute(s)) / MINUTE_MS);
    total = checkedAdd(total, checkedMul(full, fullMinuteCharge(iv)));
  }
  const endAll = Math.max(...ivs.map((iv) => iv.endMs as number), B);
  for (const b of boundary) {
    const e = minuteEntry(b, fragments(ivs, b, endAll));
    if (e) total = checkedAdd(total, e.split.total);
  }
  return total;
}

/**
 * The most the ledger can charge a RUNNING machine for the window of `windowSeconds`
 * from the minute boundary W0: the open placement's rate for minutes after the one it
 * started in; the pinned rate (first fragment's) for that minute; and, for any earlier
 * unbilled minutes (only when accrual has lagged), the highest rate and margin among its
 * unbilled intervals. Each minute is counted as a full minute.
 */
export function runningBound(m: LedgerMachine, w0: number, windowSeconds: number): number {
  checkLedgerMachine(m);
  checkMs("w0", w0);
  checkMs("windowSeconds", windowSeconds);
  if (w0 % MINUTE_MS !== 0) throw new RangeError("w0 is not a minute boundary");
  const open = m.intervals[m.intervals.length - 1];
  if (!open || open.endMs !== null) throw new RangeError("runningBound needs an open interval");
  const n = Math.ceil(windowSeconds / LEDGER_MINUTE_SECONDS);
  const c = floorMinute(open.startMs);
  const pinned = (fragments(m.intervals, c, open.startMs + MINUTE_MS)[0]?.iv ?? open) as AccrualInterval;
  let maxRate = 0;
  let maxBps = 0;
  for (const iv of m.intervals) {
    maxRate = Math.max(maxRate, iv.providerCostPerHour);
    maxBps = Math.max(maxBps, iv.marginBps);
  }
  const idx = (c - w0) / MINUTE_MS; // the window index of minute c (may be < 0 or >= n)
  const nBefore = Math.min(n, Math.max(0, idx));
  const nAt = idx >= 0 && idx < n ? 1 : 0;
  const nAfter = n - nBefore - nAt;
  let t = checkedMul(nBefore, fullMinuteCharge({ providerCostPerHour: maxRate, marginBps: maxBps }));
  t = checkedAdd(t, checkedMul(nAt, fullMinuteCharge(pinned)));
  return checkedAdd(t, checkedMul(nAfter, fullMinuteCharge(open)));
}

// ---------------------------------------------------------------- database

interface IntervalRow {
  machine_id: string;
  org_id: string;
  project_id: string;
  allocation_id: string;
  billed_through_ms: number;
  incarnation: number;
  provider: string;
  provider_cost_per_hour: number;
  margin_bps: number;
  start_ms: number;
  end_ms: number | null;
  amount: number;
  final_save_reserve_minutes: number;
  save_estimate_seconds: number;
  cap_ms: number | null;
}

/** Every machine with unbilled accrual (or only those of one allocation), with its unbilled intervals. */
async function loadUnbilled(db: Db, allocationId?: string): Promise<Array<{ m: LedgerMachine; row: IntervalRow }>> {
  const rows = await db.all<IntervalRow>(
    `SELECT a.machine_id, p.org_id, m.project_id, m.allocation_id, m.billed_through_ms, a.incarnation, a.provider,
       a.provider_cost_per_hour, a.margin_bps, a.start_ms, a.end_ms, al.amount, p.final_save_reserve_minutes,
       m.save_estimate_seconds, CASE WHEN a.end_ms IS NULL THEN ${stopCapSql("a.machine_id", "a.incarnation", "a.start_ms")} END AS cap_ms
     FROM machine_accruals a
     JOIN machines m ON m.id = a.machine_id
     JOIN projects p ON p.id = m.project_id
     JOIN allocations al ON al.id = m.allocation_id
     WHERE m.billed_through_ms IS NOT NULL AND (a.end_ms IS NULL OR a.end_ms > m.billed_through_ms)${allocationId === undefined ? "" : " AND m.allocation_id = ?"}
     ORDER BY a.machine_id, a.incarnation`,
    allocationId === undefined ? [] : [allocationId],
  );
  const byMachine = new Map<string, { m: LedgerMachine; row: IntervalRow }>();
  for (const r of rows) {
    let x = byMachine.get(r.machine_id);
    if (!x) {
      x = {
        m: { id: r.machine_id, orgId: r.org_id, projectId: r.project_id, allocationId: r.allocation_id, billedThroughMs: r.billed_through_ms, intervals: [] },
        row: r,
      };
      byMachine.set(r.machine_id, x);
    }
    x.m.intervals.push({
      incarnation: r.incarnation,
      provider: r.provider,
      providerCostPerHour: r.provider_cost_per_hour,
      marginBps: r.margin_bps,
      startMs: r.start_ms,
      endMs: r.end_ms,
      capMs: r.cap_ms,
    });
  }
  return [...byMachine.values()];
}

/** Open a placement's accrual interval (sets billed-through on the first one). */
export function openAccrual(
  machineId: string,
  iv: { incarnation: number; provider: string; providerCostPerHour: number; marginBps: number; startMs: number },
): Stmt[] {
  return [
    stmt(
      `INSERT INTO machine_accruals (machine_id, incarnation, provider, provider_cost_per_hour, margin_bps, start_ms) VALUES (?, ?, ?, ?, ?, ?)`,
      machineId,
      iv.incarnation,
      iv.provider,
      iv.providerCostPerHour,
      iv.marginBps,
      iv.startMs,
    ),
    stmt(`UPDATE machines SET billed_through_ms = COALESCE(billed_through_ms, ?) WHERE id = ?`, floorMinute(iv.startMs), machineId),
  ];
}

/** The final-save deadline job's period: it runs every minute (the Worker's cron). */
export const SAVE_DEADLINE_TICK_MS = 60_000;

/**
 * Close the open interval of a placement, when the provider confirms the stop: at that time, but never billed past
 * its stop's hour plus one tick (the amended condition 2, Dec 3: a final save in flight at the hour runs at most one
 * tick over), however long the cut and the pod's end then take (a backlog of due machines, the provider's latency).
 * A first save's hold is its own regime (billed to its end, bounded by firstSaveHold), so held, the time stands.
 */
export function closeAccrual(machineId: string, incarnation: number, endMs: number): Stmt[] {
  // (never before the minutes already billed (the minute-ledger stops at the cap's minute, planAccrual), which the
  // close-once trigger requires: else the whole termination batch would fail (TESTS' P1 on #248))
  return [
    stmt(
      `UPDATE machine_accruals SET end_ms = MAX(start_ms, MIN(?, MAX(COALESCE(${stopCapSql("machine_accruals.machine_id", "machine_accruals.incarnation", "machine_accruals.start_ms")}, ?),
         (SELECT billed_through_ms FROM machines WHERE id = machine_accruals.machine_id))))
       WHERE machine_id = ? AND incarnation = ? AND end_ms IS NULL`,
      endMs, endMs, machineId, incarnation,
    ),
  ];
}

/**
 * The billing cap of a machine incarnation's interval, over its columns (SQL), when it was stopped: its stop's hour
 * plus one tick, or, held, its hold's end plus one tick (a hold is billed to its own end, never past it, however late
 * the provider confirms the pod's end: Codex 2 on #276), no earlier than its start; NULL when it wasn't stopped.
 */
export function stopCapSql(machineCol: string, incCol: string, startCol: string): string {
  return `(SELECT MAX(${startCol}, COALESCE((SELECT h.until_ms + ${SAVE_DEADLINE_TICK_MS} FROM save_holds h WHERE h.machine_id = s.machine_id AND h.incarnation = s.incarnation),
      s.at_ms + ${STORAGE_FINAL_TTL_MAX_MS + SAVE_DEADLINE_TICK_MS})) FROM machine_stops s
    WHERE s.machine_id = ${machineCol} AND s.incarnation = ${incCol})`;
}

/** The writes for one machine's plan: its entries and the guarded billed-through move. */
export function accrualStatements(m: LedgerMachine, plan: AccrualPlan, nowMs: number): Stmt[] {
  const stmts = plan.entries.map((e) =>
    stmt(
      `INSERT INTO ledger_entries (id, org_id, project_id, allocation_id, kind, machine_id, provider, period_start_ms,
        seconds, provider_cost_per_hour, margin_bps, provider_cost, margin, total, created_ms)
       VALUES (?, ?, ?, ?, 'compute', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId("ledgerEntry"),
      m.orgId,
      m.projectId,
      m.allocationId,
      m.id,
      e.provider,
      e.periodStartMs,
      e.seconds,
      e.providerCostPerHour,
      e.marginBps,
      e.split.providerCost,
      e.split.margin,
      e.split.total,
      nowMs,
    ),
  );
  stmts.push(
    stmt(`UPDATE machines SET billed_through_ms = ? WHERE id = ? AND billed_through_ms = ?`, plan.billedThroughMs, m.id, m.billedThroughMs),
  );
  return stmts;
}

export interface AccrualReport {
  machines: number;
  entries: number;
  /** Machines whose batch failed (e.g. another run billed the same minutes first) or whose data is malformed. */
  failed: string[];
}

/** Bill every machine's closed minutes up to `nowMs`; each machine in its own transaction. */
export async function accrueAll(db: Db, nowMs: number, maxMinutes = MAX_MINUTES_PER_RUN): Promise<AccrualReport> {
  const report: AccrualReport = { machines: 0, entries: 0, failed: [] };
  for (const { m } of await loadUnbilled(db)) {
    try {
      const plan = planAccrual(m, nowMs, maxMinutes);
      if (plan.billedThroughMs === m.billedThroughMs) continue;
      await db.batch(accrualStatements(m, plan, nowMs));
      report.machines++;
      report.entries += plan.entries.length;
    } catch {
      report.failed.push(m.id);
    }
  }
  return report;
}

export interface HardStopOptions {
  checkIntervalSeconds: number;
  safetySeconds: number;
}

export interface HardStop {
  allocationId: string;
  machineIds: string[];
  /** Null when the figures couldn't be computed (the stop is then fail-closed). */
  unspent: number | null;
  threshold: number | null;
}

/**
 * A machine whose open interval has its stop's billing cap (stopCapSql) can be charged no further than the cap: for
 * the money reckonings it is as if ended there (its exact pending charge), never a running machine (Codex 6 on #248).
 * Others as they are.
 */
export function asOfCap(m: LedgerMachine): LedgerMachine {
  const last = m.intervals.at(-1);
  if (!last || last.endMs !== null || last.capMs == null) return m;
  return { ...m, intervals: [...m.intervals.slice(0, -1), { ...last, endMs: last.capMs, capMs: null }] };
}

/**
 * Whether a machine is reckoned as ended at its stop's billing cap for money at `nowMs`: its open interval has a cap
 * and the cap has passed. Before the cap it still accrues, so it is running (as on main). The ONE rule the reads
 * (admission's money, the hold's cover) and admission's guarded write share (Codex on #248 at ba57201).
 */
export function pastCap(m: LedgerMachine, nowMs: number): boolean {
  const last = m.intervals.at(-1);
  return last !== undefined && last.endMs === null && last.capMs != null && last.capMs <= nowMs;
}

/** pastCap in SQL, over an open interval's columns (one param: now): 1 when its cap has passed, else 0. */
export function pastCapSql(machineCol: string, incCol: string, startCol: string): string {
  return `COALESCE(${stopCapSql(machineCol, incCol, startCol)} <= ?, 0)`;
}
const isRunning = (m: LedgerMachine) => m.intervals.at(-1)?.endMs === null;

/**
 * How long from `nowMs` what an allocation has left covers its running machines, at their open placements' rates,
 * in whole minutes (ms; 0 when nothing is left), with what they cost an hour together, reckoned as findHardStops does: its amount less what's billed,
 * every ended interval's pending charge and the running machines' unbilled time to now (each minute in full).
 * Throws when it can't be reckoned, or when `runningId` (the held machine) isn't among the running ones: the caller
 * fails closed. (The first-save hold's money bound, commands.ts.)
 */
export async function allocationCoverMs(db: Db, allocationId: string, nowMs: number, runningId?: string): Promise<{ coverMs: number; perHour: number }> {
  // (the machine about to be held is reckoned running: its hold, written next, lifts its cap. Another stopped one is
  // reckoned as ended at its cap only once the cap has passed; before it, it still accrues, so it is running, as on
  // main, never its whole remaining hour reserved up front (Codex on #248 at 7542ab7; as admission, TESTS at 822b681))
  const list = (await loadUnbilled(db, allocationId)).map((x) => ({ ...x, m: x.m.id !== runningId && pastCap(x.m, nowMs) ? asOfCap(x.m) : x.m }));
  const amount = list[0]?.row.amount ?? (await db.all<{ amount: number }>(`SELECT amount FROM allocations WHERE id = ?`, [allocationId]))[0]?.amount;
  if (amount === undefined) throw new RangeError("no such allocation");
  const spent = (await db.all<{ spent: number | null }>(`SELECT SUM(total) AS spent FROM ledger_entries WHERE allocation_id = ?`, [allocationId]))[0]?.spent ?? 0;
  const running = list.filter((x) => isRunning(x.m));
  if (runningId !== undefined && !running.some((x) => x.m.id === runningId)) throw new RangeError("the machine isn't accruing");
  let owed = spent;
  for (const x of list) if (!isRunning(x.m)) owed = checkedAdd(owed, pendingCharge(x.m));
  let perMinute = 0;
  if (running.length > 0) {
    const w0 = Math.min(...running.map((x) => x.m.billedThroughMs));
    const unbilled = Math.ceil((nowMs - w0) / 1000);
    checkMs("unbilled", unbilled);
    for (const x of running) {
      owed = checkedAdd(owed, runningBound(x.m, w0, unbilled));
      perMinute = checkedAdd(perMinute, fullMinuteCharge(x.m.intervals.at(-1)!));
    }
  }
  const unspent = checkedAdd(amount, -owed);
  const perHour = checkedMul(perMinute, 60);
  if (unspent <= 0) return { coverMs: 0, perHour };
  if (perMinute === 0) return { coverMs: Number.MAX_SAFE_INTEGER, perHour };
  return { coverMs: Math.min(Number.MAX_SAFE_INTEGER, Math.floor(unspent / perMinute) * MINUTE_MS), perHour };
}

/**
 * The allocations whose running machines must stop now (saving first). For each
 * allocation with a running machine:
 *   unspent = amount - its ledger entries - the exact pending charge of its machines
 *             with no open interval (pendingCharge);
 *   threshold = the sum of runningBound over its running machines, for the window from
 *             the oldest billed boundary among them of unbilled + check + safety +
 *             reserve seconds (the contract's hard-stop periods);
 *   stop when unspent < threshold.
 * Any invalid figure or overflow stops the allocation (fail closed).
 */
export async function findHardStops(db: Db, nowMs: number, opts: HardStopOptions): Promise<HardStop[]> {
  const byAllocation = new Map<string, Array<{ m: LedgerMachine; row: IntervalRow }>>();
  for (const x of await loadUnbilled(db)) {
    const list = byAllocation.get(x.m.allocationId) ?? [];
    list.push(x);
    byAllocation.set(x.m.allocationId, list);
  }
  const stops: HardStop[] = [];
  for (const [allocationId, list] of byAllocation) {
    // (every open interval may be stopped; one past its stop's cap counts only what's left to the cap, Codex 6 on #248)
    const open = list.filter((x) => isRunning(x.m));
    if (open.length === 0) continue;
    const running = open.filter((x) => asOfCap(x.m) === x.m);
    let unspent: number | null = null;
    let threshold: number | null = null;
    let stop = true;
    try {
      const spentRows = await db.all<{ spent: number | null }>(`SELECT SUM(total) AS spent FROM ledger_entries WHERE allocation_id = ?`, [allocationId]);
      let pending = 0;
      for (const x of list) if (!isRunning(x.m)) pending = checkedAdd(pending, pendingCharge(x.m));
      const amount = list[0]!.row.amount;
      // refunds can make spent negative, so the subtraction is checked too: a result past
      // the safe range lands in the fail-closed path below
      unspent = checkedAdd(amount, -checkedAdd(spentRows[0]?.spent ?? 0, pending));
      // (the window from the running machines' oldest billed boundary: a capped one's own is behind theirs, and its
      // charge is counted to its cap below)
      const w0 = Math.min(...(running.length > 0 ? running : open).map((x) => x.m.billedThroughMs));
      const unbilled = Math.ceil((nowMs - w0) / 1000);
      // (the final-save reserve is the running machines': a capped one's own save is already under way, its charge
      // counted below; its estimate never widens another's window, Codex 3 on #248 at e137d5b)
      const reserve = reserveSeconds(list[0]!.row.final_save_reserve_minutes, Math.max(0, ...(running.length > 0 ? running : open).map((x) => x.row.save_estimate_seconds)));
      let window = 0;
      for (const [name, v] of [["unbilled", unbilled], ["check", opts.checkIntervalSeconds], ["safety", opts.safetySeconds], ["reserve", reserve]] as const) {
        checkMs(name, v);
        window = checkedAdd(window, v);
      }
      let t = 0;
      for (const x of running) t = checkedAdd(t, runningBound(x.m, w0, window));
      // (a capped one: what it can still be charged in the same window, never past its cap: the smaller of the two, so a
      // save just begun counts the window, not the whole hour to its cap; Codex 1 on #248 at e137d5b)
      // (counted from its own billed boundary, which may lag the running machines' w0 (an accrual that failed): the
      // minutes it already owes are counted too, never only the window from w0; Codex on #248 at 3f23149, SEC's N5)
      for (const x of open) {
        if (running.includes(x)) continue;
        const own = checkedAdd(window, Math.max(0, Math.ceil((w0 - x.m.billedThroughMs) / 1000)));
        t = checkedAdd(t, Math.min(runningBound(x.m, x.m.billedThroughMs, own), pendingCharge(asOfCap(x.m))));
      }
      threshold = t;
      stop = unspent < threshold;
    } catch {
      stop = true;
    }
    if (stop) stops.push({ allocationId, machineIds: open.map((x) => x.m.id), unspent, threshold });
  }
  return stops;
}
