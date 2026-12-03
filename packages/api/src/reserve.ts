// The final-save reserve (packages/machine/DESIGN.md section 5.6): how much running time the ledger holds back so a machine's
// final save can finish before a hard stop.  budget.reserveSeconds() takes the larger of this and the project
// policy's floor.  (Lane: machine.)

/** Assumed throughput for a final save, bytes per second: a floor of 10 MB/s.  Measured first saves (encrypted,
 * deduplicated, to R2) ran at 14 to 28 MB/s, so 20 MB/s left the slower regions short of a large first save. */
export const FINAL_SAVE_BYTES_PER_SECOND = 10_000_000;
/** Fixed time on top: stopping the member's processes (10 s), walking and hashing the tree, committing. */
export const FINAL_SAVE_FIXED_SECONDS = 60;
/** The most this estimate asks for, whatever the agent reports (an hour: about 35 GB at the assumed rate). */
export const FINAL_SAVE_MAX_SECONDS = 3600;
/** A save past its reserve goes on while it moves: at least this many bytes uploaded ... */
export const FINAL_SAVE_PROGRESS_BYTES = 1_000_000;
/** ... in the last this many seconds. */
export const FINAL_SAVE_PROGRESS_WINDOW_SECONDS = 60;

/**
 * Seconds to reserve for a final save of `dirtyBytes` (bytes changed since the last save, as the agent reports in
 * its heartbeat).  The agent runs on a machine the member controls, so the figure is untrusted: anything not a
 * non-negative finite number gets the maximum, and every answer is capped.  It is an estimate (10 MB/s assumed),
 * not a guarantee: a slower save, or an agent that under-reports, can outlast it, and then the stop at the deadline
 * keeps the previous snapshot and marks the save incomplete.  Over-reporting reserves more, which can shorten running
 * time on the same allocation (a team's too).
 */
export function finalSaveReserveSeconds(dirtyBytes: number, measuredBytesPerSecond?: number): number {
  if (typeof dirtyBytes !== "number" || !Number.isFinite(dirtyBytes) || dirtyBytes < 0) return FINAL_SAVE_MAX_SECONDS;
  // (the pod's own last measured save rate, when it is below the floor; a higher one never shortens the reserve)
  const measured = measuredBytesPerSecond;
  // (a measured rate is rounded down to whole bytes a second, at least 1: the ceiling below is then exact, since an
  // integer quotient under 2^53 rounds correctly, and a lower rate only lengthens the reserve)
  const rate = typeof measured === "number" && Number.isFinite(measured) && measured > 0 && measured < FINAL_SAVE_BYTES_PER_SECOND
    ? Math.max(1, Math.floor(measured)) : FINAL_SAVE_BYTES_PER_SECOND;
  const seconds = FINAL_SAVE_FIXED_SECONDS + Math.ceil(dirtyBytes / rate);
  return Math.min(seconds, FINAL_SAVE_MAX_SECONDS);
}

/**
 * Whether a final save `elapsedSeconds` into its run may go on.  Within its reserve it always may.  Past it, only
 * while it moves (at least FINAL_SAVE_PROGRESS_BYTES uploaded in the last FINAL_SAVE_PROGRESS_WINDOW_SECONDS), and
 * never past FINAL_SAVE_MAX_SECONDS: a stalled save ends at its reserve, a slow one that keeps moving at the
 * ceiling.  Ending it keeps the previous snapshot (the save is reported as not completed, never as saved).
 */
export function finalSaveMayContinue(elapsedSeconds: number, reserveSeconds: number, bytesInLastWindow: number): boolean {
  if (typeof elapsedSeconds !== "number" || !Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) return false;
  if (elapsedSeconds >= FINAL_SAVE_MAX_SECONDS) return false;
  if (elapsedSeconds < reserveSeconds) return true;
  return typeof bytesInLastWindow === "number" && Number.isFinite(bytesInLastWindow) && bytesInLastWindow >= FINAL_SAVE_PROGRESS_BYTES;
}
