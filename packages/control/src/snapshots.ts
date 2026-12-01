// The workspace snapshots' list (GET /v1/projects/:projectId/snapshots), until saves exist. No machine
// saves yet (the storage data plane is being built), so every area has none: the list is empty, with the
// project's retention figures, so the page can say "no saves yet" rather than fail. The area rules are
// the contract's already: the caller's own member area, or their current team's (notFound without one).
// Naming and restoring come with the data plane; until then they stay unimplemented (notFound).

import { DEFAULT_POLICY, SNAPSHOT_AREAS, SNAPSHOT_REFUSALS, mergePolicy, type ListSnapshotsResponse, type ProjectPolicy } from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { HttpError, json } from "./http.ts";

export const SNAPSHOT_HANDLERS: Handlers = {
  async listSnapshots(ctx: Ctx) {
    const areas = ctx.query.getAll("area");
    const area = areas.length === 1 ? areas[0]! : null;
    if (!(SNAPSHOT_AREAS as readonly (string | null)[]).includes(area)) throw new HttpError(SNAPSHOT_REFUSALS.badRequest.code, SNAPSHOT_REFUSALS.badRequest.message);
    const r = (
      await ctx.deps.db.all<{ team_id: string | null; policy_json: string }>(
        `SELECT m.team_id, p.policy_json FROM members m JOIN projects p ON p.id = m.project_id WHERE m.project_id = ? AND m.user_id = ? AND m.status = 'active'`,
        [ctx.params.projectId as string, ctx.userId as string],
      )
    )[0];
    // (route access admits only an active member; a team area needs a current team)
    if (!r || (area === "team" && r.team_id === null)) throw new HttpError(SNAPSHOT_REFUSALS.notFound.code, SNAPSHOT_REFUSALS.notFound.message);
    const policy = mergePolicy(DEFAULT_POLICY, JSON.parse(r.policy_json) as Partial<ProjectPolicy>);
    const body: ListSnapshotsResponse = { items: [], keepLast: policy.snapshotKeepLast, namedMax: policy.snapshotNamedMax };
    return json(200, body);
  },
};
