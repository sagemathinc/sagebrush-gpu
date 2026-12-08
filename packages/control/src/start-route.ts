// Starting a machine (POST /v1/projects/:projectId/machines; the start contract, admission design r3):
// fresh ranked offers from placement, admission of the best one (start.ts: the price, the money, the
// caps, all in one guarded write), then its container launch (container.ts). The answer is the
// machine as it is then: starting, or failed with why.
//
// - No offer (none the policy allows, or every provider unavailable) refuses noCapacity, naming the
//   providers that couldn't be listed. The queue isn't built: a start is refused, never held.
// - An admission refusal is the answer, with its code: nothing was written.
// - The launch: "created" and "unknown" answer the starting machine (the watchdog owns an unknown
//   create, and finds any pod by its name). "next-offer" (the provider refused that offer and made
//   nothing) answers noCapacity, retryable: launchContainer answers it only once the refused launch reads
//   terminated (its machine failed, its place freed), so a retry is admitted afresh on the next offer.
//   A start falls through: on "next-offer" the next-ranked offer of the same type in another data center is
//   admitted afresh (a new machine, its own admission) and launched, at most START_MAX_CREATES creates, and none
//   admitted START_FALL_THROUGH_MS or more after the first create began; each refusal drops the shared listings (that
//   place is sold out); when all are refused, the answer is noCapacity and an alert names each refused offer.
//   A restart doesn't fall through (its refused incarnation fails the machine).
//   "abandoned" and "not-started" answer the machine as it is then: still starting while its launch
//   ends (or, with no intent written, until stale-start cleanup), failed once that's done.
//
// Restarting a stopped machine (POST /v1/machines/:machineId/start, restartMachine) is the same path for its next
// incarnation: its own GPU type and count, listed afresh, admitted by admitRestart (start.ts) onto its own allocation,
// then launched as incarnation n+1. Only the machine's own member restarts it: staff who can see it are refused (403),
// anyone else finds no such machine.

import { ERROR_STATUS, credentialUnusableBody, isGpuTypeId, mergePolicy, DEFAULT_POLICY, type ProjectPolicy } from "@sbgpu/api";
import { placementPolicy } from "@sbgpu/providers";
import type { Ctx, Handlers } from "./app.ts";
import { credentialSecretsOf, launchContainer, type ContainerEnv } from "./container.ts";
import { HttpError, json } from "./http.ts";
import { machineView, memberOf, rowOf, visible } from "./machines.ts";
import { clearListings, listPlacement, sharedPlacement } from "./placement.ts";
import { PROVIDER_CALL_DEADLINE_MS } from "./vm.ts";
import { admitRestart, admitStart, type ListedOffer, type StartAdmission } from "./start.ts";
import { HARNESS_MAX_ALLOCATION } from "./harness.ts";

/** At most this many creates for one start: the best offer, then the next ones the provider may still have room in. */
export const START_MAX_CREATES = 3;
/**
 * No further attempt of a start is admitted this long after its first create began (a refusal is quick; a create may take
 * LAUNCH_CALL_DEADLINE_MS). The bound is on the admission: the create it leads to follows at once.
 */
export const START_FALL_THROUGH_MS = 20_000;

/** The disk every container launch asks for, in GB. */
export const LAUNCH_DISK_GB = 20;
const MAX_GPUS = 8;
const SAFE = 9007199254740991;

interface StartBody {
  gpuType: string;
  gpuCount: number;
  payer: "member" | "team";
  quoteMaxPerHour?: number;
}

/** StartMachineRequest in its exact shape (only its own keys, each in its range; an omitted one defaults, a null is refused), else a 400. */
function parse(b: unknown): StartBody {
  const bad = () => new HttpError("badRequest", "the body is { gpuType, gpuCount?, chargeTo?, maxPricePerHour? }");
  if (typeof b !== "object" || b === null || Array.isArray(b) || Object.getPrototypeOf(b) !== Object.prototype) throw bad();
  const o = b as Record<string, unknown>;
  if (!Object.keys(o).every((k) => k === "gpuType" || k === "gpuCount" || k === "chargeTo" || k === "maxPricePerHour")) throw bad();
  if (!isGpuTypeId(o.gpuType)) throw bad();
  const gpuCount = o.gpuCount === undefined ? 1 : o.gpuCount;
  if (!Number.isSafeInteger(gpuCount) || (gpuCount as number) < 1 || (gpuCount as number) > MAX_GPUS) throw bad();
  const chargeTo = o.chargeTo === undefined ? "member" : o.chargeTo;
  if (chargeTo !== "member" && chargeTo !== "team") throw bad();
  if (o.maxPricePerHour !== undefined && (!Number.isSafeInteger(o.maxPricePerHour) || (o.maxPricePerHour as number) < 0 || (o.maxPricePerHour as number) > SAFE)) throw bad();
  return { gpuType: o.gpuType, gpuCount: gpuCount as number, payer: chargeTo, ...(o.maxPricePerHour !== undefined ? { quoteMaxPerHour: o.maxPricePerHour as number } : {}) };
}

export const START_HANDLERS: Handlers = {
  async startMachine(ctx: Ctx) {
    const { deps } = ctx;
    const body = parse(ctx.body);
    // (a DEV harness session spends only its own $1.00 allocation, never a team's (Codex on #604))
    if (ctx.harness && body.payer === "team") throw new HttpError("policy", "the rehearsal account charges only its own allocation");
    const projectId = ctx.params.projectId as string;
    const { offers, fallback } = await rankedOffers(ctx, projectId, body.gpuType, body.gpuCount);
    // (the ranked offers, one a place: each refused one ("next-offer": nothing made, its launch terminated, its
    // machine failed and its accrual closed) falls through to the next, admitted afresh as a new machine with its own
    // money and caps check; an admission refusal or any other outcome is the answer)
    const refused: ListedOffer[] = [];
    let firstCreateMs: number | null = null;
    let tooLate = false;
    // (placement lists each place once: a place just refused is never offered again in this start)
    for (const listed of offers) {
      if (refused.length >= START_MAX_CREATES) break;
      if (firstCreateMs !== null && deps.now() - firstCreateMs >= START_FALL_THROUGH_MS) break;
      const a = await admitStart(deps.db, deps.now(), {
        userId: ctx.userId as string,
        projectId,
        payer: body.payer,
        gpuType: body.gpuType,
        gpuCount: body.gpuCount,
        listed,
        ...(body.quoteMaxPerHour !== undefined ? { quoteMaxPerHour: body.quoteMaxPerHour } : {}),
        // (a DEV harness session spends at most its $1.00, even if an owner raises its allocation while this start lists)
        ...(ctx.harness ? { capAllocation: HARNESS_MAX_ALLOCATION } : {}),
      });
      const answer = await launchAdmitted(ctx, a, listed, fallback, {
        onCreate: () => void (firstCreateMs ??= deps.now()),
        ...(firstCreateMs !== null ? { notAfterMs: firstCreateMs + START_FALL_THROUGH_MS } : {}),
      });
      // (admitted, but its create would have begun past the window: ended uncreated, and the start ends here)
      if (answer === "too-late") {
        tooLate = true;
        break;
      }
      if (answer !== "next-offer") return answer;
      refused.push(listed);
      // (that place is sold out: the shared listings that offered it are dropped at once, so the next quote or start,
      // however this one ends, lists afresh (Codex on #766, 2))
      clearListings();
    }
    deps.alert(
      `start: ${body.gpuType} x${body.gpuCount} refused by the provider at ${refused.length} offer(s): ` +
        refused.map((x) => `${x.offer.provider}/${x.offer.dataCenter}/${x.offer.gpuType}`).join(", ") + (tooLate ? " (then out of time)" : ""),
    );
    throw new HttpError("noCapacity", "the provider has no room for that offer just now; try again in a minute");
  },

  async restartMachine(ctx: Ctx) {
    const { deps } = ctx;
    const b = ctx.body;
    if (b !== undefined && b !== null && (typeof b !== "object" || Array.isArray(b) || Object.getPrototypeOf(b) !== Object.prototype || Object.keys(b).length > 0)) {
      throw new HttpError("badRequest", "the body is {}");
    }
    // (only the machine's own member: staff who can see it are refused, anyone else finds nothing)
    const row = await visible(ctx);
    if (row.member_id !== (await memberOf(deps.db, row.project_id, ctx.userId as string))) throw new HttpError("forbidden", "only the machine's own member restarts it");
    // (only from stopped, refused before any provider is listed; admission checks it again, and its write once more)
    if (row.state !== "stopped") throw new HttpError("invalidState", `a ${row.state} machine can't be started; only a stopped one`);
    const m = (
      await deps.db.all<{ gpu_type: string; gpu_count: number; holder_kind: string }>(
        `SELECT m.gpu_type, m.gpu_count, al.holder_kind FROM machines m JOIN allocations al ON al.id = m.allocation_id WHERE m.id = ?`,
        [row.id],
      )
    )[0];
    if (!m) throw new HttpError("notFound", "no such machine");
    // (a DEV harness session spends only its own $1.00 allocation, never a team's (Codex on #604))
    if (ctx.harness && m.holder_kind === "team") throw new HttpError("policy", "the rehearsal account charges only its own allocation");
    const { offers, fallback } = await rankedOffers(ctx, row.project_id, m.gpu_type, m.gpu_count);
    const listed = offers[0]!;
    const a = await admitRestart(deps.db, deps.now(), {
      userId: ctx.userId as string,
      machineId: row.id,
      listed,
      // (a DEV harness session spends at most its own allocation's cap, as its starts do)
      ...(ctx.harness ? { capAllocation: HARNESS_MAX_ALLOCATION } : {}),
    });
    const answer = await launchAdmitted(ctx, a, listed, fallback);
    if (answer === "next-offer" || answer === "too-late") {
      clearListings();
      throw new HttpError("noCapacity", "the provider has no room for that offer just now; try again in a minute");
    }
    return answer;
  },
};


/**
 * The offers for a start or restart, best first (at least one), from a fresh listing (placement.ts), or noCapacity.
 * `fallback`: they came from the last listing that succeeded within LISTING_TTL_MS, used only when the fresh call itself
 * failed (#673).
 */
async function rankedOffers(ctx: Ctx, projectId: string, gpuType: string, gpuCount: number): Promise<{ offers: ListedOffer[]; fallback: boolean }> {
  const { deps } = ctx;
  const container = deps.container;
  const launch = deps.config.containerLaunch;
  if (!container || !launch || deps.config.installation === null || !deps.placement) throw new HttpError("unavailable", "starting machines isn't configured here");
  // (the project's policy and margin, as admission reads them, to list only what it can admit)
  const p = (
    await deps.db.all<{ policy_json: string; margin_bps_override: number | null; org_margin_bps: number }>(
      `SELECT p.policy_json, p.margin_bps_override, o.margin_bps AS org_margin_bps FROM projects p JOIN orgs o ON o.id = p.org_id WHERE p.id = ?`,
      [projectId],
    )
  )[0];
  if (!p) throw new HttpError("notFound", "no such project");
  let policy: ProjectPolicy;
  try {
    policy = mergePolicy(DEFAULT_POLICY, JSON.parse(p.policy_json) as Partial<ProjectPolicy>);
  } catch {
    throw new HttpError("policy", "this project's policy can't be read");
  }
  // (a fresh listing: admission and billing use the provider's current rate and stock, never a cached one (Codex at
  // 05efd60 on #502). The offers carry their listing's own time, for admission's freshness check)
  const pol = placementPolicy(policy, p.margin_bps_override ?? p.org_margin_bps);
  const fresh = sharedPlacement(deps.placement, "fresh");
  let placement = await listPlacement(fresh.deps, pol, gpuCount, gpuType);
  // (a listing that answered past placement's deadline by control's clock (a delayed timer may have let it through),
  // with offers or none, is no answer: the providers unavailable, so never admitted, and the fallback may apply (Codex
  // final round on #673, 1; at 1c9161f, 3))
  if (deps.now() - fresh.listedAt() >= PROVIDER_CALL_DEADLINE_MS) {
    placement = { ...placement, offers: [], unavailableProviders: [...new Set([...placement.unavailableProviders, ...pol.allowedProviders.filter((x) => deps.placement!.listers[x] !== undefined)])] };
  }
  // (only when the fresh call itself failed: the last listing that succeeded within LISTING_TTL_MS, marked below)
  let fallback = false;
  if (!placement.offers[0] && placement.unavailableProviders.length > 0) {
    const cached = await listPlacement(sharedPlacement(deps.placement, "fallback").deps, pol, gpuCount, gpuType);
    if (cached.offers[0]) {
      placement = cached;
      fallback = true;
    }
  }
  const best = placement.offers[0];
  if (!best) {
    const why = placement.unavailableProviders.length > 0 ? ` (couldn't reach ${placement.unavailableProviders.join(", ")})` : "";
    throw new HttpError("noCapacity", `no ${gpuType} is available for this project now${why}`);
  }
  return { offers: placement.offers, fallback };
}

/**
 * An admission's answer: its refusal, or its container launch and the machine as it is then; "next-offer" when the
 * provider refused that offer and its launch reads terminated (the caller may try another).
 */
async function launchAdmitted(
  ctx: Ctx, a: StartAdmission, listed: ListedOffer, fallback: boolean, window: { notAfterMs?: number; onCreate?: () => void } = {},
): Promise<Response | "next-offer" | "too-late"> {
  const { deps } = ctx;
  const container = deps.container!;
  const launch = deps.config.containerLaunch!;
  // (credentialUnusable names its provider, as the contract's body does: a plain HttpError with that code throws building its body)
  if (!a.ok && a.code === "credentialUnusable") return json(ERROR_STATUS.credentialUnusable, credentialUnusableBody(listed.offer.provider));
  if (!a.ok) throw new HttpError(a.code, `this start was refused (${a.why})`);
  // (admitted on the fallback listing: its rate may be up to LISTING_TTL_MS stale, so the start is recorded for reconciling
  // (cached_starts, 0052: its machine and incarnation, the listing's time and the admitted rate), and alerted)
  if (fallback) {
    // (a failed write never aborts the admitted start, which would strand its place until stale-start cleanup: the
    // alert below still names it (Codex final round on #673, 2))
    await deps.db
      .run(
        `INSERT INTO cached_starts (machine_id, incarnation, listed_at_ms, admitted_ms, provider_cost_per_hour, margin_bps) VALUES (?, ?, ?, ?, ?, ?)`,
        [a.machineId, a.incarnation, listed.listedAtMs, deps.now(), a.rate.providerCostPerHour, a.rate.marginBps],
      )
      .catch(() => deps.alert(`machine ${a.machineId}/${a.incarnation}: its cached-start record wasn't written; reconcile from this alert`));
    deps.alert(
      `machine ${a.machineId}/${a.incarnation}: started on a cached listing from ${new Date(listed.listedAtMs).toISOString()} (its fresh listing failed); ` +
        `admitted at ${a.rate.providerCostPerHour} micro-USD/h, which may be stale: reconcile against the provider's rate`,
    );
  }
  const env: ContainerEnv = {
    installation: deps.config.installation!,
    db: deps.db,
    clock: deps.now,
    provider: container.provider,
    expect: container.expect,
    randomBytes: deps.randomBytes,
    elapsedMs: () => 0,
    // (a start on the organization's own key (BYOK) is created on that key, opened for this call only)
    orgProvider: container.orgProvider,
    credentialSecrets: credentialSecretsOf(deps.config),
    alert: (line) => deps.alert(line),
  };
  const outcome = await launchContainer(env, {
    ...window,
    machineId: a.machineId,
    incarnation: a.incarnation,
    agentSha256: launch.agentSha256,
    setupRequired: launch.setupRequired,
    teamSave: launch.teamSave,
    credentialKind: a.credentialKind,
    ...(a.credentialKind === "org" ? { credential: a.credential } : {}),
    rate: a.rate,
    spec: {
      machineId: a.machineId,
      gpuType: a.launch.gpuType as never,
      gpuCount: a.launch.gpuCount,
      dataCenter: a.launch.dataCenter,
      image: container.expect.image,
      diskGb: LAUNCH_DISK_GB,
      launcher: container.expect.launcher,
      maxProviderCostPerHour: a.launch.maxProviderCostPerHour,
    },
  });
  if (outcome === "next-offer" || outcome === "too-late") return outcome;
  const row = await rowOf(deps.db, a.machineId);
  if (!row) throw new HttpError("internal", "the admitted machine can't be read");
  return json(200, machineView(row, true, deps.now()));
}
