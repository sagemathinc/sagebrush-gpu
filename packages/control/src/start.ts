// Starting a machine: admission and the machines row (start-admission design r3, SEC and LIMITS
// clear; a restart of a stopped machine too (admitRestart, below); BYOK row 4: a byok organization starts on its own checked key). The container start path calls admitStart before its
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
   * The most of the allocation admission may count (the DEV harness session's $3.00, harness.ts): its amount is reckoned
   * as at most this, inside admission's own money read, so a raise made while the start was listing can't fund it (the
   * allocation CAS then refuses any change after the read). Optional; absent, the amount as it is.
   */
  capAllocation?: number;
}

const REQUEST_KEYS = new Set(["userId", "projectId", "payer", "gpuType", "gpuCount", "listed", "quoteMaxPerHour", "capAllocation"]);

/** Why an admission was refused: a closed list (the route picks the words). */
export type StartRefusal =
  | "restartNotSupported"
  | "noMachine"
  | "notStopped"
  | "payerMoved"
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
  noMachine: "notFound",
  notStopped: "invalidState",
  payerMoved: "policy",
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
      /** 1 for a new machine; a restart's next incarnation. */
      incarnation: number;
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

/** A restart's machine as admission reads it: stopped, the caller's own, on its own allocation (holder as read). */
interface RestartRow {
  id: string;
  project_id: string;
  allocation_id: string;
  member_id: string;
  state: string;
  incarnation: number;
  gpu_type: string;
  gpu_count: number;
  admitted_cost_per_hour: number | null;
  admitted_margin_bps: number | null;
  holder_kind: "member" | "team";
  holder_id: string;
}

/** What admission decided to write, from its one read: every input the write's guard pins. */
interface Decision {
  ctx: Context;
  o: Offer;
  key: { id: string; version: number } | null;
  marginBps: number;
  mn: Money;
  mKey: string;
  tKey: string | null;
  caps: Caps;
}

/**
 * The checks of a start, in their order, with nothing written: who (and, for a restart, that it's their own stopped machine on
 * an allocation they may still charge), the dates, the account, the price, the policy, the money, the caps. For a restart, the
 * money also holds the pinned minute: one that shares the UTC minute its last incarnation ended in is charged at that
 * minute's first rate (the ledger's one rate per minute), so the dearer of the two is held for it (the coordinator's ruling,
 * Dec 7 2026).
 */
async function decide(
  db: Db,
  nowMs: number,
  r: { userId: string; projectId: string; payer: "member" | "team"; gpuType: string; gpuCount: number; listed: ListedOffer; quoteMaxPerHour?: number; capAllocation?: number },
  restart: RestartRow | null,
): Promise<Decision | StartRefusal> {
  const { userId, projectId, payer, gpuType, gpuCount, listed, quoteMaxPerHour } = r;
  // the offer: control's own listing, fresh, exactly what was asked for
  const o = listed?.offer;
  if (typeof listed !== "object" || listed === null || typeof o !== "object" || o === null || !isCount(listed.listedAtMs)) return "badRequest";
  if (listed.listedAtMs > nowMs || nowMs - listed.listedAtMs > OFFER_FRESH_MS) return "staleOffer";
  if (!isProviderId(o.provider) || o.provider === "vast" || typeof o.dataCenter !== "string" || !DATA_CENTER.test(o.dataCenter)) return "offerMismatch";
  if (!isCount(o.providerCostPerHour) || o.providerCostPerHour > COST_MAX) return "offerMismatch";
  // (the same facts placement filters with: offerAdmissible)
  if (o.gpuType !== gpuType || o.gpuCount !== gpuCount) return "offerMismatch";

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
  if (!ctx) return "notMember";
  if (restart) {
    // (the machine's own member only; then only from stopped; then its own allocation, a team's only while they're still in it)
    if (restart.member_id !== ctx.member_id) return "notMember";
    if (restart.state !== "stopped") return "notStopped";
    // (its last incarnation's accrual must be closed (a stop closes it), or the new one couldn't open: refused, never a pod made to be abandoned)
    if ((await db.all(`SELECT 1 FROM machine_accruals WHERE machine_id = ? AND end_ms IS NULL`, [restart.id])).length > 0) return "notStopped";
    if (restart.holder_kind === "member" ? restart.holder_id !== ctx.member_id : restart.holder_id !== ctx.team_id) return "payerMoved";
  }
  if (nowMs < ctx.starts_ms) return "projectNotStarted";
  if (nowMs >= ctx.ends_ms) return "projectEnded";
  if (payer === "team" && ctx.team_id === null) return "noTeam";
  // (the account: a byok organization's own checked key for the offer's provider, else no start; never ours)
  let key: { id: string; version: number } | null = null;
  if (ctx.billing_mode === "byok") {
    const k = (await db.all<{ id: string; version: number }>(`SELECT id, version FROM provider_credentials WHERE org_id = ? AND provider = ? AND status = 'ok'`, [ctx.org_id, o.provider]))[0];
    if (!k) return "credentialUnusable";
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
    return "overPolicyPrice";
  }
  if (!(price <= policy.maxPricePerHour)) return "overPolicyPrice";
  if (quoteMaxPerHour !== undefined && price > quoteMaxPerHour) return "overQuote";
  // the offer inside the policy as it is now (placement listed it under the policy it read then; a
  // fallback admits an offer from that list after the first create, and the policy may have changed)
  const locality = localityFor(policy.locality, policy.allowedCountries);
  if (!policy.allowedGpuTypes.includes(o.gpuType) || !policy.allowedProviders.includes(o.provider) || typeof o.country !== "string" || !countryAllowed(locality, o.country as CountryCode)) {
    return "offerNotAllowed";
  }

  // money: one snapshot of the payer allocation
  const holderId = payer === "member" ? ctx.member_id : ctx.team_id!;
  const q = moneyQuery(projectId, payer, holderId);
  const newMachine: MeteredMachine = { providerCostPerHour: o.providerCostPerHour, marginBps };
  let mn: Money | null;
  let unspent: number;
  try {
    mn = money(await db.all<MoneyRow>(q.sql, q.params), nowMs);
    unspent = mn?.unspent ?? 0;
    if (mn && restart) {
      // (the pinned minute: the ledger charges a minute at its FIRST fragment's rate, whichever incarnation that was. So
      // the machine's earliest accrual that ended in this UTC minute sets it, and the difference to it, when dearer, is
      // held too; two restarts in one minute keep the first's rate (TESTS R1 on #668))
      const m0 = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
      const first = (await db.all<{ c: number; b: number }>(
        // (the earliest interval with a fragment in this minute, as the ledger's fragments(): one that ends exactly at
        // the minute's start, or has no length, bills nothing in it and pins nothing (TESTS R1 on #668). Every interval
        // started before now, so none starts after the minute)
        `SELECT provider_cost_per_hour AS c, margin_bps AS b FROM machine_accruals WHERE machine_id = ? AND end_ms > ? AND end_ms > start_ms ORDER BY start_ms, incarnation LIMIT 1`,
        [restart.id, m0],
      ))[0];
      if (first) {
        const extra = entrySplit(first.c, 60, first.b).total - entrySplit(o.providerCostPerHour, 60, marginBps).total;
        if (extra > 0) unspent = exactUnspent(unspent, 0, [extra]);
      }
    }
  } catch {
    return "hardStop";
  }
  if (!mn) return "allocationTooLow";
  // (a capped allocation (a harness start or restart): whatever it holds above the cap is not this one's to spend)
  if (r.capAllocation !== undefined && mn.amount > r.capAllocation) {
    try {
      unspent = exactUnspent(unspent, 0, [mn.amount - r.capAllocation]);
    } catch {
      return "hardStop";
    }
  }
  const periods = { ...HARD_STOP_PERIODS, reserveSeconds: 0 };
  try {
    periods.reserveSeconds = reserveSeconds(ctx.final_save_reserve_minutes, mn.saveEstimateSeconds);
  } catch {
    return "hardStop";
  }
  if (shouldHardStop({ unspent, machines: mn.commitments, unbilledSeconds: mn.unbilledSeconds, ...periods })) return "hardStop";
  if (!canStartWithin({ unspent, newMachine, running: mn.commitments, unbilledSeconds: mn.unbilledSeconds, minStartMinutes: policy.minStartMinutes, ...periods })) {
    return "allocationTooLow";
  }

  // the caps (design r2; contract C1): a member's live machines (maxMachinesPerMember), the project's
  // (maxConcurrentMachines), and a team's live GPUs by its admission-time area key, whoever pays
  // (maxGpusPerTeam; null is the team's active member count). Checked here for the refusal and again in
  // the write's own statement, so starts racing for the last place can't both take it. (A restart's own
  // machine is stopped, so it holds no place.)
  const mKey = memberAreaKey(projectId, ctx.member_id);
  const tKey = ctx.team_id === null ? null : teamAreaKey(projectId, ctx.team_id);
  const caps = { member: policy.maxMachinesPerMember, project: policy.maxConcurrentMachines, team: policy.maxGpusPerTeam };
  const why = await capRefusal(db, ctx.member_id, mKey, projectId, ctx.policy_json, tKey, ctx.team_id, gpuCount, caps);
  if (why !== null) return why;
  return { ctx, o, key, marginBps, mn, mKey, tKey, caps };
}

/**
 * The allocation's compare-and-swap. It binds every input of the money decision that can change under it: the version
 * (another admission), the amount (an allocation change), the non-compute ledger total (an adjustment), and the accruing
 * machines' final-save estimates (a heartbeat's), which may only have fallen since the read; the machines past their cap
 * left out by the same rule as the read (pastCap / pastCapSql, Codex on #248 at ba57201). A hold written since the read
 * steps the version (commands.ts). Accrual's own writes only move money the read already counted: compute entries for
 * minutes it charged as unbilled, billed-through moving forward, an interval closing into its exact charge.
 */
const casStmt = (d: Decision, nowMs: number) =>
  stmt(
    `UPDATE allocations SET start_version = start_version + 1 WHERE id = ? AND start_version = ? AND amount = ?
       AND (SELECT COALESCE(SUM(e.total), 0) FROM ledger_entries e WHERE e.allocation_id = allocations.id AND e.kind <> 'compute') = ?
       AND (SELECT COALESCE(MAX(m.save_estimate_seconds), 0) FROM machines m
            WHERE m.allocation_id = allocations.id AND EXISTS (SELECT 1 FROM machine_accruals a WHERE a.machine_id = m.id AND a.end_ms IS NULL
              AND NOT ${pastCapSql("a.machine_id", "a.incarnation", "a.start_ms")})) <= ?`,
    d.mn.allocationId, d.mn.startVersion, d.mn.amount, d.mn.adjusted, nowMs, d.mn.saveEstimateSeconds,
  );

/** The write's own guard, beside the machine's insert or restart: no restore claim on either key, the member (and team), the project, its organization and key as read, and the caps. */
const writeGuard = () => `NOT EXISTS (SELECT 1 FROM area_restores r WHERE r.state = 'claimed' AND r.area_key IN (?, ?))
           AND EXISTS (SELECT 1 FROM members x WHERE x.id = ? AND x.project_id = ? AND x.user_id = ? AND x.status = 'active' AND x.team_id IS ?)
           AND EXISTS (SELECT 1 FROM projects p JOIN orgs o ON o.id = p.org_id WHERE p.id = ? AND p.starts_ms = ? AND p.ends_ms = ? AND p.policy_json = ?
             AND p.final_save_reserve_minutes = ? AND p.margin_bps_override IS ? AND o.margin_bps = ? AND o.billing_mode = ?
             AND (o.billing_mode = 'resold' OR EXISTS (SELECT 1 FROM provider_credentials c
               WHERE c.id = ? AND c.version = ? AND c.org_id = o.id AND c.provider = ? AND c.status = 'ok')))
           AND ${CAPS_HOLD_SQL()}`;

function writeGuardParams(d: Decision, userId: string, projectId: string, gpuCount: number): SqlValue[] {
  const { ctx, key, o, mKey, tKey, caps } = d;
  return [
    mKey, tKey ?? mKey,
    ctx.member_id, projectId, userId, ctx.team_id,
    projectId, ctx.starts_ms, ctx.ends_ms, ctx.policy_json, ctx.final_save_reserve_minutes, ctx.margin_bps_override, ctx.org_margin_bps, ctx.billing_mode,
    key?.id ?? null, key?.version ?? null, o.provider,
    ...capsParams(mKey, projectId, tKey, ctx.team_id, gpuCount, caps),
  ];
}

/** After the write's guard aborted: which one (a restore claim, a cap, the key, or the member gone); anything else read has changed: busy, and a retry decides again on what is current. */
async function whyAborted(db: Db, d: Decision, userId: string, projectId: string, gpuCount: number): Promise<StartRefusal> {
  const { ctx, key, mKey, tKey, caps } = d;
  const claimed = await db.all(`SELECT 1 FROM area_restores WHERE state = 'claimed' AND area_key IN (?, ?)`, [mKey, tKey ?? mKey]);
  if (claimed.length > 0) return "restoreInProgress";
  // (a place taken by another start meanwhile)
  const capped = await capRefusal(db, ctx.member_id, mKey, projectId, ctx.policy_json, tKey, ctx.team_id, gpuCount, caps);
  if (capped !== null) return capped;
  // (the organization's key replaced, paused or removed meanwhile: no start on it)
  if (key && (await db.all(`SELECT 1 FROM provider_credentials WHERE id = ? AND version = ? AND status = 'ok'`, [key.id, key.version])).length === 0) return "credentialUnusable";
  const still = await db.all(`SELECT 1 FROM members WHERE id = ? AND project_id = ? AND user_id = ? AND status = 'active' AND team_id IS ?`, [ctx.member_id, projectId, userId, ctx.team_id]);
  return still.length === 1 ? "busy" : "notMember";
}

const admitted = (d: Decision, machineId: string, incarnation: number): StartAdmission => ({
  ok: true,
  machineId,
  incarnation,
  allocationId: d.mn.allocationId,
  memberAreaKey: d.mKey,
  teamAreaKey: d.tKey,
  launch: { provider: d.o.provider, gpuType: d.o.gpuType, gpuCount: d.o.gpuCount, dataCenter: d.o.dataCenter, maxProviderCostPerHour: d.o.providerCostPerHour },
  rate: { providerCostPerHour: d.o.providerCostPerHour, marginBps: d.marginBps },
  ...(d.key ? { credentialKind: "org" as const, accountKind: "org" as const, credential: d.key } : { credentialKind: "ours" as const, accountKind: "platform" as const }),
});

const ABORTED = /CHECK constraint failed: ok = 1/;

/** Admit a new machine's start, or refuse it with nothing written. */
export async function admitStart(db: Db, nowMs: number, req: StartRequest): Promise<StartAdmission> {
  // the request's shape, before anything is read: a machine named (a restart) is not this path
  if (typeof req !== "object" || req === null) return refuse("badRequest");
  if ("machineId" in req) return refuse("restartNotSupported");
  if (Object.keys(req).some((k) => !REQUEST_KEYS.has(k))) return refuse("badRequest");
  const { userId, projectId, payer, gpuType, gpuCount, quoteMaxPerHour } = req;
  if (typeof userId !== "string" || typeof projectId !== "string" || (payer !== "member" && payer !== "team")) return refuse("badRequest");
  if (!isGpuTypeId(gpuType) || !Number.isSafeInteger(gpuCount) || gpuCount < 1 || gpuCount > 64) return refuse("badRequest");
  if (quoteMaxPerHour !== undefined && !isCount(quoteMaxPerHour)) return refuse("badRequest");
  if (req.capAllocation !== undefined && !isCount(req.capAllocation)) return refuse("badRequest");
  const d = await decide(db, nowMs, req, null);
  if (typeof d === "string") return refuse(d);

  // the write: the CAS, then the machine (no restore claim on either key; the member and team as read)
  const machineId = newId("machine");
  const guard = stmt(`INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`);
  try {
    await db.batch([
      casStmt(d, nowMs),
      guard,
      stmt(
        `INSERT INTO machines (id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms,
                               member_area_key, team_area_key, admitted_cost_per_hour, admitted_margin_bps, started_ms)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'starting', 1, ?, ?, ?, ?, ?, ?
         WHERE ${writeGuard()}`,
        machineId, projectId, d.mn.allocationId, d.ctx.member_id, d.o.provider, d.o.gpuType, d.o.gpuCount, d.o.dataCenter, nowMs,
        d.mKey, d.tKey, d.o.providerCostPerHour, d.marginBps, nowMs,
        ...writeGuardParams(d, userId, projectId, gpuCount),
      ),
      guard,
    ]);
  } catch (e) {
    if (!(e instanceof Error && ABORTED.test(e.message))) throw e;
    return refuse(await whyAborted(db, d, userId, projectId, gpuCount));
  }
  return admitted(d, machineId, 1);
}

const RESTART_KEYS = new Set(["userId", "machineId", "listed", "capAllocation"]);

export interface RestartRequest {
  /** The session's authenticated user (ctx.userId): only the machine's own member restarts it. */
  userId: string;
  machineId: string;
  /** Control's own fresh listing, of the machine's own GPU type and count. */
  listed: ListedOffer;
  /** As a start's: the most of the allocation this restart may count on (a harness restart: HARNESS_MAX_ALLOCATION). */
  capAllocation?: number;
}

/**
 * Admit a stopped machine's restart as its next incarnation, or refuse it with nothing written (restartMachine; design
 * ACKed Dec 7 2026, SEC's R1-R8). The same checks as a start, in the same order (decide), on the machine's own GPU type and
 * count, charged to its own allocation (a team's only while the member is still in it: payerMoved, policy). The write is
 * one guarded UPDATE of its row in place of the insert: stopped at the incarnation read, still the member's and on that
 * allocation, under every guard the insert has. It re-pins the provider, data center, admitted rate and area keys (0053
 * allows that only here) and stamps started_ms. A racing stop, delete or restart changes nothing: notFound once deleted,
 * else notStopped.
 */
export async function admitRestart(db: Db, nowMs: number, req: RestartRequest): Promise<StartAdmission> {
  if (typeof req !== "object" || req === null || Object.keys(req).some((k) => !RESTART_KEYS.has(k))) return refuse("badRequest");
  const { userId, machineId } = req;
  if (typeof userId !== "string" || typeof machineId !== "string") return refuse("badRequest");
  if (req.capAllocation !== undefined && !isCount(req.capAllocation)) return refuse("badRequest");
  const m = (
    await db.all<RestartRow>(
      `SELECT m.id, m.project_id, m.allocation_id, m.member_id, m.state, m.incarnation, m.gpu_type, m.gpu_count,
              m.admitted_cost_per_hour, m.admitted_margin_bps, al.holder_kind, al.holder_id
       FROM machines m JOIN allocations al ON al.id = m.allocation_id WHERE m.id = ?`,
      [machineId],
    )
  )[0];
  if (!m || m.state === "deleted") return refuse("noMachine");
  const d = await decide(db, nowMs, { userId, projectId: m.project_id, payer: m.holder_kind, gpuType: m.gpu_type, gpuCount: m.gpu_count, listed: req.listed, ...(req.capAllocation !== undefined ? { capAllocation: req.capAllocation } : {}) }, m);
  if (typeof d === "string") return refuse(d);
  const guard = stmt(`INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`);
  try {
    await db.batch([
      casStmt(d, nowMs),
      guard,
      stmt(
        `UPDATE machines SET state = 'starting', incarnation = incarnation + 1, provider = ?, data_center = ?,
                admitted_cost_per_hour = ?, admitted_margin_bps = ?, member_area_key = ?, team_area_key = ?, started_ms = ?
         WHERE id = ? AND state = 'stopped' AND incarnation = ? AND member_id = ? AND allocation_id = ? AND gpu_type = ? AND gpu_count = ?
           AND NOT EXISTS (SELECT 1 FROM machine_accruals a WHERE a.machine_id = machines.id AND a.end_ms IS NULL)
           AND ${writeGuard()}`,
        d.o.provider, d.o.dataCenter, d.o.providerCostPerHour, d.marginBps, d.mKey, d.tKey, nowMs,
        m.id, m.incarnation, m.member_id, m.allocation_id, m.gpu_type, m.gpu_count,
        ...writeGuardParams(d, userId, m.project_id, m.gpu_count),
      ),
      guard,
    ]);
  } catch (e) {
    if (!(e instanceof Error && ABORTED.test(e.message))) throw e;
    // (the machine itself moved on: deleted is notFound, anything else is no longer this stopped incarnation)
    const now = (await db.all<{ state: string; incarnation: number }>(`SELECT state, incarnation FROM machines WHERE id = ?`, [m.id]))[0];
    if (!now || now.state === "deleted") return refuse("noMachine");
    if (now.state !== "stopped" || now.incarnation !== m.incarnation) return refuse("notStopped");
    return refuse(await whyAborted(db, d, userId, m.project_id, m.gpu_count));
  }
  return admitted(d, m.id, m.incarnation + 1);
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
const CAPS_HOLD_SQL = () => `(SELECT COUNT(*) FROM machines WHERE member_area_key = ? AND state IN ${LIVE_STATES}) < ?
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
 * Scheduled: admitted machines still starting START_INTENT_GRACE_MS after their incarnation's admission (started_ms, 0053) with no
 * launch intent for their incarnation (a crash between the admission and the intent) fail, which
 * releases their liability. Guarded on the state, the incarnation and no intent, in one statement:
 * an intent recorded first keeps the machine; one arriving after is refused by the launches trigger.
 */
export async function failStaleStarts(db: Db, nowMs: number): Promise<number> {
  // (one statement: the candidates and the update are one snapshot, so an intent recorded first is seen)
  const r = await db.run(
    `UPDATE machines SET state = 'failed' WHERE id IN (
       SELECT m.id FROM machines m WHERE m.state = 'starting' AND m.admitted_cost_per_hour IS NOT NULL AND COALESCE(m.started_ms, m.created_ms) <= ?
         AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.machine_id = m.id AND l.incarnation = m.incarnation)
       ORDER BY COALESCE(m.started_ms, m.created_ms) LIMIT ?)`,
    [nowMs - START_INTENT_GRACE_MS, STALE_START_BATCH],
  );
  return r.changes;
}
