// The commands control sends a machine's agent (saving, control's side, design r1; SEC DESIGN CLEAR
// with D1-D7), and the agent's answers to them on POST /v1/agent/save-status.
//
// - A command (machine_commands, 0037) is for one machine incarnation: "save" ("Save now") or
//   "stop-after-save". Each heartbeat's answer carries that incarnation's open commands, oldest first,
//   until the agent closes them; the agent treats a command id it has seen as a no-op.
// - save-status (agent auth) takes any number of progress reports ("saving") for an open command, and
//   closes it exactly once (D1): "idle" with the snapshot it committed is done, "failed" with one of the
//   fixed words is failed. A command id that isn't an open one of the caller's own machine incarnation
//   is refused; one already closed answers ok and changes nothing, so a replayed answer is a no-op.
// - A report with no command (a periodic save, or the best effort on SIGTERM) is accepted and changes
//   nothing here: the heartbeat's own save field is the machine's record of it.

import { STORAGE_FINAL_TTL_MAX_MS, isId, isIsoTime, newId, reserveSeconds, type AgentClaims, type AgentCommand, type AgentCommandOp, type Ok } from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { stmt, type Db, type Stmt } from "./db.ts";
import { HttpError, json } from "./http.ts";
import { stopMachineStmt } from "./container.ts";

/** The fixed words a failed save reports, and nothing else (0037's CHECK holds the same list). */
export const SAVE_FAILURES = ["quota", "credentials", "network", "conflict", "too-large", "deadline", "unreadable", "restoring"] as const;
export type SaveFailure = (typeof SAVE_FAILURES)[number];

export const SAVE_STATUS_MAX_BODY_BYTES = 2048;
const SKEW_MS = 30_000;
const SAFE = 9007199254740991;

/**
 * The open commands of a machine incarnation, oldest first; each is marked delivered the first time
 * (never before it was created, whatever the clock). The mark is a record only: if it can't be
 * written, the commands are still answered (and marked next time), so a delivery never fails the
 * heartbeat that carries it.
 */
export async function deliverCommands(db: Db, machineId: string, incarnation: number, nowMs: number): Promise<AgentCommand[]> {
  const open = await db.all<{ id: string; op: AgentCommandOp; delivered_ms: number | null }>(
    `SELECT id, op, delivered_ms FROM machine_commands WHERE machine_id = ? AND incarnation = ? AND done_ms IS NULL ORDER BY created_ms, id`,
    [machineId, incarnation],
  );
  const first = open.filter((c) => c.delivered_ms === null);
  if (first.length > 0) {
    try {
      await db.batch(first.map((c) => stmt(`UPDATE machine_commands SET delivered_ms = MAX(created_ms, ?) WHERE id = ? AND delivered_ms IS NULL AND done_ms IS NULL`, nowMs, c.id)));
    } catch {
      // (answered anyway; marked by a later heartbeat)
    }
  }
  return open.map((c) => ({ id: c.id as AgentCommand["id"], op: c.op }));
}

// ---------------------------------------------------------------- stop after save (design r1, C)

/**
 * When a machine saving before its stop must end, whatever its agent has done: the stop request's time
 * plus the final-save reserve (the project's, or the machine's save estimate if longer), at most the
 * final credential's longest life (an hour).
 */
export function finalSaveDeadline(stopAtMs: number, reserveMinutes: number, saveEstimateSeconds: number): number {
  return stopAtMs + Math.min(reserveSeconds(reserveMinutes, saveEstimateSeconds) * 1000, STORAGE_FINAL_TTL_MAX_MS);
}

/**
 * The end of a machine saving before its stop, in one batch with whatever closes it: its enrolled launch
 * marked to end (member-stop, as the stop asked) and the machine moved to stopping, only while it is still
 * saving at that incarnation. The container watchdog ends the pod as for any stop.
 */
export function endSavingStmts(machineId: string, incarnation: number, nowMs: number): Stmt[] {
  return [
    stmt(
      `UPDATE launches SET outcome = 'terminate', terminate_reason = 'member-stop', next_ms = ?, watchdog_version = watchdog_version + 1
       WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'enrolled'
         AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND incarnation = ? AND state = 'saving')`,
      nowMs, machineId, incarnation, machineId, incarnation,
    ),
    stopMachineStmt(machineId, incarnation),
  ];
}

/** Machines a run of the deadline job ends, at most. */
export const SAVE_DEADLINE_BATCH = 100;

/**
 * The scheduled job: each machine still saving past its final-save deadline is ended as above, and its
 * open stop-after-save closed as failed (deadline), so the view says the final save is incomplete.
 */
export async function runSaveDeadlines(db: Db, nowMs: number): Promise<number> {
  // (the deadline computed in SQL as finalSaveDeadline does, so a batch is always machines already due, soonest first)
  const deadline = `s.at_ms + MIN(MAX(p.final_save_reserve_minutes * 60, m.save_estimate_seconds) * 1000, ${STORAGE_FINAL_TTL_MAX_MS})`;
  const due = await db.all<{ id: string; incarnation: number }>(
    `SELECT m.id, m.incarnation
     FROM machines m JOIN machine_stops s ON s.machine_id = m.id AND s.incarnation = m.incarnation JOIN projects p ON p.id = m.project_id
     WHERE m.state = 'saving' AND ${deadline} <= ? ORDER BY ${deadline}, m.id LIMIT ?`,
    [nowMs, SAVE_DEADLINE_BATCH],
  );
  let ended = 0;
  for (const r of due) {
    // (only while it's still saving: one a manager's skip ended meanwhile keeps its save open, as the skip left it)
    const out = await db.batch([
      stmt(
        `UPDATE machine_commands SET done_ms = MAX(created_ms, ?), outcome = 'failed', error = 'deadline'
         WHERE machine_id = ? AND incarnation = ? AND op = 'stop-after-save' AND done_ms IS NULL
           AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND incarnation = ? AND state = 'saving')`,
        nowMs, r.id, r.incarnation, r.id, r.incarnation,
      ),
      ...endSavingStmts(r.id, r.incarnation, nowMs),
    ]);
    if (out[0]?.changes === 1) ended++;
  }
  return ended;
}

/** How recent a close still answers a "Save now" repeat whose insert found the save open (the requests' overlap). */
export const RECENT_CLOSE_MS = 60_000;

/**
 * "Save now" (design r1, B): queues a save for the machine's current incarnation, only while it's running
 * on an enrolled container launch, in one guarded insert. While it still is, an open save for that
 * incarnation answers it again (idempotent: the first one's name stands), so a member repeating it queues
 * nothing more. Anything else (starting, saving before a stop, stopping, ended, a VM) is invalidState,
 * whatever save is open.
 */
export async function queueSave(db: Db, machineId: string, incarnation: number, nowMs: number, name: string | null): Promise<void> {
  // (the machine at that incarnation, running on an enrolled container launch)
  const eligible = `SELECT 1 FROM machines m JOIN launches l ON l.machine_id = m.id AND l.incarnation = m.incarnation
    WHERE m.id = ? AND m.incarnation = ? AND m.state = 'running' AND l.mode = 'container' AND l.outcome = 'enrolled'`;
  const open = `SELECT 1 FROM machine_commands WHERE machine_id = ? AND incarnation = ? AND op = 'save' AND done_ms IS NULL`;
  const r = await db.batch([
    stmt(
      `INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms, name)
       SELECT ?, ?, ?, 'save', ?, ? WHERE EXISTS (${eligible}) AND NOT EXISTS (${open})`,
      newId("command"), machineId, incarnation, nowMs, name, machineId, incarnation, machineId, incarnation,
    ),
  ]);
  if (r[0]?.changes === 1) return;
  // (not queued: a repeat is answered only while the machine is still eligible and a save of that
  // incarnation is open, or was closed within the last RECENT_CLOSE_MS, when the agent answered it
  // meanwhile: its close is stamped at its own request's start, which can be before this one's)
  const repeat = await db.all(
    `SELECT 1 WHERE EXISTS (${eligible}) AND EXISTS (SELECT 1 FROM machine_commands WHERE machine_id = ? AND incarnation = ? AND op = 'save' AND (done_ms IS NULL OR done_ms >= ?))`,
    [machineId, incarnation, machineId, incarnation, nowMs - RECENT_CLOSE_MS],
  );
  if (repeat.length > 0) return;
  throw new HttpError("invalidState", "only a running machine can be saved now");
}

const BAD = () => new HttpError("badRequest", "not a save status");

function exactKeys(x: unknown, keys: string): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype && Object.keys(x).sort().join(",") === keys;
}
const int = (x: unknown, lo: number, hi: number): x is number => Number.isSafeInteger(x) && (x as number) >= lo && (x as number) <= hi;

interface Report {
  commandId: string | null;
  state: "idle" | "saving" | "failed";
  snapshotId: string | null;
  error: SaveFailure | null;
  lastSavedMs: number | null;
}

/** AgentSaveStatusRequest in its exact shape, at the token's incarnation; anything else is a 400. */
function parse(b: unknown, inc: number): Report {
  if (!exactKeys(b, "commandId,incarnation,save") || b.incarnation !== inc) throw BAD();
  if (b.commandId !== null && !isId("command", b.commandId)) throw BAD();
  const s = b.save;
  if (!exactKeys(s, "error,lastSavedAt,progress,snapshotId,state")) throw BAD();
  if (s.state !== "idle" && s.state !== "saving" && s.state !== "failed") throw BAD();
  if (s.lastSavedAt !== null && !isIsoTime(s.lastSavedAt)) throw BAD();
  if (s.progress !== null) {
    const p = s.progress;
    if (!exactKeys(p, "bytesDone,bytesTotal") || !int(p.bytesTotal, 0, SAFE) || !int(p.bytesDone, 0, p.bytesTotal as number)) throw BAD();
  }
  if (s.snapshotId !== null && !isId("snapshot", s.snapshotId)) throw BAD();
  if (s.error !== null && !(SAVE_FAILURES as readonly unknown[]).includes(s.error)) throw BAD();
  // (each state's own fields: done names its snapshot; failed names its word; saving names neither)
  if (s.state === "idle" && (s.error !== null || (b.commandId !== null && s.snapshotId === null))) throw BAD();
  if (s.state === "failed" && (s.error === null || s.snapshotId !== null)) throw BAD();
  if (s.state === "saving" && (s.error !== null || s.snapshotId !== null)) throw BAD();
  return { commandId: b.commandId as string | null, state: s.state, snapshotId: s.snapshotId as string | null, error: s.error as SaveFailure | null,
    lastSavedMs: s.lastSavedAt === null ? null : Date.parse(s.lastSavedAt as string) };
}

const OK: Ok = { ok: true };

export const COMMAND_HANDLERS: Handlers = {
  async agentSaveStatus(ctx: Ctx) {
    const { deps } = ctx;
    const c = ctx.agent as AgentClaims;
    const now = deps.now();
    const r = parse(ctx.body, c.inc);
    // (a save from the future, past the clocks' slack, is refused: except as a replay on a closed command, below)
    const future = r.lastSavedMs !== null && r.lastSavedMs > now + SKEW_MS;
    if (r.commandId === null) {
      if (future) throw BAD();
      return json(200, OK);
    }
    // (D1: only a command of the caller's own machine incarnation)
    const cmd = (
      await deps.db.all<{ done_ms: number | null; op: AgentCommandOp }>(`SELECT done_ms, op FROM machine_commands WHERE id = ? AND machine_id = ? AND incarnation = ?`, [r.commandId, c.mch, c.inc])
    )[0];
    if (!cmd) throw new HttpError("invalidState", "no such command for this machine");
    if (cmd.done_ms !== null) return json(200, OK);
    if (future) throw BAD();
    if (r.state === "saving") return json(200, OK);
    // closed once: a replay that lands second changes nothing (and never before the command was
    // created, whatever the clock, as its delivery is marked)
    await deps.db.batch([
      stmt(
        `UPDATE machine_commands SET done_ms = MAX(created_ms, ?), outcome = ?, error = ?, snapshot_id = ?
         WHERE id = ? AND machine_id = ? AND incarnation = ? AND done_ms IS NULL`,
        now, r.state === "idle" ? "done" : "failed", r.error, r.snapshotId, r.commandId, c.mch, c.inc,
      ),
      // (a stop-after-save closed, done or failed, ends the machine's saving: its stop goes ahead)
      ...(cmd.op === "stop-after-save" ? endSavingStmts(c.mch, c.inc, now) : []),
    ]);
    return json(200, OK);
  },
};
