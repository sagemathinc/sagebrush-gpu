// The orphan sweep for container mode (scheduled, with the container watchdog's adapter): one
// read of RunPod's pod list, then every live pod carrying this installation's name is checked
// against its own launch row (its machine and incarnation, from the name):
//
// - kept: the launch is live (creating, issued or enrolled) and has this pod's id, or no id yet
//   (the watchdog finds a pod by its name once the create deadline passes); or the launch is
//   already marked to terminate (the watchdog is ending it, its ids recorded);
// - ended by its id: no launch row for that machine and incarnation (a stale incarnation
//   included), a launch already terminated, or a live launch holding another pod's id. Each is
//   alerted, with why. No row can be revoked for such a pod: its launch has none, or its boot
//   token was used when that launch was ended.
//
// A pod of another installation is reported (one count a run) and never touched. A list that
// can't be read (or is partial: the adapter throws) proves nothing, so nothing is ended and the
// run fails by name; so does a launch row that can't be read for a pod (that pod is left). At
// most SWEEP_END_BATCH terminations are attempted a run, counted before each call whatever its
// outcome (a rejection or a lost reply doesn't prove the pod wasn't ended), and none once the
// run's time budget is spent; orphans left over are reported, for the next run. A pod whose name
// doesn't parse isn't listed by the adapter, so it is outside this sweep.
//
// Back-off (0030's sweep_attempts; William's fleet rule): an orphan is tried at once the first time it
// is seen; after n attempts the next waits backoffMs(n) from the last one, so a provider that keeps
// refusing isn't asked every run. Each attempt is recorded before the call; if that record can't be
// written the run fails there and ends nothing more until the database answers (fewer calls, not
// more, though an orphan keeps billing meanwhile). An orphan still waiting isn't a failure of the
// run: they are alerted as one line a run, with the most attempts any has had. A machine's attempts
// are forgotten only when the run proved it isn't an orphan: it isn't listed live at all (the list is
// read whole), or its launch keeps it. Never for an orphan the run didn't reach (the batch or the
// time budget) or whose launch row couldn't be read: those keep their back-off.

import type { ProviderMachineStatus } from "@sbgpu/providers";
import type { ContainerEnv, ContainerProvider } from "./container.ts";
import { openCredential } from "./credentials.ts";
import { WATCHDOG_BUDGET_MS, withDeadline } from "./vm.ts";

/** Terminations the sweep attempts a run, at most (attempts, not confirmations). */
export const SWEEP_END_BATCH = 20;
/** The wait after an orphan's first attempt; it doubles with each attempt, up to the cap. */
export const SWEEP_BACKOFF_BASE_MS = 60_000;
export const SWEEP_BACKOFF_CAP_MS = 60 * 60_000;
/** The provider this sweep's attempts are recorded under (container mode is RunPod's). */
const SWEEP_PROVIDER = "runpod";

/**
 * An orphan's attempt claimed, re-checking the back-off in the database: 1 change when this run may
 * call the provider, 0 when another run's claim (or the back-off) says to wait. Params: provider,
 * the provider's machine id, now, the cap, the base, and control's machine (from the pod's name: 0054, so
 * deleteMachine waits while the sweep is still ending that machine's pod; a claim refreshes it).
 */
export const SWEEP_CLAIM = `INSERT INTO sweep_attempts (provider, provider_machine_id, attempts, last_ms, machine_id) VALUES (?1, ?2, 1, ?3, ?6)
       ON CONFLICT (provider, provider_machine_id) DO UPDATE SET attempts = min(attempts + 1, 1000000), last_ms = excluded.last_ms,
         machine_id = excluded.machine_id
       WHERE excluded.last_ms >= last_ms + min(?4, ?5 * (1 << min(attempts - 1, 30)))`;

/** How long after an orphan's n-th attempt (n >= 1) the next may be made: deterministic, capped. */
export function backoffMs(attempts: number): number {
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new RangeError("attempts is a count of at least 1");
  // (2^(n-1) reaches the cap long before it could lose precision)
  return Math.min(SWEEP_BACKOFF_CAP_MS, SWEEP_BACKOFF_BASE_MS * 2 ** Math.min(attempts - 1, 30));
}

export interface SweepEnv extends ContainerEnv {
  alert(line: string): void;
}

/** Why a pod is ended: no launch row, a terminated launch, or a live launch holding another pod. */
export type OrphanReason = "no-launch" | "launch-terminated" | "not-the-launch-pod";
/**
 * A live launch's own pod, listed through another account's key: never ended (a pod id is the provider's, global,
 * and two keys can name one RunPod account, which control can't tell); alerted, and out of the back-off and the
 * forget set.
 */
type SeenElsewhere = { elsewhere: string };

/** Whose pods a list holds: ours, or one organization's own account (BYO). */
type Account = { kind: "platform" } | { kind: "org"; orgId: string };

interface RunState {
  problems: string[];
  foreign: number;
  attempted: number;
  ended: number;
  waiting: number;
  mostAttempts: number;
  /** The machines this run proved aren't orphans: kept by their launch. */
  kept: Set<string>;
  /** Every live pod of this installation in every list read whole this run. */
  live: Set<string>;
  /** Whether every list this run meant to read was read whole (only then are attempts forgotten). */
  allListed: boolean;
  tried: Map<string, { attempts: number; last_ms: number }> | null;
  stop: boolean;
  /** The pods already said to be listed through another account's key (said once a run, however many lists show them). */
  elsewhere: Set<string>;
}

/**
 * Sweeps once: our account, then each organization's own RunPod account (BYO, #204), with that
 * organization's key opened for this run only (any status: a paused key may still list and end its
 * own pods). Returns how many pods it ended (the provider took the termination). Throws, after ending
 * what it could, when a list or a launch row couldn't be read, a termination wasn't taken, or orphans
 * were left (the attempt cap or the time budget); the run then fails by name and the next run goes on.
 * An organization's key never touches our pods or another organization's: on its account, a pod of
 * this installation is kept only by a launch pinned to that organization; on ours, only by a platform
 * launch.
 */
export async function runContainerSweep(env: SweepEnv): Promise<number> {
  const p = env.provider;
  if (!p || env.installation === null) throw new Error("the sweep has no adapter or installation");
  // (before the lists: a claim made after them, by another run, is newer than anything this run saw)
  const listedAt = env.clock();
  const st: RunState = { problems: [], foreign: 0, attempted: 0, ended: 0, waiting: 0, mostAttempts: 0, kept: new Set(), live: new Set(), allListed: true, tried: null, stop: false, elsewhere: new Set() };
  // (checked before every provider call: no request starts once the run's time is spent, a list's next page included)
  const spent = () => env.elapsedMs() >= WATCHDOG_BUDGET_MS;
  const ours = await withDeadline<ProviderMachineStatus[] | "unavailable">(() => p.listMachines({ shouldStop: spent }), "unavailable");
  // (an unreadable list of ours fails the run, but only after the organizations' accounts, which don't depend on it)
  if (ours === "unavailable") {
    st.problems.push("the pod list couldn't be read");
    st.allListed = false;
  } else await sweepList(env, p, { kind: "platform" }, ours, st, spent);
  if (env.orgProvider && env.credentialSecrets) {
    let orgs: Array<{ org_id: string }> = [];
    try {
      orgs = await env.db.all<{ org_id: string }>(`SELECT DISTINCT org_id FROM provider_credentials WHERE provider = ? ORDER BY org_id`, [SWEEP_PROVIDER]);
    } catch {
      st.problems.push("the organizations' keys couldn't be read");
      st.allListed = false;
    }
    // Every organization, from a random place in the list (so no organization always comes last), within the run's
    // time budget; one not reached this run means the run didn't list everything (no attempt is forgotten).
    const from = orgs.length === 0 ? 0 : new DataView(env.randomBytes(4).buffer).getUint32(0) % orgs.length;
    for (let i = 0; i < orgs.length; i++) {
      if (st.stop || spent()) {
        st.allListed = false;
        env.alert(`${orgs.length - i} organization account(s) not swept this run (the run's time was spent); next run`);
        break;
      }
      const orgId = orgs[(from + i) % orgs.length]!.org_id;
      const opened = await openCredential(env.db, env.credentialSecrets, orgId, SWEEP_PROVIDER, env.clock(), { anyStatus: true }).catch(() => null);
      if (!opened || !opened.ok) {
        st.allListed = false;
        if (!opened || opened.reason !== "no-credential") {
          // (said to staff each run: pods on that account can't be checked until its key opens again)
          env.alert(`organization ${orgId}: the pods on its own RunPod account can't be checked (its key doesn't open${opened ? `: ${opened.reason}` : ""})`);
        }
        continue;
      }
      // (the key's read takes time too: the run's time may be spent now)
      if (spent()) {
        st.allListed = false;
        env.alert(`${orgs.length - i} organization account(s) not swept this run (the run's time was spent); next run`);
        break;
      }
      const op = env.orgProvider(opened.key);
      const list = await withDeadline<ProviderMachineStatus[] | "unavailable">(() => op.listMachines({ shouldStop: spent }), "unavailable");
      if (list === "unavailable") {
        st.allListed = false;
        env.alert(`organization ${orgId}: the pods on its own RunPod account can't be checked (its pod list couldn't be read)`);
        st.problems.push(`organization ${orgId}: the pod list couldn't be read`);
        continue;
      }
      await sweepList(env, op, { kind: "org", orgId }, list, st, spent);
    }
  }
  if (st.foreign > 0) env.alert(`${st.foreign} pod(s) of another installation; left as they are`);
  if (st.waiting > 0) env.alert(`${st.waiting} orphan pod(s) waiting to be tried again (back-off; most attempts ${st.mostAttempts}${st.mostAttempts >= 1 && backoffMs(st.mostAttempts) >= SWEEP_BACKOFF_CAP_MS ? ", at the hourly cap" : ""})`);
  // Forgotten only when proved no orphan: not listed live in any list (and every list this run meant to
  // read was read whole: a pod on an account it couldn't list isn't proved gone), or kept by its launch.
  // A run whose lists, read whole, held no pod of ours forgets too: every row's pod is then gone (else a
  // machine's DELETE, held by its row since 0054, stayed refused after its last pod was gone: Codex's narrow
  // check on #476 at 71012d7). A row claimed since this run listed is another run's, about a pod a list may
  // not show yet: kept (Codex Y05 r2 F1), and so is one stamped in the very millisecond of the list, which
  // can't be told apart.
  const tried = st.tried ?? (st.allListed
    ? new Map((await env.db.all<{ provider_machine_id: string }>(`SELECT provider_machine_id FROM sweep_attempts WHERE provider = ?`, [SWEEP_PROVIDER])).map((r) => [r.provider_machine_id, r]))
    : null);
  const gone = tried === null ? [] : [...(tried as Map<string, unknown>).keys()].filter((id) => (st.allListed && !st.live.has(id)) || st.kept.has(id));
  for (const id of gone) {
    await env.db.run(`DELETE FROM sweep_attempts WHERE provider = ? AND provider_machine_id = ? AND last_ms < ?`, [SWEEP_PROVIDER, id, listedAt]);
  }
  if (st.problems.length > 0) throw new Error(st.problems.join("; "));
  return st.ended;
}

/** One account's list: every live pod of this installation checked against its launch, orphans ended with this account's provider. */
async function sweepList(env: SweepEnv, p: ContainerProvider, account: Account, list: ProviderMachineStatus[], st: RunState, spent: () => boolean): Promise<void> {
  for (const s of list) {
    if (s.parsedName !== null && s.state !== "terminated" && s.parsedName.installation === env.installation) st.live.add(s.providerMachineId);
  }
  const attemptsSoFar = async () =>
    (st.tried ??= new Map(
      (await env.db.all<{ provider_machine_id: string; attempts: number; last_ms: number }>(
        `SELECT provider_machine_id, attempts, last_ms FROM sweep_attempts WHERE provider = ?`,
        [SWEEP_PROVIDER],
      )).map((r) => [r.provider_machine_id, r]),
    ));
  const where = account.kind === "org" ? ` on organization ${account.orgId}'s account` : "";
  for (const s of list) {
    if (st.stop) return;
    const n = s.parsedName;
    if (n === null || s.state === "terminated") continue;
    if (n.installation !== env.installation) {
      st.foreign++;
      continue;
    }
    let why: OrphanReason | SeenElsewhere | null;
    let before: { attempts: number; last_ms: number } | undefined;
    try {
      why = await orphanReason(env, account, n.machineId, n.incarnation, s.providerMachineId);
      before = (await attemptsSoFar()).get(s.providerMachineId);
    } catch {
      st.problems.push(`${s.providerMachineId}: its launch couldn't be read`);
      continue;
    }
    if (why === null) {
      st.kept.add(s.providerMachineId);
      continue;
    }
    if (typeof why === "object") {
      if (st.elsewhere.has(s.providerMachineId)) continue;
      st.elsewhere.add(s.providerMachineId);
      env.alert(`pod ${s.providerMachineId} of a live launch on ${why.elsewhere} also appears on ${account.kind === "org" ? `organization ${account.orgId}'s` : "our"} list: the two keys may share one RunPod account; left running`);
      continue;
    }
    // (the time is read here, and again at the claim: a run's earlier provider calls take time, and an
    // orphan's back-off runs from when it was actually tried)
    if (before !== undefined && env.clock() < before.last_ms + backoffMs(before.attempts)) {
      st.waiting++;
      st.mostAttempts = Math.max(st.mostAttempts, before.attempts);
      continue;
    }
    if (st.attempted >= SWEEP_END_BATCH) {
      st.problems.push("more orphans than one run ends");
      st.stop = true;
      return;
    }
    if (spent()) {
      st.problems.push("the run's time was spent with orphans left");
      st.stop = true;
      return;
    }
    // The attempt is claimed before the call, whatever its outcome (it may have ended the pod), and the
    // claim itself re-checks the back-off in the database (Codex audit Y05 F1): of two runs at once,
    // only the one whose claim changed the row calls the provider; the other sees it waiting.
    const claimedAt = env.clock();
    const claim = await env.db.run(
      SWEEP_CLAIM,
      [SWEEP_PROVIDER, s.providerMachineId, claimedAt, SWEEP_BACKOFF_CAP_MS, SWEEP_BACKOFF_BASE_MS, n.machineId],
    );
    if (claim.changes !== 1) {
      // (another run claimed it meanwhile: at least one attempt more than we read)
      st.waiting++;
      st.mostAttempts = Math.max(st.mostAttempts, (before?.attempts ?? 0) + 1);
      continue;
    }
    st.attempted++;
    // This run's claim, as written: its attempt count, read back by its own stamp. From here on every write and the
    // request itself go ahead only while the row is still exactly that claim: a row another run has written since
    // (cleared it as gone, or claimed it again after it reappeared) is theirs, and this run sends nothing and gives
    // nothing back, so no request goes out before the back-off of the newest attempt (Codex at f4e9f08).
    const mine = await claimOf(env, s.providerMachineId, claimedAt);
    // (the back-off runs from the request itself: the claim's write may have taken time; Codex Y05 r3 F2)
    const restampedAt = env.clock();
    const stamp = Math.max(claimedAt, restampedAt);
    const restamp =
      mine === null
        ? { changes: 0 }
        : await env.db.run(`UPDATE sweep_attempts SET last_ms = max(last_ms, ?) WHERE provider = ? AND provider_machine_id = ? AND attempts = ? AND last_ms = ?`, [
            restampedAt,
            SWEEP_PROVIDER,
            s.providerMachineId,
            mine,
            claimedAt,
          ]);
    if (restamp.changes !== 1) {
      st.waiting++;
      st.mostAttempts = Math.max(st.mostAttempts, mine ?? (before?.attempts ?? 0) + 1);
      continue;
    }
    // The run's time is checked as the request is made (the claim's writes take time too). The conditional restamp
    // just before is the claim's last proof of ownership: nothing is awaited between it and the request, so no read
    // can go stale in between, none can straddle the deadline, and the back-off starts as the request goes out
    // (Codex at 5731282). Past the time, nothing is sent: the pod is left for the next run, and the attempt this run
    // claimed is given back, only while the row is still exactly its claim.
    let late = false;
    const took = await withDeadline(() => {
      if (spent()) {
        late = true;
        return Promise.resolve(false);
      }
      return p.terminate(s.providerMachineId).then(() => true);
    }, false);
    if (late) {
      await unclaim(env, s.providerMachineId, before, mine!, stamp).catch(() => {});
      st.problems.push("the run's time was spent with orphans left");
      st.stop = true;
      return;
    }
    if (took) {
      st.ended++;
      env.alert(`orphan pod ${s.providerMachineId}${where} (${n.machineId} incarnation ${n.incarnation}): ${why}; ended`);
    } else {
      st.problems.push(`${s.providerMachineId}${where}: its termination wasn't taken`);
    }
  }
}

/** The attempt count of the row if its time is exactly `stamp` (this run's claim, as last written by it), else null. */
async function claimOf(env: ContainerEnv, id: string, stamp: number): Promise<number | null> {
  const r = await env.db.all<{ attempts: number }>(`SELECT attempts FROM sweep_attempts WHERE provider = ? AND provider_machine_id = ? AND last_ms = ?`, [SWEEP_PROVIDER, id, stamp]);
  return r[0]?.attempts ?? null;
}

/**
 * Gives back an attempt claimed but never sent, only while the row is still exactly this run's claim (`attempts`, at
 * `stamp`): a first attempt's row is removed; a later one goes back to the attempt this run read before it, if that
 * read is the one the claim counted from. Otherwise the row stays (an attempt counted, never a request early).
 */
async function unclaim(env: ContainerEnv, id: string, before: { attempts: number; last_ms: number } | undefined, attempts: number, stamp: number): Promise<void> {
  if (attempts === 1) {
    await env.db.run(`DELETE FROM sweep_attempts WHERE provider = ? AND provider_machine_id = ? AND attempts = 1 AND last_ms = ?`, [SWEEP_PROVIDER, id, stamp]);
  } else if (before !== undefined && Math.min(before.attempts + 1, 1_000_000) === attempts) {
    await env.db.run(
      `UPDATE sweep_attempts SET attempts = ?, last_ms = ? WHERE provider = ? AND provider_machine_id = ? AND attempts = ? AND last_ms = ?`,
      [before.attempts, before.last_ms, SWEEP_PROVIDER, id, attempts, stamp],
    );
  }
}

/**
 * Why the pod is an orphan, or null when its launch keeps it, decided by the pod's own launch (a provider pod id is
 * global): no launch, a terminated one, or a live one holding another pod's id is an orphan wherever it's listed. A
 * live launch's own pod (or a launch with no id yet, its create in flight) is kept; listed through another account's
 * key it is left alone too, as SeenElsewhere (two keys may name one RunPod account). Throws when the row can't be read.
 */
async function orphanReason(env: ContainerEnv, account: Account, machineId: string, incarnation: number, podId: string): Promise<OrphanReason | SeenElsewhere | null> {
  const rows = await env.db.all<{ outcome: string; provider_machine_id: string | null; account_kind: string; account_org_id: string | null }>(
    `SELECT outcome, provider_machine_id, account_kind, account_org_id FROM launches WHERE machine_id = ? AND incarnation = ? AND mode = 'container'`,
    [machineId, incarnation],
  );
  const r = rows[0];
  if (!r) return "no-launch";
  if (r.outcome === "terminated") return "launch-terminated";
  if (r.outcome !== "terminate" && r.provider_machine_id !== null && r.provider_machine_id !== podId) return "not-the-launch-pod";
  const same = account.kind === "platform" ? r.account_kind === "platform" : r.account_kind === "org" && r.account_org_id === account.orgId;
  if (same) return null;
  return { elsewhere: r.account_kind === "org" ? `organization ${r.account_org_id}'s account` : "our account" };
}
