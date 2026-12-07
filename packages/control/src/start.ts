// Starting a machine: admission and the machines row (start-admission design r3, SEC and LIMITS
// clear; new machines only; BYOK row 4: a byok organization starts on its own checked key). The container start path calls admitStart before its
// launch intent; it ends a start that never came up with abandonStart / failStartStmts, and the
// scheduler ends one whose intent never came (failStaleStarts).
//
// admitStart is one consistent read, then one guarded batch:
// - Who: the session's user's active member row in the project (never a member the caller
//   names), within the project's dates; for a team payer, their current team.
// - The offer: one control's start path listed from the provider in this same request, at most
//   60 s old by control's clock, of exactly the requested GPU type and count. Its provider, GPU
//   type, count, data center and cost are pinned on the row, and the launch is built from them.
// - The account: control decides from the organization's billing mode, never the request. Resold: ours, account
//   'platform'. Byok: the organization's own key for the offer's provider, checked 'ok' (credentialUnusable
//   otherwise), pinned on the launch by id and version (0042); never ours.
// - The price: the all-in full-minute price (entrySplit for 60 s, times 60) at the margin control
//   resolves (the project's override, else the org's) must not exceed the policy's
//   maxPricePerHour, nor the caller's quote ceiling.
// - Money: the allocation's commitments are its accruing machines (each at the highest rate
//   among its unbilled intervals) and every admitted machine still starting with no accrual for
//   its incarnation, at its admitted rate (a pending liability). The hard stop over the
//   commitments refuses first (budgetExhausted); then canStartWithin (allocationTooLow). Both
//   fail closed. The money is read in one statement, so it is one snapshot.
// - The write: the allocation's start_version compare-and-swap, then the machine in 'starting'
//   with its area keys, its admitted facts and rate, only while no restore claims either key
//   and the member (and team) are still as read; each followed by the abort guard. So of two
//   admissions that read the same state one commits, and every committed one is counted by
//   every later read until its accrual opens (counted through its interval, never twice) or it
//   leaves 'starting'.

import {
  DEFAULT_POLICY,
  STOCK_LEVELS,
  canStartWithin,
  checkedMul,
  entrySplit,
  isGpuTypeId,
  isProviderId,
  mergePolicy,
  newId,
  reserveSeconds,
  shouldHardStop,
  type CountryCode,
  type MeteredMachine,
  type Offer,
  type ProjectPolicy,
  type ProviderId,
} from "@sbgpu/api";
import { countryAllowed, localityFor } from "@sbgpu/providers";
import type { Db, SqlValue, Stmt } from "./db.ts";
import { stmt } from "./db.ts";
import { asOfCap, pastCap, pastCapSql, pendingCharge, stopCapSql, type LedgerMachine } from "./ledger.ts";

/** How old an offer may be (control's clock) and still be admitted. */
export const OFFER_FRESH_MS = 60_000;
/** A start whose launch intent hasn't come this long after admission is failed (its liability released). */
export const START_INTENT_GRACE_MS = 120_000;
/** The hard stop's periods: until the next check, and the margin for a late check or a slow stop. */
export const HARD_STOP_PERIODS = Object.freeze({ checkIntervalSeconds: 60, safetySeconds: 60 });
/** The stale cleanup's rows per run, at most. */
export const STALE_START_BATCH = 100;

const MINUTE_MS = 60_000;
const DATA_CENTER = /^[A-Za-z0-9._-]{1,64}$/;
const COST_MAX = 1_000_000_000;

/**
 * Whether an offer's own facts are ones admission accepts: a provider with a launch path (not Vast
 * yet), a well-formed data center, a cost within admission's bounds, a GPU type and count. Placement
 * lists only such offers, so it never ranks one that admission would refuse as offerMismatch.
 */
export function offerAdmissible(o: unknown): o is Offer {
  if (typeof o !== "object" || o === null) return false;
  const x = o as Record<string, unknown>;
  return (
    isProviderId(x.provider) && x.provider !== "vast" &&
    typeof x.dataCenter === "string" && DATA_CENTER.test(x.dataCenter) &&
    isCount(x.providerCostPerHour) && x.providerCostPerHour <= COST_MAX &&
    isGpuTypeId(x.gpuType) && Number.isSafeInteger(x.gpuCount) && (x.gpuCount as number) >= 1 && (x.gpuCount as number) <= 64 &&
    typeof x.country === "string" && (STOCK_LEVELS as readonly unknown[]).includes(x.stock) && typeof x.observedAt === "string"
  );
}

/** An offer control's start path listed from the provider adapter, stamped with control's clock at the listing. */
export interface ListedOffer {
  offer: Offer;
  listedAtMs: number;
}

export interface StartRequest {
  /** The session's authenticated user (ctx.userId): the member is theirs, never one the caller names. */
  userId: string;
  projectId: string;
  payer: "member" | "team";
  /** What the member asked for; the offer must be exactly this. */
  gpuType: string;
  gpuCount: number;
  listed: ListedOffer;
  /** The most the member agreed to pay per hour, all in (the quote they saw); optional. */
  quoteMaxPerHour?: number;
  /**
   * The most of the allocation admission may count (the DEV harness session's $1.00, harness.ts): its amount is reckoned
   * as at most this, inside admission's own money read, so a raise made while the start was listing can't fund it (the
   * allocation CAS then refuses any change after the read). Optional; absent, the amount as it is.
   */
  capAllocation?: number;
}

const REQUEST_KEYS = new Set(["userId", "projectId", "payer", "gpuType", "gpuCount", "listed", "quoteMaxPerHour", "capAllocation"]);

/** Why an admission was refused: a closed list (the route picks the words). */
export type StartRefusal =
  | "restartNotSupported"
  | "badRequest"
  | "staleOffer"
  | "offerMismatch"
  | "notMember"
  | "noTeam"
  | "projectNotStarted"
  | "projectEnded"
  | "credentialUnusable"
  | "overPolicyPrice"
  | "overQuote"
  | "offerNotAllowed"
  | "hardStop"
  | "allocationTooLow"
  | "restoreInProgress"
  | "busy"
  | "memberCap"
  | "projectCap"
  | "teamCap";

const CODE: Record<StartRefusal, "invalidState" | "badRequest" | "noCapacity" | "notFound" | "projectNotStarted" | "projectEnded" | "credentialUnusable" | "priceCap" | "policy" | "budgetExhausted" | "allocationTooLow" | "conflict" | "concurrencyCap"> = {
  restartNotSupported: "invalidState",
  badRequest: "badRequest",
  staleOffer: "noCapacity",
  offerMismatch: "badRequest",
  notMember: "notFound",
  noTeam: "notFound",
  projectNotStarted: "projectNotStarted",
  projectEnded: "projectEnded",
  credentialUnusable: "credentialUnusable",
  overPolicyPrice: "priceCap",
  overQuote: "priceCap",
  offerNotAllowed: "policy",
  hardStop: "budgetExhausted",
  allocationTooLow: "allocationTooLow",
  restoreInProgress: "invalidState",
  busy: "conflict",
  memberCap: "concurrencyCap",
  projectCap: "concurrencyCap",
  teamCap: "concurrencyCap",
};

export type StartAdmission =
  | {
      ok: true;
      machineId: string;
      incarnation: 1;
      allocationId: string;
      memberAreaKey: string;
      teamAreaKey: string | null;
      /** Build the LaunchSpec from these alone; maxProviderCostPerHour is the admitted provider cost. */
      launch: { provider: ProviderId; gpuType: string; gpuCount: number; dataCenter: string; maxProviderCostPerHour: number };
      rate: { providerCostPerHour: number; marginBps: number };
    } & (
      | { credentialKind: "ours"; accountKind: "platform" }
      /** The organization's own key the launch is made with (its intent pins it: ContainerLaunch.credential). */
      | { credentialKind: "org"; accountKind: "org"; credential: { id: string; version: number } }
    )
  | { ok: false; code: (typeof CODE)[StartRefusal]; why: StartRefusal };

const refuse = (why: StartRefusal): StartAdmission => ({ ok: false, code: CODE[why], why });
const isCount = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/** The all-in hourly price of a rate, as the ledger charges full minutes: the minute's entry, times 60. */
export function hourlyPrice(providerCostPerHour: number, marginBps: number): number {
  return checkedMul(entrySplit(providerCostPerHour, 60, marginBps).total, 60);
}

interface Context {
  member_id: string;
  team_id: string | null;
  starts_ms: number;
  ends_ms: number;
  policy_json: string;
  final_save_reserve_minutes: number;
  margin_bps_override: number | null;
  org_margin_bps: number;
  org_id: string;
  billing_mode: string;
}

export interface MoneyRow {
  kind: "alloc" | "interval" | "pending";
  allocation_id: string;
  amount: number | null;
  start_version: number | null;
  spent: number | null;
  adjusted: number | null;
  machine_id: string | null;
  billed_through_ms: number | null;
  incarnation: number | null;
  provider: string | null;
  provider_cost_per_hour: number | null;
  margin_bps: number | null;
  start_ms: number | null;
  end_ms: number | null;
  save_estimate_seconds: number | null;
  /** An open interval's stop's billing cap (ledger.ts stopCapSql), else null. */
  cap_ms: number | null;
}

/**
 * The payer allocation's money, read in one statement (one snapshot): the allocation (amount,
 * start_version, its ledger total), its machines' unbilled accrual intervals, and its admitted
 * machines still starting with no accrual for their incarnation.
 */
export function moneyQuery(projectId: string, holderKind: "member" | "team", holderId: string) {
  const who = `al.project_id = ? AND al.holder_kind = ? AND al.holder_id = ?`;
  return {
    sql: `SELECT 'alloc' AS kind, al.id AS allocation_id, al.amount, al.start_version,
         (SELECT COALESCE(SUM(e.total), 0) FROM ledger_entries e WHERE e.allocation_id = al.id) AS spent,
         (SELECT COALESCE(SUM(e.total), 0) FROM ledger_entries e WHERE e.allocation_id = al.id AND e.kind <> 'compute') AS adjusted,
         NULL AS machine_id, NULL AS billed_through_ms, NULL AS incarnation, NULL AS provider, NULL AS provider_cost_per_hour,
         NULL AS margin_bps, NULL AS start_ms, NULL AS end_ms, NULL AS save_estimate_seconds, NULL AS cap_ms
       FROM allocations al WHERE ${who}
     UNION ALL
     SELECT 'interval', m.allocation_id, NULL, NULL, NULL, NULL, a.machine_id, m.billed_through_ms, a.incarnation, a.provider,
         a.provider_cost_per_hour, a.margin_bps, a.start_ms, a.end_ms, m.save_estimate_seconds,
         CASE WHEN a.end_ms IS NULL THEN ${stopCapSql("a.machine_id", "a.incarnation", "a.start_ms")} END
       FROM machine_accruals a JOIN machines m ON m.id = a.machine_id JOIN allocations al ON al.id = m.allocation_id
       WHERE ${who} AND m.billed_through_ms IS NOT NULL AND (a.end_ms IS NULL OR a.end_ms > m.billed_through_ms)
     UNION ALL
     SELECT 'pending', m.allocation_id, NULL, NULL, NULL, NULL, m.id, NULL, m.incarnation, m.provider,
         m.admitted_cost_per_hour, m.admitted_margin_bps, NULL, NULL, NULL, NULL
       FROM machines m JOIN allocations al ON al.id = m.allocation_id
       WHERE ${who} AND m.state = 'starting' AND m.admitted_cost_per_hour IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM machine_accruals a WHERE a.machine_id = m.id AND a.incarnation = m.incarnation)`,
    params: [projectId, holderKind, holderId, projectId, holderKind, holderId, projectId, holderKind, holderId],
  };
}

export interface Money {
  allocationId: string;
  startVersion: number;
  /** As read, for the write's guard: the allocation's amount and its non-compute ledger total (adjustments). */
  amount: number;
  adjusted: number;
  unspent: number;
  /** Every commitment: accruing machines (at their highest unbilled rate) and pending starts (at their admitted rate). */
  commitments: MeteredMachine[];
  unbilledSeconds: number;
  saveEstimateSeconds: number;
}

/**
 * What an allocation has left: its amount, less what was spent, less each closed machine's charge not yet
 * billed. Exact (William's exact-money rule; Codex audit G01 P1): every figure is a safe integer of
 * micro-USD, but their sum need not be, and a float difference near 2^53 rounds. So the sum is taken in
 * BigInt, and a result outside the safe range is refused rather than rounded.
 */
export function exactUnspent(amount: number, spent: number, pendings: readonly number[]): number {
  for (const v of [amount, spent, ...pendings]) if (!Number.isSafeInteger(v)) throw new RangeError("unspent: a figure is not a safe integer");
  let left = BigInt(amount) - BigInt(spent);
  for (const p of pendings) left -= BigInt(p);
  if (left > BigInt(Number.MAX_SAFE_INTEGER) || left < -BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("unspent");
  return Number(left);
}

/** The money, or null if there is no such allocation. Throws on any figure it can't trust (the caller refuses). */
export function money(rows: MoneyRow[], nowMs: number): Money | null {
  const alloc = rows.find((r) => r.kind === "alloc");
  if (!alloc) return null;
  if (!isCount(alloc.amount) || !isCount(alloc.start_version) || typeof alloc.spent !== "number" || !Number.isSafeInteger(alloc.spent) || typeof alloc.adjusted !== "number" || !Number.isSafeInteger(alloc.adjusted)) {
    throw new RangeError("allocation figures");
  }
  const machines = new Map<string, LedgerMachine & { saveEstimate: number }>();
  for (const r of rows.filter((x) => x.kind === "interval")) {
    let m = machines.get(r.machine_id!);
    if (!m) {
      m = { id: r.machine_id!, orgId: "", projectId: "", allocationId: r.allocation_id, billedThroughMs: r.billed_through_ms!, intervals: [], saveEstimate: r.save_estimate_seconds ?? 0 };
      machines.set(r.machine_id!, m);
    }
    m.intervals.push({ incarnation: r.incarnation!, provider: r.provider!, providerCostPerHour: r.provider_cost_per_hour!, marginBps: r.margin_bps!, startMs: r.start_ms!, endMs: r.end_ms, capMs: r.cap_ms });
  }
  const pendings: number[] = [];
  const commitments: MeteredMachine[] = [];
  let w0 = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  let saveEstimateSeconds = 0;
  for (const x of machines.values()) {
    x.intervals.sort((a, b) => a.startMs - b.startMs);
    // (a stopped machine's open interval past its cap is charged no further: reckoned as ended there, never as running,
    // however late the provider confirms its end (Codex 2 on #248 at b17a134). Before its cap it still accrues, so it
    // is a commitment as any running machine, never its whole remaining hour up front (TESTS on #248 at 822b681))
    const m = pastCap(x, nowMs) ? { ...asOfCap(x), saveEstimate: x.saveEstimate } : x;
    const open = m.intervals.at(-1)?.endMs === null;
    if (!open) {
      pendings.push(pendingCharge(m));
      continue;
    }
    // (an accruing machine at the highest rate and margin among its unbilled intervals: never below what the ledger will charge)
    commitments.push({
      providerCostPerHour: Math.max(...m.intervals.map((i) => i.providerCostPerHour)),
      marginBps: Math.max(...m.intervals.map((i) => i.marginBps)),
    });
    w0 = Math.min(w0, m.billedThroughMs);
    saveEstimateSeconds = Math.max(saveEstimateSeconds, m.saveEstimate);
  }
  for (const r of rows.filter((x) => x.kind === "pending")) commitments.push({ providerCostPerHour: r.provider_cost_per_hour!, marginBps: r.margin_bps! });
  const unspent = exactUnspent(alloc.amount, alloc.spent, pendings);
  return { allocationId: alloc.allocation_id, startVersion: alloc.start_version, amount: alloc.amount, adjusted: alloc.adjusted, unspent, commitments, unbilledSeconds: Math.ceil((nowMs - w0) / 1000), saveEstimateSeconds };
}

/** The member's area key, and their team's: as 0017 pins them on a live machine. */
export const memberAreaKey = (projectId: string, memberId: string) => `m:${projectId}:${memberId}`;
export const teamAreaKey = (projectId: string, teamId: string) => `t:${projectId}:${teamId}`;

/** Admit a new machine's start, or refuse it with nothing written. */
export async function admitStart(db: Db, nowMs: number, req: StartRequest): Promise<StartAdmission> {
  // the request's shape, before anything is read: a machine named (a restart) is not this path
  if (typeof req !== "object" || req === null) return refuse("badRequest");
  if ("machineId" in req) return refuse("restartNotSupported");
  if (Object.keys(req).some((k) => !REQUEST_KEYS.has(k))) return refuse("badRequest");
  const { userId, projectId, payer, gpuType, gpuCount, listed, quoteMaxPerHour } = req;
  if (typeof userId !== "string" || typeof projectId !== "string" || (payer !== "member" && payer !== "team")) return refuse("badRequest");
  if (!isGpuTypeId(gpuType) || !Number.isSafeInteger(gpuCount) || gpuCount < 1 || gpuCount > 64) return refuse("badRequest");
  if (quoteMaxPerHour !== undefined && !isCount(quoteMaxPerHour)) return refuse("badRequest");
  if (req.capAllocation !== undefined && !isCount(req.capAllocation)) return refuse("badRequest");
  // the offer: control's own listing, fresh, exactly what was asked for
  const o = listed?.offer;
  if (typeof listed !== "object" || listed === null || typeof o !== "object" || o === null || !isCount(listed.listedAtMs)) return refuse("badRequest");
  if (listed.listedAtMs > nowMs || nowMs - listed.listedAtMs > OFFER_FRESH_MS) return refuse("staleOffer");
  if (!isProviderId(o.provider) || o.provider === "vast" || typeof o.dataCenter !== "string" || !DATA_CENTER.test(o.dataCenter)) return refuse("offerMismatch");
  if (!isCount(o.providerCostPerHour) || o.providerCostPerHour > COST_MAX) return refuse("offerMismatch");
  // (the same facts placement filters with: offerAdmissible)
  if (o.gpuType !== gpuType || o.gpuCount !== gpuCount) return refuse("offerMismatch");

  // who, and where
  const ctx = (
    await db.all<Context>(
      `SELECT m.id AS member_id, m.team_id, p.starts_ms, p.ends_ms, p.policy_json, p.final_save_reserve_minutes, p.margin_bps_override,
              o.margin_bps AS org_margin_bps, o.id AS org_id, o.billing_mode
       FROM members m JOIN projects p ON p.id = m.project_id JOIN orgs o ON o.id = p.org_id
       WHERE m.project_id = ? AND m.user_id = ? AND m.status = 'active'`,
      [projectId, userId],
    )
  )[0];
  if (!ctx) return refuse("notMember");
  if (nowMs < ctx.starts_ms) return refuse("projectNotStarted");
  if (nowMs >= ctx.ends_ms) return refuse("projectEnded");
  if (payer === "team" && ctx.team_id === null) return refuse("noTeam");
  // (the account: a byok organization's own checked key for the offer's provider, else no start; never ours)
  let key: { id: string; version: number } | null = null;
  if (ctx.billing_mode === "byok") {
    const k = (await db.all<{ id: string; version: number }>(`SELECT id, version FROM provider_credentials WHERE org_id = ? AND provider = ? AND status = 'ok'`, [ctx.org_id, o.provider]))[0];
    if (!k) return refuse("credentialUnusable");
    key = { id: k.id, version: k.version };
  }

  // the price
  let policy: ProjectPolicy;
  let marginBps: number;
  let price: number;
  try {
    policy = mergePolicy(DEFAULT_POLICY, JSON.parse(ctx.policy_json) as Partial<ProjectPolicy>);
    marginBps = ctx.margin_bps_override ?? ctx.org_margin_bps;
    price = hourlyPrice(o.providerCostPerHour, marginBps);
  } catch {
    return refuse("overPolicyPrice");
  }
  if (!(price <= policy.maxPricePerHour)) return refuse("overPolicyPrice");
  if (quoteMaxPerHour !== undefined && price > quoteMaxPerHour) return refuse("overQuote");
  // the offer inside the policy as it is now (placement listed it under the policy it read then; a
  // fallback admits an offer from that list after the first create, and the policy may have changed)
  const locality = localityFor(policy.locality, policy.allowedCountries);
  if (!policy.allowedGpuTypes.includes(o.gpuType) || !policy.allowedProviders.includes(o.provider) || typeof o.country !== "string" || !countryAllowed(locality, o.country as CountryCode)) {
    return refuse("offerNotAllowed");
  }

  // money: one snapshot of the payer allocation
  const holderId = payer === "member" ? ctx.member_id : ctx.team_id!;
  const q = moneyQuery(projectId, payer, holderId);
  const newMachine: MeteredMachine = { providerCostPerHour: o.providerCostPerHour, marginBps };
  let mn: Money | null;
  try {
    mn = money(await db.all<MoneyRow>(q.sql, q.params), nowMs);
  } catch {
    return refuse("hardStop");
  }
  if (!mn) return refuse("allocationTooLow");
  // (a capped allocation (a harness start): whatever it holds above the cap is not this start's to spend)
  if (req.capAllocation !== undefined && mn.amount > req.capAllocation) {
    try {
      mn = { ...mn, unspent: exactUnspent(mn.unspent, 0, [mn.amount - req.capAllocation]) };
    } catch {
      return refuse("hardStop");
    }
  }
  const periods = { ...HARD_STOP_PERIODS, reserveSeconds: 0 };
  try {
    periods.reserveSeconds = reserveSeconds(ctx.final_save_reserve_minutes, mn.saveEstimateSeconds);
  } catch {
    return refuse("hardStop");
  }
  if (shouldHardStop({ unspent: mn.unspent, machines: mn.commitments, unbilledSeconds: mn.unbilledSeconds, ...periods })) return refuse("hardStop");
  if (!canStartWithin({ unspent: mn.unspent, newMachine, running: mn.commitments, unbilledSeconds: mn.unbilledSeconds, minStartMinutes: policy.minStartMinutes, ...periods })) {
    return refuse("allocationTooLow");
  }

  // the caps (design r2; contract C1): a member's live machines (maxMachinesPerMember), the project's
  // (maxConcurrentMachines), and a team's live GPUs by its admission-time area key, whoever pays
  // (maxGpusPerTeam; null is the team's active member count). Checked here for the refusal and again in
  // the write's own statement, so starts racing for the last place can't both take it.
  const mKey = memberAreaKey(projectId, ctx.member_id);
  const tKey = ctx.team_id === null ? null : teamAreaKey(projectId, ctx.team_id);
  const caps = { member: policy.maxMachinesPerMember, project: policy.maxConcurrentMachines, team: policy.maxGpusPerTeam };
  const why = await capRefusal(db, ctx.member_id, mKey, projectId, ctx.policy_json, tKey, ctx.team_id, gpuCount, caps);
  if (why !== null) return refuse(why);

  // the write: the CAS, then the machine (no restore claim on either key; the member and team as read)
  const machineId = newId("machine");
  const guard = stmt(`INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`);
  try {
    await db.batch([
      // (the CAS binds every input of the money decision that can change under it: the version
      // (another admission), the amount (an allocation change), the non-compute ledger total (an
      // adjustment), and the accruing machines' final-save estimates (a heartbeat's), which may only
      // have fallen since the read; the machines past their cap left out by the same rule as the read (pastCap /
      // pastCapSql, Codex on #248 at ba57201). A hold written since the read steps the version (commands.ts). Accrual's own writes only move money the read already counted:
      // compute entries for minutes it charged as unbilled, billed-through moving forward, an
      // interval closing into its exact charge.)
      stmt(
        `UPDATE allocations SET start_version = start_version + 1 WHERE id = ? AND start_version = ? AND amount = ?
           AND (SELECT COALESCE(SUM(e.total), 0) FROM ledger_entries e WHERE e.allocation_id = allocations.id AND e.kind <> 'compute') = ?
           AND (SELECT COALESCE(MAX(m.save_estimate_seconds), 0) FROM machines m
                WHERE m.allocation_id = allocations.id AND EXISTS (SELECT 1 FROM machine_accruals a WHERE a.machine_id = m.id AND a.end_ms IS NULL
                  AND NOT ${pastCapSql("a.machine_id", "a.incarnation", "a.start_ms")})) <= ?`,
        mn.allocationId, mn.startVersion, mn.amount, mn.adjusted, nowMs, mn.saveEstimateSeconds,
      ),
      guard,
      stmt(
        `INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms,
                               member_area_key, team_area_key, admitted_cost_per_hour, admitted_margin_bps)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'starting', 1, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM area_restores r WHERE r.state = 'claimed' AND r.area_key IN (?, ?))
           AND EXISTS (SELECT 1 FROM members x WHERE x.id = ? AND x.project_id = ? AND x.user_id = ? AND x.status = 'active' AND x.team_id IS ?)
           AND EXISTS (SELECT 1 FROM projects p JOIN orgs o ON o.id = p.org_id WHERE p.id = ? AND p.starts_ms = ? AND p.ends_ms = ? AND p.policy_json = ?
             AND p.final_save_reserve_minutes = ? AND p.margin_bps_override IS ? AND o.margin_bps = ? AND o.billing_mode = ?
             AND (o.billing_mode = 'resold' OR EXISTS (SELECT 1 FROM provider_credentials c
               WHERE c.id = ? AND c.version = ? AND c.org_id = o.id AND c.provider = ? AND c.status = 'ok')))
           AND ${CAPS_HOLD}`,
        machineId, projectId, mn.allocationId, ctx.member_id, o.provider, o.gpuType, o.gpuCount, o.dataCenter, nowMs,
        mKey, tKey, o.providerCostPerHour, marginBps,
        mKey, tKey ?? mKey,
        ctx.member_id, projectId, userId, ctx.team_id,
        projectId, ctx.starts_ms, ctx.ends_ms, ctx.policy_json, ctx.final_save_reserve_minutes, ctx.margin_bps_override, ctx.org_margin_bps, ctx.billing_mode,
        key?.id ?? null, key?.version ?? null, o.provider,
        ...capsParams(mKey, projectId, tKey, ctx.team_id, gpuCount, caps),
      ),
      guard,
    ]);
  } catch (e) {
    if (!(e instanceof Error && /CHECK constraint failed: ok = 1/.test(e.message))) throw e;
    // (which guard: a restore claim, or the member gone; anything else read has changed (another
    // admission, the allocation, an adjustment, the project or its organization): busy, and a retry
    // decides again on what is current)
    const claimed = await db.all(`SELECT 1 FROM area_restores WHERE state = 'claimed' AND area_key IN (?, ?)`, [mKey, tKey ?? mKey]);
    if (claimed.length > 0) return refuse("restoreInProgress");
    // (a place taken by another start meanwhile)
    const capped = await capRefusal(db, ctx.member_id, mKey, projectId, ctx.policy_json, tKey, ctx.team_id, gpuCount, caps);
    if (capped !== null) return refuse(capped);
    // (the organization's key replaced, paused or removed meanwhile: no start on it)
    if (key && (await db.all(`SELECT 1 FROM provider_credentials WHERE id = ? AND version = ? AND status = 'ok'`, [key.id, key.version])).length === 0) return refuse("credentialUnusable");
    const still = await db.all(`SELECT 1 FROM members WHERE id = ? AND project_id = ? AND user_id = ? AND status = 'active' AND team_id IS ?`, [ctx.member_id, projectId, userId, ctx.team_id]);
    return refuse(still.length === 1 ? "busy" : "notMember");
  }
  return {
    ok: true,
    machineId,
    incarnation: 1,
    allocationId: mn.allocationId,
    memberAreaKey: mKey,
    teamAreaKey: tKey,
    launch: { provider: o.provider, gpuType: o.gpuType, gpuCount: o.gpuCount, dataCenter: o.dataCenter, maxProviderCostPerHour: o.providerCostPerHour },
    rate: { providerCostPerHour: o.providerCostPerHour, marginBps },
    ...(key ? { credentialKind: "org" as const, accountKind: "org" as const, credential: key } : { credentialKind: "ours" as const, accountKind: "platform" as const }),
  };
}

// ---------------------------------------------------------------- the caps

/** A machine that holds a place: the live states, exactly as the area indexes list them. */
const LIVE_STATES = "('starting', 'running', 'saving', 'stopping')";

export interface Caps {
  member: number;
  project: number;
  /** null: the team's active member count. */
  team: number | null;
}

/**
 * The caps as one condition of the machine's insert (in this order of parameters: capsParams):
 * room for one more machine of the member and of the project, and, for a member in a team, room for
 * gpuCount more GPUs among the team's live machines.
 */
const CAPS_HOLD = `(SELECT COUNT(*) FROM machines WHERE member_area_key = ? AND state IN ${LIVE_STATES}) < ?
           AND (SELECT COUNT(*) FROM machines WHERE project_id = ? AND state IN ${LIVE_STATES}) < ?
           AND (? IS NULL OR (SELECT COALESCE(SUM(gpu_count), 0) FROM machines WHERE team_area_key = ? AND state IN ${LIVE_STATES}) + ?
                <= COALESCE(?, (SELECT COUNT(*) FROM members WHERE team_id = ? AND status = 'active')))`;

function capsParams(mKey: string, projectId: string, tKey: string | null, teamId: string | null, gpuCount: number, caps: Caps): SqlValue[] {
  return [mKey, caps.member, projectId, caps.project, tKey, tKey, gpuCount, caps.team, teamId];
}

/**
 * Which cap a start would pass now, if any (the member's first, then the team's, then the project's). A
 * member no longer active in the team the start was read under is notMember, as the write's own guard
 * would say, never a cap (their leaving would otherwise empty a member-count cap). A policy changed since
 * the start read it is busy, as the write's own guard would say: the caps read are the old policy's, and
 * the counts are now's, so neither a refusal nor a pass would be the current policy's answer.
 */
export async function capRefusal(db: Db, memberId: string, mKey: string, projectId: string, policyJson: string, tKey: string | null, teamId: string | null, gpuCount: number, caps: Caps): Promise<StartRefusal | null> {
  const r = (
    await db.all<{ still: number; same: number; member_live: number; project_live: number; team_gpus: number; team_members: number }>(
      `SELECT (SELECT COUNT(*) FROM members WHERE id = ? AND status = 'active' AND team_id IS ?) AS still,
              (SELECT COUNT(*) FROM projects WHERE id = ? AND policy_json = ?) AS same,
              (SELECT COUNT(*) FROM machines WHERE member_area_key = ? AND state IN ${LIVE_STATES}) AS member_live,
              (SELECT COUNT(*) FROM machines WHERE project_id = ? AND state IN ${LIVE_STATES}) AS project_live,
              (SELECT COALESCE(SUM(gpu_count), 0) FROM machines WHERE team_area_key = ? AND state IN ${LIVE_STATES}) AS team_gpus,
              (SELECT COUNT(*) FROM members WHERE team_id = ? AND status = 'active') AS team_members`,
      [memberId, teamId, projectId, policyJson, mKey, projectId, tKey, teamId],
    )
  )[0]!;
  if (r.still !== 1) return "notMember";
  if (r.same !== 1) return "busy";
  if (r.member_live >= caps.member) return "memberCap";
  if (tKey !== null && r.team_gpus + gpuCount > (caps.team ?? r.team_members)) return "teamCap";
  if (r.project_live >= caps.project) return "projectCap";
  return null;
}

const toFailed = (machineId: string, incarnation: number) =>
  stmt(`UPDATE machines SET state = 'failed' WHERE id = ? AND incarnation = ? AND state = 'starting'`, machineId, incarnation);

/** A start whose launch didn't start ("not-started"): 'starting' to 'failed' at that incarnation, its liability released. For the start path's own batch. */
export function abandonStartStmts(machineId: string, incarnation: number): Stmt[] {
  return [toFailed(machineId, incarnation)];
}

/** The same, as its own batch. True if it moved the machine. */
export async function abandonStart(db: Db, machineId: string, incarnation: number): Promise<boolean> {
  const s = toFailed(machineId, incarnation);
  return (await db.run(s.sql, s.params)).changes === 1;
}

/** A launch that ended before it enrolled: for the batch that writes the launch 'terminated'. Leaves a machine that moved on alone. */
export function failStartStmts(machineId: string, incarnation: number): Stmt[] {
  return [toFailed(machineId, incarnation)];
}

/**
 * Scheduled: admitted machines still starting START_INTENT_GRACE_MS after admission with no
 * launch intent for their incarnation (a crash between the admission and the intent) fail, which
 * releases their liability. Guarded on the state, the incarnation and no intent, in one statement:
 * an intent recorded first keeps the machine; one arriving after is refused by the launches trigger.
 */
export async function failStaleStarts(db: Db, nowMs: number): Promise<number> {
  // (one statement: the candidates and the update are one snapshot, so an intent recorded first is seen)
  const r = await db.run(
    `UPDATE machines SET state = 'failed' WHERE id IN (
       SELECT m.id FROM machines m WHERE m.state = 'starting' AND m.admitted_cost_per_hour IS NOT NULL AND m.created_ms <= ?
         AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.machine_id = m.id AND l.incarnation = m.incarnation)
       ORDER BY m.created_ms LIMIT ?)`,
    [nowMs - START_INTENT_GRACE_MS, STALE_START_BATCH],
  );
  return r.changes;
}
