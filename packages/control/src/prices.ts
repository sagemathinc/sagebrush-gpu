// The price list and the quote (GET /v1/projects/:projectId/gpu-types, POST /v1/projects/:projectId/quote): what a
// member may start in a project now, and at what price, from the same fresh listing the start route uses
// (placement.ts) and the same checks admission makes (start.ts), so a quote never says yes to a start admission
// would refuse for the same reasons. Neither writes anything.
//
// - A price is the hourly rate's split at the project's margin (the organization's, or the project's override), as the
//   machine's own view shows it once started (machines.ts hourlySplit). The policy's cap is applied by placement, in
//   admission's own arithmetic (providerCapForTotal), so an offer listed here is one admission accepts on price.
// - A byok organization's offers on a provider whose key is paused, or that has no key, are left out; "paused" lists
//   the allowed providers whose key is paused (the status only for a manager and above, as the contract says).
// - The quote's reason is the first that applies, in the contract's order (QUOTE_REFUSALS).

import {
  DEFAULT_POLICY,
  PROVIDER_IDS,
  isGpuTypeId,
  isPausingCredentialStatus,
  mergePolicy,
  projectRoleAtLeast,
  requiredToStart,
  reserveSeconds,
  shouldHardStop,
  toIso,
  type BasisPoints,
  type GpuTypeId,
  type PriceListItem,
  type PriceSplit,
  type PricedOffer,
  type ProjectPolicy,
  type ProjectRole,
  type ProviderId,
  type ProviderPause,
  type Quote,
  type QuoteRefusal,
} from "@sbgpu/api";
import { GPU_TYPES, placementPolicy, policyMiss, quoteOffers, type Offer } from "@sbgpu/providers";
import type { Ctx, Handlers } from "./app.ts";
import type { Db } from "./db.ts";
import { HttpError, json } from "./http.ts";
import { hourlySplit } from "./machines.ts";
import { listPlacement, type OfferLister, type PlacementDeps } from "./placement.ts";
import { meters } from "./spend.ts";
import { HARD_STOP_PERIODS, capRefusal, memberAreaKey, money, moneyQuery, teamAreaKey, type Money, type MoneyRow } from "./start.ts";

const MAX_GPUS = 8;
/** At most this many offers in an intent-first quote (the contract's "at most 3"). */
const INTENT_OFFERS = 3;

interface ProjectRow {
  org_id: string;
  billing_mode: string;
  starts_ms: number;
  ends_ms: number;
  policy_json: string;
  final_save_reserve_minutes: number;
  margin_bps_override: number | null;
  org_margin_bps: number;
}

interface Pricing {
  row: ProjectRow;
  policy: ProjectPolicy;
  marginBps: BasisPoints;
}

async function pricing(db: Db, projectId: string): Promise<Pricing> {
  const row = (
    await db.all<ProjectRow>(
      `SELECT p.org_id, o.billing_mode, p.starts_ms, p.ends_ms, p.policy_json, p.final_save_reserve_minutes, p.margin_bps_override, o.margin_bps AS org_margin_bps
       FROM projects p JOIN orgs o ON o.id = p.org_id WHERE p.id = ?`,
      [projectId],
    )
  )[0];
  if (!row) throw new HttpError("notFound", "no such project");
  let policy: ProjectPolicy;
  try {
    policy = mergePolicy(DEFAULT_POLICY, JSON.parse(row.policy_json) as Partial<ProjectPolicy>);
  } catch {
    throw new HttpError("policy", "this project's policy can't be read");
  }
  return { row, policy, marginBps: row.margin_bps_override ?? row.org_margin_bps };
}

/** An offer's hourly price as the started machine's view shows it; null when it can't be priced. */
export function hourPrice(providerCostPerHour: number, marginBps: number): PriceSplit | null {
  try {
    return hourlySplit(providerCostPerHour, marginBps);
  } catch {
    return null;
  }
}

interface Keys {
  /** Providers whose organization key is paused (byok only). */
  paused: Map<ProviderId, { status: string; lastCheckedMs: number | null; setMs: number }>;
  /** Providers without a usable key: paused, unchecked, or none (byok only). */
  unusable: Set<ProviderId>;
}

/** A byok organization's keys as a start reads them: only a key whose status is 'ok' starts anything (start.ts). */
async function keysOf(db: Db, orgId: string, billingMode: string): Promise<Keys> {
  const paused: Keys["paused"] = new Map();
  const unusable = new Set<ProviderId>();
  if (billingMode !== "byok") return { paused, unusable };
  const rows = await db.all<{ provider: ProviderId; status: string; last_checked_ms: number | null; set_ms: number }>(
    `SELECT provider, status, last_checked_ms, set_ms FROM provider_credentials WHERE org_id = ?`,
    [orgId],
  );
  for (const p of PROVIDER_IDS) {
    const r = rows.find((x) => x.provider === p);
    if (r?.status !== "ok") unusable.add(p);
    if (r && isPausingCredentialStatus(r.status)) paused.set(p, { status: r.status, lastCheckedMs: r.last_checked_ms, setMs: r.set_ms });
  }
  return { paused, unusable };
}

function pausesView(keys: Keys, policy: ProjectPolicy, role: ProjectRole | null): ProviderPause[] {
  const detail = role !== null && projectRoleAtLeast(role, "manager");
  return PROVIDER_IDS.filter((p) => keys.paused.has(p) && policy.allowedProviders.includes(p)).map((provider) => {
    const k = keys.paused.get(provider)!;
    const pause: ProviderPause = { provider, since: toIso(k.lastCheckedMs ?? k.setMs) };
    if (detail && isPausingCredentialStatus(k.status)) pause.detail = { status: k.status, lastCheckedAt: k.lastCheckedMs === null ? null : toIso(k.lastCheckedMs) };
    return pause;
  });
}

function priced(o: Offer, marginBps: number): PricedOffer | null {
  const p = hourPrice(o.providerCostPerHour, marginBps);
  if (p === null) return null;
  return { provider: o.provider, gpuType: o.gpuType, gpuCount: o.gpuCount, dataCenter: o.dataCenter, country: o.country, pricePerHour: p, stock: o.stock };
}

/**
 * How long these two read routes reuse a provider's listing (SEC's H1 on #502): every price list and quote would
 * otherwise be a provider call on the platform's key, and a rate-limited key fails everyone's starts. Per isolate, per
 * provider and query; a failed listing is reused too, so a provider that's down isn't called harder. The start route
 * never uses it: it lists fresh, and admission re-checks the offer's price and age.
 */
export const LISTING_TTL_MS = 30_000;
const listings = new Map<string, { atMs: number; offers: Promise<Offer[]> }>();
/** For tests: forget every reused listing. */
export function clearListings(): void {
  listings.clear();
}

/** The placement deps with each provider's listing reused for LISTING_TTL_MS; listedAt is the oldest listing used. */
function readPlacement(ctx: Ctx): { deps: PlacementDeps; listedAt: () => number } {
  const deps = ctx.deps.placement;
  if (!deps) throw new HttpError("unavailable", "prices aren't configured here");
  let oldest = Number.POSITIVE_INFINITY;
  const listers: PlacementDeps["listers"] = {};
  for (const [p, l] of Object.entries(deps.listers) as [ProviderId, OfferLister][]) {
    listers[p] = {
      listOffers: (q) => {
        const now = deps.clock();
        const key = JSON.stringify([p, q]);
        let e = listings.get(key);
        if (!e || now - e.atMs >= LISTING_TTL_MS || now < e.atMs) {
          e = { atMs: now, offers: Promise.resolve().then(() => l.listOffers(q)) };
          e.offers.catch(() => {});
          listings.set(key, e);
        }
        oldest = Math.min(oldest, e.atMs);
        return e.offers;
      },
    };
  }
  return { deps: { ...deps, listers }, listedAt: () => (Number.isFinite(oldest) ? oldest : deps.clock()) };
}

/** The quote's body in its exact shape, else a 400. */
function parseQuote(b: unknown): { gpuType: GpuTypeId | null; gpuCount: number; chargeTo: "member" | "team" } {
  const bad = () => new HttpError("badRequest", "the body is { gpuType?, gpuCount?, chargeTo? }");
  if (typeof b !== "object" || b === null || Array.isArray(b) || Object.getPrototypeOf(b) !== Object.prototype) throw bad();
  const o = b as Record<string, unknown>;
  if (!Object.keys(o).every((k) => k === "gpuType" || k === "gpuCount" || k === "chargeTo")) throw bad();
  if (o.gpuType !== undefined && !isGpuTypeId(o.gpuType)) throw bad();
  const gpuCount = o.gpuCount === undefined ? 1 : o.gpuCount;
  if (!Number.isSafeInteger(gpuCount) || (gpuCount as number) < 1 || (gpuCount as number) > MAX_GPUS) throw bad();
  const chargeTo = o.chargeTo === undefined ? "member" : o.chargeTo;
  if (chargeTo !== "member" && chargeTo !== "team") throw bad();
  return { gpuType: (o.gpuType as GpuTypeId | undefined) ?? null, gpuCount: gpuCount as number, chargeTo };
}

export const PRICE_HANDLERS: Handlers = {
  /**
   * Each allowed GPU type, one GPU: the cheapest offer inside the policy (its price cap included) on a provider the
   * organization can start on, with stock; null and stock "none" when there is none now.
   */
  async listGpuTypes(ctx: Ctx) {
    const { deps } = ctx;
    const projectId = ctx.params.projectId as string;
    const pr = await pricing(deps.db, projectId);
    const keys = await keysOf(deps.db, pr.row.org_id, pr.row.billing_mode);
    const read = readPlacement(ctx);
    const placement = await listPlacement(read.deps, placementPolicy(pr.policy, pr.marginBps), 1, null);
    const items: PriceListItem[] = pr.policy.allowedGpuTypes.map((gpuType) => {
      const best = placement.offers.map((l) => l.offer).find((o) => o.gpuType === gpuType && !keys.unusable.has(o.provider) && o.stock !== "none");
      const price = best ? hourPrice(best.providerCostPerHour, pr.marginBps) : null;
      return {
        gpuType,
        gpuCount: 1,
        gpuMemoryGb: GPU_TYPES.find((g) => g.id === gpuType)?.vramGb ?? 0,
        pricePerHour: price,
        stock: best && price ? best.stock : "none",
      };
    });
    return json(200, { items, asOf: toIso(read.listedAt()), paused: pausesView(keys, pr.policy, (ctx.projectRole as ProjectRole | undefined) ?? null) });
  },

  /** What a start of this type and count would cost the member or their team now, and whether it would be admitted. */
  async quote(ctx: Ctx) {
    const { deps } = ctx;
    const body = parseQuote(ctx.body);
    const projectId = ctx.params.projectId as string;
    const nowMs = deps.now();
    const pr = await pricing(deps.db, projectId);
    const me = (
      await deps.db.all<{ id: string; team_id: string | null }>(`SELECT id, team_id FROM members WHERE project_id = ? AND user_id = ? AND status = 'active'`, [projectId, ctx.userId as string])
    )[0];
    if (!me) throw new HttpError("forbidden", "only members of the project can start machines");
    const keys = await keysOf(deps.db, pr.row.org_id, pr.row.billing_mode);
    const pol = placementPolicy(pr.policy, pr.marginBps);
    // (listed once: the policy's ranked offers, and every offer listed, for the price cap and the cheapest one outside)
    const placement = await listPlacement(readPlacement(ctx).deps, pol, body.gpuCount, body.gpuType);
    // (the demo's sets (the mock backend's quote, William's spec, Dec 6), from every offer listed: allowed is this type
    // and count inside the policy but for its price and stock; underCap, within the price cap; live, on a provider the
    // organization can start on; withStock, those with stock, in placement's rank: what a start tries, in order)
    const miss = (o: Offer) => policyMiss(o, pol, body.gpuCount);
    const byCost = (a: Offer, b: Offer) => a.providerCostPerHour - b.providerCostPerHour || (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0) || (a.dataCenter < b.dataCenter ? -1 : 1);
    const allowed = placement.listed.filter((o) => (body.gpuType === null || o.gpuType === body.gpuType) && [null, "noStock", "overPrice"].includes(miss(o))).sort(byCost);
    const underCap = allowed.filter((o) => miss(o) !== "overPrice");
    const live = underCap.filter((o) => !keys.unusable.has(o.provider));
    const withStock = placement.offers.map((l) => l.offer).filter((o) => !keys.unusable.has(o.provider));
    const cheapest = withStock[0] ?? null;

    // the allocation it would charge
    const holder = body.chargeTo === "member" ? { kind: "member" as const, id: me.id } : me.team_id === null ? null : { kind: "team" as const, id: me.team_id };
    let mn: Money | null = null;
    let moneyFailed = false;
    if (holder) {
      const q = moneyQuery(projectId, holder.kind, holder.id);
      try {
        mn = money(await deps.db.all<MoneyRow>(q.sql, q.params), nowMs);
      } catch {
        moneyFailed = true;
      }
    }
    const remaining = mn ? ((await meters(deps.db, projectId, nowMs, [mn.allocationId]))[0]?.remaining ?? 0) : 0;
    let required: number | null = null;
    let money_ok = false;
    if (mn && cheapest) {
      try {
        const periods = { ...HARD_STOP_PERIODS, reserveSeconds: reserveSeconds(pr.row.final_save_reserve_minutes, mn.saveEstimateSeconds) };
        const start = { unspent: mn.unspent, newMachine: { providerCostPerHour: cheapest.providerCostPerHour, marginBps: pr.marginBps }, running: mn.commitments, unbilledSeconds: mn.unbilledSeconds, minStartMinutes: pr.policy.minStartMinutes, ...periods };
        required = requiredToStart(start);
        money_ok = !shouldHardStop({ unspent: mn.unspent, machines: mn.commitments, unbilledSeconds: mn.unbilledSeconds, ...periods }) && mn.unspent >= required;
      } catch {
        required = null;
      }
    }

    // the caps admission checks, for the cheapest offer's count
    let capped = false;
    if (cheapest) {
      const mKey = memberAreaKey(projectId, me.id);
      const tKey = me.team_id === null ? null : teamAreaKey(projectId, me.team_id);
      const caps = { member: pr.policy.maxMachinesPerMember, project: pr.policy.maxConcurrentMachines, team: pr.policy.maxGpusPerTeam };
      const why = await capRefusal(deps.db, me.id, mKey, projectId, pr.row.policy_json, tKey, me.team_id, body.gpuCount, caps);
      if (why === "busy" || why === "notMember") throw new HttpError("conflict", "the project changed meanwhile; ask again");
      capped = why !== null;
    }

    let reason: QuoteRefusal | null = null;
    if (nowMs < pr.row.starts_ms) reason = "projectNotStarted";
    else if (nowMs >= pr.row.ends_ms) reason = "projectEnded";
    else if ((body.gpuType !== null && !pr.policy.allowedGpuTypes.includes(body.gpuType)) || holder === null || (!mn && !moneyFailed)) reason = "policy";
    else if (allowed.length > 0 && underCap.length === 0) reason = "priceCap";
    else if (live.length === 0 && underCap.length > 0 && underCap.every((o) => keys.paused.has(o.provider))) reason = "credentialUnusable";
    else if (withStock.length === 0) reason = "noCapacity";
    else if (capped) reason = "concurrencyCap";
    else if (!money_ok) reason = "allocationTooLow";

    // (as the demo shows them: the offers with stock; else the sold-out ones it could start on; else, over the price
    // cap, those offers with their prices; none when every offer within the cap is on a paused key)
    const shown = withStock.length > 0 ? withStock : live.length > 0 ? live : underCap.length > 0 ? [] : allowed.filter((o) => !keys.unusable.has(o.provider));
    const offers: PricedOffer[] = [];
    for (const o of shown.slice(0, body.gpuType === null ? INTENT_OFFERS : shown.length)) {
      const p = priced(o, pr.marginBps);
      if (p) offers.push(p);
    }
    const out: Quote = {
      gpuType: body.gpuType ?? offers[0]?.gpuType ?? null,
      gpuCount: body.gpuCount,
      offers,
      allocationId: mn?.allocationId ?? null,
      remaining,
      requiredToStart: required,
      canStart: reason === null,
    };
    if (body.gpuType === null) {
      // (the cheapest offer a member could otherwise take, just outside the policy)
      const outside = quoteOffers(placement.listed, pol, body.gpuCount, INTENT_OFFERS).outside;
      const offer = outside ? priced(outside.offer, pr.marginBps) : null;
      out.outside = outside && offer ? { offer, reason: outside.reason } : null;
    }
    if (reason !== null) out.reason = reason;
    if (reason === "credentialUnusable") out.reasonProvider = PROVIDER_IDS.find((p) => keys.paused.has(p) && underCap.some((o) => o.provider === p))!;
    return json(200, out);
  },
};
