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

import { isGpuTypeId, mergePolicy, DEFAULT_POLICY, type ProjectPolicy } from "@sbgpu/api";
import { placementPolicy } from "@sbgpu/providers";
import type { Ctx, Handlers } from "./app.ts";
import { launchContainer, type ContainerEnv } from "./container.ts";
import type { Db } from "./db.ts";
import { HttpError, json } from "./http.ts";
import { machineView, rowOf } from "./machines.ts";
import { listPlacement } from "./placement.ts";
import { admitStart } from "./start.ts";

/** The window start calls are bounded over, and how many a user, and an organization, may make in it (SEC C1). */
export const START_CALL_WINDOW_MS = 10 * 60_000;
export const START_CALLS_PER_USER = 10;
export const START_CALLS_PER_ORG = 120;

/** Start-call records past the window, pruned (the scheduled job): soonest first, at most a batch a run. */
export async function pruneStartCalls(db: Db, nowMs: number, batch: number): Promise<number> {
  const r = await db.run(`DELETE FROM start_calls WHERE rowid IN (SELECT rowid FROM start_calls WHERE at_ms <= ? ORDER BY at_ms LIMIT ?)`, [nowMs - START_CALL_WINDOW_MS, batch]);
  return r.changes;
}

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
    const projectId = ctx.params.projectId as string;
    const container = deps.container;
    const launch = deps.config.containerLaunch;
    if (!container || !launch || deps.config.installation === null || !deps.placement) throw new HttpError("unavailable", "starting machines isn't configured here");
    // (the project's policy and margin, as admission reads them, to list only what it can admit)
    const p = (
      await deps.db.all<{ policy_json: string; margin_bps_override: number | null; org_margin_bps: number; org_id: string }>(
        `SELECT p.policy_json, p.margin_bps_override, o.margin_bps AS org_margin_bps, o.id AS org_id FROM projects p JOIN orgs o ON o.id = p.org_id WHERE p.id = ?`,
        [projectId],
      )
    )[0];
    if (!p) throw new HttpError("notFound", "no such project");
    // (SEC C1: each start lists the platform's provider account fresh and may create, so starts are bounded
    // per user and per organization over a short window; the call is recorded, in one guarded insert, before
    // any provider is asked, and the one past either bound is refused with nothing listed)
    const t = deps.now();
    const since = t - START_CALL_WINDOW_MS;
    const recorded = await deps.db.run(
      `INSERT INTO start_calls (user_id, org_id, at_ms) SELECT ?, ?, ?
       WHERE (SELECT COUNT(*) FROM start_calls WHERE user_id = ? AND at_ms > ?) < ?
         AND (SELECT COUNT(*) FROM start_calls WHERE org_id = ? AND at_ms > ?) < ?`,
      [ctx.userId as string, p.org_id, t, ctx.userId as string, since, START_CALLS_PER_USER, p.org_id, since, START_CALLS_PER_ORG],
    );
    if (recorded.changes !== 1) throw new HttpError("rateLimited", "too many starts just now; try again in a few minutes");
    let policy: ProjectPolicy;
    try {
      policy = mergePolicy(DEFAULT_POLICY, JSON.parse(p.policy_json) as Partial<ProjectPolicy>);
    } catch {
      throw new HttpError("policy", "this project's policy can't be read");
    }
    const placement = await listPlacement(deps.placement, placementPolicy(policy, p.margin_bps_override ?? p.org_margin_bps), body.gpuCount, body.gpuType);
    const best = placement.offers[0];
    if (!best) {
      const why = placement.unavailableProviders.length > 0 ? ` (couldn't reach ${placement.unavailableProviders.join(", ")})` : "";
      throw new HttpError("noCapacity", `no ${body.gpuType} is available for this project now${why}`);
    }
    const a = await admitStart(deps.db, deps.now(), {
      userId: ctx.userId as string,
      projectId,
      payer: body.payer,
      gpuType: body.gpuType,
      gpuCount: body.gpuCount,
      listed: best,
      ...(body.quoteMaxPerHour !== undefined ? { quoteMaxPerHour: body.quoteMaxPerHour } : {}),
    });
    if (!a.ok) throw new HttpError(a.code, `this start was refused (${a.why})`);
    const env: ContainerEnv = {
      installation: deps.config.installation,
      db: deps.db,
      clock: deps.now,
      provider: container.provider,
      expect: container.expect,
      randomBytes: deps.randomBytes,
      elapsedMs: () => 0,
    };
    const outcome = await launchContainer(env, {
      machineId: a.machineId,
      incarnation: a.incarnation,
      agentSha256: launch.agentSha256,
      credentialKind: a.credentialKind,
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
    return json(200, machineView(row));
  },
};
