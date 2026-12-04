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

const BAD = () => new HttpError("badRequest", "not a heartbeat");

function exactKeys(x: unknown, keys: string): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x) && Object.keys(x).sort().join(",") === keys;
}
function int(x: unknown, lo: number, hi: number): x is number {
  return Number.isSafeInteger(x) && (x as number) >= lo && (x as number) <= hi;
}

interface Report {
  uptimeS: number;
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
  if (!exactKeys(b, "activity,idleSince,incarnation,save,uptimeS") || b.incarnation !== inc || !int(b.uptimeS, 0, MAX_UPTIME_S)) throw BAD();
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

/**
 * When a machine incarnation enrolled, or nothing if it never did. A VM's enroll wrote its gate
 * report; a container's used its boot token and set the launch's hard lifetime (max_end_ms is
 * set only by enroll), so the token's use is the enroll time.
 */
async function enrolledAt(ctx: Ctx, mch: string, inc: number): Promise<{ at_ms: number } | undefined> {
  const db = ctx.deps.db;
  const vm = (await db.all<{ at_ms: number }>(`SELECT at_ms FROM gate_reports WHERE machine_id = ? AND incarnation = ?`, [mch, inc]))[0];
  if (vm) return vm;
  return (
    await db.all<{ at_ms: number }>(
      `SELECT b.used_ms AS at_ms FROM launches v JOIN boot_tokens b ON b.machine_id = v.machine_id AND b.incarnation = v.incarnation AND b.mode = 'container'
         WHERE v.machine_id = ? AND v.incarnation = ? AND v.mode = 'container' AND v.max_end_ms IS NOT NULL AND b.used_ms IS NOT NULL`,
      [mch, inc],
    )
  )[0];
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
    // (in order: the report, only over an older one; the save estimate, only when that report
    // was written: changes() is the statement just before; the due time, only later)
    const stmts: Stmt[] = [
      {
        sql: `INSERT INTO machine_heartbeats (machine_id, incarnation, last_ms, uptime_s, last_terminal_input_ms, last_jupyter_activity_ms, gpu_util_pct, gpu_mem_used_mib,
                idle_since_ms, save_state, save_last_ms, save_bytes_done, save_bytes_total, save_error, save_snapshot_id, dirty_bytes)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (machine_id, incarnation) DO UPDATE SET last_ms = excluded.last_ms, uptime_s = excluded.uptime_s,
                last_terminal_input_ms = excluded.last_terminal_input_ms, last_jupyter_activity_ms = excluded.last_jupyter_activity_ms,
                gpu_util_pct = excluded.gpu_util_pct, gpu_mem_used_mib = excluded.gpu_mem_used_mib, idle_since_ms = excluded.idle_since_ms,
                save_state = excluded.save_state, save_last_ms = excluded.save_last_ms, save_bytes_done = excluded.save_bytes_done,
                save_bytes_total = excluded.save_bytes_total, save_error = excluded.save_error, save_snapshot_id = excluded.save_snapshot_id,
                dirty_bytes = excluded.dirty_bytes
              WHERE excluded.last_ms > machine_heartbeats.last_ms`,
        params: [c.mch, c.inc, now, r.uptimeS, r.lastTerminalInputMs, r.lastJupyterActivityMs, r.gpuUtilPct, r.gpuMemUsedMiB, r.idleSinceMs,
          r.saveState, r.saveLastMs, r.bytesDone, r.bytesTotal, r.saveError, r.snapshotId, r.dirtyBytes],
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
    await deps.db.batch(stmts);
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
