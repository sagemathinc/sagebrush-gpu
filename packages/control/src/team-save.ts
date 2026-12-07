// The team folder's save (layout C, William's (a), Dec 5 2026; 0050): ~/team has one writer at a time, through
// control's lease, and every other machine of the team reads it. Control's half:
// - the lease (team_leases), taken at enroll by a machine whose launch saves the team folder (launches.team_save, its
//   release's SBGPU_TEAM_SAVE), whose member is in a live team with a repository (teams.repo_key_id), when no live
//   lease is held; released only when the holder's launch actually ends (never at a first lost heartbeat: the 0047
//   grace may bring it back, SEC's condition 1); expired TEAM_LEASE_GRACE_MS past its until_ms (the holder's own session bound) by the
//   scheduled job, the backstop; broken by a manager (teams.ts' break route), with the audit row. Every take,
//   release, expiry and break is a team_lease_events row.
// - The team's credentials and its restore point and recorded snapshots live in team-storage.ts.
// A team folder's edits are never lost to a failed or refused team save: the agent saves the team first at stop and,
// on any failure or refusal (a broken lease included), copies the team tree into the member's home before the home
// save (the coordinator's final D1, Dec 6). Control only says who may write.

import { FINAL_SAVE_MAX_SECONDS, isId } from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { stmt, type Db, type Stmt } from "./db.ts";
import { HttpError, json } from "./http.ts";

/**
 * How long a lease outlives its holder launch's own session bound: a time-limited session STARTS its stop, team save
 * first, at that bound, and its final save may take FINAL_SAVE_MAX_SECONDS, then a hold of up to a day (#276), plus a
 * margin. The release at the launch's end stays the normal path; this only bounds the expiry and a takeover, so a
 * time-limited holder's final team save is never refused (SEC's HOLD on #449).
 */
export const TEAM_LEASE_GRACE_MS = FINAL_SAVE_MAX_SECONDS * 1000 + 24 * 3600_000 + 3600_000;

/**
 * A machine incarnation's team, as its launch fixed it at enroll (launches.team_id), while it still holds: the team live
 * with a repository, and the member active and still in it (one who moved teams or left gets no fresh team access from
 * this launch; Codex 4 and 5 on #449). Params: machine, incarnation. One row or none. Shared with team-storage.ts and
 * the view, so the lease, the grants and the view always agree on one team.
 */
export const TEAM_OF_LAUNCH = `SELECT t.id AS team_id, v.max_end_ms AS until_ms
  FROM machines m
  JOIN launches v ON v.machine_id = m.id AND v.incarnation = m.incarnation AND v.mode = 'container' AND v.team_save = 1 AND v.team_id IS NOT NULL
  JOIN members mb ON mb.id = m.member_id AND mb.status = 'active' AND mb.team_id = v.team_id
  JOIN teams t ON t.id = v.team_id AND t.project_id = m.project_id AND t.deleted_ms IS NULL AND t.repo_key_id IS NOT NULL
  WHERE m.id = ? AND m.incarnation = ?`;
const TEAM_OF = `SELECT team_id, until_ms FROM (${TEAM_OF_LAUNCH}) WHERE until_ms IS NOT NULL`;

/**
 * The launch's team fixed at enroll (statement for enroll's batch, before the lease): its member's live team with a
 * repository, the member active, for a launch that saves the team folder. Never changed after (team_id IS NULL).
 */
export function fixLaunchTeamStmt(machineId: string, incarnation: number): Stmt {
  return stmt(
    `UPDATE launches SET team_id = (
       SELECT t.id FROM machines m
       JOIN members mb ON mb.id = m.member_id AND mb.status = 'active'
       JOIN teams t ON t.id = mb.team_id AND t.project_id = m.project_id AND t.deleted_ms IS NULL AND t.repo_key_id IS NOT NULL
       WHERE m.id = ? AND m.incarnation = ?)
     WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND team_save = 1 AND team_id IS NULL`,
    machineId, incarnation, machineId, incarnation,
  );
}

/**
 * The lease for an enrolling container (statements for enroll's own batch, after the launch is enrolled with its
 * max_end_ms). A lease past its until_ms is expired first (its launch can't be writing any more); then the lease is
 * taken only if the team has none, and its 'taken' event is written only when this took it. Never fails the batch:
 * a machine that doesn't get the lease is a reader.
 */
export function takeTeamLeaseStmts(machineId: string, incarnation: number, atMs: number): Stmt[] {
  return [
    fixLaunchTeamStmt(machineId, incarnation),
    stmt(
      `INSERT INTO team_lease_events (team_id, at_ms, kind, machine_id, incarnation)
         SELECT l.team_id, ?, 'expired', l.machine_id, l.incarnation FROM team_leases l
         WHERE l.team_id = (SELECT team_id FROM (${TEAM_OF})) AND l.until_ms + ${TEAM_LEASE_GRACE_MS} <= ?`,
      atMs, machineId, incarnation, atMs,
    ),
    stmt(`DELETE FROM team_leases WHERE team_id = (SELECT team_id FROM (${TEAM_OF})) AND until_ms + ${TEAM_LEASE_GRACE_MS} <= ?`, machineId, incarnation, atMs),
    stmt(
      `INSERT INTO team_leases (team_id, machine_id, incarnation, since_ms, until_ms)
         SELECT team_id, ?, ?, ?, until_ms FROM (${TEAM_OF}) WHERE until_ms > ?
       ON CONFLICT (team_id) DO NOTHING`,
      machineId, incarnation, atMs, machineId, incarnation, atMs,
    ),
    stmt(
      `INSERT INTO team_lease_events (team_id, at_ms, kind, machine_id, incarnation)
         SELECT team_id, ?, 'taken', machine_id, incarnation FROM team_leases
         WHERE machine_id = ? AND incarnation = ? AND since_ms = ? AND changes() = 1`,
      atMs, machineId, incarnation, atMs,
    ),
  ];
}

/**
 * The holder's lease released, when its launch has ended (statements for the launch-end batch: the container end
 * confirmed, or a launch that ended without a pod). A no-op for a machine that held none.
 */
export function releaseTeamLeaseStmts(machineId: string, incarnation: number, atMs: number): Stmt[] {
  return [
    stmt(
      `INSERT INTO team_lease_events (team_id, at_ms, kind, machine_id, incarnation)
         SELECT team_id, ?, 'released', machine_id, incarnation FROM team_leases WHERE machine_id = ? AND incarnation = ?`,
      atMs, machineId, incarnation,
    ),
    stmt(`DELETE FROM team_leases WHERE machine_id = ? AND incarnation = ?`, machineId, incarnation),
  ];
}

export const TEAM_LEASE_EXPIRY_BATCH = 50;

/**
 * Scheduled: leases TEAM_LEASE_GRACE_MS past their until_ms (the holder's session bound) are expired, oldest first, at most a batch a run,
 * each in its own batch that rechecks the row it read. Returns how many it expired.
 */
export async function runTeamLeaseExpiry(db: Db, nowMs: number): Promise<number> {
  const rows = await db.all<{ team_id: string; machine_id: string; incarnation: number; since_ms: number }>(
    `SELECT team_id, machine_id, incarnation, since_ms FROM team_leases WHERE until_ms + ${TEAM_LEASE_GRACE_MS} <= ? ORDER BY until_ms LIMIT ?`,
    [nowMs, TEAM_LEASE_EXPIRY_BATCH],
  );
  let expired = 0;
  for (const r of rows) {
    const same = `team_id = ? AND machine_id = ? AND incarnation = ? AND since_ms = ? AND until_ms + ${TEAM_LEASE_GRACE_MS} <= ?`;
    const out = await db.batch([
      stmt(
        `INSERT INTO team_lease_events (team_id, at_ms, kind, machine_id, incarnation)
           SELECT team_id, ?, 'expired', machine_id, incarnation FROM team_leases WHERE ${same}`,
        nowMs, r.team_id, r.machine_id, r.incarnation, r.since_ms, nowMs,
      ),
      stmt(`DELETE FROM team_leases WHERE ${same}`, r.team_id, r.machine_id, r.incarnation, r.since_ms, nowMs),
    ]);
    if (out[1]?.changes === 1) expired++;
  }
  return expired;
}

/** The team lease a machine incarnation holds, if any. */
export async function leaseOf(db: Db, machineId: string, incarnation: number): Promise<{ team_id: string; since_ms: number; until_ms: number } | undefined> {
  return (await db.all<{ team_id: string; since_ms: number; until_ms: number }>(
    `SELECT team_id, since_ms, until_ms FROM team_leases WHERE machine_id = ? AND incarnation = ?`, [machineId, incarnation]))[0];
}

export const TEAM_LEASE_HANDLERS: Handlers = {
  /**
   * A manager ends the team folder's lease (T2): the holder's machine keeps running, but from now on gets no team-save
   * credential (team-storage.ts reads the lease), and its view says the folder is read-only since now; at its stop the
   * agent copies its unsaved team edits into its home (D1). The audit row names who broke it. 404 for no lease.
   */
  async breakTeamLease(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const projectId = ctx.params.projectId as string;
    const teamId = ctx.params.teamId as string;
    if (!isId("team", teamId)) throw new HttpError("notFound", "no such team");
    // (the audit row names who broke it: a manager's route always has a user, so none is never recorded)
    if (!ctx.userId) throw new HttpError("unauthenticated", "refused");
    const at = now();
    const r = await db.batch([
      stmt(
        `INSERT INTO team_lease_events (team_id, at_ms, kind, machine_id, incarnation, by_id)
           SELECT l.team_id, ?, 'broken', l.machine_id, l.incarnation, ? FROM team_leases l
           JOIN teams t ON t.id = l.team_id AND t.project_id = ? WHERE l.team_id = ?`,
        at, ctx.userId, projectId, teamId,
      ),
      stmt(`DELETE FROM team_leases WHERE team_id = ? AND EXISTS (SELECT 1 FROM teams WHERE id = ? AND project_id = ?) AND changes() = 1`, teamId, teamId, projectId),
    ]);
    if (r[1]?.changes !== 1) throw new HttpError("notFound", "this team has no lease to break");
    return json(200, { ok: true });
  },
};
