// Placement for the start and quote routes: the offers a project's policy allows, listed fresh
// from the providers that have a launch path, ranked (cheapest first), and stamped with control's
// clock so admission can tell how old they are. A provider whose list fails or is late is named
// as unavailable and its offers are left out; the others' offers stand. A late answer changes
// nothing: only what each call returned within its deadline is used.

import { rankAllowed, rankOffers, type Offer, type OfferQuery, type PlacementPolicy, type ProviderId } from "@sbgpu/providers";
import { offerAdmissible, type ListedOffer } from "./start.ts";
import { withDeadline } from "./vm.ts";

/** The one call placement makes on a provider. */
export interface OfferLister {
  listOffers(query: OfferQuery): Promise<Offer[]>;
}

export interface PlacementDeps {
  /** The adapters of providers with a launch path (today RunPod, in container mode), by provider. */
  listers: Partial<Record<ProviderId, OfferLister>>;
  /** Control's clock. */
  clock: () => number;
}

export interface Placement {
  /** Ranked best first, every one stamped with the same listing time. */
  offers: ListedOffer[];
  /** Providers the policy allows that have a launch path but couldn't be listed now, in order. */
  unavailableProviders: ProviderId[];
  /**
   * Every admissible offer those providers listed, of any type and inside the policy or not (the quote's
   * reasons: the price cap, the cheapest offer just outside); never used to start.
   */
  listed: Offer[];
}

/**
 * The offers for `gpuCount` GPUs (of `gpuType`, or of any allowed type when it's null): one list
 * call to each provider the policy allows and that has a launch path, at the same time and each
 * within its deadline. Offers a provider returns for another provider are dropped. They are
 * stamped with the clock after every call has answered or timed out, then ranked, and only the
 * best of several offers for the same GPU type and count at the same provider's data center is
 * kept (a caller's next offer after a refusal is somewhere else).
 */
export async function listPlacement(deps: PlacementDeps, policy: PlacementPolicy, gpuCount: number, gpuType: string | null): Promise<Placement> {
  const providers = [...new Set(policy.allowedProviders)].filter((p) => deps.listers[p] !== undefined).sort();
  const lists = await Promise.all(
    providers.map((p) => withDeadline<Offer[] | "unavailable">(() => deps.listers[p]!.listOffers({ gpuCount }).then((x) => (Array.isArray(x) ? [...x] : "unavailable")), "unavailable")),
  );
  const listedAtMs = deps.clock();
  const offers: Offer[] = [];
  const unavailableProviders: ProviderId[] = [];
  lists.forEach((list, i) => {
    const p = providers[i]!;
    if (list === "unavailable") unavailableProviders.push(p);
    // (one entry at a time: a list of any length, and an entry admission wouldn't accept (not an
    // object, a malformed data center, a cost out of bounds), never throw and never rank)
    else for (const o of list) if (offerAdmissible(o) && o.provider === p) offers.push(o);
  });
  const ranked = gpuType === null ? rankAllowed(offers, policy, gpuCount) : rankOffers(offers, policy, { gpuType, gpuCount });
  const seen = new Set<string>();
  const best = ranked.filter((o) => {
    const key = JSON.stringify([o.provider, o.gpuType, o.gpuCount, o.dataCenter]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { offers: best.map((offer) => ({ offer, listedAtMs })), unavailableProviders, listed: offers };
}

/**
 * How long a provider's listing is reused (SEC's H1 and Codex's final 1 on #502): every price list, quote and start would
 * otherwise be a provider call on the platform's key, and reads spending a rate-limited key would fail the starts. Per
 * isolate (the Worker builds its listers per request), per provider and query.
 */
export const LISTING_TTL_MS = 30_000;
const listings = new Map<string, { atMs: number; offers: Promise<Offer[]>; settled: boolean; failed: boolean }>();
/** For tests: forget every reused listing. */
export function clearListings(): void {
  listings.clear();
}

/**
 * How a caller shares the listings:
 * - "read" (the price list and quotes): any listing within LISTING_TTL_MS, still running or failed too, so overlapping
 *   reads make one call and a provider that's down isn't called harder;
 * - "start": only a listing that already succeeded within LISTING_TTL_MS, never one still running (a slow or hung call
 *   must not hold a start) nor a failed one;
 * - "fresh": always a new call, which replaces the shared one (a start whose shared listing had no offer for it, Codex
 *   on #502: stock may be back).
 */
export type ListingUse = "read" | "start" | "fresh";

/**
 * The placement deps with each provider's listing shared for LISTING_TTL_MS, as `use` allows. The deps' clock answers
 * the OLDEST listing used, the time listPlacement stamps on its offers, so admission's freshness check (OFFER_FRESH_MS)
 * sees the listing's real age.
 */
export function sharedPlacement(deps: PlacementDeps, use: ListingUse): { deps: PlacementDeps; listedAt: () => number } {
  let oldest = Number.POSITIVE_INFINITY;
  const listers: PlacementDeps["listers"] = {};
  for (const [p, l] of Object.entries(deps.listers) as [ProviderId, OfferLister][]) {
    listers[p] = {
      listOffers: (q) => {
        const now = deps.clock();
        const key = JSON.stringify([p, q]);
        let e = listings.get(key);
        const live = e !== undefined && now - e.atMs < LISTING_TTL_MS && now >= e.atMs;
        const usable = live && (use === "read" || (use === "start" && e!.settled && !e!.failed));
        if (!usable) {
          const fresh = { atMs: now, offers: Promise.resolve().then(() => l.listOffers(q)), settled: false, failed: false };
          fresh.offers.then(
            () => {
              fresh.settled = true;
            },
            () => {
              fresh.settled = true;
              fresh.failed = true;
            },
          );
          e = fresh;
          listings.set(key, e);
        }
        oldest = Math.min(oldest, e!.atMs);
        return e!.offers;
      },
    };
  }
  const listedAt = () => (Number.isFinite(oldest) ? oldest : deps.clock());
  return { deps: { listers, clock: listedAt }, listedAt };
}
