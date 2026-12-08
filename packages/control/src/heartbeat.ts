// The agent's heartbeat (design r2, SEC clear). An authenticated agent (agent-auth.ts) reports
// every 30 s; control keeps the latest report per machine incarnation and, when the agent's
// token has 15 minutes or less left, answers with a fresh one (same machine and incarnation,
// the capped lifetime, signed by the proved-ready signer; none, plus an alert, when it isn't
// ready). Requests may cross: a report replaces the stored one (and sets the save estimate)
// only when it's newer, and the launch's heartbeat due time only moves later, so an older
// request committing last never undoes a newer one. The heartbeat watchdog ends an enrolled
// machine, VM or container, whose heartbeats stopped: past its due time (silent for more than
// 120 s), it marks the launch to terminate (heartbeat-lost), in one guarded batch that rechecks
// everything it read, so a heartbeat that lands first leaves the launch alone; a container's
// machine leaves running (for stopping) in the same batch. The mode's own watchdog then ends it
// through the provider (a container's revokes its boot token first).

import { finalSaveReserveSeconds, isId, isSnapshotRef, signToken, toIso, type AgentClaims, type AgentHeartbeatResponse } from "@sbgpu/api";
import { DEADLINE_JOINS, EFFECTIVE_DEADLINE_SQL, SAVE_MOVED_MIN_BYTES, SAVE_MOVED_WINDOW_MS, deliverCommands, endSavingStmts } from "./commands.ts";
import type { Ctx, Handlers } from "./app.ts";
import { stopMachineStmt } from "./container.ts";
import { stmt, type Stmt } from "./db.ts";
import { HttpError, base64url, json } from "./http.ts";
import type { JobEnv } from "./vm.ts";

export const HEARTBEAT_MAX_BODY_BYTES = 4096;
/** A refresh when the presented token has this long or less left (seconds). */
export const REFRESH_WITHIN_S = 900;
const AGENT_TOKEN_TTL_S = 3600;
/** A machine silent for more than this is lost (3 missed 30 s heartbeats, plus slack). */
export const HEARTBEAT_LOST_MS = 120_000;
/**
 * A running machine whose agent fell silent is kept this long (billed) before it's ended, in case it comes back
 * (William's ruling, Dec 3: a pod is never deleted at once; its unsaved work would go with it).
 */
export const HEARTBEAT_GRACE_MS = 30 * 60_000;
export const HEARTBEAT_WATCHDOG_BATCH = 20;
const SKEW_MS = 30_000;
const MAX_UPTIME_S = 10_000_000;
const MAX_SAVE_ERROR_BYTES = 200;
const SAFE = 9007199254740991;
/** SaveStatus["state"]. */
// (restoring and awaiting_key: the restore at start (G13r); a failed restore is failed with error "restoring")
const SAVE_STATES = ["idle", "saving", "failed", "restoring", "awaiting_key"] as const;
/** The host install's report (`setup`, 0049; the agent side's contract, Dec 4-6): closed lists, exact keys. */
export const SETUP_STEPS = ["preflight", "fetch_node", "fetch_agent", "fetch_engine", "install"] as const;
export const SETUP_ERRORS = ["no_space", "preflight", "fetch_failed", "hash_mismatch", "install_failed"] as const;
/** The installer's own words (fleet2's user-install.sh), only with install_failed. */
export const SETUP_DETAILS = ["usage", "not_regular", "untrusted_path", "hash_mismatch", "unsafe_member", "extract_failed", "not_a_bundle", "engine_pin", "node_broken", "io"] as const;
/** The boot preflight's own words (0055): which check of the provider's stock image failed, with error "preflight". */
export const PREFLIGHT_DETAILS = ["no_gpu", "driver", "python", "torch", "tools"] as const;
/**
 * A launch whose install isn't done this long after its enroll fails its start (error 'deadline'): the agent's own step
 * bounds end a hung step long before, so this is the backstop for one that keeps heartbeating but never ends (the
 * coordinator's ruling, Dec 4: fleet2 measured the whole install at 21 s; to be revised from the rehearsal's timings).
 */
export const SETUP_DEADLINE_MS = 10 * 60_000;

const BAD = () => new HttpError("badRequest", "not a heartbeat");

function exactKeys(x: unknown, keys: string): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x) && Object.keys(x).sort().join(",") === keys;
}
function int(x: unknown, lo: number, hi: number): x is number {
  return Number.isSafeInteger(x) && (x as number) >= lo && (x as number) <= hi;
}

interface Setup {
  state: "installing" | "done" | "failed";
  step: (typeof SETUP_STEPS)[number];
  error: (typeof SETUP_ERRORS)[number] | null;
  detail: (typeof SETUP_DETAILS)[number] | (typeof PREFLIGHT_DETAILS)[number] | null;
}

/** The team folder as the agent reports it (layout C, 0050): its state, and whether its stop copied unsaved team edits into the home. */
export const TEAM_STATES = ["restoring", "restored", "restore_failed", "save_failed"] as const;
interface TeamReport {
  state: (typeof TEAM_STATES)[number];
  rescued: boolean;
}

interface Report {
  uptimeS: number;
  /** The team folder's report, when the agent sent one (absent: no team folder on this machine). */
  team: TeamReport | null;
  /** The host install's report, when the agent sent one (absent: none, or the install is done). */
  setup: Setup | null;
  lastTerminalInputMs: number | null;
  lastJupyterActivityMs: number | null;
  gpuUtilPct: number | null;
  gpuMemUsedMiB: number | null;
  idleSinceMs: number | null;
  saveState: string;
  saveLastMs: number | null;
  bytesDone: number | null;
  bytesTotal: number | null;
  saveError: string | null;
  snapshotId: string | null;
  dirtyBytes: number;
  /** The agent's own last measured save rate, bytes a second, when it sent a usable one (else null: the floor). */
  measuredBytesPerSecond: number | null;
}

/** A measured save rate control takes: a finite number from 1 B/s to 10 GB/s; anything else is ignored (the floor applies). */
export const MEASURED_RATE_MAX = 10_000_000_000;
const measured = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 1 && x <= MEASURED_RATE_MAX ? x : null);

/** The request in its exact shape, its times between `floorMs` and now (plus skew), else a 400. */
function parseReport(b: Record<string, unknown>, inc: number, floorMs: number, nowMs: number): Report {
  // (the five keys, plus the optional setup (0049) and team (0050))
  const extra = Object.keys(b).filter((k) => !["activity", "idleSince", "incarnation", "save", "uptimeS"].includes(k)).sort().join(",");
  if (!exactKeys({ ...b, setup: 0, team: 0 }, "activity,idleSince,incarnation,save,setup,team,uptimeS") || !["", "setup", "team", "setup,team"].includes(extra)
    || b.incarnation !== inc || !int(b.uptimeS, 0, MAX_UPTIME_S)) throw BAD();
  const time = (x: unknown): number | null => {
    if (x === null) return null;
    if (typeof x !== "string" || x.length > 40) throw BAD();
    const ms = Date.parse(x);
    if (!Number.isSafeInteger(ms) || toIso(ms) !== x || ms < floorMs || ms > nowMs + SKEW_MS) throw BAD();
    return ms;
  };
  const a = b.activity;
  if (!exactKeys(a, "gpuMemUsedMiB,gpuUtilPct,lastJupyterActivityAt,lastTerminalInputAt")) throw BAD();
  if (a.gpuUtilPct !== null && !int(a.gpuUtilPct, 0, 100)) throw BAD();
  if (a.gpuMemUsedMiB !== null && !int(a.gpuMemUsedMiB, 0, 4 * 1024 * 1024)) throw BAD();
  const s = b.save;
  // (measuredBytesPerSecond is optional: present or not, an unusable value is ignored, never a 400)
  if (!exactKeys(s, "dirtyBytes,error,lastSavedAt,progress,snapshotId,state") && !exactKeys(s, "dirtyBytes,error,lastSavedAt,measuredBytesPerSecond,progress,snapshotId,state")) throw BAD();
  if (typeof s.state !== "string" || !(SAVE_STATES as readonly string[]).includes(s.state) || !int(s.dirtyBytes, 0, SAFE)) throw BAD();
  let bytesDone: number | null = null;
  let bytesTotal: number | null = null;
  if (s.progress !== null) {
    // (the total may be unknown (null) while the done bytes move; with one, done <= total, here and in the CHECK)
    const p = s.progress;
    if (!exactKeys(p, "bytesDone,bytesTotal") || !(p.bytesTotal === null || int(p.bytesTotal, 0, SAFE)) || !int(p.bytesDone, 0, (p.bytesTotal as number | null) ?? SAFE)) throw BAD();
    bytesDone = p.bytesDone as number;
    bytesTotal = p.bytesTotal as number | null;
  }
  if (s.error !== null && (typeof s.error !== "string" || s.error.length === 0 || s.error.includes("\0") || new TextEncoder().encode(s.error).length > MAX_SAVE_ERROR_BYTES)) throw BAD();
  // (control's snapshot id or the backup engine's (64 lowercase hex), exactly)
  if (s.snapshotId !== null && !isSnapshotRef(s.snapshotId)) throw BAD();
  // (the restore's states carry no error and no snapshot; awaiting the key, no progress either)
  if ((s.state === "restoring" || s.state === "awaiting_key") && (s.error !== null || s.snapshotId !== null)) throw BAD();
  if (s.state === "awaiting_key" && s.progress !== null) throw BAD();
  return {
    uptimeS: b.uptimeS,
    setup: b.setup === undefined ? null : parseSetup(b.setup),
    team: b.team === undefined ? null : parseTeam(b.team),
    lastTerminalInputMs: time(a.lastTerminalInputAt),
    lastJupyterActivityMs: time(a.lastJupyterActivityAt),
    gpuUtilPct: a.gpuUtilPct as number | null,
    gpuMemUsedMiB: a.gpuMemUsedMiB as number | null,
    idleSinceMs: time(b.idleSince),
    saveState: s.state,
    saveLastMs: time(s.lastSavedAt),
    bytesDone,
    bytesTotal,
    saveError: s.error as string | null,
    snapshotId: s.snapshotId as string | null,
    dirtyBytes: s.dirtyBytes,
    measuredBytesPerSecond: measured(s.measuredBytesPerSecond),
  };
}

const among = <T extends string>(list: readonly T[], x: unknown): x is T => typeof x === "string" && (list as readonly string[]).includes(x);

/** `setup` in its exact shape: installing or done (no error, no detail), or failed (an error; a detail only with install_failed). */
function parseSetup(x: unknown): Setup {
  if (!exactKeys(x, "detail,error,state,step") || !among(SETUP_STEPS, x.step)) throw BAD();
  if ((x.state === "installing" || x.state === "done") && x.error === null && x.detail === null) return { state: x.state, step: x.step, error: null, detail: null };
  if (x.state !== "failed" || !among(SETUP_ERRORS, x.error)) throw BAD();
  if (x.detail !== null && !((x.error === "install_failed" && among(SETUP_DETAILS, x.detail)) || (x.error === "preflight" && among(PREFLIGHT_DETAILS, x.detail)))) throw BAD();
  return { state: "failed", step: x.step, error: x.error, detail: x.detail as Setup["detail"] };
}

/** `team` in its exact shape: a state from the closed list and a boolean. */
function parseTeam(x: unknown): TeamReport {
  if (!exactKeys(x, "rescued,state") || !among(TEAM_STATES, x.state) || typeof x.rescued !== "boolean") throw BAD();
  return { state: x.state, rescued: x.rescued };
}

/** The launch requires the install's report and is still enrolled (params: machine, incarnation): nothing is written once it's ending. */
const SETUP_LAUNCH = `EXISTS (SELECT 1 FROM launches WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'enrolled' AND setup_required = 1)`;

/** setupStmts' statements, and where its launch mark is (its result says whether this heartbeat ended the start). */
export interface SetupWrite {
  stmts: Stmt[];
  markAt: number | null;
}

/**
 * The host install's statements for one heartbeat (0049), after the report's own: only for a launch that requires the
 * report (launches.setup_required, the release's) and is still enrolled, so a heartbeat that commits after a stop
 * writes nothing. A launch that doesn't require it ignores `setup` (a VM's is refused before this). The row moves only
 * forward (installing -> done | failed; its trigger), and from a report only when it's at least as late in the agent's
 * uptime as the one that last moved it, so a delayed older report never moves it back.
 * - Before SETUP_DEADLINE_MS after enroll: the report's state (installing, done or failed, with its words). A heartbeat
 *   without `setup` changes nothing: only an explicit done ends the install.
 * - From then on, any heartbeat of a launch not yet done fails it: with the report's own words if it reports a failure,
 *   else 'deadline' with the last step reported (none if it never reported). A done reported at or after the deadline is
 *   too late.
 * A row that became failed here ends the start: the launch is marked to terminate ('gate-failed': the pod's own install
 * check failed, as a VM's gate does), and its machine leaves running or saving for stopping. No final save: until the
 * install is done the home counts as not restored (notRestoredSql), so there's nothing of the member's to save. Its
 * confirmed end then fails the machine (container.ts), and the view says setupFailed.
 */
export function setupStmts(mch: string, inc: number, r: Pick<Report, "setup" | "uptimeS">, enrolledMs: number, nowMs: number): SetupWrite {
  const s = r.setup;
  const overdue = nowMs >= enrolledMs + SETUP_DEADLINE_MS;
  if (s === null && !overdue) return { stmts: [], markAt: null };
  // (past the deadline it fails as 'deadline' whatever the report says, at the last step accepted in uptime order: a
  // delayed older report never replaces it, Codex final 3 on #300)
  const ownFailure = !overdue && s !== null && s.state === "failed";
  const state = overdue || ownFailure ? "failed" : (s as Setup).state;
  const step = s?.step ?? null;
  const error = ownFailure ? (s as Setup).error : overdue ? "deadline" : null;
  const detail = ownFailure ? (s as Setup).detail : null;
  const upsert = stmt(
    `INSERT INTO machine_setup (machine_id, incarnation, state, step, error, detail, uptime_s, since_ms, updated_ms)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${SETUP_LAUNCH}
     ON CONFLICT (machine_id, incarnation) DO UPDATE SET state = excluded.state,
       step = CASE WHEN excluded.uptime_s >= machine_setup.uptime_s THEN COALESCE(excluded.step, machine_setup.step) ELSE machine_setup.step END,
       error = excluded.error, detail = excluded.detail, uptime_s = MAX(excluded.uptime_s, machine_setup.uptime_s), updated_ms = excluded.updated_ms
     WHERE machine_setup.state = 'installing' AND ${overdue ? "1" : "excluded.uptime_s >= machine_setup.uptime_s"}`,
    mch, inc, state, step, error, detail, r.uptimeS, nowMs, nowMs, mch, inc,
  );
  if (state !== "failed") return { stmts: [upsert], markAt: null };
  return {
    stmts: [
      upsert,
      // (only when this heartbeat failed it: changes() is the upsert's)
      stmt(
        `UPDATE launches SET outcome = 'terminate', terminate_reason = 'gate-failed', next_ms = ?, watchdog_version = watchdog_version + 1
         WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'enrolled' AND setup_required = 1 AND changes() = 1`,
        nowMs, mch, inc,
      ),
      // (its machine leaves running or saving, only for this mark: never for a launch another reason ends)
      stmt(
        `UPDATE machines SET state = 'stopping' WHERE id = ? AND incarnation = ? AND state IN ('running', 'saving')
           AND EXISTS (SELECT 1 FROM launches WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'terminate' AND terminate_reason = 'gate-failed')`,
        mch, inc, mch, inc,
      ),
    ],
    markAt: 1,
  };
}

/** Fails the batch (enroll_guard's CHECK) unless the launch is still enrolled. */
const STILL_ENROLLED = (mch: string, inc: number): Stmt => ({
  sql: `INSERT INTO enroll_guard (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM launches WHERE machine_id = ? AND incarnation = ? AND outcome = 'enrolled')`,
  params: [mch, inc],
});
async function stillEnrolled(ctx: Ctx, mch: string, inc: number): Promise<boolean> {
  return (await ctx.deps.db.all(`SELECT 1 FROM launches WHERE machine_id = ? AND incarnation = ? AND outcome = 'enrolled'`, [mch, inc])).length > 0;
}

/**
 * When a machine incarnation enrolled, and its mode, or nothing if it never did. A VM's enroll wrote its gate
 * report; a container's used its boot token and set the launch's hard lifetime (max_end_ms is
 * set only by enroll), so the token's use is the enroll time.
 */
async function enrolledAt(ctx: Ctx, mch: string, inc: number): Promise<{ at_ms: number; mode: "vm" | "container" } | undefined> {
  const db = ctx.deps.db;
  const vm = (await db.all<{ at_ms: number }>(`SELECT at_ms FROM gate_reports WHERE machine_id = ? AND incarnation = ?`, [mch, inc]))[0];
  if (vm) return { at_ms: vm.at_ms, mode: "vm" };
  const c = (
    await db.all<{ at_ms: number }>(
      `SELECT b.used_ms AS at_ms FROM launches v JOIN boot_tokens b ON b.machine_id = v.machine_id AND b.incarnation = v.incarnation AND b.mode = 'container'
         WHERE v.machine_id = ? AND v.incarnation = ? AND v.mode = 'container' AND v.max_end_ms IS NOT NULL AND b.used_ms IS NOT NULL`,
      [mch, inc],
    )
  )[0];
  return c ? { at_ms: c.at_ms, mode: "container" } : undefined;
}

/**
 * The final save's progress (0043), from a heartbeat at `nowMs`: only while the machine saves after a stop, before
 * its effective deadline and not held, so a report after the deadline never extends or revives it. When it moved
 * is control's clock, and only for a megabyte or more over the bytes last recorded, so bytes that go backwards or
 * stand still never move it (SEC's (a) on the final-save ruling). A first report moves it only if it is already a
 * megabyte or more; otherwise it starts at the stop, which never extends anything.
 */
export function saveProgressStmt(machineId: string, incarnation: number, bytesDone: number, nowMs: number): Stmt {
  return {
    // (moved: a megabyte over the baseline, within a minute of it (a minute exactly counts); else, a minute or more
    // after it, a new baseline. SET reads the row as it was)
    sql: `INSERT INTO save_progress (machine_id, incarnation, bytes_done, moved_ms, window_ms)
          SELECT m.id, m.incarnation, ?, CASE WHEN ? >= ${SAVE_MOVED_MIN_BYTES} THEN ? ELSE s.at_ms END, ?
          FROM machines m ${DEADLINE_JOINS}
          WHERE m.id = ? AND m.incarnation = ? AND m.state = 'saving' AND ? < ${EFFECTIVE_DEADLINE_SQL}
            AND NOT EXISTS (SELECT 1 FROM save_holds h WHERE h.machine_id = m.id AND h.incarnation = m.incarnation)
          ON CONFLICT (machine_id, incarnation) DO UPDATE SET
            moved_ms = CASE WHEN excluded.bytes_done >= save_progress.bytes_done + ${SAVE_MOVED_MIN_BYTES} AND ? - save_progress.window_ms <= ${SAVE_MOVED_WINDOW_MS}
              THEN MAX(save_progress.moved_ms, ?) ELSE save_progress.moved_ms END,
            bytes_done = MAX(save_progress.bytes_done, excluded.bytes_done),
            window_ms = MAX(save_progress.window_ms, ?)
            WHERE (excluded.bytes_done >= save_progress.bytes_done + ${SAVE_MOVED_MIN_BYTES} AND ? - save_progress.window_ms <= ${SAVE_MOVED_WINDOW_MS})
              OR ? - save_progress.window_ms >= ${SAVE_MOVED_WINDOW_MS}`,
    params: [bytesDone, bytesDone, nowMs, nowMs, machineId, incarnation, nowMs, nowMs, nowMs, nowMs, nowMs, nowMs],
  };
}

/**
 * This report is the incarnation's newest, as stored (its time is the row's: a delayed older request's never is), and
 * says the home isn't restored (params: id, incarnation, the report's time). Only then does it end a stop asked before
 * the first report: a stale "restoring" never cancels a final save a newer report made real (Codex on #252 at 6176c7d).
 */
const NEWEST_NOT_RESTORED = `EXISTS (SELECT 1 FROM machine_heartbeats nh WHERE nh.machine_id = ? AND nh.incarnation = ? AND nh.last_ms = ?
  AND (nh.save_state IN ('restoring', 'awaiting_key') OR (nh.save_state = 'failed' AND nh.save_error = 'restoring')))`;

export const HEARTBEAT_HANDLERS: Handlers = {
  async agentHeartbeat(ctx: Ctx) {
    const { deps } = ctx;
    const c = ctx.agent as AgentClaims;
    const now = deps.now();
    // (the enroll time bounds the report's times from below)
    const enrolled = await enrolledAt(ctx, c.mch, c.inc);
    if (!enrolled) throw new HttpError("unauthenticated", "refused");
    const r = parseReport(ctx.body, c.inc, enrolled.at_ms, now);
    // (a VM installs nothing at boot and has no team folder: its setup or team is never taken, Codex 10 on #300)
    if ((r.setup !== null || r.team !== null) && enrolled.mode === "vm") throw BAD();
    // (in order: the report, only over an older one; the save estimate, only when that report
    // was written: changes() is the statement just before; the due time, only later)
    const stmts: Stmt[] = [
      {
        sql: `INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, last_terminal_input_ms, last_jupyter_activity_ms, gpu_util_pct, gpu_mem_used_mib,
                idle_since_ms, save_state, save_last_ms, save_bytes_done, save_bytes_total, save_error, save_snapshot_id, dirty_bytes, team_state)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (machine_id, incarnation) DO UPDATE SET last_ms = excluded.last_ms, uptime_s = excluded.uptime_s,
                last_terminal_input_ms = excluded.last_terminal_input_ms, last_jupyter_activity_ms = excluded.last_jupyter_activity_ms,
                gpu_util_pct = excluded.gpu_util_pct, gpu_mem_used_mib = excluded.gpu_mem_used_mib, idle_since_ms = excluded.idle_since_ms,
                save_state = excluded.save_state, save_last_ms = excluded.save_last_ms, save_bytes_done = excluded.save_bytes_done,
                save_bytes_total = excluded.save_bytes_total, save_error = excluded.save_error, save_snapshot_id = excluded.save_snapshot_id,
                dirty_bytes = excluded.dirty_bytes,
                -- (the team folder's last report stands when a heartbeat omits it: Codex's backlog on #449)
                team_state = COALESCE(excluded.team_state, machine_heartbeats.team_state)
              WHERE excluded.uptime_s > machine_heartbeats.uptime_s OR (excluded.uptime_s = machine_heartbeats.uptime_s AND excluded.last_ms > machine_heartbeats.last_ms)`,
        params: [c.mch, c.inc, now, r.uptimeS, r.lastTerminalInputMs, r.lastJupyterActivityMs, r.gpuUtilPct, r.gpuMemUsedMiB, r.idleSinceMs,
          r.saveState, r.saveLastMs, r.bytesDone, r.bytesTotal, r.saveError, r.snapshotId, r.dirtyBytes, r.team?.state ?? null],
      },
      {
        // (only while running: once saving before a stop, the estimate, and so the final-save deadline, is fixed)
        sql: `UPDATE machines SET save_estimate_seconds = ? WHERE id = ? AND incarnation = ? AND state = 'running' AND changes() = 1`,
        // (the agent's own measured rate, when usable, only lowers the assumed rate below the floor: within the hour)
        params: [finalSaveReserveSeconds(r.dirtyBytes, r.measuredBytesPerSecond ?? undefined), c.mch, c.inc],
      },
      // (upload progress only from a save's report: a restore's bytes never extend a final save, Codex 1 on #252)
      ...(r.saveState === "saving" ? [saveProgressStmt(c.mch, c.inc, r.bytesDone ?? 0, now)] : []),
      // (a stop asked before the first report, met by one saying the home isn't restored yet: nothing to save. Its
      // stop-after-save is closed (failed, restoring) and the saving ends at once, with no hold, before delivery, so
      // the agent never gets it; the last good snapshot stands (Codex on #252 at 72bc94f))
      ...(r.saveState === "restoring" || r.saveState === "awaiting_key" || (r.saveState === "failed" && r.saveError === "restoring")
        ? [
            stmt(
              `UPDATE machine_commands SET done_ms = MAX(created_ms, ?), outcome = 'failed', error = 'restoring'
               WHERE machine_id = ? AND incarnation = ? AND op = 'stop-after-save' AND done_ms IS NULL
                 AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND incarnation = ? AND state = 'saving')
                 AND NOT EXISTS (SELECT 1 FROM save_holds h WHERE h.machine_id = ? AND h.incarnation = ?)
                 AND ${NEWEST_NOT_RESTORED}`,
              now, c.mch, c.inc, c.mch, c.inc, c.mch, c.inc, c.mch, c.inc, now,
            ),
            ...endSavingStmts(c.mch, c.inc, now, { sql: `NOT EXISTS (SELECT 1 FROM save_holds h WHERE h.machine_id = ? AND h.incarnation = ?) AND ${NEWEST_NOT_RESTORED}`, params: [c.mch, c.inc, c.mch, c.inc, now] }),
          ]
        : []),
      // (a reported rescue is recorded once, and kept: also from a report older than the one stored, which the upsert
      // skips, since the rescue happened whatever order the reports came in; Codex's backlog and final 4 on #449)
      ...(r.team?.rescued
        ? [stmt(`INSERT INTO team_rescues (machine_id, incarnation, at_ms) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM team_rescues WHERE machine_id = ? AND incarnation = ?)`, c.mch, c.inc, now, c.mch, c.inc)]
        : []),
      {
        sql: `UPDATE launches SET heartbeat_due_ms = ? WHERE machine_id = ? AND incarnation = ? AND outcome = 'enrolled' AND heartbeat_due_ms < ?`,
        params: [now + HEARTBEAT_LOST_MS, c.mch, c.inc, now + HEARTBEAT_LOST_MS],
      },
      // (back within its grace: no longer lost)
      {
        sql: `UPDATE launches SET heartbeat_lost_ms = NULL WHERE machine_id = ? AND incarnation = ? AND outcome = 'enrolled' AND heartbeat_lost_ms IS NOT NULL`,
        params: [c.mch, c.inc],
      },
    ];
    // (the install's last: its launch mark reads the upsert's changes())
    const setup = setupStmts(c.mch, c.inc, r, enrolled.at_ms, now);
    // (first, the launch still enrolled, or the whole batch fails and nothing is written: a heartbeat that authenticated
    // before a stop and commits after it is refused like one that arrives after, Codex final 2 on #300)
    let results: { changes: number }[];
    try {
      results = await deps.db.batch([STILL_ENROLLED(c.mch, c.inc), ...stmts, ...setup.stmts]);
    } catch (e) {
      if (!(await stillEnrolled(ctx, c.mch, c.inc))) throw new HttpError("unauthenticated", "refused");
      throw e;
    }
    if (setup.markAt !== null && results[1 + stmts.length + setup.markAt]?.changes === 1) {
      // (the alert names what was stored, never the request's own words)
      const w = (await deps.db.all<{ step: string | null; error: string; detail: string | null }>(
        `SELECT step, error, detail FROM machine_setup WHERE machine_id = ? AND incarnation = ?`, [c.mch, c.inc]))[0];
      if (w) deps.alert(`control: alert: machine ${c.mch}/${c.inc}: its host install failed${w.step ? ` at step ${w.step}` : " before any report"} (${w.error}${w.detail ? `, ${w.detail}` : ""}); the start failed and the pod is being stopped`);
    }
    // (the incarnation's open commands, oldest first, until the agent closes them: commands.ts)
    const out: AgentHeartbeatResponse = { commands: await deliverCommands(deps.db, c.mch, c.inc, now) };
    // the refresh: exactly when 15 minutes or less are left; never without a ready signer
    const nowS = Math.floor(now / 1000);
    if (c.exp - nowS <= REFRESH_WITHIN_S) {
      const signer = await deps.agentSigner();
      if (!signer) {
        deps.alert("heartbeat: the agent signer isn't ready; no refresh");
      } else {
        const claims: AgentClaims = { v: 1, kind: "agent", jti: base64url(deps.randomBytes(16)), iat: nowS, exp: nowS + AGENT_TOKEN_TTL_S, mch: c.mch, inc: c.inc };
        out.agentToken = await signToken(claims, signer.privateKey, signer.kid);
        out.agentTokenExpiresAt = toIso(claims.exp * 1000);
      }
    }
    return json(200, out);
  },
};

// ---------------------------------------------------------------- the heartbeat watchdog

interface Candidate {
  machine_id: string;
  incarnation: number;
  watchdog_version: number;
  due_ms: number;
  running: number;
  lost_ms: number | null;
  mode: string;
}

/**
 * Enrolled launches past their heartbeat due time (silent for more than HEARTBEAT_LOST_MS:
 * since their last heartbeat or, with none yet, their enroll), oldest first, under one bound:
 * a range scan of the due index, each row's machine looked up by its key, so the work examined
 * is the bound, never the fleet. (Exported for its query-plan test.)
 */
export const HEARTBEAT_WATCHDOG_SELECT = `SELECT v.machine_id, v.incarnation, v.watchdog_version, v.heartbeat_due_ms AS due_ms, v.heartbeat_lost_ms AS lost_ms, v.mode,
       EXISTS (SELECT 1 FROM machines m WHERE m.id = v.machine_id AND m.incarnation = v.incarnation
         AND (m.state = 'running' OR (v.mode = 'container' AND m.state = 'saving'))) AS running
     FROM launches v
     WHERE v.outcome = 'enrolled' AND v.heartbeat_due_ms < ?
     ORDER BY v.heartbeat_due_ms, v.machine_id, v.incarnation
     LIMIT ?`;

const TOOK = { sql: `INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`, params: [] };

/**
 * The heartbeat watchdog job. A running container machine found silent is first kept: its launch records when
 * (heartbeat_lost_ms) and its due time moves HEARTBEAT_GRACE_MS on, with an alert, as its agent may
 * come back (a heartbeat clears it). Still silent at the grace's end, its launch is marked to terminate
 * (heartbeat-lost), with an alert that the changes since its last save are lost (it can't save);
 * its mode's watchdog then ends it through the provider. Each mark is one batch whose update rechecks
 * what was read (the launch enrolled at its version and due time, the machine running at its
 * incarnation) and fails whole unless it changed exactly that row. A container machine saving before its stop
 * (held or not) is watched the same way: a silent agent can't make its final save or any retry, so it is ended at
 * its grace's end, never kept for the save's deadline and a day's hold (SEC's C1 on #276). A launch whose machine
 * isn't live (stopping, another incarnation, a VM's saving) isn't marked: its due time moves 120 s on, so it
 * leaves the batch's places to others. Returns how many it marked.
 */
export async function runHeartbeatWatchdog(env: JobEnv): Promise<number> {
  const rows = await env.db.all<Candidate>(HEARTBEAT_WATCHDOG_SELECT, [env.now, HEARTBEAT_WATCHDOG_BATCH]);
  let marked = 0;
  for (const r of rows) {
    // (live: running, or for a container also saving before its stop)
    const running = `EXISTS (SELECT 1 FROM machines WHERE id = ? AND incarnation = ? AND state IN (${r.mode === "container" ? "'running', 'saving'" : "'running'"}))`;
    const same = `machine_id = ? AND incarnation = ? AND outcome = 'enrolled' AND heartbeat_due_ms = ?`;
    if (!r.running) {
      // (deferred; a heartbeat or the machine running again since the read leaves it as it is)
      await env.db.batch([
        {
          sql: `UPDATE launches SET heartbeat_due_ms = ? WHERE ${same} AND NOT ${running}`,
          params: [env.now + HEARTBEAT_LOST_MS, r.machine_id, r.incarnation, r.due_ms, r.machine_id, r.incarnation],
        },
      ]);
      continue;
    }
    if (r.mode === "container" && r.lost_ms === null) {
      // (a container pod's grace begins: kept, billed, its loss recorded once (the mark rechecks it unset), its due time
      // on at the ordinary cadence, so the watchdog looks again each period, and a heartbeat that comes back sets its
      // own due time from then: a second silence is found at its own due time, Codex 3 on #276)
      const kept = await env.db.batch([
        {
          sql: `UPDATE launches SET heartbeat_lost_ms = ?, heartbeat_due_ms = ?
                WHERE ${same} AND watchdog_version = ? AND heartbeat_lost_ms IS NULL AND ${running}`,
          params: [env.now, env.now + HEARTBEAT_LOST_MS, r.machine_id, r.incarnation, r.due_ms, r.watchdog_version, r.machine_id, r.incarnation],
        },
      ]);
      if (kept[0]?.changes === 1) {
        env.alert?.(`control: alert: machine ${r.machine_id}/${r.incarnation}: its agent is silent; the pod is kept running (billed) until ${new Date(env.now + HEARTBEAT_GRACE_MS).toISOString()} in case it comes back, then ended`);
      }
      continue;
    }
    if (r.mode === "container" && r.lost_ms !== null && env.now < r.lost_ms + HEARTBEAT_GRACE_MS) {
      // (within its grace, still silent: kept, its due time on a period; its end is reached exactly, Codex 6 on #276)
      await env.db.batch([
        {
          sql: `UPDATE launches SET heartbeat_due_ms = ? WHERE ${same} AND watchdog_version = ? AND heartbeat_lost_ms = ?`,
          params: [Math.min(env.now + HEARTBEAT_LOST_MS, r.lost_ms + HEARTBEAT_GRACE_MS - 1), r.machine_id, r.incarnation, r.due_ms, r.watchdog_version, r.lost_ms],
        },
      ]);
      continue;
    }
    try {
      await env.db.batch([
        {
          sql: `UPDATE launches SET outcome = 'terminate', terminate_reason = 'heartbeat-lost', next_ms = ?, watchdog_version = watchdog_version + 1
                WHERE ${same} AND watchdog_version = ? AND (mode <> 'container' OR heartbeat_lost_ms <= ?) AND ${running}`,
          params: [env.now, r.machine_id, r.incarnation, r.due_ms, r.watchdog_version, env.now - HEARTBEAT_GRACE_MS, r.machine_id, r.incarnation],
        },
        TOOK,
        stopMachineStmt(r.machine_id, r.incarnation), // (a container's machine leaves running; a VM's is left)
      ]);
      marked++;
      // (a container after its grace; a VM has none and is marked at once, without an alert, as before: Codex 8 on #276)
      if (r.mode === "container") {
        env.alert?.(`control: alert: machine ${r.machine_id}/${r.incarnation}: its agent stayed silent past its grace; the pod is being stopped (any final save can't complete) and the changes since its last save are lost`);
      }
    } catch {
      // (it changed meanwhile: a heartbeat, a stop or another mark came first; nothing written)
    }
  }
  return marked;
}
