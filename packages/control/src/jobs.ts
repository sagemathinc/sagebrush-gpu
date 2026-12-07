// The scheduled jobs (the Worker's cron, every minute), in the order they run. Each one is
// bounded per run, so a backlog is worked off over several runs instead of in one long
// one. The ledger's accrual and the hard stops join this list with the scheduler.

import { pruneStaffAlerts } from "./staff-alerts.ts";
import { runTeamLeaseExpiry } from "./team-save.ts";
import { runVmWatchdog, type JobEnv } from "./vm.ts";
import { runHeartbeatWatchdog } from "./heartbeat.ts";
import { runContainerHardStop, runContainerLifetime } from "./hard-stop.ts";
import { failStaleStarts } from "./start.ts";
import { runCredentialRecheck } from "./credential-recheck.ts";
import { runSaveDeadlines } from "./commands.ts";

export type { JobEnv };

export interface ScheduledJob {
  name: string;
  /** Does one run's work (at env.now); returns how many rows it changed or attempted. */
  run(env: JobEnv): Promise<number>;
}

/** Rows each prune deletes per run, at most. */
export const PRUNE_BATCH = 500;

/** Expired sessions, soonest expired first (a session past its expiry never authenticates). */
export const pruneSessions: ScheduledJob = {
  name: "prune sessions",
  async run({ db, now: nowMs }) {
    const r = await db.run(
      `DELETE FROM sessions WHERE id_sha256 IN (SELECT id_sha256 FROM sessions WHERE expires_ms <= ? ORDER BY expires_ms LIMIT ?)`,
      [nowMs, PRUNE_BATCH],
    );
    return r.changes;
  },
};

/** Spent sign-in states past their expiry (a state can't be used after it anyway), soonest expired first. */
export const pruneAuthStates: ScheduledJob = {
  name: "prune sign-in states",
  async run({ db, now: nowMs }) {
    const r = await db.run(
      `DELETE FROM auth_states WHERE nonce_sha256 IN (SELECT nonce_sha256 FROM auth_states WHERE expires_ms <= ? ORDER BY expires_ms LIMIT ?)`,
      [nowMs, PRUNE_BATCH],
    );
    return r.changes;
  },
};

/** Team leases past their holder's session bound (team-save.ts): expired, the backstop to the release at the launch's end. */
export const teamLeaseExpiry: ScheduledJob = { name: "team lease expiry", run: ({ db, now }) => runTeamLeaseExpiry(db, now) };

/** VM mode's watchdog (vm.ts): launches that must end, terminated until the provider confirms it. */
export const vmWatchdog: ScheduledJob = { name: "vm watchdog", run: runVmWatchdog };

/** Enrolled VMs whose heartbeats stopped (heartbeat.ts): marked heartbeat-lost, for the VM watchdog to end. */
export const heartbeatWatchdog: ScheduledJob = { name: "heartbeat watchdog", run: runHeartbeatWatchdog };

/** Running containers past their time limit (hard-stop.ts): stopped with their final save first, as max-session. */
export const containerLifetime: ScheduledJob = { name: "container lifetime", run: runContainerLifetime };

/** The ledger's accrual, then the budget hard stop for container machines (hard-stop.ts): marked hard-stop, for the container watchdog to end. */
export const containerHardStop: ScheduledJob = { name: "accrual and container hard stop", run: runContainerHardStop };

/** Admitted starts whose launch intent never came (start.ts): failed after their grace, releasing their liability. */
export const staleStarts: ScheduledJob = { name: "stale starts", run: ({ db, now }) => failStaleStarts(db, now) };

/** Machines saving before their stop past the final-save deadline (commands.ts): their launch marked to end, the save failed (deadline). */
export const saveDeadlines: ScheduledJob = { name: "final-save deadlines", run: ({ db, now, alert }) => runSaveDeadlines(db, now, alert) };

/** The organizations' own provider keys, checked again with their providers (credential-recheck.ts): run after the cleanup (AFTER_CLEANUP_JOBS). */
export const credentialRecheck: ScheduledJob = {
  name: "credential re-check",
  run: ({ db, now, alert, credentialCheck, credentialSecrets }) =>
    credentialCheck && credentialSecrets ? runCredentialRecheck({ db, now, credentialCheck, credentialSecrets, alert }) : Promise.resolve(0),
};

export const SCHEDULED_JOBS: readonly ScheduledJob[] = Object.freeze([pruneSessions, pruneAuthStates, pruneStaffAlerts, staleStarts, saveDeadlines, heartbeatWatchdog, containerLifetime, containerHardStop, teamLeaseExpiry, vmWatchdog]);

/** Jobs the Worker runs last, after the container watchdog, the sweep and the top-ups: their provider calls never take the cleanup's time. */
export const AFTER_CLEANUP_JOBS: readonly ScheduledJob[] = Object.freeze([credentialRecheck]);
