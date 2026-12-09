// The machine reads and stops (the machine routes, design r2; SEC and LIMITS clear):
// GET /v1/projects/:projectId/machines, GET /v1/machines/:machineId, POST .../stop and
// POST /v1/projects/:projectId/stop-all, and "Save now" (POST .../save: commands.ts's queueSave).
//
// A member sees and stops only their own machines; assistants and above any in the project
// (listMachines needs all=1 for that). save=false (skip the final save) needs manager.
//
// A stop (container mode, the only launch path) of an enrolled machine that's running saves first
// (design r1 C): the machine moves to saving, its agent gets a stop-after-save, and the stop request is
// recorded, in one guarded batch. Its launch is marked to end (member-stop) when the agent reports that
// save, done or failed, or at the final-save deadline (commands.ts), whichever comes first; the container
// watchdog then revokes and ends the pod. A stop that skips the save (manager), or of a launch not yet
// enrolled, marks the live launch at once, in one batch with the machine leaving running
// (stopMachineStmt, #102) and the record of who asked. A machine admitted but with no launch intent yet
// is failed at once (while there's still none). A machine already saving, ending or ended answers as it is.

import { TEAM_LEASE_GRACE_MS } from "./team-save.ts";
import {
  BPS_PER_UNIT,
  newId,
  parseSaveMachineRequest,
  checkedAdd,
  signToken,
  TOKEN_TTL_SECONDS,
  type PairAttestationClaims,
  isProviderId,
  projectRoleAtLeast,
  toIso,
  type Machine,
  type MachineState,
  type PriceSplit,
  type ProjectRole,
  type StartFailure,
  type StopReason,
  hostNameFor,
} from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { endSavingStmts, notRestoredSql, queueSave } from "./commands.ts";
import { stopMachineStmt } from "./container.ts";
import { stmt, type Db } from "./db.ts";
import { HttpError, base64url, json } from "./http.ts";
import { exactSum } from "./projects.ts";

/** Machines a page, at most. */
export const MACHINES_PAGE_SIZE = 100;
/** Machines stop-all stops a request, at most (the rest: call again). */
export const STOP_ALL_BATCH = 100;

const LIVE: readonly MachineState[] = ["starting", "running", "saving", "stopping"];

/** A machine as a stop reads it: everything but its ledger sums. */
export interface StopRow {
  id: string;
  project_id: string;
  member_id: string;
  allocation_id: string;
  gpu_type: string;
  gpu_count: number;
  provider: string;
  data_center: string;
  state: MachineState;
  incarnation: number;
  created_ms: number;
  rate: number | null;
  margin_bps: number | null;
  launch_mode: "vm" | "container" | null;
  outcome: string | null;
  terminate_reason: string | null;
  first_running_ms: number | null;
  first_active_ms: number | null;
  max_end_ms: number | null;
  terminated_ms: number | null;
  enrolled: number;
  by_staff: number | null;
  skip_save: number | null;
  /** machine_stops.reason (0047): control's own stop, its time limit or its money; null for a person's. */
  stop_reason: string | null;
  /** The incarnation's stop-after-save, once closed: done (the final save committed) or failed. */
  final_save: "done" | "failed" | null;
  held_until: number | null;
  save_state: "idle" | "saving" | "failed" | "restoring" | "awaiting_key" | null;
  save_last_ms: number | null;
  save_bytes_done: number | null;
  save_bytes_total: number | null;
  save_error: string | null;
  save_snapshot_id: string | null;
  /** Whether the launch requires the host install's report (0049); 0 for launches before it. */
  setup_required: number | null;
  /** The host install's state at this incarnation (0049), once reported (or its deadline passed). */
  setup_state: "installing" | "done" | "failed" | null;
  /** The team folder (0050): the member's live team with a repository, for a launch that saves it; null otherwise. */
  team_id: string | null;
  /** The team's lease: whether this incarnation holds it, and the holder's member name (or email). */
  team_holds: number | null;
  /** The team's lease bound (its holder launch's session end), when there is a lease. */
  team_lease_until: number | null;
  /** The holder's member name; never its email (Codex 6 on #449). */
  team_holder_name: string | null;
  team_state: "restoring" | "restored" | "restore_failed" | "save_failed" | null;
  team_rescued: number | null;
  team_read_only_since: number | null;
}

/** A machine as its view reads it: with its ledger sums (exact, or refused by exactSum). */
export interface Row extends StopRow {
  /** Where the current incarnation's pod publishes its sshd (0043), as recorded at first running; null until then. */
  ssh_host: string | null;
  ssh_port: number | null;
  spent_provider: number;
  spent_margin: number;
  spent_total: number;
  /** The current incarnation's pairing (host.ts): the code the host shows and its expiry, or paired. */
  pairing_code: string | null;
  pairing_expires_ms: number | null;
  pairing_host_fingerprint: string | null;
  paired_ms: number | null;
  paired_host_fingerprint: string | null;
  paired_host_ms: number | null;
}

// (the team folder, 0050: the member's live team with a repository, when the launch saves it; the lease; the agent's report)
// (the team the launch fixed at enroll, while the member is active and still in it: team-save.ts TEAM_OF_LAUNCH)
const TEAM_OF_M = `(SELECT t.id FROM members mb JOIN teams t ON t.id = l.team_id AND t.project_id = m.project_id AND t.deleted_ms IS NULL AND t.repo_key_id IS NOT NULL
         WHERE mb.id = m.member_id AND mb.status = 'active' AND mb.team_id = l.team_id AND l.team_save = 1)`;
const TEAM_SELECT = `${TEAM_OF_M} AS team_id,
       EXISTS (SELECT 1 FROM team_leases tl WHERE tl.team_id = ${TEAM_OF_M} AND tl.machine_id = m.id AND tl.incarnation = m.incarnation) AS team_holds,
       (SELECT tl.until_ms FROM team_leases tl WHERE tl.team_id = ${TEAM_OF_M}) AS team_lease_until,
       (SELECT hm.name FROM team_leases tl JOIN machines hmach ON hmach.id = tl.machine_id JOIN members hm ON hm.id = hmach.member_id
         WHERE tl.team_id = ${TEAM_OF_M}) AS team_holder_name,
       h.team_state, EXISTS (SELECT 1 FROM team_rescues tr WHERE tr.machine_id = m.id AND tr.incarnation = m.incarnation) AS team_rescued,
       (SELECT e.at_ms FROM team_lease_events e WHERE e.machine_id = m.id AND e.incarnation = m.incarnation AND e.kind = 'broken' ORDER BY e.id DESC LIMIT 1) AS team_read_only_since`;

// the machine, its current incarnation's launch, heartbeat and stop request, its rate (admitted,
// else its latest placement's), and for a view its ledger total: visibility and a stop never read the
// ledger, so no ledger sum can fail them
const select = (spent: boolean) => `SELECT m.id, m.project_id, m.member_id, m.allocation_id, m.gpu_type, m.gpu_count, m.provider, m.data_center, m.state,
       m.incarnation, m.created_ms,
       COALESCE(m.admitted_cost_per_hour, (SELECT a.provider_cost_per_hour FROM machine_accruals a WHERE a.machine_id = m.id ORDER BY a.incarnation DESC LIMIT 1)) AS rate,
       COALESCE(m.admitted_margin_bps, (SELECT a.margin_bps FROM machine_accruals a WHERE a.machine_id = m.id ORDER BY a.incarnation DESC LIMIT 1)) AS margin_bps,
${spent ? `(SELECT COALESCE(SUM(e.provider_cost), 0) FROM ledger_entries e WHERE e.machine_id = m.id) AS spent_provider,
       (SELECT COALESCE(SUM(e.margin), 0) FROM ledger_entries e WHERE e.machine_id = m.id) AS spent_margin,
       (SELECT COALESCE(SUM(e.total), 0) FROM ledger_entries e WHERE e.machine_id = m.id) AS spent_total,
       (SELECT p.code FROM machine_pairings p WHERE p.machine_id = m.id AND p.incarnation = m.incarnation) AS pairing_code,
       (SELECT p.expires_ms FROM machine_pairings p WHERE p.machine_id = m.id AND p.incarnation = m.incarnation) AS pairing_expires_ms,
       (SELECT p.host_fingerprint FROM machine_pairings p WHERE p.machine_id = m.id AND p.incarnation = m.incarnation) AS pairing_host_fingerprint,
       (SELECT p.paired_ms FROM machine_pairings p WHERE p.machine_id = m.id AND p.incarnation = m.incarnation) AS paired_ms,
       (SELECT p.paired_host_fingerprint FROM machine_pairings p WHERE p.machine_id = m.id AND p.incarnation = m.incarnation) AS paired_host_fingerprint,
       (SELECT p.paired_host_ms FROM machine_pairings p WHERE p.machine_id = m.id AND p.incarnation = m.incarnation) AS paired_host_ms,
       l.ssh_host, l.ssh_port,` : ""}
       l.mode AS launch_mode, l.outcome, l.terminate_reason, l.setup_required, l.first_running_ms, l.first_active_ms, l.max_end_ms, l.terminated_ms,
       (l.outcome = 'enrolled') AS enrolled,
       s.by_staff, s.skip_save, s.reason AS stop_reason,
       CASE WHEN EXISTS (SELECT 1 FROM save_holds sh JOIN machine_commands c ON c.machine_id = sh.machine_id AND c.incarnation = sh.incarnation
                         WHERE sh.machine_id = m.id AND sh.incarnation = m.incarnation AND c.op = 'save' AND c.outcome = 'done'
                           AND c.done_ms >= sh.since_ms AND c.done_ms < sh.until_ms)
            THEN 'done'
            ELSE (SELECT c.outcome FROM machine_commands c WHERE c.machine_id = m.id AND c.incarnation = m.incarnation AND c.op = 'stop-after-save') END AS final_save,
       (SELECT h.until_ms FROM save_holds h WHERE h.machine_id = m.id AND h.incarnation = m.incarnation) AS held_until,
       h.save_state, h.save_last_ms, h.save_bytes_done, h.save_bytes_total, h.save_error, h.save_snapshot_id,
       (SELECT su.state FROM machine_setup su WHERE su.machine_id = m.id AND su.incarnation = m.incarnation) AS setup_state,
       ${TEAM_SELECT}
     FROM machines m
     LEFT JOIN launches l ON l.machine_id = m.id AND l.incarnation = m.incarnation
     LEFT JOIN machine_stops s ON s.machine_id = m.id AND s.incarnation = m.incarnation
     LEFT JOIN machine_heartbeats h ON h.machine_id = m.id AND h.incarnation = m.incarnation`;
const SELECT = select(true);
const STOP_SELECT = select(false);

const ZERO: PriceSplit = { providerCost: 0, margin: 0, total: 0 };

/** Why it stopped, from its launch's terminate reason (and who asked, for a person's stop). */
export function stopReasonOf(r: Pick<Row, "terminate_reason" | "by_staff">): StopReason | null {
  if (r.terminate_reason === null) return null;
  switch (r.terminate_reason) {
    case "member-stop":
      return r.by_staff === 1 ? "manager" : "user";
    case "idle-stop":
      return "idle";
    case "max-session":
      return "maxSession";
    case "hard-stop":
      return "budget";
    case "provider-facts":
    case "provider-unavailable":
    case "pod-exited":
      return "provider";
    default:
      return "watchdog";
  }
}

/** Whether its launch ever had a session: a container's hard lifetime is set at enroll, a VM's ACTIVE facts once it ran. */
const hadSession = (r: Pick<Row, "max_end_ms" | "first_active_ms">) => r.max_end_ms !== null || r.first_active_ms !== null;

/**
 * Why it never started: a machine that failed before it enrolled (a pod the provider reported running, then exited
 * before its agent enrolled, never started), or one whose host install failed after it enrolled (0049: ended for it,
 * so the member's home was never restored).
 */
export function startFailureOf(r: Pick<Row, "state" | "max_end_ms" | "first_active_ms" | "terminate_reason" | "setup_state">): StartFailure | null {
  if (r.state === "failed" && r.terminate_reason === "gate-failed" && r.setup_state === "failed") return "setupFailed";
  if (r.state !== "failed" || hadSession(r)) return null;
  if (r.terminate_reason === "create-deadline") return "createDeadline";
  if (r.terminate_reason === "pod-exited") return "podExited";
  return null;
}

/**
 * A machine as the contract shows it, at `nowMs`. `own`: the caller is the machine's own member, the only one
 * shown its pairing code (SEC's C1 on #181: anyone else, staff included, sees paired only); a code past its
 * expiry isn't shown.
 */
/** The launch requires the host install's report and the install isn't done (0049): from enroll until the agent reports it done. */
const installPending = (r: Pick<Row, "setup_required" | "setup_state">) => r.setup_required === 1 && r.setup_state !== "done";

/**
 * Where a start is (G13r): before enroll, from its launch (the pod not yet running: provisioning; running, the
 * agent not yet enrolled: booting); after it, from the agent's reports at this incarnation: the restore at start
 * (awaiting_key, restoring), then the host install (0049: installing), which runs alongside the restore. Null once
 * both are done (ready), or for a machine not starting or running.
 */
export function startStageOf(r: Pick<Row, "state" | "enrolled" | "first_running_ms" | "save_state" | "setup_required" | "setup_state">): Machine["startStage"] {
  if (r.state !== "starting" && r.state !== "running") return null;
  // (the restore runs alongside the install (William, Dec 4): what the member must act on, then the restore's own
  // progress, show first; installing once the restore is through, until the install is too)
  if (r.enrolled === 1 && (r.save_state === "awaiting_key" || r.save_state === "restoring")) return r.save_state;
  if (r.enrolled === 1 && installPending(r)) return "installing";
  if (r.state !== "starting") return null;
  return r.first_running_ms === null ? "provisioning" : "booting";
}

/** The machine's team folder for the view (0050), or null. */
export function teamOf(r: Pick<Row, "team_id" | "team_holds" | "team_lease_until" | "team_holder_name" | "team_state" | "team_rescued" | "team_read_only_since">, nowMs: number): Machine["team"] {
  if (r.team_id === null) return null;
  // (a lease past its bound plus the grace has elapsed, whether or not the expiry job has run yet: Codex's backlog on #449)
  const live = r.team_lease_until !== null && r.team_lease_until + TEAM_LEASE_GRACE_MS > nowMs;
  const write = live && r.team_holds === 1;
  return {
    access: write ? "write" : "read",
    holder: write || !live ? null : r.team_holder_name,
    state: r.team_state,
    readOnlySince: r.team_read_only_since === null ? null : toIso(r.team_read_only_since),
    rescued: r.team_rescued === 1,
  };
}

/** The restore's whole percent (0..100) while restoring, from the agent's progress; null when its total isn't known. */
export function restorePercentOf(r: Pick<Row, "save_bytes_done" | "save_bytes_total">, stage: Machine["startStage"]): number | null {
  if (stage !== "restoring" || r.save_bytes_done === null || r.save_bytes_total === null) return null;
  if (r.save_bytes_total === 0) return 100;
  // (exact integers: a float rounds a byte short of the total up to 100%, Codex 4 on #252)
  return Math.max(0, Math.min(100, Number((BigInt(r.save_bytes_done) * 100n) / BigInt(r.save_bytes_total))));
}

/**
 * Whether the machine read shows the pod's ssh line (Machine.sshEndpoint). Off until product pods actually run sshd
 * (keys only, the student's own keys, per-pod host keys: the K1-K3 conditions, and the agent's eradication rule changed
 * with SEC): today the provider maps 22/tcp but nothing listens there, so a shown line would be a dead endpoint (gpu4,
 * Dec 3). The endpoint is still recorded (0045); the PR that turns sshd on turns this on.
 */
export const SSH_ENDPOINT_SHOWN = false;
/**
 * Whether a ready machine offers Jupyter: never. William dropped the Jupyter UI (Dec 6; DESIGN.md 4.2 is superseded),
 * and openJupyterLink left the contract (Dec 7). The machine is an ordinary Sagebrush agent host, opened in Sagebrush's
 * hosts frontend. Kept false so the view's field stays honest until it's removed with the view's other GPU-UI fields.
 */
export const JUPYTER_PATH = false;

export function machineView(r: Row, own: boolean, nowMs: number, showSsh: boolean = SSH_ENDPOINT_SHOWN): Machine {
  const running = r.state === "running" || r.state === "saving";
  const startStage = startStageOf(r);
  // (the home isn't there yet while the host installs, or it's restoring or waiting for its key, or its restore failed:
  // not ready, Codex 3 on #300)
  const restoreFailed = r.save_state === "failed" && r.save_error === "restoring";
  const ready = startStage !== "installing" && startStage !== "awaiting_key" && startStage !== "restoring" && !restoreFailed && !installPending(r);
  // (started once it had a session: a pod the provider ran that exited before enrolling never started)
  const started = hadSession(r) ? (r.first_running_ms ?? r.first_active_ms) : null;
  const ended = r.state === "stopped" || r.state === "failed" || r.state === "deleted";
  return {
    id: r.id,
    projectId: r.project_id,
    memberId: r.member_id,
    allocationId: r.allocation_id,
    gpuType: r.gpu_type,
    gpuCount: r.gpu_count,
    provider: isProviderId(r.provider) ? r.provider : "runpod",
    dataCenter: r.data_center,
    // (a rate is already per hour: split it as it is, never through seconds, which could pass the safe range)
    pricePerHour: r.rate === null || r.margin_bps === null ? ZERO : hourlySplit(r.rate, r.margin_bps),
    state: r.state,
    incarnation: r.incarnation,
    // (while saving before its stop, control's own stop says why from its record, so a time limit's or a budget's
    // final save, and its hold, show the reason: the coordinator's condition on SEC's N1, #276)
    stopReason: ended || r.state === "stopping" ? stopReasonOf(r) : r.state === "saving" && r.stop_reason !== null ? stopReasonOf({ terminate_reason: r.stop_reason, by_staff: r.by_staff }) : null,
    // (one that ended once it had a session, with no stop-after-save done, is incomplete: a stop without the save, a failed or late save)
    // (final_save: a held first save's retry that completed within its hold is the final save, as its report ended
    // the stop: done, whatever the stop-after-save's own failure said)
    // (an install never done means the home was never there to save, whatever ended it: a failed install, or a stop
    // during it, 0049 and Codex 9 on #300)
    finalSaveIncomplete: ended && hadSession(r) && r.terminate_reason !== null && r.final_save !== "done" && !installPending(r),
    // (only while it's still saving under the hold: once ended, finalSaveIncomplete says the rest)
    saveHeldUntil: r.state === "saving" && r.held_until !== null ? toIso(r.held_until) : null,
    startStage,
    restorePercent: restorePercentOf(r, startStage),
    startFailure: startFailureOf(r),
    team: teamOf(r, nowMs),
    save: {
      state: r.save_state ?? "idle",
      lastSavedAt: r.save_last_ms === null ? null : toIso(r.save_last_ms),
      progress: r.save_bytes_done === null ? null : { bytesDone: r.save_bytes_done, bytesTotal: r.save_bytes_total },
      error: r.save_error,
      snapshotId: r.save_snapshot_id,
    },
    spent: { providerCost: exactSum(r.spent_provider), margin: exactSum(r.spent_margin), total: exactSum(r.spent_total) },
    createdAt: toIso(r.created_ms),
    startedAt: started === null ? null : toIso(started),
    stoppedAt: ended && r.terminated_ms !== null ? toIso(r.terminated_ms) : null,
    maxSessionEndsAt: running && r.max_end_ms !== null ? toIso(r.max_end_ms) : null,
    terminalAvailable: r.state === "running" && r.enrolled === 1 && ready,
    jupyterAvailable: JUPYTER_PATH && r.state === "running" && r.enrolled === 1 && ready,
    error: null,
    // (the code while the host waits for the member's approval, to the member only, while it's live)
    pairing:
      own && r.pairing_code !== null && r.pairing_expires_ms !== null && r.pairing_host_fingerprint !== null && r.pairing_expires_ms > nowMs && (r.state === "starting" || r.state === "running" || r.state === "saving")
        ? { code: r.pairing_code, expiresAt: toIso(r.pairing_expires_ms), hostFingerprint: r.pairing_host_fingerprint, attestation: null }
        : null,
    paired: r.paired_ms !== null,
    hostName: hostNameFor(r.id),
    hostId: own && r.paired_ms !== null && r.paired_host_fingerprint !== null && r.paired_host_ms === r.paired_ms && (r.state === "starting" || r.state === "running" || r.state === "saving") ? r.paired_host_fingerprint : null,
    // (recorded at first running from the provider's report; shown only while the machine runs with its agent
    // enrolled, as the terminal is: a stopped pod's published port may be another pod's by then)
    sshEndpoint: showSsh && r.state === "running" && r.enrolled === 1 && r.ssh_host !== null && r.ssh_port !== null ? { host: r.ssh_host, port: r.ssh_port } : null,
  };
}

/** The machine read's row (exported for the view's tests). */
export async function rowOf(db: Db, machineId: string): Promise<Row | null> {
  return (await db.all<Row>(`${SELECT} WHERE m.id = ?`, [machineId]))[0] ?? null;
}

export async function stopRowOf(db: Db, machineId: string): Promise<StopRow | null> {
  return (await db.all<StopRow>(`${STOP_SELECT} WHERE m.id = ?`, [machineId]))[0] ?? null;
}

/** The caller's active member id in the project, or null. */
export async function memberOf(db: Db, projectId: string, userId: string): Promise<string | null> {
  const r = await db.all<{ id: string }>(`SELECT id FROM members WHERE project_id = ? AND user_id = ? AND status = 'active'`, [projectId, userId]);
  return r[0]?.id ?? null;
}

/**
 * A rate's split: priceSplit's, rounded half-up the same way, but with the margin's product in BigInt, so
 * any stored rate whose total is a safe integer splits exactly (priceSplit's product can pass the safe range first).
 */
export function hourlySplit(rate: number, marginBps: number): PriceSplit {
  const unit = BigInt(BPS_PER_UNIT);
  const margin = Number((BigInt(rate) * BigInt(marginBps) * 2n + unit) / (2n * unit));
  return { providerCost: rate, margin, total: checkedAdd(rate, margin) };
}

/**
 * The pair attestation for a view's pairing (Open in Sagebrush, P1'): control's signed word, for Sagebrush's approve page
 * and the fleet service, that this code and host key are this machine's, at this incarnation, for this member (by WorkOS
 * `sub`). Only a view that shows its pairing has one, and that's the member's own machine (machineView); none without
 * an attestation key, without the caller's identity under the configured issuer, or when reading it fails. It lives no longer than the code, nor than a pair attestation may.
 */
async function attest(ctx: Ctx, v: Machine): Promise<void> {
  const p = v.pairing;
  if (!p) return;
  const signer = await ctx.deps.pairSigner();
  const a = ctx.deps.config.auth;
  if (!signer || !a) return;
  // (the member as the configured WorkOS issuer names them, never an earlier issuer's subject; a failed read is no
  // attestation, so the hand-typed flow still answers)
  let sub: string | undefined;
  try {
    sub = (await ctx.deps.db.all<{ sub: string }>(`SELECT sub FROM identities WHERE user_id = ? AND iss = ?`, [ctx.userId as string, a.workos.issuer]))[0]?.sub;
  } catch {
    return;
  }
  if (sub === undefined) return;
  const iat = Math.floor(ctx.deps.now() / 1000);
  const exp = Math.min(Math.floor(Date.parse(p.expiresAt) / 1000), iat + TOKEN_TTL_SECONDS["pair-attestation"]);
  if (!(exp > iat)) return;
  const claims: PairAttestationClaims = { v: 1, kind: "pair-attestation", jti: base64url(ctx.deps.randomBytes(16)), iat, exp, mch: v.id, inc: v.incarnation, code: p.code, hfp: p.hostFingerprint, sub, aud: signer.aud };
  try {
    p.attestation = await signToken(claims, signer.privateKey, signer.kid);
  } catch {
    // (claims the token language refuses, say a sub out of its bounds: no attestation, the hand-typed flow)
  }
}

const isStaff = (ctx: Ctx) => projectRoleAtLeast(ctx.projectRole as ProjectRole, "assistant");

/** The machine, if the caller may see it: their own, or any in the project for staff (others: notFound, as if absent). */
export async function visible(ctx: Ctx): Promise<StopRow> {
  const { db } = ctx.deps;
  const r = await stopRowOf(db, ctx.params.machineId as string);
  if (!r || r.state === "deleted") throw new HttpError("notFound", "no such machine");
  if (!isStaff(ctx) && r.member_id !== (await memberOf(db, r.project_id, ctx.userId as string))) throw new HttpError("notFound", "no such machine");
  return r;
}

function saveFlag(ctx: Ctx): boolean {
  const s = ctx.body.save;
  if (s === undefined) return true;
  if (typeof s !== "boolean") throw new HttpError("badRequest", "save must be true or false");
  if (!s && !projectRoleAtLeast(ctx.projectRole as ProjectRole, "manager")) throw new HttpError("forbidden", "only a manager may stop a machine without its final save");
  return s;
}

/** Why control stopped a machine itself (machine_stops.reason, 0047): its time limit, or its allocation's money. */
export type ControlStopReason = "max-session" | "hard-stop";

/**
 * Stop one machine (its current incarnation). True if this call asked for the stop (a mark, or a
 * start that never launched failed); false if it was already ending or ended (nothing written).
 * `reason`: control's own stop (its time limit, its money), through the same save-first path as a
 * person's (William, Dec 3: every stop saves first); null for a person's.
 */
export async function stopOne(db: Db, r: StopRow, nowMs: number, byStaff: boolean, skipSave: boolean, reason: ControlStopReason | null = null, retried = false): Promise<boolean> {
  // (a start whose launch is already ending (its create refused, say) still records the member's stop, while
  // its machine is starting: so the start ends there, with no fallback to another offer (launchContainer
  // reads the stop after the launch is terminated, which fails the machine in the same batch). Once the
  // machine has failed, the stop is too late for this start: nothing is written.)
  if (r.state === "starting" && r.outcome === "terminate" && r.launch_mode === "container") {
    const w = await db.run(
      `INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms)
         SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM machines WHERE id = ? AND incarnation = ? AND state = 'starting')
           AND NOT EXISTS (SELECT 1 FROM machine_stops WHERE machine_id = ? AND incarnation = ?)`,
      [r.id, r.incarnation, byStaff ? 1 : 0, skipSave ? 1 : 0, nowMs, r.id, r.incarnation, r.id, r.incarnation],
    );
    return w.changes === 1;
  }
  if (!LIVE.includes(r.state) || r.outcome === "terminate" || r.outcome === "terminated") return false;
  if (r.outcome === null) {
    // admitted, but no launch intent yet: it never launches (its liability is released), only while
    // there's still no intent; one recorded meanwhile is stopped as a launch, re-read
    // (a machine running or saving with no launch row predates launches: like a VM, it can't be stopped here)
    if (r.state === "running" || r.state === "saving") throw new HttpError("invalidState", "this machine can't be stopped here yet");
    if (r.state !== "starting") return false;
    // (nor one starting that's already accruing with no launch row: it predates launches too, and failing
    // it would leave its accrual open)
    if ((await db.all(`SELECT 1 FROM machine_accruals WHERE machine_id = ? AND end_ms IS NULL`, [r.id])).length > 0) {
      throw new HttpError("invalidState", "this machine can't be stopped here yet");
    }
    const abandoned = await db.run(
      `UPDATE machines SET state = 'failed' WHERE id = ? AND incarnation = ? AND state = 'starting'
         AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.machine_id = ? AND l.incarnation = ?)
         AND NOT EXISTS (SELECT 1 FROM machine_accruals a WHERE a.machine_id = ? AND a.end_ms IS NULL)`,
      [r.id, r.incarnation, r.id, r.incarnation, r.id],
    );
    if (abandoned.changes === 1) return true;
    const now = await stopRowOf(db, r.id);
    return now !== null && now.outcome !== null && now.incarnation === r.incarnation ? stopOne(db, now, nowMs, byStaff, skipSave, reason) : false;
  }
  if (r.launch_mode !== "container") throw new HttpError("invalidState", "this machine can't be stopped here yet");
  // (the default, an enrolled machine running: it saves first. It moves to saving, its agent gets a
  // stop-after-save, and the stop is recorded, in one guarded batch; the launch is marked to end when the
  // agent reports the save, or at the final-save deadline: commands.ts)
  // (except one whose home isn't restored yet (G13r): a final save would commit a partial home over the last good
  // snapshot, so it's stopped as below, with no save, and that snapshot stays the newest)
  const unrestored = r.state === "running" && (await db.all(`SELECT 1 FROM machines m WHERE m.id = ? AND m.incarnation = ? AND ${notRestoredSql("m")}`, [r.id, r.incarnation])).length > 0;
  if (!skipSave && !unrestored && r.state === "running" && r.outcome === "enrolled") {
    try {
      await db.batch([
        stmt(
          `UPDATE machines SET state = 'saving' WHERE id = ? AND incarnation = ? AND state = 'running' AND NOT ${notRestoredSql("machines")}
             AND EXISTS (SELECT 1 FROM launches WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'enrolled')`,
          r.id, r.incarnation, r.id, r.incarnation,
        ),
        stmt(`INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`),
        stmt(`INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms) VALUES (?, ?, ?, 'stop-after-save', ?)`, newId("command"), r.id, r.incarnation, nowMs),
        stmt(`INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms, reason) VALUES (?, ?, ?, 0, ?, ?)`, r.id, r.incarnation, byStaff ? 1 : 0, nowMs, reason),
      ]);
      return true;
    } catch (e) {
      // (it moved on first: another stop, or a mark; answered as it is)
      if (e instanceof Error && /CHECK constraint failed: ok = 1/.test(e.message)) {
        // (a restore report committed after the read (its guard): stopped as it now is, once, so the answer never
        // says stopping with nothing stopped (Codex 2 on #252); otherwise it moved on first, answered as it is)
        if (retried) return lostTwice(db, r);
        const again = await stopRowOf(db, r.id);
        return again !== null && again.incarnation === r.incarnation ? stopOne(db, again, nowMs, byStaff, skipSave, reason, true) : false;
      }
      throw e;
    }
  }
  // (already saving before its stop: the stop is in hand, unless this one skips the save, which cuts it
  // short at once: the launch marked, the machine stopping, its final credential refused from then on
  // (it needs the machine saving). The stop-after-save stays open, so the view says the save is incomplete.)
  if (r.state === "saving") {
    if (!skipSave) return false;
    await db.batch(endSavingStmts(r.id, r.incarnation, nowMs));
    return true;
  }
  // (the mark holds only while the machine is in the state read: one that moved on meanwhile, enrolled (now
  // running) or a member's stop (now saving), is stopped as it now is, re-read; a mark that came first ends it already)
  // (a stop with no save because the home wasn't restored holds only while the stored report still says so: one that
  // became ready meanwhile is saved first, re-read (Codex 3 on #252 at ce048e1))
  const noSaveUnrestored = !skipSave && unrestored && r.outcome === "enrolled";
  try {
    await db.batch([
      stmt(
        `UPDATE launches SET outcome = 'terminate', terminate_reason = ?, next_ms = ?, watchdog_version = watchdog_version + 1
         WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome IN ('creating', 'issued', 'enrolled')
           AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND incarnation = ? AND state = ?${noSaveUnrestored ? ` AND ${notRestoredSql("machines")}` : ""})`,
        reason ?? "member-stop", nowMs, r.id, r.incarnation, r.id, r.incarnation, r.state,
      ),
      stopMachineStmt(r.id, r.incarnation),
      // The stop's record, in the same batch as its mark, as one decision: written when this batch marked the launch
      // (member-stop), or when the launch is already ending while its machine still starts (a refused create's own
      // end began after the stop's read: Codex at f5d38b4), so a fallback to another offer reads it; never twice.
      stmt(
        `INSERT INTO machine_stops (machine_id, incarnation, by_staff, skip_save, at_ms, reason)
         SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM machine_stops WHERE machine_id = ? AND incarnation = ?)
           AND EXISTS (SELECT 1 FROM launches l JOIN machines m ON m.id = l.machine_id AND m.incarnation = l.incarnation
                       WHERE l.machine_id = ? AND l.incarnation = ? AND l.mode = 'container' AND l.outcome = 'terminate'
                         AND (l.terminate_reason = ? OR m.state = 'starting'))`,
        r.id, r.incarnation, byStaff ? 1 : 0, skipSave ? 1 : 0, nowMs, reason, r.id, r.incarnation, r.id, r.incarnation, reason ?? "member-stop",
      ),
      stmt(`INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`),
    ]);
    return true;
  } catch (e) {
    if (!(e instanceof Error && /CHECK constraint failed: ok = 1/.test(e.message))) throw e;
    if (noSaveUnrestored) {
      if (retried) return lostTwice(db, r);
      const again = await stopRowOf(db, r.id);
      return again !== null && again.incarnation === r.incarnation ? stopOne(db, again, nowMs, byStaff, skipSave, reason, true) : false;
    }
    // (re-read: a machine that moved on is stopped as it now is; a start whose launch began ending meanwhile had
    // its stop recorded by the batch above)
    const now = await stopRowOf(db, r.id);
    return now !== null && now.incarnation === r.incarnation && now.state !== r.state
      ? stopOne(db, now, nowMs, byStaff, skipSave, reason)
      : false;
  }
}

/**
 * A stop whose retry lost to a restore report too (the report flipped twice, between each read and its write): if the
 * machine is still running at that incarnation with no stop recorded, nothing was stopped, so it is never answered as
 * done: a conflict, to try again (Codex on #252 at 8216a85). Otherwise it moved on (another stop, a mark): false.
 */
async function lostTwice(db: Db, r: StopRow): Promise<false> {
  const now = await stopRowOf(db, r.id);
  if (now !== null && now.incarnation === r.incarnation && now.state === "running" && now.outcome === "enrolled"
    && (await db.all(`SELECT 1 FROM machine_stops WHERE machine_id = ? AND incarnation = ?`, [r.id, r.incarnation])).length === 0) {
    throw new HttpError("conflict", "this machine finished restoring its files while it was being stopped; try again");
  }
  return false;
}

/** Whether the caller is the machine's own member (an active member of its project, that member). */
async function isOwn(ctx: Ctx, r: { project_id: string; member_id: string }): Promise<boolean> {
  return (await memberOf(ctx.deps.db, r.project_id, ctx.userId as string)) === r.member_id;
}

const CURSOR = /^mch_[0-9a-z]{20}$/;

/**
 * How long after its last launch ended a machine can be deleted: a late create's reply (LAUNCH_CALL_DEADLINE_MS) and
 * the orphan sweep's first tries (every minute), with room. After that, the sweep's own row for the pod holds the delete (0054).
 */
export const DELETE_SETTLE_MS = 5 * 60_000;

/** The response's row, read after a write: a machine deleted meanwhile is gone, as for any deleted one (Codex on #476). */
async function shownRowOf(db: Db, machineId: string): Promise<Row> {
  const r = await rowOf(db, machineId);
  if (!r || r.state === "deleted") throw new HttpError("notFound", "no such machine");
  return r;
}

export const MACHINE_HANDLERS: Handlers = {
  async listMachines(ctx: Ctx) {
    const { db } = ctx.deps;
    const projectId = ctx.params.projectId as string;
    const all = ctx.query.get("all");
    if (all !== null && all !== "1") throw new HttpError("badRequest", "all must be 1");
    if (all === "1" && !isStaff(ctx)) throw new HttpError("forbidden", "only staff may list every machine");
    const cursor = ctx.query.get("cursor");
    if (cursor !== null && !CURSOR.test(cursor)) throw new HttpError("badRequest", "bad cursor");
    const mine = all === "1" ? null : await memberOf(db, projectId, ctx.userId as string);
    if (all !== "1" && mine === null) return json(200, { items: [], next: null });
    // (the page's machines with their ledger sums; whether there's a next page by id alone, so a machine
    // past the page never fails this one)
    const where = `m.project_id = ? AND m.state <> 'deleted'${mine === null ? "" : " AND m.member_id = ?"} AND m.id > ?`;
    const by = (after: string) => (mine === null ? [projectId, after] : [projectId, mine, after]);
    const page = await db.all<Row>(`${SELECT} WHERE ${where} ORDER BY m.id LIMIT ?`, [...by(cursor ?? ""), MACHINES_PAGE_SIZE]);
    const more = page.length === MACHINES_PAGE_SIZE && (await db.all(`SELECT 1 FROM machines m WHERE ${where} LIMIT 1`, by(page.at(-1)!.id))).length > 0;
    // (the caller's own machines, for the pairing code: theirs alone, whoever lists)
    const self = mine ?? (await memberOf(db, projectId, ctx.userId as string));
    const items = page.map((r) => machineView(r, r.member_id === self, ctx.deps.now()));
    for (const v of items) await attest(ctx, v);
    return json(200, { items, next: more ? page.at(-1)!.id : null });
  },

  async getMachine(ctx: Ctx) {
    const r = await visible(ctx);
    const full = await shownRowOf(ctx.deps.db, r.id);
    const v = machineView(full, await isOwn(ctx, full), ctx.deps.now());
    await attest(ctx, v);
    return json(200, v);
  },

  async saveMachine(ctx: Ctx) {
    const { db, now } = ctx.deps;
    // (visibility first, as for a stop: a machine the caller can't see is notFound, whatever the body)
    const r = await visible(ctx);
    const body = parseSaveMachineRequest(ctx.body);
    if (!body) throw new HttpError("badRequest", "the body is {} or { name }, a snapshot name");
    // (whose it is, read before the commit: a failed read after it would answer an error for a save already queued)
    const own = await isOwn(ctx, r);
    await queueSave(db, r.id, r.incarnation, now(), body.name ?? null);
    return json(200, machineView(await shownRowOf(db, r.id), own, now()));
  },

  async stopMachine(ctx: Ctx) {
    const { db, now } = ctx.deps;
    // (visibility first: a machine the caller can't see is notFound, whatever the body asks)
    const r = await visible(ctx);
    const skip = !saveFlag(ctx);
    // (whose it is, read before the commit, as for a save)
    const own = await isOwn(ctx, r);
    await stopOne(db, r, now(), isStaff(ctx), skip);
    return json(200, machineView(await shownRowOf(db, r.id), own, now()));
  },

  async stopAllMachines(ctx: Ctx) {
    const { db, now } = ctx.deps;
    const skip = !saveFlag(ctx);
    const projectId = ctx.params.projectId as string;
    // (only the live machines a stop can mark, so the rest never fill a batch: a start with no launch yet,
    // or a container launch in a markable outcome; VMs, and a machine admitted before launches existed that
    // is past starting, are left out, and so is one already saving before its stop unless this skips the save)
    const rows = await db.all<StopRow>(
      `${STOP_SELECT} WHERE m.project_id = ? AND m.state IN ('starting', 'running', 'saving', 'stopping')
         AND ((l.outcome IS NULL AND m.state = 'starting' AND NOT EXISTS (SELECT 1 FROM machine_accruals a WHERE a.machine_id = m.id AND a.end_ms IS NULL)) OR (l.mode = 'container' AND l.outcome IN ('creating', 'issued', 'enrolled'))
              OR (l.mode = 'container' AND l.outcome = 'terminate' AND m.state = 'starting' AND s.machine_id IS NULL))
         AND (m.state <> 'saving' OR ? = 1) ORDER BY m.id LIMIT ?`,
      [projectId, skip ? 1 : 0, STOP_ALL_BATCH],
    );
    const stopping: string[] = [];
    const t = now();
    for (const r of rows) {
      try {
        if (await stopOne(db, r, t, true, skip)) stopping.push(r.id);
      } catch (e) {
        // (one whose restore state flipped twice under the stop: not stopping, left for the next stop; the rest go on)
        if (!(e instanceof HttpError && e.code === "conflict")) throw e;
      }
    }
    return json(200, { stopping });
  },

  async deleteMachine(ctx: Ctx) {
    // (visibility first: another member's machine, an absent one or one already deleted is notFound)
    const r = await visible(ctx);
    // Only a machine with nothing left at its provider: stopped or failed, every launch of it (any incarnation)
    // terminated (launch_cleanup rows exist only while a launch isn't, by its schema), and no accrual still open.
    // Anything else may still have a running, billed pod, and deleting it would hide that pod from every list, so
    // it's invalidState until its cleanup ends it. One guarded write: a restart or a launch between the read and here
    // leaves it as it is.
    // (nor within DELETE_SETTLE_MS of a launch's end: a create still pending when its launch was ended can answer
    // with a pod afterwards, which no row records, and only the orphan sweep ends it if its own end fails (Codex on
    // #476 at 8facb68); the machine stays visible until then. From the sweep's first attempt on such a pod, its
    // sweep_attempts row names the machine (0054), and the delete waits until the sweep has proved the pod gone and
    // forgotten the row, however long its back-off grows (Codex on #476 at 796de50))
    const { changes } = await ctx.deps.db.run(
      `UPDATE machines SET state = 'deleted' WHERE id = ? AND state IN ('stopped', 'failed')
         AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.machine_id = machines.id AND (l.outcome <> 'terminated' OR l.terminated_ms > ?))
         AND NOT EXISTS (SELECT 1 FROM machine_accruals a WHERE a.machine_id = machines.id AND a.end_ms IS NULL)
         AND NOT EXISTS (SELECT 1 FROM sweep_attempts s WHERE s.machine_id = machines.id)`,
      [r.id, ctx.deps.now() - DELETE_SETTLE_MS],
    );
    if (changes !== 1) {
      // (a concurrent delete that won: gone, as for any deleted machine; anything else is still being cleaned up)
      const now = await stopRowOf(ctx.deps.db, r.id);
      if (!now || now.state === "deleted") throw new HttpError("notFound", "no such machine");
      throw new HttpError("invalidState", "this machine can be deleted once it has stopped and its provider cleanup and billing are done");
    }
    return json(200, { ok: true });
  },
};
