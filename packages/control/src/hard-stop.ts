// The budget hard stop for container machines (scheduled, every minute). In one run, in this
// order: the ledger bills every machine's closed minutes (accrueAll), then finds the allocations
// whose accruing machines must stop now (findHardStops, with admission's periods, so a start
// admitted at the edge isn't stopped at the next run), then marks each such container machine's
// live launch to terminate (hard-stop), in one batch with its revocation (the machine leaves
// running). The container watchdog then ends the pod through the provider, and the accrual
// closes once the pod is confirmed gone. A machine saving under a live first-save hold is left to
// its hold (already bounded by its money plus the overdraft hour: commands.ts). findHardStops
// fails closed: an allocation whose figures can't be computed is stopped.
//
// A VM machine it names is left to VM mode's own stop path (VM mode is unreachable: no VM
// provider is wired). A machine still starting with no accrual isn't accruing, so it's never
// named: admission counts it as a pending liability instead.

import type { Stmt } from "./db.ts";
import { CONTAINER_LIFETIME_SELECT, stopMachineStmt } from "./container.ts";
import { stopOne, stopRowOf } from "./machines.ts";
import { accrueAll, findHardStops } from "./ledger.ts";
import { HARD_STOP_PERIODS } from "./start.ts";
import { WATCHDOG_BATCH, type JobEnv } from "./vm.ts";

/** The hard stop's check and safety periods are admission's own, so admission and the scheduled stop agree on the edge. */
export { HARD_STOP_PERIODS };

const TOOK: Stmt = { sql: `INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`, params: [] };

/**
 * Not a machine saving under a live first-save hold (save_holds, commands.ts): its hold is already bounded by what
 * its allocation covers plus the overdraft hour (SEC's H1), so the hard stop leaves it to the hold, and the deadline
 * job ends it at the hold's end with its alert. Over the launch whose machine and incarnation are `id` and `inc`
 * (columns); params: now.
 */
const notHeld = (id: string, inc: string) => `NOT EXISTS (SELECT 1 FROM machines hm JOIN save_holds h ON h.machine_id = hm.id AND h.incarnation = hm.incarnation
       WHERE hm.id = ${id} AND hm.incarnation = ${inc} AND hm.state = 'saving' AND h.until_ms > ?)`;

/** A machine's live container launch at its current incarnation, if any, unless held (params: now, id), with its hold's end if it had one. */
const LIVE_CONTAINER_LAUNCH = `SELECT l.incarnation, l.watchdog_version, l.outcome, m.member_id, m.state,
       (SELECT h.until_ms FROM save_holds h WHERE h.machine_id = m.id AND h.incarnation = m.incarnation) AS held_until
     FROM launches l
     JOIN machines m ON m.id = l.machine_id AND m.incarnation = l.incarnation AND ${notHeld("l.machine_id", "l.incarnation")}
     WHERE l.machine_id = ? AND l.mode = 'container' AND l.outcome IN ('creating', 'issued', 'enrolled')`;

/**
 * Accrue, find, mark. The stop never depends on the accrual: if it fails (for some machines, or
 * as a whole), the hard stops are still found (findHardStops counts unbilled time itself) and
 * marked. Each mark is one batch that rechecks what was read (the launch live at its version) and
 * fails whole unless it changed exactly that row. A mark that throws is a lost race only when a
 * fresh read proves it: the launch is no longer live at the version read (another mark or move won,
 * or this mark committed), or a hold was written meanwhile. If the same live launch at the same
 * version is still there, or that read fails too, the stop wasn't made: its error is kept, the
 * other marks still run, and the job then fails naming them. Returns how many it marked. Throws
 * after marking when the accrual failed or any stop wasn't made, so the run reports it by name.
 */
export async function runContainerHardStop(env: JobEnv): Promise<number> {
  const problems: string[] = [];
  try {
    const accrued = await accrueAll(env.db, env.now);
    if (accrued.failed.length > 0) problems.push(`the accrual failed for ${accrued.failed.length} machine(s)`);
  } catch {
    problems.push("the accrual failed");
  }
  const stops = await findHardStops(env.db, env.now, HARD_STOP_PERIODS);
  let marked = 0;
  const notMarked: string[] = [];
  for (const s of stops) {
    for (const machineId of s.machineIds) {
      const live = (await env.db.all<{ incarnation: number; watchdog_version: number; outcome: string; member_id: string; state: string; held_until: number | null }>(LIVE_CONTAINER_LAUNCH, [env.now, machineId]))[0];
      if (!live) continue; // (a VM's machine, one whose launch is already ending, or one under a live hold)
      // (every stop saves first (William, Dec 3): a running machine is stopped as a member's stop is, its final save
      // first, recorded as its money's (hard-stop); the allocation's final-save reserve pays for that save)
      if (live.state === "running" && live.outcome === "enrolled") {
        try {
          const row = await stopRowOf(env.db, machineId);
          if (row && row.incarnation === live.incarnation && (await stopOne(env.db, row, env.now, false, false, "hard-stop"))) marked++;
        } catch (e) {
          if (!(await movedOn(env, machineId, live))) notMarked.push(e instanceof Error ? e.message : String(e));
        }
        continue;
      }
      // (saving before its stop, not held: its final save is in flight; the deadline job ends it or holds it (any failed
      // final save is held, bounded by the cover plus an hour and a day), and its billing is capped until a hold lifts
      // the cap (#248). A silent agent's is ended at its heartbeat grace either way. Only one whose hold has ended is
      // ended here, with its alert)
      if (live.state === "saving" && live.held_until === null) continue;
      try {
        await env.db.batch([
          {
            // (a machine already stopped (its hold ended) keeps its stop's reason, as its saving's end would (endSavingStmts):
            // the time limit's, or a person's; only one with no stop on record is the budget's own (Codex 5 on #276))
            sql: `UPDATE launches SET outcome = 'terminate', terminate_reason = COALESCE((SELECT COALESCE(s.reason, 'member-stop') FROM machine_stops s
                    WHERE s.machine_id = launches.machine_id AND s.incarnation = launches.incarnation), 'hard-stop'), next_ms = ?, watchdog_version = watchdog_version + 1
                  WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome IN ('creating', 'issued', 'enrolled') AND watchdog_version = ? AND ${notHeld("launches.machine_id", "launches.incarnation")}`,
            params: [env.now, machineId, live.incarnation, live.watchdog_version, env.now],
          },
          TOOK,
          stopMachineStmt(machineId, live.incarnation),
        ]);
        marked++;
        // (a final save whose hold has ended, still saving: ended here before the deadline job got to it, with its alert)
        if (live.held_until !== null && live.state === "saving") {
          env.alert?.(`control: alert: machine ${machineId}/${live.incarnation} (member ${live.member_id}): its hold ended with its final save never completed; the pod is being stopped and the changes since its last save are lost`);
        }
      } catch (e) {
        if (!(await movedOn(env, machineId, live))) notMarked.push(e instanceof Error ? e.message : String(e));
      }
    }
  }
  if (notMarked.length > 0) problems.push(`${notMarked.length} hard stop(s) not marked (${notMarked.join("; ")})`);
  if (problems.length > 0) throw new Error(problems.join("; "));
  return marked;
}

/**
 * Whether a fresh read proves the launch read at `live` is no longer live at that version, or is now
 * held (a lost race, or this mark committed). False when it still is, or when the read fails.
 */
async function movedOn(env: JobEnv, machineId: string, live: { incarnation: number; watchdog_version: number }): Promise<boolean> {
  try {
    const now = await env.db.all<{ one: number }>(
      `SELECT 1 AS one FROM launches WHERE ${notHeld("launches.machine_id", "launches.incarnation")} AND machine_id = ? AND incarnation = ? AND mode = 'container'
         AND outcome IN ('creating', 'issued', 'enrolled') AND watchdog_version = ?`,
      [env.now, machineId, live.incarnation, live.watchdog_version],
    );
    return now.length === 0;
  } catch {
    return false;
  }
}

/**
 * The time limit (scheduled): each enrolled container launch at or past max_end_ms whose machine is running is
 * stopped as a member's stop is, its final save first (William, Dec 3: "it must save as part of shut down"),
 * recorded as its time limit's (max-session). A machine already saving is left to its final save's deadline and
 * hold (commands.ts), which always end it. At most WATCHDOG_BATCH a run (the search's own bound). Returns how many it
 * stopped.
 */
export async function runContainerLifetime(env: JobEnv): Promise<number> {
  const rows = await env.db.all<{ machine_id: string; incarnation: number }>(CONTAINER_LIFETIME_SELECT, [env.now, WATCHDOG_BATCH]);
  let stopped = 0;
  for (const r of rows) {
    try {
      const row = await stopRowOf(env.db, r.machine_id);
      if (row && row.incarnation === r.incarnation && (await stopOne(env.db, row, env.now, false, false, "max-session"))) stopped++;
    } catch (e) {
      // (a machine that merely moved on is answered false, never thrown; a throw is a stop not made (a restore report
      // flipping twice under it, a database error): alerted by the error's name only (never its message, which could carry
      // data into the kept logs: SEC on #283), and the next run reads it again (SEC's N2 on #276))
      env.alert?.(`control: alert: machine ${r.machine_id}/${r.incarnation}: its time limit's stop wasn't made (${e instanceof Error ? e.name : typeof e}); retried next run`);
    }
  }
  return stopped;
}
