// Placement for the start and quote routes: the offers a project's policy allows, listed fresh
// from the providers that have a launch path, ranked (cheapest first), and stamped with control's
// clock so admission can tell how old they are. A provider whose list fails or is late is named
// as unavailable and its offers are left out; the others' offers stand. A late answer changes
// nothing: only what each call returned within its deadline is used.

import { rankAllowed, rankOffers, type Offer, type OfferQuery, type PlacementPolicy, type ProviderId } from "@sbgpu/providers";
import { offerAdmissible, type ListedOffer } from "./start.ts";
import { PROVIDER_CALL_DEADLINE_MS, withDeadline } from "./vm.ts";

/** The one call placement makes on a provider. */
export interface OfferLister {
  listOffers(query: OfferQuery): Promise<Offer[]>;
  /**
   * Placement's verdict on the answer to `query` it just used: accepted (within its deadline) or not. A shared listing
   * (sharedPlacement) keeps an answer for others only once placement has accepted it (Codex at 2f30f77 on #673).
   */
  verdict?(query: OfferQuery, accepted: boolean): void;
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
  // (each provider's answer, accepted or not, as placement decided it: a shared listing keeps only accepted ones)
  providers.forEach((p, i) => deps.listers[p]!.verdict?.({ gpuCount }, lists[i] !== "unavailable"));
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
interface Entry {
  atMs: number;
  /** Its offers, once it answered (undefined until then, or once placement rejected it). */
  result?: Offer[] | undefined;
  /** Each provider call's number, in the order made: the newer of two results is the larger, whatever their clock times. */
  seq: number;
  /** The clearListings generation it was made in: a result that lands after a drop is never kept. */
  gen: number;
  offers: Promise<Offer[]>;
  settled: boolean;
  failed: boolean;
}
const listings = new Map<string, Entry>();
/** Each provider and query's newest listing that succeeded in time, for a start's fallback when its own fresh call fails. */
const lastGood = new Map<string, { atMs: number; seq: number; offers: Offer[] }>();
let callSeq = 0;
let generation = 0;
/**
 * Forget every reused listing: for tests, and after a provider refused a start's offer (next-offer), so neither a retry's
 * fallback nor a quote offers that place again from a listing that predates the refusal (Codex at 05efd60 on #502, 1).
 * A call still in flight then lands in an older generation and is kept nowhere (Codex at c659713 on #673, 3).
 */
export function clearListings(): void {
  listings.clear();
  lastGood.clear();
  generation++;
}

/**
 * How a caller shares the listings:
 * - "read" (the price list and quotes): any listing within LISTING_TTL_MS, still running or failed too, so overlapping
 *   reads make one call and a provider that's down isn't called harder;
 * - "start": only a listing that already succeeded within LISTING_TTL_MS, never one still running (a slow or hung call
 *   must not hold a start) nor a failed one;
 * - "fresh": always a new call, which replaces the shared one once it has succeeded in time. A start lists this way: admission and billing then use the
 *   provider's current rate and stock, never a cached one up to LISTING_TTL_MS old (Codex at 05efd60 on #502: a sold-out
 *   place retried, a valid cap refused after a price drop, and a start billed at the older, higher rate);
 * - "fallback": only the last listing that succeeded within LISTING_TTL_MS, and never a call: a start's fallback when its
 *   fresh call failed (a rate-limited or unreachable provider), so a start just after a quote still starts. The start
 *   route marks a start admitted this way (an alert naming the machine), so a charge at its rate can be reconciled.
 */
export type ListingUse = "read" | "start" | "fresh" | "fallback";

/**
 * The placement deps with each provider's listing shared for LISTING_TTL_MS, as `use` allows. The deps' clock answers
 * the OLDEST listing used, the time listPlacement stamps on its offers, so admission's freshness check (OFFER_FRESH_MS)
 * sees the listing's real age.
 */
export function sharedPlacement(deps: PlacementDeps, use: ListingUse): { deps: PlacementDeps; listedAt: () => number } {
  let oldest = Number.POSITIVE_INFINITY;
  /** The entry each query was answered from in this placement, for placement's verdict on it. */
  const issued = new Map<string, Entry>();
  const listers: PlacementDeps["listers"] = {};
  for (const [p, l] of Object.entries(deps.listers) as [ProviderId, OfferLister][]) {
    listers[p] = {
      verdict: (q, accepted) => {
        const key = JSON.stringify([p, q]);
        const e = issued.get(key);
        if (!e) return;
        // (rejected by placement (late by its own deadline, or not a list): never the fallback, and a read that reuses it
        // gets the failure, as for a provider that's down (which is reused so it isn't called harder), never its offers)
        if (!accepted || !e.settled || e.failed || e.result === undefined || e.gen !== generation) {
          e.failed = true;
          if (e.result !== undefined) {
            e.result = undefined;
            e.offers = Promise.reject(new Error("rejected by placement"));
            e.offers.catch(() => undefined);
          }
          return;
        }
        // (accepted: shared with others, and the fallback's last good listing, if it's the newest call's)
        const cur = listings.get(key);
        if (!cur || cur.seq <= e.seq) listings.set(key, e);
        const g = lastGood.get(key);
        if (!g || g.seq < e.seq) lastGood.set(key, { atMs: e.atMs, seq: e.seq, offers: e.result });
      },
      listOffers: (q) => {
        const now = deps.clock();
        const key = JSON.stringify([p, q]);
        if (use === "fallback") {
          const g = lastGood.get(key);
          if (!g || !(now - g.atMs < LISTING_TTL_MS && now >= g.atMs)) return Promise.reject(new Error("no recent listing"));
          oldest = Math.min(oldest, g.atMs);
          return Promise.resolve(g.offers.slice());
        }
        let e = listings.get(key);
        const live = e !== undefined && now - e.atMs < LISTING_TTL_MS && now >= e.atMs;
        const usable = live && (use === "read" || (use === "start" && e!.settled && !e!.failed));
        if (!usable) {
          const started = performance.now();
          const fresh: Entry = { atMs: now, seq: ++callSeq, gen: generation, offers: Promise.resolve().then(() => l.listOffers(q)), settled: false, failed: false };
          fresh.offers.then(
            (offers) => {
              fresh.settled = true;
              // (late by either clock (a late answer changes nothing): never kept. Whether it's kept at all is placement's
              // verdict, below, which also refuses an older generation's and an older call's (Codex at c659713 on #673, 2-4))
              // (late by either clock: the timer's (performance) or control's own, as a delayed timer may hide one)
              if (performance.now() - started >= PROVIDER_CALL_DEADLINE_MS || deps.clock() - fresh.atMs >= PROVIDER_CALL_DEADLINE_MS) {
                fresh.failed = true;
                if (listings.get(key) === fresh) listings.delete(key);
                return;
              }
              fresh.result = offers;
            },
            () => {
              fresh.settled = true;
              fresh.failed = true;
            },
          );
          e = fresh;
          // (a read shares its call at once, so overlapping reads make one; a start's fresh call is shared only once it has
          // succeeded in time, so its failure never hides a listing that others can still use (Codex at c659713 on #673, 1))
          if (use !== "fresh") listings.set(key, e);
        }
        issued.set(key, e!);
        oldest = Math.min(oldest, e!.atMs);
        return e!.offers;
      },
    };
  }
  const listedAt = () => (Number.isFinite(oldest) ? oldest : deps.clock());
  return { deps: { listers, clock: listedAt }, listedAt };
}
