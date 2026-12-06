// The team folder's storage routes (layout C, 0050; @sbgpu/api storage.ts' team section). An enrolled agent of a launch
// whose release saves the team folder (launches.team_save), whose member is in a live team with a repository:
// - POST /v1/agent/team-storage-credentials: team-restore (get, head, list) for any such machine; team-save (also put,
//   never delete) only for the lease holder's machine (team-save.ts), and only while this deployment's lock check on
//   teams/ has passed (storage_locks, written by the deploy: SEC's condition 4). Both on teams/<project>/<team>/ only,
//   one live credential per machine incarnation and purpose, each recorded in team_mints before it's answered.
// - POST /v1/agent/team-restore-point: the team's latest snapshot control recorded (never a listing's newest) and the
//   repository's key id; 409 while the team has no repository.
// - POST /v1/agent/team-save-status: the lease holder's good team save, recorded only while the lease names it.

import {
  STORAGE_CREDENTIAL_TTL_MS,
  STORAGE_REFRESH_MARGIN_MS,
  TEAM_STORAGE_PURPOSE_ACTIONS,
  TEAM_STORAGE_PURPOSE_STATES,
  TEAM_STORAGE_ROOT,
  isAgentRestorePointRequest,
  isAgentTeamSaveStatusRequest,
  isAgentTeamStorageCredentialsRequest,
  teamStoragePrefix,
  toIso,
  type AgentClaims,
  type AgentTeamRestorePointResponse,
  type AgentTeamStorageCredentialsResponse,
  type MachineState,
  type TeamStoragePurpose,
} from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { stmt, type Db } from "./db.ts";
import { HttpError, json } from "./http.ts";
import { TEAM_LEASE_GRACE_MS } from "./team-save.ts";

/** The deploy's lock check counts this long after it ran (every DEV deploy runs it; a stale check stops team saves). */
export const LOCK_CHECK_MAX_AGE_MS = 30 * 24 * 3600_000;
const RENEW_WITHIN_MS = STORAGE_REFRESH_MARGIN_MS + 30_000;

const refused = (why: string) => new HttpError("invalidState", why);
const TOO_SOON = () => new HttpError("rateLimited", "this machine already holds a live team credential for that purpose");

interface TeamMachine {
  state: MachineState;
  project_id: string;
  team_id: string;
  repo_key_id: string;
}

/**
 * The machine at its current, enrolled incarnation, its launch saving the team folder, its member in a live team with a
 * repository (params: machine, incarnation). The same conditions are re-checked inside every write.
 */
const TEAM_MACHINE = `SELECT m.state, m.project_id, t.id AS team_id, t.repo_key_id
  FROM machines m
  JOIN launches v ON v.machine_id = m.id AND v.incarnation = m.incarnation AND v.outcome = 'enrolled' AND v.mode = 'container' AND v.team_save = 1
  JOIN members mb ON mb.id = m.member_id
  JOIN teams t ON t.id = mb.team_id AND t.project_id = m.project_id AND t.deleted_ms IS NULL AND t.repo_key_id IS NOT NULL
  WHERE m.id = ? AND m.incarnation = ?`;

async function teamMachine(db: Db, mch: string, inc: number): Promise<TeamMachine | undefined> {
  return (await db.all<TeamMachine>(TEAM_MACHINE, [mch, inc]))[0];
}

/** The lease names this machine incarnation for this team, within its bound (params: team, machine, incarnation, now). */
const HOLDS_LEASE = `EXISTS (SELECT 1 FROM team_leases WHERE team_id = ? AND machine_id = ? AND incarnation = ? AND until_ms + ${TEAM_LEASE_GRACE_MS} > ?)`;
/** The deploy's lock rule on teams/ checked, and recently (params: the oldest acceptable check time). */
const LOCK_CHECKED = `EXISTS (SELECT 1 FROM storage_locks WHERE prefix = '${TEAM_STORAGE_ROOT}' AND rule_ok = 1 AND checked_ms >= ?)`;
/** A team mint of that machine incarnation and purpose still live past the given time (params: machine, incarnation, purpose, time). */
const LIVE_TEAM_MINT = `SELECT 1 FROM team_mints WHERE machine_id = ? AND incarnation = ? AND purpose = ? AND expires_ms > ?`;

export const TEAM_STORAGE_HANDLERS: Handlers = {
  async agentTeamStorageCredentials(ctx: Ctx) {
    const { deps } = ctx;
    const c = ctx.agent as AgentClaims;
    if (!isAgentTeamStorageCredentialsRequest(ctx.body)) throw new HttpError("badRequest", "the body is exactly { incarnation, purpose }");
    const { incarnation } = ctx.body;
    const purpose = ctx.body.purpose as TeamStoragePurpose;
    if (incarnation !== c.inc) throw refused("not this machine's current incarnation");
    const storage = deps.storage;
    if (!storage) throw new HttpError("unavailable", "storage isn't configured");
    const m = await teamMachine(deps.db, c.mch, incarnation);
    if (!m || !(TEAM_STORAGE_PURPOSE_STATES[purpose] as readonly string[]).includes(m.state)) throw refused(`not in a state for ${purpose}`);
    const now = deps.now();
    const save = purpose === "team-save";
    if (save) {
      if ((await deps.db.all<{ ok: number }>(`SELECT ${HOLDS_LEASE} AS ok`, [m.team_id, c.mch, incarnation, now]))[0]?.ok !== 1) throw refused("this machine doesn't hold its team folder's lease");
      if ((await deps.db.all<{ ok: number }>(`SELECT ${LOCK_CHECKED} AS ok`, [now - LOCK_CHECK_MAX_AGE_MS]))[0]?.ok !== 1) throw refused("the team folders' lock isn't confirmed for this deployment");
    }
    if ((await deps.db.all(LIVE_TEAM_MINT, [c.mch, incarnation, purpose, now + RENEW_WITHIN_MS])).length > 0) throw TOO_SOON();
    const prefix = teamStoragePrefix(m.project_id, m.team_id);
    const actions = TEAM_STORAGE_PURPOSE_ACTIONS[purpose];
    const ttlMs = STORAGE_CREDENTIAL_TTL_MS;
    const cred = await storage.mint({ prefix, actions, ttlMs });
    const mintedMs = Math.max(now, deps.now());
    const expiresMs = Math.min(mintedMs + ttlMs, cred.expiresMs ?? Number.MAX_SAFE_INTEGER);
    // (recorded before it's answered, and only while everything read still holds: the machine, its team and repository,
    // for a save the lease and the lock check, and no other live mint)
    const recorded = await deps.db.batch([
      stmt(
        `INSERT INTO team_mints (team_id, machine_id, incarnation, purpose, access_key_id, minted_ms, expires_ms)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM (${TEAM_MACHINE}) WHERE team_id = ? AND state = ?)
           ${save ? `AND ${HOLDS_LEASE} AND ${LOCK_CHECKED}` : ""}
           AND NOT EXISTS (${LIVE_TEAM_MINT})`,
        m.team_id, c.mch, incarnation, purpose, cred.accessKeyId, mintedMs, expiresMs, c.mch, incarnation, m.team_id, m.state,
        ...(save ? [m.team_id, c.mch, incarnation, mintedMs, mintedMs - LOCK_CHECK_MAX_AGE_MS] : []),
        c.mch, incarnation, purpose, mintedMs + RENEW_WITHIN_MS,
      ),
    ]);
    if (recorded[0]?.changes !== 1) throw refused(`not in a state for ${purpose}`);
    if (expiresMs - deps.now() < 1000) throw refused("the credential's window has passed");
    const out: AgentTeamStorageCredentialsResponse = {
      accessKeyId: cred.accessKeyId,
      secretAccessKey: cred.secretAccessKey,
      sessionToken: cred.sessionToken,
      endpoint: storage.endpoint,
      bucket: storage.bucket,
      prefix,
      purpose,
      actions,
      expiresAt: toIso(expiresMs),
    };
    return json(200, out);
  },

  async agentTeamRestorePoint(ctx: Ctx) {
    const { deps } = ctx;
    const c = ctx.agent as AgentClaims;
    if (!isAgentRestorePointRequest(ctx.body)) throw new HttpError("badRequest", "the body is exactly { incarnation }");
    if (ctx.body.incarnation !== c.inc) throw refused("not this machine's current incarnation");
    const m = await teamMachine(deps.db, c.mch, c.inc);
    if (!m || (m.state !== "running" && m.state !== "saving")) throw refused("no team folder to restore for this machine (no team, no repository yet, or not running)");
    // (the latest snapshot a lease holder's good save recorded; never the repository's newest, which a teammate's stray
    // upload could be: SEC's condition 5)
    const r = (await deps.db.all<{ snapshot_id: string }>(`SELECT snapshot_id FROM team_snapshots WHERE team_id = ? ORDER BY id DESC LIMIT 1`, [m.team_id]))[0];
    const out: AgentTeamRestorePointResponse = { snapshotId: r?.snapshot_id ?? null, keyId: m.repo_key_id };
    return json(200, out);
  },

  async agentTeamSaveStatus(ctx: Ctx) {
    const { deps } = ctx;
    const c = ctx.agent as AgentClaims;
    if (!isAgentTeamSaveStatusRequest(ctx.body)) throw new HttpError("badRequest", "the body is exactly { incarnation, snapshotId }");
    if (ctx.body.incarnation !== c.inc) throw refused("not this machine's current incarnation");
    const m = await teamMachine(deps.db, c.mch, c.inc);
    if (!m) throw refused("no team folder for this machine");
    const now = deps.now();
    const r = await deps.db.batch([
      stmt(
        `INSERT INTO team_snapshots (team_id, snapshot_id, machine_id, incarnation, at_ms) SELECT ?, ?, ?, ?, ? WHERE ${HOLDS_LEASE}`,
        m.team_id, ctx.body.snapshotId, c.mch, c.inc, now, m.team_id, c.mch, c.inc, now,
      ),
    ]);
    if (r[0]?.changes !== 1) throw refused("this machine doesn't hold its team folder's lease");
    return json(200, {});
  },
};
