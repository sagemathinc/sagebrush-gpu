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
//   "abandoned" and "not-started" answer the machine as it is then: still starting while its launch
//   ends (or, with no intent written, until stale-start cleanup), failed once that's done.
//
// Restarting a stopped machine (POST /v1/machines/:machineId/start, restartMachine) is the same path for its next
// incarnation: its own GPU type and count, listed afresh, admitted by admitRestart (start.ts) onto its own allocation,
// then launched as incarnation n+1. Only the machine's own member restarts it: staff who can see it are refused (403),
// anyone else finds no such machine.

import { ERROR_STATUS, credentialUnusableBody, isGpuTypeId, mergePolicy, DEFAULT_POLICY, type ProjectPolicy, type ProviderId } from "@sbgpu/api";
import { placementPolicy } from "@sbgpu/providers";
import type { Ctx, Handlers } from "./app.ts";
import { credentialSecretsOf, launchContainer, type ContainerEnv } from "./container.ts";
import { HttpError, json } from "./http.ts";
import { machineView, memberOf, rowOf, visible } from "./machines.ts";
import { listPlacement, sharedPlacement } from "./placement.ts";
import { admitRestart, admitStart, type StartAdmission } from "./start.ts";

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
    // (a DEV harness session spends only its own $3.00 allocation, never a team's (Codex on #604))
    if (ctx.harness && body.payer === "team") throw new HttpError("policy", "the rehearsal account charges only its own allocation");
    const projectId = ctx.params.projectId as string;
    const listed = await bestOffer(ctx, projectId, body.gpuType, body.gpuCount);
    const a = await admitStart(deps.db, deps.now(), {
      userId: ctx.userId as string,
      projectId,
      payer: body.payer,
      gpuType: body.gpuType,
      gpuCount: body.gpuCount,
      listed,
      ...(body.quoteMaxPerHour !== undefined ? { quoteMaxPerHour: body.quoteMaxPerHour } : {}),
    });
    return launchAdmitted(ctx, a, listed.offer.provider);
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
    // (a DEV harness session spends only its own $3.00 allocation, never a team's (Codex on #604))
    if (ctx.harness && m.holder_kind === "team") throw new HttpError("policy", "the rehearsal account charges only its own allocation");
    const listed = await bestOffer(ctx, row.project_id, m.gpu_type, m.gpu_count);
    const a = await admitRestart(deps.db, deps.now(), { userId: ctx.userId as string, machineId: row.id, listed });
    return launchAdmitted(ctx, a, listed.offer.provider);
  },
};

/** The best offer for a start, from the shared listing (placement.ts), or noCapacity. */
async function bestOffer(ctx: Ctx, projectId: string, gpuType: string, gpuCount: number) {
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
  // (the shared listing: a start reuses one that already succeeded within LISTING_TTL_MS, so the price reads can't spend
  // the provider quota it needs; never one still running or failed. With no offer for it there, it lists afresh before
  // refusing, as stock may be back. The offers carry their listing's own time, for admission's freshness check)
  const pol = placementPolicy(policy, p.margin_bps_override ?? p.org_margin_bps);
  let placement = await listPlacement(sharedPlacement(deps.placement, "start").deps, pol, gpuCount, gpuType);
  if (!placement.offers[0]) placement = await listPlacement(sharedPlacement(deps.placement, "fresh").deps, pol, gpuCount, gpuType);
  const best = placement.offers[0];
  if (!best) {
    const why = placement.unavailableProviders.length > 0 ? ` (couldn't reach ${placement.unavailableProviders.join(", ")})` : "";
    throw new HttpError("noCapacity", `no ${gpuType} is available for this project now${why}`);
  }
  return best;
}

/** An admission's answer: its refusal, or its container launch and the machine as it is then. */
async function launchAdmitted(ctx: Ctx, a: StartAdmission, provider: ProviderId) {
  const { deps } = ctx;
  const container = deps.container!;
  const launch = deps.config.containerLaunch!;
  // (credentialUnusable names its provider, as the contract's body does: a plain HttpError with that code throws building its body)
  if (!a.ok && a.code === "credentialUnusable") return json(ERROR_STATUS.credentialUnusable, credentialUnusableBody(provider));
  if (!a.ok) throw new HttpError(a.code, `this start was refused (${a.why})`);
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
  if (outcome === "next-offer") throw new HttpError("noCapacity", "the provider has no room for that offer just now; try again in a minute");
  const row = await rowOf(deps.db, a.machineId);
  if (!row) throw new HttpError("internal", "the admitted machine can't be read");
  return json(200, machineView(row, true, deps.now()));
}
