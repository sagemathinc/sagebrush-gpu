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

import { STORAGE_FINAL_TTL_MAX_MS, isId, isIsoTime, isSnapshotRef, newId, reserveSeconds, type AgentClaims, type AgentCommand, type AgentCommandOp, type Ok } from "@sbgpu/api";
import type { Ctx, Handlers } from "./app.ts";
import { stmt, type Db, type SqlValue, type Stmt } from "./db.ts";
import { HttpError, json } from "./http.ts";
import { stopMachineStmt } from "./container.ts";
import { SAVE_DEADLINE_TICK_MS, allocationCoverMs } from "./ledger.ts";

export { SAVE_DEADLINE_TICK_MS };

/** The fixed words a failed save reports, and nothing else (0037's CHECK holds the same list). */
export const SAVE_FAILURES = ["quota", "credentials", "network", "conflict", "too-large", "deadline", "unreadable", "restoring"] as const;
export type SaveFailure = (typeof SAVE_FAILURES)[number];

export const SAVE_STATUS_MAX_BODY_BYTES = 2048;
const SKEW_MS = 30_000;
const SAFE = 9007199254740991;

/**
 * The open commands of a machine incarnation, oldest first; each is marked delivered the first time
 * (never before it was created, whatever the clock), in the same statement that reads them. If that
 * statement fails, none are answered and a later heartbeat delivers them, so a delivery never fails the
 * heartbeat that carries it.
 */
export async function deliverCommands(db: Db, machineId: string, incarnation: number, nowMs: number): Promise<AgentCommand[]> {
  // (read and marked delivered in one statement, against the stored report as it is then, so a delayed request never
  // answers with what a newer report held back or closed. A save, and a final save even under a hold, is held back
  // while the home isn't restored (G13r): it would commit a partial home (Codex 3 on #252; Codex on #252 at ce048e1).
  // And a final save is never first delivered at or past its stop's hour, unless held: nothing STARTS past the hour (the
  // amended condition 2; Codex 1 on #248). Before the hour it is, even past its reserve: the save may still finish
  // before the deadline job's next tick (Codex on #248 at ba57201). One already delivered keeps being answered.)
  let open: { id: string; op: AgentCommandOp; created_ms: number }[];
  try {
    open = await db.all(
      `UPDATE machine_commands SET delivered_ms = COALESCE(delivered_ms, MAX(created_ms, ?))
       WHERE machine_id = ? AND incarnation = ? AND done_ms IS NULL
         AND NOT (op IN ('save', 'stop-after-save') AND EXISTS (SELECT 1 FROM machines m WHERE m.id = machine_commands.machine_id
           AND m.incarnation = machine_commands.incarnation AND ${notRestoredSql("m")}))
         AND NOT (op = 'stop-after-save' AND delivered_ms IS NULL AND EXISTS (SELECT 1 FROM machines m ${DEADLINE_JOINS}
           LEFT JOIN save_holds h ON h.machine_id = m.id AND h.incarnation = m.incarnation
           WHERE m.id = machine_commands.machine_id AND m.incarnation = machine_commands.incarnation
             AND s.at_ms + ${STORAGE_FINAL_TTL_MAX_MS} <= ? AND (h.until_ms IS NULL OR h.until_ms <= ?)))
       RETURNING id, op, created_ms`,
      [nowMs, machineId, incarnation, nowMs, nowMs],
    );
  } catch {
    // (answered with none; delivered by a later heartbeat)
    return [];
  }
  open.sort((a, b) => a.created_ms - b.created_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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

/** A save whose uploaded bytes grew by at least this much... */
export const SAVE_MOVED_MIN_BYTES = 1_000_000;
/** ...within this long, on control's clock, is still moving: its deadline extends to this long after (the ruling, Dec 3). */
export const SAVE_MOVED_WINDOW_MS = 60_000;
/** A first final save that didn't finish keeps its pod this long at most (save_holds, 0043). */
export const SAVE_HOLD_MS = 86_400_000;
/**
 * ...and no longer than what its allocation has left covers, plus this overdraft (the same hour SEC's condition 2
 * allows the extension): a member who blocks their own upload past a spent allocation gets this much, no more.
 */
export const SAVE_HOLD_OVERDRAFT_MS = 3_600_000;

/**
 * When a machine saving before its stop must end, with the progress extension (the ruling, Dec 3): its base
 * deadline (finalSaveDeadline), or later while the save keeps moving (a megabyte within the last minute, on
 * control's clock: `movedMs`, null when none was seen), never past the stop plus an hour.
 */
export function effectiveFinalSaveDeadline(stopAtMs: number, reserveMinutes: number, saveEstimateSeconds: number, movedMs: number | null): number {
  const base = finalSaveDeadline(stopAtMs, reserveMinutes, saveEstimateSeconds);
  return Math.min(stopAtMs + STORAGE_FINAL_TTL_MAX_MS, Math.max(base, movedMs === null ? 0 : movedMs + SAVE_MOVED_WINDOW_MS));
}

/** effectiveFinalSaveDeadline in SQL, over m (machines), s (machine_stops), p (projects) and sp (save_progress, LEFT JOINed). */
export const EFFECTIVE_DEADLINE_SQL = `MIN(s.at_ms + ${STORAGE_FINAL_TTL_MAX_MS}, MAX(s.at_ms + MIN(MAX(p.final_save_reserve_minutes * 60, m.save_estimate_seconds) * 1000, ${STORAGE_FINAL_TTL_MAX_MS}), COALESCE(sp.moved_ms + ${SAVE_MOVED_WINDOW_MS}, 0)))`;

/** The joins EFFECTIVE_DEADLINE_SQL reads, from machines m at its current incarnation. */
export const DEADLINE_JOINS = `JOIN machine_stops s ON s.machine_id = m.id AND s.incarnation = m.incarnation JOIN projects p ON p.id = m.project_id
  LEFT JOIN save_progress sp ON sp.machine_id = m.id AND sp.incarnation = m.incarnation`;

/**
 * The end of a machine saving before its stop, in one batch with whatever closes it: its enrolled launch
 * marked to end (member-stop, as the stop asked) and the machine moved to stopping, only while it is still
 * saving at that incarnation. The container watchdog ends the pod as for any stop.
 */
export function endSavingStmts(machineId: string, incarnation: number, nowMs: number, guard?: { sql: string; params: SqlValue[] }): Stmt[] {
  return [
    stmt(
      // (why it ends: control's own stop (its time limit, its money) as recorded with the stop, else the person's)
      `UPDATE launches SET outcome = 'terminate', next_ms = ?, watchdog_version = watchdog_version + 1,
         terminate_reason = COALESCE((SELECT s.reason FROM machine_stops s WHERE s.machine_id = launches.machine_id AND s.incarnation = launches.incarnation), 'member-stop')
       WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'enrolled'
         AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND incarnation = ? AND state = 'saving')${guard ? ` AND ${guard.sql}` : ""}`,
      nowMs, machineId, incarnation, machineId, incarnation, ...(guard?.params ?? []),
    ),
    stopMachineStmt(machineId, incarnation),
  ];
}

/**
 * Due at `now` (param: now): at or past the effective deadline, which is never past the stop's hour. The job runs
 * each tick, so a final save already running at the hour may finish until the first tick at or after it: at most
 * SAVE_DEADLINE_TICK_MS past the hour, measured from the hour, never from the save's start (the amended condition
 * 2, Dec 3: nothing STARTS past the hour; an in-flight final save may run at most one tick over, then it is cut and
 * marked incomplete). Nothing new starts meanwhile: the final credential ends at the hour (storage.ts), and outside
 * a first-save hold no save can be queued while saving (queueSave). A hold is its own regime, bounded by what its
 * allocation covers plus the overdraft (firstSaveHold). The overrun is billed once, at the pinned rate, as any
 * minute of the machine, and never past the hour plus one tick, however late the pod ends (closeAccrual).
 */
const DUE_AT_SQL = `${EFFECTIVE_DEADLINE_SQL} <= ?`;

/**
 * The machine at that incarnation still due at `now` (saving, at or past its effective deadline, any hold ended),
 * read inside each write the deadline job makes: progress or a hold committed after its read never loses to it.
 * Params: id, incarnation, now, now.
 */
const STILL_DUE_SQL = `EXISTS (SELECT 1 FROM machines m ${DEADLINE_JOINS} LEFT JOIN save_holds h ON h.machine_id = m.id AND h.incarnation = m.incarnation
  WHERE m.id = ? AND m.incarnation = ? AND m.state = 'saving' AND ${DUE_AT_SQL} AND (h.until_ms IS NULL OR h.until_ms <= ?))`;

/** Micro-dollars as dollars and cents for an alert, rounded up to the cent (integers only: money stays exact). */
const dollars = (micro: number) => {
  const cents = Math.ceil(micro / 10_000);
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
};

/**
 * A failed final save's hold from `nowMs` (SEC's H1, for any final save since Dec 3: William, "if the final save
 * fails, the pod must not be silently deleted"): until what its allocation has left covers at its rate, plus
 * SAVE_HOLD_OVERDRAFT_MS, a day at most (an unreckoned balance: the overdraft alone); with the staff alert to raise
 * once it's written.
 */
async function finalSaveHold(db: Db, m: { id: string; incarnation: number; member_id: string; allocation_id: string }, nowMs: number, why: string): Promise<{ untilMs: number; alert: string }> {
  // (reckoned twice and the larger kept: billing that commits between one reckoning's two reads is counted twice,
  // which errs short; two reckonings rarely both straddle it. Neither readable: held only the overdraft)
  let cover: { coverMs: number; perHour: number } | null = null;
  for (let i = 0; i < 2; i++) {
    try {
      const c = await allocationCoverMs(db, m.allocation_id, nowMs, m.id);
      if (cover === null || c.coverMs > cover.coverMs) cover = c;
    } catch {
      // (this reckoning unread)
    }
  }
  const untilMs = nowMs + Math.min(SAVE_HOLD_MS, (cover?.coverMs ?? 0) + SAVE_HOLD_OVERDRAFT_MS);
  const until = new Date(untilMs).toISOString();
  // (a hold on control's own stop says so, so a person can intervene: the time limit's especially, as its pod then runs
  // past its time limit (the coordinator's ruling on SEC's N1, #276))
  const reason = (await db.all<{ r: string | null }>(`SELECT reason AS r FROM machine_stops WHERE machine_id = ? AND incarnation = ?`, [m.id, m.incarnation]).catch(() => []))[0]?.r ?? null;
  const by = reason === "max-session" ? " (stopped by its time limit: the pod runs past it while held)" : reason === "hard-stop" ? " (stopped by its budget)" : "";
  const head = `control: alert: machine ${m.id}/${m.incarnation} (member ${m.member_id})${by}: its final save ${why}`;
  if (untilMs < nowMs + SAVE_HOLD_MS) {
    const short = cover === null ? "its allocation's balance couldn't be reckoned" : `its allocation covers it at ${dollars(cover.perHour)} an hour`;
    return { untilMs, alert: `${head}; the pod is kept running only until ${until} (${short}, plus an hour), not a day: staff may extend it, else the changes since its last save are lost then` };
  }
  return { untilMs, alert: `${head}; the pod is kept running (billed at its rate) until ${until} for a retry or a skip` };
}

/**
 * The hold's row, once (a kept record), where `guard` holds (its params after the row's);
 * then, only if this batch's insert wrote it (changes(): a racing writer's row with the same times doesn't count,
 * TESTS' P2 on #248), any save asked for before it (before the stop: none can be asked while
 * saving unheld) closed as failed (deadline). Its late report is then a replay that changes nothing, so only a retry
 * asked for during the hold can be the final save, and a "Save now" under the hold always queues one (Codex 1 and 2
 * on #248 at 7dd91d1).
 */
function holdStmts(machineId: string, incarnation: number, nowMs: number, untilMs: number, guard: { sql: string; params: SqlValue[] }): Stmt[] {
  return [
    stmt(
      `INSERT INTO save_holds (machine_id, incarnation, since_ms, until_ms)
       SELECT ?, ?, ?, ? WHERE ${guard.sql}
         AND NOT EXISTS (SELECT 1 FROM save_holds WHERE machine_id = ? AND incarnation = ?)`,
      machineId, incarnation, nowMs, untilMs, ...guard.params, machineId, incarnation,
    ),
    stmt(
      `UPDATE machine_commands SET done_ms = MAX(created_ms, ?), outcome = 'failed', error = 'deadline'
       WHERE machine_id = ? AND incarnation = ? AND op = 'save' AND done_ms IS NULL AND created_ms <= ?
         AND changes() = 1 AND EXISTS (SELECT 1 FROM save_holds WHERE machine_id = ? AND incarnation = ? AND since_ms = ? AND until_ms = ?)`,
      nowMs, machineId, incarnation, nowMs, machineId, incarnation, nowMs, untilMs,
    ),
    // (the hold lifts the stop's billing cap, so the allocation may now owe more than a start reading it just before
    // reckoned: its start version steps, so that start's guarded write fails and it reads again (Codex on #248 at
    // ba57201). Only when this hold was written here.)
    stmt(
      `UPDATE allocations SET start_version = start_version + 1 WHERE id = (SELECT allocation_id FROM machines WHERE id = ?)
         AND EXISTS (SELECT 1 FROM save_holds WHERE machine_id = ? AND incarnation = ? AND since_ms = ? AND until_ms = ?)`,
      machineId, machineId, incarnation, nowMs, untilMs,
    ),
  ];
}

/** A live hold of the machine at that incarnation (params: id, incarnation, now). */
const HELD_SQL = `EXISTS (SELECT 1 FROM save_holds h WHERE h.machine_id = ? AND h.incarnation = ? AND h.until_ms > ?)`;

/**
 * A retry under a live hold, completed: the save command `id` of the machine at that incarnation, done. Every save
 * asked for before the hold was closed when it was written (holdStmts), so its late report changes nothing; any
 * save done under a live hold is a retry, whatever its request's clock read (one stamped a millisecond before the
 * hold, inserted after it, is one: Codex 3 on #248) (params: id, incarnation, now, command id).
 */
const HELD_RETRY_SQL = `EXISTS (SELECT 1 FROM save_holds h JOIN machine_commands rc ON rc.machine_id = h.machine_id AND rc.incarnation = h.incarnation
  WHERE h.machine_id = ? AND h.incarnation = ? AND h.until_ms > ? AND rc.id = ? AND rc.op = 'save' AND rc.outcome = 'done')`;

/** How often a held machine's save is retried by itself, when no save is open (William's ruling, Dec 3). */
export const HOLD_RETRY_EVERY_MS = 10 * 60_000;

/**
 * Under each live hold, a save is retried by itself: queued once the hold is HOLD_RETRY_EVERY_MS old and no save
 * was asked for in the last HOLD_RETRY_EVERY_MS (by this or by a person), with none open. Each insert re-reads all
 * of that in its own statement, so a person's Save now or another run meanwhile isn't doubled.
 */
async function queueHoldRetries(db: Db, nowMs: number): Promise<void> {
  const quiet = `m.state = 'saving' AND h.until_ms > ? AND h.since_ms <= ?
    AND NOT EXISTS (SELECT 1 FROM machine_commands c WHERE c.machine_id = m.id AND c.incarnation = m.incarnation AND c.op = 'save'
      AND (c.done_ms IS NULL OR c.created_ms > ?))`;
  const rows = await db.all<{ id: string; incarnation: number }>(
    `SELECT m.id, m.incarnation FROM save_holds h JOIN machines m ON m.id = h.machine_id AND m.incarnation = h.incarnation WHERE ${quiet} LIMIT ?`,
    [nowMs, nowMs - HOLD_RETRY_EVERY_MS, nowMs - HOLD_RETRY_EVERY_MS, SAVE_DEADLINE_BATCH],
  );
  for (const r of rows) {
    await db.batch([
      stmt(
        `INSERT INTO machine_commands (id, machine_id, incarnation, op, created_ms)
         SELECT ?, m.id, m.incarnation, 'save', ? FROM save_holds h JOIN machines m ON m.id = h.machine_id AND m.incarnation = h.incarnation
         WHERE m.id = ? AND m.incarnation = ? AND ${quiet}`,
        newId("command"), nowMs, r.id, r.incarnation, nowMs, nowMs - HOLD_RETRY_EVERY_MS, nowMs - HOLD_RETRY_EVERY_MS,
      ),
    ]).catch(() => {
      // (an open save meanwhile: the unique open index refuses a second; next tick again)
    });
  }
}

/** Machines a run of the deadline job ends, at most. */
export const SAVE_DEADLINE_BATCH = 100;

/**
 * The scheduled job: each machine still saving past its final-save deadline (with the progress extension) is never
 * ended then: its pod is held, running, so a retried save can still keep the student's files (a save_holds row, and
 * an alert; William, Dec 3: a pod is never deleted with its final save failed), for SAVE_HOLD_MS at most and no longer
 * than what its allocation has left covers at its rate plus SAVE_HOLD_OVERDRAFT_MS (SEC's H1; staff are alerted at
 * once when that's under the day, with the cost an hour; reckoned unreadable, only the overdraft). Under the hold a
 * save is retried every HOLD_RETRY_EVERY_MS (queueHoldRetries). At the hold's end it is ended, its open
 * stop-after-save closed as failed (deadline), so the view says the final save is incomplete, with a "changes since
 * its last save are lost" alert. A skip, or a retried save that completes, ends it before then as any stop ends.
 * Every write re-reads that the machine is still due (STILL_DUE_SQL), in the same statement.
 */
export async function runSaveDeadlines(db: Db, nowMs: number, alert: (line: string) => void = () => {}): Promise<number> {
  // (the deadline computed in SQL as effectiveFinalSaveDeadline does, so a batch is always machines already due, soonest first)
  await queueHoldRetries(db, nowMs);
  const due = await db.all<{ id: string; incarnation: number; member_id: string; allocation_id: string; held_until: number | null }>(
    `SELECT m.id, m.incarnation, m.member_id, m.allocation_id, h.until_ms AS held_until
     FROM machines m ${DEADLINE_JOINS} LEFT JOIN save_holds h ON h.machine_id = m.id AND h.incarnation = m.incarnation
     WHERE m.state = 'saving' AND ${DUE_AT_SQL} AND (h.until_ms IS NULL OR h.until_ms <= ?)
     ORDER BY ${EFFECTIVE_DEADLINE_SQL}, m.id LIMIT ?`,
    [nowMs, nowMs, SAVE_DEADLINE_BATCH],
  );
  let ended = 0;
  for (const r of due) {
    const due4 = [r.id, r.incarnation, nowMs, nowMs];
    if (r.held_until === null) {
      // (a final save past its deadline: held, not ended, as long as its money lasts (plus the hour), a day at most;
      // once, as the row is kept)
      const hold = await finalSaveHold(db, r, nowMs, "didn't finish by its deadline");
      const held = await db.batch(holdStmts(r.id, r.incarnation, nowMs, hold.untilMs, { sql: STILL_DUE_SQL, params: due4 }));
      if (held[0]?.changes === 1) {
        alert(hold.alert);
        ended++;
        continue;
      }
      // (not held: no longer due, or held meanwhile; the guarded cut below changes nothing then)
      continue;
    }
    // (only while it's still saving: one a manager's skip ended meanwhile keeps its save open, as the skip left it)
    const out = await db.batch([
      stmt(
        `UPDATE machine_commands SET done_ms = MAX(created_ms, ?), outcome = 'failed', error = 'deadline'
         WHERE machine_id = ? AND incarnation = ? AND op = 'stop-after-save' AND done_ms IS NULL
           AND ${STILL_DUE_SQL}`,
        nowMs, r.id, r.incarnation, ...due4,
      ),
      ...endSavingStmts(r.id, r.incarnation, nowMs, { sql: STILL_DUE_SQL, params: due4 }),
    ]);
    if (out[0]?.changes === 1) ended++;
    if (r.held_until !== null && out[1]?.changes === 1) {
      alert(`control: alert: machine ${r.id}/${r.incarnation} (member ${r.member_id}): its hold ended with its final save never completed; the pod is being stopped and the changes since its last save are lost`);
    }
  }
  return ended;
}

/**
 * The machine at that incarnation (`m`, an alias of machines) has its home not yet restored (G13r): its agent's report says
 * restoring, awaiting the member's key, or that the restore failed; or its launch requires the host install's report
 * (0049) and the install isn't done (it runs alongside the restore). A save then would commit a partial home over the
 * last good snapshot, so none is asked for: "Save now" is refused, and a stop ends it with no final save.
 */
export function notRestoredSql(m: string): string {
  return `(EXISTS (SELECT 1 FROM machine_heartbeats hb WHERE hb.machine_id = ${m}.id AND hb.incarnation = ${m}.incarnation
    AND (hb.save_state IN ('restoring', 'awaiting_key') OR (hb.save_state = 'failed' AND hb.save_error = 'restoring')))
    OR EXISTS (SELECT 1 FROM launches lr WHERE lr.machine_id = ${m}.id AND lr.incarnation = ${m}.incarnation AND lr.setup_required = 1
      AND NOT EXISTS (SELECT 1 FROM machine_setup su WHERE su.machine_id = ${m}.id AND su.incarnation = ${m}.incarnation AND su.state = 'done')))`;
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
  // (the machine at that incarnation, running on an enrolled container launch; or saving under a first-save hold,
  // whose retry this is (save_holds, within its day))
  const eligible = `SELECT 1 FROM machines m JOIN launches l ON l.machine_id = m.id AND l.incarnation = m.incarnation
    WHERE m.id = ? AND m.incarnation = ? AND l.mode = 'container' AND l.outcome = 'enrolled' AND NOT ${notRestoredSql("m")}
      AND (m.state = 'running' OR (m.state = 'saving' AND EXISTS (SELECT 1 FROM save_holds h WHERE h.machine_id = m.id AND h.incarnation = m.incarnation AND h.until_ms > ${nowMs})))`;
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
  const restoring = await db.all(`SELECT 1 FROM machines m WHERE m.id = ? AND m.incarnation = ? AND ${notRestoredSql("m")}`, [machineId, incarnation]);
  if (restoring.length > 0) throw new HttpError("invalidState", "this machine's files aren't restored yet, so there's nothing to save");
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
    if (!exactKeys(p, "bytesDone,bytesTotal") || !(p.bytesTotal === null || int(p.bytesTotal, 0, SAFE)) || !int(p.bytesDone, 0, (p.bytesTotal as number | null) ?? SAFE)) throw BAD();
  }
  if (s.snapshotId !== null && !isSnapshotRef(s.snapshotId)) throw BAD();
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
    const done = r.state === "idle";
    const held = { sql: HELD_SQL, params: [c.mch, c.inc, now] as SqlValue[] };
    // (a FIRST save that fails is held, as at its deadline (the ruling, case 2), never ended: reckoned before the batch)
    let hold: { untilMs: number; alert: string } | null = null;
    // (a stop-after-save refused because the home isn't restored (error "restoring": a stop asked before the first
    // report) is never held: there's nothing to save, the last good snapshot stands; it ends as below, Codex on #252)
    if (cmd.op === "stop-after-save" && !done && r.error !== "restoring") {
      const m = (await deps.db.all<{ id: string; incarnation: number; member_id: string; allocation_id: string }>(
        `SELECT id, incarnation, member_id, allocation_id FROM machines WHERE id = ? AND incarnation = ? AND state = 'saving'`, [c.mch, c.inc]))[0];
      if (m) hold = await finalSaveHold(deps.db, m, now, `failed (${r.error})`);
    }
    // closed once: a replay that lands second changes nothing (and never before the command was
    // created, whatever the clock, as its delivery is marked)
    const out = await deps.db.batch([
      stmt(
        `UPDATE machine_commands SET done_ms = MAX(created_ms, ?), outcome = ?, error = ?, snapshot_id = ?
         WHERE id = ? AND machine_id = ? AND incarnation = ? AND done_ms IS NULL`,
        now, done ? "done" : "failed", r.error, r.snapshotId, r.commandId, c.mch, c.inc,
      ),
      // (a stop-after-save closed done ends the machine's saving: its stop goes ahead. Closed failed, a first save
      // is held instead (written only when this close was, changes()), and any machine under a live hold is left to
      // it; any other ends)
      ...(cmd.op === "stop-after-save" && done ? endSavingStmts(c.mch, c.inc, now) : []),
      ...(cmd.op === "stop-after-save" && !done
        ? [
            ...(hold ? holdStmts(c.mch, c.inc, now, hold.untilMs, { sql: `changes() = 1 AND EXISTS (SELECT 1 FROM machines WHERE id = ? AND incarnation = ? AND state = 'saving')`, params: [c.mch, c.inc] }) : []),
            ...endSavingStmts(c.mch, c.inc, now, { sql: `NOT ${HELD_SQL}`, params: held.params }),
          ]
        : []),
      // (a retried save under a hold that completes is the final save: it closes the stop-after-save still open with
      // its snapshot, and the stop goes ahead; only a save asked for during the hold, never an earlier one reporting late)
      ...(cmd.op === "save" && done
        ? [
            stmt(
              `UPDATE machine_commands SET done_ms = MAX(created_ms, ?), outcome = 'done', snapshot_id = ?
               WHERE machine_id = ? AND incarnation = ? AND op = 'stop-after-save' AND done_ms IS NULL AND ${HELD_RETRY_SQL}`,
              now, r.snapshotId, c.mch, c.inc, ...held.params, r.commandId,
            ),
            ...endSavingStmts(c.mch, c.inc, now, { sql: HELD_RETRY_SQL, params: [...held.params, r.commandId] }),
          ]
        : []),
    ]);
    if (hold && out[1]?.changes === 1) deps.alert(hold.alert);
    return json(200, OK);
  },
};
