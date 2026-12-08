// Container mode's launch (RunPod; the container-launch design r2.1, SEC clear, steps 2-4 and
// 6): the intent, the create, the provider id with the accrual, first running, and the connect
// watchdog. Launch is off in production: nothing in the app calls launchContainer yet (container
// enroll comes next), and it runs only against an adapter the caller gives.
//
// - The intent is one batch before any provider call: the launch row (creating), its pinned rate
//   and the boot token's hash (pending: no provider id, no window). The token itself lives only
//   in memory, for the create.
// - The provider id is one guarded batch: the id on the launch and on its token, and the accrual
//   opened from the pinned rate, starting at the intent (RunPod bills from creation). Each guarded
//   write is followed by a guard that fails the whole batch unless it changed exactly one row.
// - A lost create reply, or a crash after the create, is recovered by the pod's name when the
//   launch's create deadline passes, with the same batch and the same rate.
// - First running is a verified observation (the expected pod, image, entrypoint, env names and
//   settings), timed by control's clock after the read. It only moves earlier, and it opens the
//   token's 120 s window together with the launch's connect deadline.
// - Every termination revokes in the batch that claims the launch, before any provider call:
//   the boot token is used, and a running or saving machine moves to stopping (so its workspace
//   and page tokens die with the state). A starting machine is left for the terminated batch. A pod found with no id recorded is ended only once its accrual is open (or
//   past ACCRUAL_WAIT_MS). The ids a caller holds are written (launch_cleanup) in the claim
//   batch and retried by id until each reads terminated. Only the provider confirming the pods
//   gone marks the launch terminated and closes the accrual.

import { releaseTeamLeaseStmts } from "./team-save.ts";
import type { LaunchSpec, ProviderErrorKind, ProviderMachineStatus, SshEndpoint } from "@sbgpu/providers";
import { ProviderError, machineName, sameMachineName } from "@sbgpu/providers";
import type { Db, Stmt } from "./db.ts";
import { base64url, sha256Hex } from "./http.ts";
import { openCredential, type CredentialSecrets } from "./credentials.ts";
import { closeAccrual } from "./ledger.ts";
import { failStartStmts } from "./start.ts";
import { BOOT_TOKEN_TTL_MS, CREATE_DEADLINE_MS, PROVIDER_CALL_DEADLINE_MS, WATCHDOG_BATCH, WATCHDOG_BUDGET_MS, withDeadline, type JobEnv } from "./vm.ts";

/** The calls container mode needs from a provider adapter (the RunPod adapter has them). */
export interface ContainerProvider {
  /** Creates one pod, or finds the one a lost reply created; throws ProviderError otherwise. */
  launch(spec: LaunchSpec): Promise<{ providerMachineId: string }>;
  /** A pod the provider no longer knows reports state "terminated". */
  status(providerMachineId: string): Promise<ProviderMachineStatus>;
  /** Idempotent; throws when the provider can't confirm the request was taken. */
  terminate(providerMachineId: string): Promise<void>;
  /** Every pod of ours (by name), in any state; throws rather than return part of the list (and, once `shouldStop` says so, before its next page). */
  listMachines(opts?: { shouldStop?: () => boolean }): Promise<ProviderMachineStatus[]>;
}

/** What a container must show to be first seen running: the release's image and launcher, and only the token's variable. */
export interface ContainerExpect {
  image: string;
  launcher: readonly string[];
  /** The boot token's variable, the only env name the pod may have. */
  bootEnv: string;
  /** The ports the pod exposes, exactly, in any order (none when absent). */
  ports?: readonly string[];
}

/** What the app holds for container mode: the adapter, and what its pods must show. */
export interface ContainerDeps {
  provider: ContainerProvider;
  expect: ContainerExpect;
  /** The provider over an organization's own key (BYO); absent, such launches have none. */
  orgProvider?: ((key: string) => ContainerProvider) | undefined;
}

/** The credential store's secrets, as the app's config carries them (the seal's environment is the app's origin). */
export function credentialSecretsOf(config: { appOrigin: string; credentialKeks?: string | undefined; credentialFingerprintKey?: string | undefined }): CredentialSecrets {
  return { env: config.appOrigin, CREDENTIAL_KEKS: config.credentialKeks, CREDENTIAL_FINGERPRINT_KEY: config.credentialFingerprintKey };
}

export interface ContainerEnv {
  /** This deployment's installation slug, in every pod's name; null when unset (no launch, no name search). */
  installation: string | null;
  db: Db;
  /** Control's time, read when it's needed (first running is timed after its provider read). */
  clock(): number;
  provider: ContainerProvider | null;
  expect: ContainerExpect;
  randomBytes(n: number): Uint8Array;
  /** Milliseconds since the run began (the watchdog's budget). */
  elapsedMs(): number;
  /**
   * An organization's own key (BYO): the provider over that key, and the store it's opened from. Absent,
   * a launch on an organization's account has no provider (it stays due; never ours instead).
   */
  orgProvider?: ((key: string) => ContainerProvider) | undefined;
  credentialSecrets?: CredentialSecrets | undefined;
  /** An operator alert line (the Worker's log); absent, none. */
  alert?: ((line: string) => void) | undefined;
}

/**
 * The provider for a call about this launch: the account it pinned at its intent (launches.account_kind,
 * account_org_id), never the organization's current mode. Ours is `env.provider`. An organization's is
 * its own RunPod key, opened for this call only (credentials.ts) whatever the key's status now: a key
 * that turned rejected stops new launches (admission) but never cuts off the pods it already made. No
 * key on file, or no org adapter here: null, which the caller treats as unavailable. Never ours instead.
 * The key opened is exactly the one the launch pinned (0042: credential_id, at credential_version).
 */
export async function providerFor(env: ContainerEnv, machineId: string, incarnation: number, o: { forCreate?: boolean } = {}): Promise<ContainerProvider | null> {
  const r = await resolveProvider(env, machineId, incarnation, o);
  return "provider" in r ? r.provider : null;
}

/**
 * providerFor, with why there is none: "gone" when the launch's account has no key on file (the organization
 * removed it) or the launch is unknown; "unavailable" when this deployment can't open the key right now (no
 * credential store, no org adapter, or a key that doesn't open), which a caller retries rather than refuses. A launch's
 * pinned key at another version (a fault: a replacement is refused while it lives), or an organization's launch with
 * no pin, is unavailable with an alert: never another key, never ours, and never read as ended (sec2 on #207).
 */
export async function resolveProvider(env: ContainerEnv, machineId: string, incarnation: number, o: { forCreate?: boolean } = {}): Promise<{ provider: ContainerProvider } | { missing: "gone" | "unavailable" }> {
  const l = (await env.db.all<{ provider: unknown; account_kind: unknown; account_org_id: string | null; credential_id: string | null; credential_version: number | null }>(
    `SELECT provider, account_kind, account_org_id, credential_id, credential_version FROM launches WHERE machine_id = ? AND incarnation = ?`,
    [machineId, incarnation],
  ))[0];
  if (!l || l.provider !== "runpod") return { missing: "gone" };
  if (l.account_kind === "platform") return env.provider ? { provider: env.provider } : { missing: "gone" };
  if (l.account_kind !== "org" || l.account_org_id === null) return { missing: "gone" };
  if (!env.orgProvider || !env.credentialSecrets) return { missing: "unavailable" };
  if (l.credential_id === null || l.credential_version === null) {
    env.alert?.(`control: alert: launch ${machineId}/${incarnation} is on an organization's account with no pinned key; it stays unavailable`);
    return { missing: "unavailable" };
  }
  // (a new pod only on a usable key: one paused since admission creates nothing; calls about pods it already
  // made open it whatever its status, so those are never cut off; sec2 B1)
  const opened = await openCredential(env.db, env.credentialSecrets, l.account_org_id, "runpod", env.clock(), {
    anyStatus: !o.forCreate,
    pinned: { id: l.credential_id, version: l.credential_version },
  });
  if (opened.ok) return { provider: env.orgProvider(opened.key) };
  if (opened.reason === "mismatch") {
    env.alert?.(`control: alert: launch ${machineId}/${incarnation}'s pinned key ${l.credential_id} v${l.credential_version} is at another version on file; it stays unavailable`);
  }
  return { missing: opened.reason === "no-credential" ? "gone" : "unavailable" };
}

/** The connect window: enroll within this of first running, or the pod is ended. */
export const CONNECT_WINDOW_MS = BOOT_TOKEN_TTL_MS;
/** How long the create (with the adapter's own recovery by name) may take. */
export const LAUNCH_CALL_DEADLINE_MS = 60_000;
/**
 * How long after the intent a pod with no id recorded waits for its accrual before it is ended
 * without one (a ledger that refuses it for good): 20 minutes of watchdog retries past the
 * create deadline.
 */
export const ACCRUAL_WAIT_MS = CREATE_DEADLINE_MS + 20 * 60_000;

export type ContainerReason = "create-failed" | "create-deadline" | "connect-deadline" | "provider-facts" | "pod-exited" | "duplicate-name";

/** Fails its batch unless the statement just before it changed exactly one row (D1 runs a batch in order, on one connection, as one transaction). */
const TOOK: Stmt = { sql: `INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`, params: [] };

/** A provider's pod id: 1 to 64 printable ASCII characters (the schema bounds the same bytes). */
const PROVIDER_ID = /^[\x21-\x7e]{1,64}$/;

export interface ContainerIntent {
  machineId: string;
  incarnation: number;
  agentSha256: string;
  credentialKind: "ours" | "org";
  /** With credentialKind "org": the organization's key the launch is made with, as admitted (0042 checks it at the intent). */
  credential?: { id: string; version: number };
  /** The offer's pinned rate: what the launch bills at, whenever its accrual opens. */
  rate: { providerCostPerHour: number; marginBps: number };
  createdMs: number;
  tokenSha256: string;
  /** The release's agent reports its host install (0049): fixed on the launch here. */
  setupRequired?: boolean;
  /** The release saves the team folder (0050): fixed on the launch here. */
  teamSave?: boolean;
}

/** The intent: the launch (creating, due at its create deadline), its rate and its pending token, all or nothing. */
export async function recordContainerIntent(db: Db, i: ContainerIntent): Promise<void> {
  await db.batch([
    {
      // (the account: ours is the platform's; an organization's key is that organization's, the
      // machine's at the intent, read in this same statement)
      // (an organization's key, as admitted, only when there is one: 0042 refuses an organization's launch without it)
      // (setup_required only when the release requires it: 0049's column, default 0)
      sql: `INSERT INTO launches (machine_id, incarnation, mode, provider, agent_sha256, credential_kind, account_kind, account_org_id${i.credential ? ", credential_id, credential_version" : ""}, outcome, next_ms, created_ms${i.setupRequired ? ", setup_required" : ""}${i.teamSave ? ", team_save" : ""})
            VALUES (?, ?, 'container', 'runpod', ?, ?, ?,
              CASE WHEN ? = 'org' THEN (SELECT p.org_id FROM machines m JOIN projects p ON p.id = m.project_id WHERE m.id = ?) END,
              ${i.credential ? "?, ?, " : ""}'creating', ?, ?${i.setupRequired ? ", 1" : ""}${i.teamSave ? ", 1" : ""})`,
      params: [
        i.machineId, i.incarnation, i.agentSha256, i.credentialKind, i.credentialKind === "org" ? "org" : "platform",
        i.credentialKind, i.machineId, ...(i.credential ? [i.credential.id, i.credential.version] : []), i.createdMs + CREATE_DEADLINE_MS, i.createdMs,
      ],
    },
    {
      sql: `INSERT INTO launch_rates (machine_id, incarnation, provider_cost_per_hour, margin_bps) VALUES (?, ?, ?, ?)`,
      params: [i.machineId, i.incarnation, i.rate.providerCostPerHour, i.rate.marginBps],
    },
    {
      sql: `INSERT INTO boot_tokens (token_sha256, machine_id, incarnation, mode) VALUES (?, ?, ?, 'container')`,
      params: [i.tokenSha256, i.machineId, i.incarnation],
    },
  ]);
}

/** The accrual of a container launch, from its pinned rate and its intent time; nothing if it has one. */
function openFromRate(machineId: string, incarnation: number, boundId: string | null): Stmt[] {
  return [
    {
      sql: `INSERT INTO machine_accruals (machine_id, incarnation, provider, provider_cost_per_hour, margin_bps, start_ms)
            SELECT l.machine_id, l.incarnation, l.provider, r.provider_cost_per_hour, r.margin_bps, l.created_ms
            FROM launches l JOIN launch_rates r ON r.machine_id = l.machine_id AND r.incarnation = l.incarnation
            WHERE l.machine_id = ? AND l.incarnation = ? AND l.mode = 'container' AND ${boundId === null ? "l.provider_machine_id IS NULL" : "l.provider_machine_id = ?"}
              AND NOT EXISTS (SELECT 1 FROM machine_accruals a WHERE a.machine_id = l.machine_id AND a.incarnation = l.incarnation)`,
      params: boundId === null ? [machineId, incarnation] : [machineId, incarnation, boundId],
    },
    TOOK,
    {
      sql: `UPDATE machines SET billed_through_ms = COALESCE(billed_through_ms, (SELECT (l.created_ms / 60000) * 60000 FROM launches l WHERE l.machine_id = ? AND l.incarnation = ?))
            WHERE id = ?`,
      params: [machineId, incarnation, machineId],
    },
    TOOK,
  ];
}

/**
 * The provider id of a creating container launch, with its accrual, in one guarded batch: the id
 * on the launch (none recorded yet), the same id on its token, and the accrual from the pinned
 * rate. "recorded" for this id, now or already (a replay opens nothing more); "refused" for
 * another id, a launch past creating, or a failed write (the caller abandons the launch with the
 * id it holds).
 */
export async function recordContainerId(db: Db, machineId: string, incarnation: number, providerMachineId: string): Promise<"recorded" | "refused"> {
  if (!PROVIDER_ID.test(providerMachineId)) return "refused";
  try {
    await db.batch([
      {
        sql: `UPDATE launches SET provider_machine_id = ?, watchdog_version = watchdog_version + 1
              WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'creating' AND provider_machine_id IS NULL`,
        params: [providerMachineId, machineId, incarnation],
      },
      TOOK,
      {
        sql: `UPDATE boot_tokens SET provider_machine_id = ? WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND provider_machine_id IS NULL AND used_ms IS NULL`,
        params: [providerMachineId, machineId, incarnation],
      },
      TOOK,
      ...openFromRate(machineId, incarnation, providerMachineId),
    ]);
    return "recorded";
  } catch {
    // (nothing of the batch applied: already recorded with this id is a replay, anything else is refused)
    const r = await db.all<{ ok: number }>(
      `SELECT 1 AS ok FROM launches l WHERE l.machine_id = ? AND l.incarnation = ? AND l.mode = 'container' AND l.outcome = 'creating' AND l.provider_machine_id = ?
         AND EXISTS (SELECT 1 FROM machine_accruals a WHERE a.machine_id = l.machine_id AND a.incarnation = l.incarnation)`,
      [machineId, incarnation, providerMachineId],
    );
    return r.length === 1 ? "recorded" : "refused";
  }
}

/**
 * First running: a verified observation at control time `atMs` (taken after the provider read),
 * in one guarded batch. The launch moves to issued (or stays issued) with first running and its
 * connect deadline, and the token gets its 120 s window. It only moves earlier: a sample no
 * earlier than the recorded one changes nothing ("kept"), and so does a launch that isn't
 * creating or issued with this id, or a revoked token. "first" when none was recorded before (of
 * two overlapping reads, only the one committed first), "earlier" when it moved an earlier one back.
 */
export async function recordFirstRunning(db: Db, machineId: string, incarnation: number, providerMachineId: string, atMs: number, ssh: SshEndpoint | null = null): Promise<"first" | "earlier" | "kept"> {
  if (!Number.isSafeInteger(atMs) || atMs < 0) return "kept";
  // where the pod's sshd is published, when the provider reports it: both parts in one statement, the latest
  // reading kept (by its own control time: an older one committing later changes nothing; of two in one
  // millisecond, the later commit) (a mapping can be assigned after the first running read, when the window below is already
  // open and its batch changes nothing), never cleared by a read without one; a failed write only loses the line
  if (ssh !== null) {
    await db
      .run(
        `UPDATE launches SET ssh_host = ?, ssh_port = ?, ssh_at_ms = ?
         WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND provider_machine_id = ? AND outcome IN ('creating', 'issued')
           AND (ssh_at_ms IS NULL OR ssh_at_ms <= ?)`,
        [ssh.host, ssh.port, atMs, machineId, incarnation, providerMachineId, atMs],
      )
      .catch(() => undefined);
  }
  try {
    const r = await db.batch([
      // (changes nothing: counts 1 only when no first running was recorded yet, read in the same batch)
      {
        sql: `UPDATE launches SET first_running_ms = first_running_ms
              WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND provider_machine_id = ? AND outcome IN ('creating', 'issued')
                AND first_running_ms IS NULL`,
        params: [machineId, incarnation, providerMachineId],
      },
      {
        sql: `UPDATE launches SET first_running_ms = ?, outcome = 'issued', next_ms = ?, watchdog_version = watchdog_version + 1
              WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND provider_machine_id = ? AND outcome IN ('creating', 'issued')
                AND (first_running_ms IS NULL OR first_running_ms > ?)`,
        params: [atMs, atMs + CONNECT_WINDOW_MS, machineId, incarnation, providerMachineId, atMs],
      },
      TOOK,
      {
        sql: `UPDATE boot_tokens SET issued_ms = ?, expires_ms = ?
              WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND provider_machine_id = ? AND used_ms IS NULL`,
        params: [atMs, atMs + BOOT_TOKEN_TTL_MS, machineId, incarnation, providerMachineId],
      },
      TOOK,
    ]);
    return r[0]!.changes === 1 ? "first" : "earlier";
  } catch {
    return "kept";
  }
}

export interface ContainerRow {
  machine_id: string;
  incarnation: number;
  provider_machine_id: string | null;
  watchdog_version: number;
  outcome: string;
  created_ms: number;
}

export async function containerRow(db: Db, machineId: string, incarnation: number): Promise<ContainerRow | null> {
  const r = await db.all<ContainerRow>(
    `SELECT machine_id, incarnation, provider_machine_id, watchdog_version, outcome, created_ms FROM launches WHERE machine_id = ? AND incarnation = ? AND mode = 'container'`,
    [machineId, incarnation],
  );
  return r[0] ?? null;
}

/**
 * The provider's live pods carrying exactly this launch's name (this installation, this machine,
 * this incarnation). "unavailable" if the whole list can't be read, or the name can't be built.
 */
async function podsNamed(env: ContainerEnv, machineId: string, incarnation: number): Promise<string[] | "unavailable"> {
  const p = await providerFor(env, machineId, incarnation);
  if (!p || env.installation === null) return "unavailable";
  let name: string;
  try {
    name = machineName(env.installation, machineId, incarnation);
  } catch {
    return "unavailable";
  }
  const list = await withDeadline<ProviderMachineStatus[] | "unavailable">(() => p.listMachines(), "unavailable");
  if (list === "unavailable") return "unavailable";
  return list.filter((s) => sameMachineName(s.parsedName, name) && s.state !== "terminated").map((s) => s.providerMachineId);
}

/**
 * Whether a launch with no id recorded has its accrual open, opening it from the pinned rate if
 * not. A write or read that fails is "not open".
 */
async function accrualOpen(db: Db, r: ContainerRow): Promise<boolean> {
  try {
    await db.batch(openFromRate(r.machine_id, r.incarnation, null));
    return true;
  } catch {
    // (refused when it is open already; otherwise the write failed)
    try {
      const a = await db.all<{ ok: number }>(`SELECT 1 AS ok FROM machine_accruals WHERE machine_id = ? AND incarnation = ?`, [r.machine_id, r.incarnation]);
      return a.length > 0;
    } catch {
      return false;
    }
  }
}

/**
 * Ends the launch's cleanup ids and confirms each by its own status: an id read terminated (that
 * exact id) is forgotten. A terminate that throws, times out or returns early proves nothing;
 * its row stays for the next attempt. Whether every one was confirmed and forgotten.
 */
async function endCleanup(env: ContainerEnv, p: ContainerProvider, r: ContainerRow, ids: readonly string[]): Promise<boolean> {
  for (const id of ids) await withDeadline(() => p.terminate(id), undefined);
  let all = true;
  for (const id of ids) {
    const s = await withDeadline<ProviderMachineStatus | "unavailable">(() => p.status(id), "unavailable");
    if (s === "unavailable" || s.providerMachineId !== id || s.state !== "terminated") {
      all = false;
      continue;
    }
    try {
      await env.db.run(`DELETE FROM launch_cleanup WHERE machine_id = ? AND incarnation = ? AND provider_machine_id = ?`, [r.machine_id, r.incarnation, id]);
    } catch {
      all = false;
    }
  }
  return all;
}

/**
 * The machine's half of the revocation, for every batch that marks a container launch to
 * terminate: a running or saving machine moves to stopping at that incarnation, only while its
 * container launch there is ending (after the mark, in the same batch). A starting machine is
 * left as it is (the start path's helper fails it when the launch is terminated), and so is a
 * VM's, or a machine that moved on.
 */
export function stopMachineStmt(machineId: string, incarnation: number): Stmt {
  return {
    sql: `UPDATE machines SET state = 'stopping' WHERE id = ? AND incarnation = ? AND state IN ('running', 'saving')
            AND EXISTS (SELECT 1 FROM launches WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'terminate')`,
    params: [machineId, incarnation, machineId, incarnation],
  };
}

/**
 * One termination attempt, if this caller wins the row's claim: in one batch, the claim (a
 * conditional update from the version it read; the launch moves to terminate), the boot token's
 * revocation, and the ids the caller holds (other than the recorded one) as cleanup ids. Only
 * after that commits does it call the provider: terminate every pod of the launch (its id, its
 * cleanup ids from this and earlier attempts, or every pod with its name when it has none), then
 * confirm. With no id recorded, pods are ended only once the accrual is open (or past
 * ACCRUAL_WAIT_MS), except cleanup ids a list read without them. Confirmed gone (each cleanup id
 * by its own status) marks it terminated and closes the accrual. Returns whether the claim was won.
 */
/** What a claim did, for a caller that must know (the agent's abort): its time (written as the token's use), and whether its batch committed, was refused, or is unknown (its answer lost). */
export interface ClaimInfo {
  now?: number;
  outcome?: "committed" | "refused" | "unknown";
}

export async function terminateContainerAttempt(
  env: ContainerEnv, r: ContainerRow, reason: ContainerReason | string, heldIds: readonly string[] = [], later?: Promise<void>[], guards: readonly Stmt[] | ((now: number) => readonly Stmt[]) = [],
  claim?: ClaimInfo,
): Promise<boolean> {
  const now = env.clock();
  if (claim) claim.now = now;
  const held = [...new Set(heldIds.filter((x) => PROVIDER_ID.test(x) && x !== r.provider_machine_id))];
  try {
    await env.db.batch([
      // (a caller's own conditions, checked in the claim's transaction first, at the claim's own time: any that fails
      // loses the claim)
      ...(typeof guards === "function" ? guards(now) : guards),
      {
        sql: `UPDATE launches SET watchdog_version = watchdog_version + 1, next_ms = ?,
                outcome = CASE WHEN outcome IN ('creating', 'issued') THEN 'terminate' ELSE outcome END,
                terminate_reason = COALESCE(terminate_reason, ?)
              WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND watchdog_version = ? AND outcome IN ('creating', 'issued', 'terminate')`,
        params: [now, reason, r.machine_id, r.incarnation, r.watchdog_version],
      },
      TOOK,
      {
        sql: `UPDATE boot_tokens SET used_ms = COALESCE(used_ms, ?) WHERE machine_id = ? AND incarnation = ? AND mode = 'container'`,
        params: [now, r.machine_id, r.incarnation],
      },
      stopMachineStmt(r.machine_id, r.incarnation),
      ...held.map((id) => ({
        sql: `INSERT INTO launch_cleanup (machine_id, incarnation, provider_machine_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
        params: [r.machine_id, r.incarnation, id],
      })),
    ]);
  } catch (e) {
    // (a constraint the batch failed (a guard, or the version moved) rolled it back: refused. Anything else (a lost
    // answer) leaves it unknown whether the batch committed)
    if (claim) claim.outcome = /constraint failed/i.test(String((e as Error)?.message ?? e)) ? "refused" : "unknown";
    return false;
  }
  if (claim) claim.outcome = "committed";
  const p = await providerFor(env, r.machine_id, r.incarnation);
  if (!p) return true; // (no adapter: the row stays due)
  // (a create-deadline claim just won by this run, its pod not yet ended: the provider's last word on that pod, for the
  // alert. After the claim, so no enroll can overtake it (the token is revoked); once, by the run that won it; and
  // only when the tick can spare one bounded provider call, else "unavailable" (Codex final round on #726, 1 and 2).
  // The watchdog doesn't wait for it here: it runs alongside this and the next launches' ends and is awaited once at the
  // end of the run, so it never delays a termination into the next tick (Codex at f9732d1). Its word may then already
  // show the end begun.)
  if (reason === "create-deadline" && r.outcome === "creating" && r.provider_machine_id !== null && env.alert) {
    const said = deadlineAlert(env, p, r, r.provider_machine_id);
    if (later) later.push(said);
    else await said;
  }
  // the cleanup ids: those held now and any an earlier attempt kept (unread: the row stays due)
  let cleanup: string[];
  try {
    cleanup = (await env.db.all<{ provider_machine_id: string }>(
      `SELECT provider_machine_id FROM launch_cleanup WHERE machine_id = ? AND incarnation = ? ORDER BY provider_machine_id`,
      [r.machine_id, r.incarnation],
    )).map((c) => c.provider_machine_id);
  } catch {
    return true;
  }
  // which pods: the recorded id and the cleanup ids; with none recorded, every pod with the name
  let ids = [...new Set([...(r.provider_machine_id !== null ? [r.provider_machine_id] : []), ...cleanup])];
  const byName = r.provider_machine_id === null;
  // (with no id recorded, every pod with the name; a list that wasn't read proves nothing, but the
  // cleanup ids are still ended, once the accrual is open)
  const named = byName ? await podsNamed(env, r.machine_id, r.incarnation) : [];
  if (named !== "unavailable") ids = [...new Set([...ids, ...named])];
  if (byName && ids.length > 0 && !(await accrualOpen(env.db, r)) && now < r.created_ms + ACCRUAL_WAIT_MS) {
    // pods exist that no id batch recorded: they bill, and none is ended before its accrual is
    // durably open (until ACCRUAL_WAIT_MS). The row stays due (next_ms is the claim's now) and
    // the pods stay up, so the next attempt finds them by name and opens it then. Only a cleanup
    // id that a list read without it is ended now (and confirmed by its id): no list could find
    // it (the provider renamed it), and its row keeps it for the next attempt until it reads
    // terminated.
    if (named !== "unavailable") await endCleanup(env, p, r, cleanup.filter((x) => !named.includes(x)));
    return true;
  }
  for (const id of ids) if (!cleanup.includes(id)) await withDeadline(() => p.terminate(id), undefined);
  const cleaned = await endCleanup(env, p, r, cleanup);
  if (named === "unavailable") return true; // (the row stays due: absence can't be confirmed)
  // confirmed gone: every cleanup id by its own status, and the recorded id by its own status,
  // or, with none recorded, a fresh list showing no pod with the name
  let gone: boolean;
  if (!byName) {
    const s = await withDeadline<ProviderMachineStatus | "unavailable">(() => p.status(r.provider_machine_id!), "unavailable");
    gone = s !== "unavailable" && s.providerMachineId === r.provider_machine_id && s.state === "terminated";
  } else {
    const left = await podsNamed(env, r.machine_id, r.incarnation);
    gone = left !== "unavailable" && left.length === 0;
  }
  if (gone && cleaned) {
    const at = env.clock();
    // (a write that fails leaves the launch terminate and due at the claim's now: the next attempt
    // confirms again and marks it; the claim, and the token's revocation, are already durable)
    await env.db.batch([
      {
        sql: `UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'terminate'`,
        params: [at, r.machine_id, r.incarnation],
      },
      // (a host install that failed ended it (0049): its start failed, as one that never enrolled; heartbeat.ts setupStmts)
      {
        sql: `UPDATE machines SET state = 'failed' WHERE id = ? AND incarnation = ? AND state = 'stopping'
                AND EXISTS (SELECT 1 FROM launches WHERE machine_id = ? AND incarnation = ? AND terminate_reason = 'gate-failed')
                AND EXISTS (SELECT 1 FROM machine_setup WHERE machine_id = ? AND incarnation = ? AND state = 'failed')`,
        params: [r.machine_id, r.incarnation, r.machine_id, r.incarnation, r.machine_id, r.incarnation],
      },
      { sql: `UPDATE machines SET state = 'stopped' WHERE id = ? AND incarnation = ? AND state = 'stopping'`, params: [r.machine_id, r.incarnation] },
      // (a launch that ended before it enrolled: its machine, still starting, fails, releasing its liability)
      ...failStartStmts(r.machine_id, r.incarnation),
      ...closeAccrual(r.machine_id, r.incarnation, at),
      // (its team lease, if it held one, only now that its launch has ended: team-save.ts)
      ...releaseTeamLeaseStmts(r.machine_id, r.incarnation, at),
    ]).catch(() => undefined);
  }
  return true;
}

/**
 * A launch marked to end before any create was sent (no provider at the create): terminated at once, its start
 * failed and its liability released, only while it still has no pod id and no cleanup ids. Best effort: a launch
 * this doesn't end stays due for the watchdog. Only safe where no create was sent: it closes the accrual without
 * asking any provider, so keep launchContainer's no-provider path its one caller (SEC's N1 on #207).
 */
async function endUncreated(env: ContainerEnv, machineId: string, incarnation: number): Promise<void> {
  const at = env.clock();
  try {
    await env.db.batch([
      {
        sql: `UPDATE launches SET outcome = 'terminated', terminated_ms = ?, next_ms = NULL
              WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome = 'terminate' AND provider_machine_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM launch_cleanup WHERE machine_id = ? AND incarnation = ?)`,
        params: [at, machineId, incarnation, machineId, incarnation],
      },
      TOOK,
      { sql: `UPDATE machines SET state = 'stopped' WHERE id = ? AND incarnation = ? AND state = 'stopping'`, params: [machineId, incarnation] },
      ...failStartStmts(machineId, incarnation),
      ...closeAccrual(machineId, incarnation, at),
    ]);
  } catch {
    // (left due: the watchdog ends it, or alerts)
  }
}

/**
 * Held pods that could be neither recorded nor confirmed gone (every write failed, and no exact
 * status read them terminated): the only record of them is this error's ids. The caller must keep
 * them and retry or report them. The launch's boot token may not be revoked either.
 */
export class HeldPodsUnknown extends Error {
  readonly machineId: string;
  readonly incarnation: number;
  readonly providerMachineIds: readonly string[];
  constructor(machineId: string, incarnation: number, providerMachineIds: readonly string[]) {
    super(`container launch ${machineId} (incarnation ${incarnation}): ${providerMachineIds.length} held pod(s) neither recorded nor confirmed gone`);
    this.name = "HeldPodsUnknown";
    this.machineId = machineId;
    this.incarnation = incarnation;
    this.providerMachineIds = providerMachineIds;
  }
}

/** How many times abandonContainer tries to claim the launch before it hands its held ids over alone. */
const ABANDON_CLAIM_TRIES = 2;

/**
 * Ends a container launch now (revoking its token first), with the pod ids the caller holds.
 * The held ids must outlive this call. If the claim isn't won (a failed write, or another
 * caller's claim), they are written to launch_cleanup by themselves, so whoever claims the launch
 * later (the watchdog, at the latest at the create deadline) ends them by id. Only if nothing can
 * be written are they ended here, each dropped only once its exact status reads terminated
 * (nothing else could ever find a pod that no list shows by the name). Throws HeldPodsUnknown
 * with the ids it could neither record nor confirm gone. Returns whether it won the claim, so the
 * launch's termination (and its token's revocation) is durable; false if another caller holds it,
 * every claim failed, or there was no row.
 */
export async function abandonContainer(env: ContainerEnv, machineId: string, incarnation: number, reason: ContainerReason, heldIds: readonly string[] = []): Promise<boolean> {
  for (let i = 0; i < ABANDON_CLAIM_TRIES; i++) {
    let r: ContainerRow | null;
    try {
      r = await containerRow(env.db, machineId, incarnation);
    } catch {
      continue;
    }
    if (!r) return false;
    if (await terminateContainerAttempt(env, r, reason, heldIds)) return true;
  }
  await handOver(env, machineId, incarnation, heldIds);
  return false;
}

/**
 * Hands pod ids the caller holds over to launch_cleanup, so whoever claims the launch later (the
 * watchdog, at the latest at the create deadline) ends them by id. Only if nothing can be written
 * are they ended here, each dropped only once its exact status reads terminated. Throws
 * HeldPodsUnknown with the ids it could neither record nor confirm gone.
 */
async function handOver(env: ContainerEnv, machineId: string, incarnation: number, heldIds: readonly string[]): Promise<void> {
  const held = [...new Set(heldIds.filter((x) => PROVIDER_ID.test(x)))];
  if (held.length === 0) return;
  // (tried as many times as abandonContainer writes held ids in all: once with each claim, then
  // once by themselves, so no path gives up on them sooner)
  for (let i = 0; i < ABANDON_CLAIM_TRIES + 1; i++) {
    try {
      await env.db.batch(
        held.map((id) => ({
          sql: `INSERT INTO launch_cleanup (machine_id, incarnation, provider_machine_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
          params: [machineId, incarnation, id],
        })),
      );
      return;
    } catch {
      // (nothing durable yet: tried again, then the last chance to end them, each kept until its
      // own status proves it gone)
    }
  }
  const p = await providerFor(env, machineId, incarnation);
  const left: string[] = [];
  for (const id of held) {
    if (p) await withDeadline(() => p.terminate(id), undefined);
    const s = p ? await withDeadline<ProviderMachineStatus | "unavailable">(() => p.status(id), "unavailable") : "unavailable";
    if (s === "unavailable" || s.providerMachineId !== id || s.state !== "terminated") left.push(id);
  }
  if (left.length > 0) throw new HeldPodsUnknown(machineId, incarnation, left);
}

export interface ContainerLaunch {
  machineId: string;
  incarnation: number;
  agentSha256: string;
  credentialKind: "ours" | "org";
  /** With credentialKind "org": the organization's key, as admitted. */
  credential?: { id: string; version: number };
  rate: { providerCostPerHour: number; marginBps: number };
  /** The release's agent reports its host install (0049). */
  setupRequired?: boolean;
  /** The release saves the team folder (0050). */
  teamSave?: boolean;
  /** Everything the create needs but the boot token, the name and the incarnation, which are made here. */
  spec: Omit<LaunchSpec, "bootToken" | "name" | "incarnation">;
  /** No create is sent at or after this time (control's clock): the launch is ended uncreated instead ("too-late"). */
  notAfterMs?: number;
  /** Called just before the create is sent to the provider. */
  onCreate?: () => void;
}

/**
 * A create the provider refused for this offer only (it said so, and named no pod): another offer
 * may work. A rate limit isn't one (its Retry-After isn't for another offer to skip), nor is a 5xx.
 */
export const NEXT_OFFER_KINDS: ReadonlySet<ProviderErrorKind> = new Set(["no_capacity", "unplaceable", "forbidden"]);

/**
 * The provider's definitive refusals of a create (an answer it gave, naming no pod): the launch is
 * ended. Every other kind leaves its outcome unknown.
 */
const DEFINITIVE_REFUSALS: ReadonlySet<ProviderErrorKind> = new Set([...NEXT_OFFER_KINDS, "rate_limited", "invalid_request", "auth", "insufficient_funds", "not_found"]);

/**
 * The launch up to the provider id: the intent, then the create with the token in the pod's env,
 * then the id batch. "not-started": the intent wasn't written (nothing was created). "created":
 * the id and the accrual are recorded. "unknown": the create's outcome is unknown (the row stays
 * creating; at its create deadline the watchdog finds any pod by its name). "next-offer": the
 * provider definitively refused this offer (NEXT_OFFER_KINDS) and named no pod; the launch is
 * ended as for "abandoned", and the caller may try another offer as a new admitted machine, but
 * only once the launch reads terminated (its pods confirmed gone, its machine failed, the
 * allocation free); until then it is "unknown". Every "abandoned" means the termination claim
 * (with the token's revocation) is written; when it couldn't be, the result is "unknown".
 * "abandoned": the create failed definitively otherwise, or its pod was refused; the launch is
 * ended (token revoked first), its pod once its accrual is open (the watchdog retries). Anything
 * the provider didn't answer definitively (a timeout, a lost or malformed reply, a 5xx, an error
 * that isn't the adapter's) is "unknown". Throws HeldPodsUnknown (from abandonContainer) when a
 * pod it holds could be neither recorded nor confirmed gone.
 */
export async function launchContainer(env: ContainerEnv, l: ContainerLaunch): Promise<"not-started" | "created" | "unknown" | "next-offer" | "abandoned" | "too-late"> {
  // the pod's name first: one that can't be built (no installation, or an incarnation past the
  // name's bound) is a launch not started, with nothing written
  let name: string;
  try {
    if (env.installation === null) return "not-started";
    name = machineName(env.installation, l.machineId, l.incarnation);
  } catch {
    return "not-started";
  }
  const token = base64url(env.randomBytes(32));
  try {
    await recordContainerIntent(env.db, {
      machineId: l.machineId,
      incarnation: l.incarnation,
      agentSha256: l.agentSha256,
      credentialKind: l.credentialKind,
      ...(l.credential ? { credential: l.credential } : {}),
      rate: l.rate,
      createdMs: env.clock(),
      tokenSha256: await sha256Hex(token),
      ...(l.setupRequired ? { setupRequired: true } : {}),
      ...(l.teamSave ? { teamSave: true } : {}),
    });
  } catch {
    return "not-started";
  }
  const p = await providerFor(env, l.machineId, l.incarnation, { forCreate: true });
  if (!p) {
    await abandonContainer(env, l.machineId, l.incarnation, "create-failed");
    // (no create was ever sent, so no pod can exist under the name: ended here, as the watchdog ends a launch it
    // confirms gone. Else a launch whose account can't be opened (its key removed) would wait for a provider that
    // never comes, its start never failing (Codex on #207))
    await endUncreated(env, l.machineId, l.incarnation);
    return "abandoned";
  }
  type Created = { id: string } | { error: unknown } | "late" | "too-late";
  const created = await withDeadline<Created>(
    () => {
      // (the caller's time for a create, read in the same callback that sends it, so no time passes between the two:
      // past it, none is sent, and the launch is ended as one with no adapter is (a start's fall-through bounds when a
      // further create may begin; Codex on #766). onCreate likewise marks the create's own moment)
      if (l.notAfterMs !== undefined && env.clock() >= l.notAfterMs) return Promise.resolve("too-late" as const);
      l.onCreate?.();
      return p.launch({ ...l.spec, incarnation: l.incarnation, name, bootToken: token }).then((x) => ({ id: x.providerMachineId }), (e: unknown) => ({ error: e }));
    },
    "late",
    LAUNCH_CALL_DEADLINE_MS,
  );
  if (created === "too-late") {
    await abandonContainer(env, l.machineId, l.incarnation, "create-failed");
    await endUncreated(env, l.machineId, l.incarnation);
    return "too-late";
  }
  if (created === "late") return "unknown";
  if ("error" in created) {
    const e = created.error;
    // a pod the adapter refused (it didn't match the spec), or several a lost create's recovery found:
    // ours, and billed, so each is ended by its id (Codex audit G03-1)
    if (e instanceof ProviderError && e.providerMachineId !== null) {
      // (an id that isn't a provider id ends nothing, and may stand for a pod only its name finds: the
      // launch stays creating, its allocation held, and the watchdog ends every pod by its name at the
      // create deadline, with the valid ids kept as cleanup ids so a renamed pod is ended by its id too)
      const valid = e.machinesLeft.filter((id) => PROVIDER_ID.test(id));
      if (valid.length < e.machinesLeft.length) {
        await handOver(env, l.machineId, l.incarnation, valid);
        return "unknown";
      }
      return (await abandonContainer(env, l.machineId, l.incarnation, "create-failed", valid)) || (await goneAfterEnd(env, l)) ? "abandoned" : "unknown";
    }
    // only the provider's own definitive refusal ends the launch; anything else may have made a pod
    if (!(e instanceof ProviderError) || !DEFINITIVE_REFUSALS.has(e.kind)) return "unknown";
    // a definitive failure: no pod; the watchdog confirms that by name before it marks the launch terminated
    const won = await abandonContainer(env, l.machineId, l.incarnation, "create-failed");
    // (with whether a stop was recorded for it: a stop the member asked for while this refusal was ending
    // the launch is written only while its machine is still starting, so it is seen here, after the
    // terminated read that failed the machine, or it came too late to be this start's)
    const r = (
      await env.db
        .all<{ outcome: string; terminate_reason: string | null; stopped: number }>(
          `SELECT outcome, terminate_reason,
             EXISTS (SELECT 1 FROM machine_stops s WHERE s.machine_id = launches.machine_id AND s.incarnation = launches.incarnation) AS stopped
           FROM launches WHERE machine_id = ? AND incarnation = ? AND mode = 'container'`,
          [l.machineId, l.incarnation],
        )
        .catch(() => [])
    )[0];
    // "abandoned" only when the end is recorded: this call's claim won (the token revoked), or the
    // launch already reads terminated (another caller ended it, a stop's cleanup complete); otherwise
    // it is still creating, its token pending until the create deadline: "unknown"
    if (!won && r?.outcome !== "terminated") return "unknown";
    if (!NEXT_OFFER_KINDS.has(e.kind)) return "abandoned";
    // another offer only once this launch is confirmed terminated: its pods confirmed gone and its
    // machine failed in that batch, so the allocation it held is free for the next admission; and
    // only when this refusal ended it: a stop committed while the create was pending (its reason
    // kept) ends the start, with no fallback
    if (r?.outcome !== "terminated") return "unknown";
    return r.terminate_reason === "create-failed" && r.stopped === 0 ? "next-offer" : "abandoned";
  }
  // a reply whose id isn't a provider id is malformed: what was created is unknown (the watchdog
  // finds any pod by its name at the create deadline), never a refusal that ends the launch
  if (typeof created.id !== "string" || !PROVIDER_ID.test(created.id)) return "unknown";
  if ((await recordContainerId(env.db, l.machineId, l.incarnation, created.id)) === "recorded") return "created";
  return (await abandonContainer(env, l.machineId, l.incarnation, "create-failed", [created.id])) || (await goneAfterEnd(env, l)) ? "abandoned" : "unknown";
}

/**
 * A late create's pods, for a launch already ended by someone else (a member's stop the watchdog completed
 * while the create was pending): no claim is left to win. The launch is abandoned when it reads terminated:
 * its pods are then proved gone, the held ones too. A terminated launch takes no cleanup ids (the schema
 * refuses them), so abandonContainer's hand-over ended each by its id and confirmed it by its own status, or
 * threw; and one recorded before the end is ended by the watchdog before it may mark the launch terminated.
 */
async function goneAfterEnd(env: ContainerEnv, l: Pick<ContainerLaunch, "machineId" | "incarnation">): Promise<boolean> {
  const r = (
    await env.db
      .all<{ outcome: string }>(`SELECT outcome FROM launches WHERE machine_id = ? AND incarnation = ? AND mode = 'container'`, [l.machineId, l.incarnation])
      .catch(() => [])
  )[0];
  return r?.outcome === "terminated";
}

/** Same strings in the same order. */
function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * One observation of a creating or issued container launch: a fresh provider read, verified
 * (the expected pod; when running, the machine's GPU type, count and data center as admitted, so
 * the project's locality, the release's image and launcher, the token's variable as the only env
 * name, no ports and no other settings). A running pod whose data center isn't reported yet is
 * still pending: its place is never assumed. Running and verified records first running at
 * control time after the read. A pod that exited, or doesn't match, ends the launch.
 */
export async function observeContainer(env: ContainerEnv, machineId: string, incarnation: number): Promise<"running" | "pending" | "unavailable" | "ended" | "gone" | "refused"> {
  const r = await containerRow(env.db, machineId, incarnation);
  const resolved = await resolveProvider(env, machineId, incarnation);
  // (an organization's key this deployment can't open right now: retried, never refused)
  if (r && "missing" in resolved && resolved.missing === "unavailable" && (r.outcome === "creating" || r.outcome === "issued")) return "unavailable";
  const p = "provider" in resolved ? resolved.provider : null;
  // (no launch left to observe: not this incarnation's, past issued, or no pod id or adapter)
  if (!r || !p || r.provider_machine_id === null || (r.outcome !== "creating" && r.outcome !== "issued")) return "gone";
  const id = r.provider_machine_id;
  // (only a read that failed for now is unavailable: transient, rate-limited, or no answer at all
  // (outcome_unknown: a read's network failure or deadline). Any other provider error, an answer
  // naming another pod for one, is refused, and nothing changes)
  const s = await withDeadline<ProviderMachineStatus | "unavailable" | "refused">(
    () => p.status(id).catch((e: unknown) => {
      if (e instanceof ProviderError && e.kind !== "transient" && e.kind !== "rate_limited" && e.kind !== "outcome_unknown") return "refused" as const;
      throw e;
    }),
    "unavailable",
  );
  if (s === "unavailable" || s === "refused") return s;
  const at = env.clock(); // (control time, after the read)
  if (s.providerMachineId !== id || s.machineId !== machineId) {
    await terminateContainerAttempt(env, r, "provider-facts");
    return "ended";
  }
  if (s.state === "terminated" || s.state === "failed" || s.state === "stopping") {
    await terminateContainerAttempt(env, r, "pod-exited");
    return "ended";
  }
  if (s.state !== "running") return "pending";
  // where and what it runs: as the machine was admitted (its offer, inside the project's policy)
  const m = (await env.db.all<{ gpu_type: string; gpu_count: number; data_center: string }>(
    `SELECT gpu_type, gpu_count, data_center FROM machines WHERE id = ? AND incarnation = ?`,
    [machineId, incarnation],
  ))[0];
  // (no machine at this incarnation: not this launch's to record)
  if (!m) return "gone";
  const e = env.expect;
  // (every fact it reports is checked first: a known mismatch ends the launch even while its data
  // center isn't reported yet; only a pod matching in everything else waits for its place)
  const ok =
    (s.dataCenter === null || s.dataCenter === m.data_center) &&
    s.gpuType === m.gpu_type &&
    s.gpuCount === m.gpu_count &&
    s.image === e.image &&
    sameList(s.command, e.launcher) &&
    sameList(s.envNames, [e.bootEnv]) &&
    sameList([...s.exposedPorts].sort(), [...(e.ports ?? [])].sort()) &&
    s.unexpectedSettings.length === 0;
  if (!ok) {
    await terminateContainerAttempt(env, r, "provider-facts");
    return "ended";
  }
  if (s.dataCenter === null) return "pending";
  // (advisories never end a machine; said once, when it's first seen running)
  if ((await recordFirstRunning(env.db, machineId, incarnation, id, at, s.sshEndpoint ?? null)) === "first" && s.advisories && s.advisories.length > 0) {
    env.alert?.(`control: alert: launch ${machineId}/${incarnation} (pod ${id}) is running with advisories: ${s.advisories.join(", ")}`);
  }
  return "running";
}

/**
 * The container watchdog's search (exported for its query-plan test): due container launches,
 * a range scan of the partial index on next_ms in the index's order, stopping at the batch.
 */
export const CONTAINER_WATCHDOG_SELECT = `SELECT v.machine_id, v.incarnation, v.provider_machine_id, v.watchdog_version, v.outcome, v.created_ms,
       CASE WHEN v.outcome = 'terminate' THEN v.terminate_reason
            WHEN v.outcome = 'creating' THEN 'create-deadline'
            ELSE 'connect-deadline' END AS reason
     FROM launches v
     WHERE v.next_ms IS NOT NULL AND v.next_ms <= ? AND v.mode = 'container'
     ORDER BY v.next_ms, v.watchdog_version, v.machine_id, v.incarnation
     LIMIT ?`;

/**
 * The container watchdog job: launches marked to terminate, creating past their create deadline
 * (never seen running), and issued past their connect deadline (not enrolled within 120 s of
 * first running), which is exactly `next_ms <= now`. A creating launch whose id was never
 * recorded (a lost reply, a crash) first gets it from the provider's list by its name, with the
 * same id batch and its pinned rate, so its accrual opens as it would have; two pods with the
 * name are both ended. WATCHDOG_BATCH new ones at a time, a batch after another while one comes back
 * full, until none are due or the budget is spent (none claimed past it), each launch at most once a run:
 * a burst of ends due at once (a full batch of saves at their stop's hour) all go in the run that
 * marked them, never the next minute's. Returns how many it attempted.
 */
export async function runContainerWatchdog(env: ContainerEnv): Promise<number> {
  let attempted = 0;
  const seen = new Set<string>();
  // (the create-deadline alerts' status reads, each started with room for its bounded call: awaited once, at the end)
  const later: Promise<void>[] = [];
  try {
    for (;;) {
      // (past those already taken this run that are still due: a batch more; each claim checks the budget)
      const limit = seen.size + WATCHDOG_BATCH;
      const batch = await env.db.all<ContainerRow & { reason: string }>(CONTAINER_WATCHDOG_SELECT, [env.clock(), limit]);
      const rows = batch.filter((r) => !seen.has(`${r.machine_id}/${r.incarnation}`));
      if (rows.length === 0) break;
      attempted += await watchdogRows(env, rows, seen, later);
      if (batch.length < limit || env.elapsedMs() >= WATCHDOG_BUDGET_MS) break;
    }
  } finally {
    await Promise.all(later);
  }
  return attempted;
}

/** One batch of the container watchdog's rows, each marked seen: how many it attempted. */
async function watchdogRows(env: ContainerEnv, rows: ReadonlyArray<ContainerRow & { reason: string }>, seen: Set<string>, later: Promise<void>[]): Promise<number> {
  let attempted = 0;
  for (const row of rows) {
    if (env.elapsedMs() >= WATCHDOG_BUDGET_MS) break;
    seen.add(`${row.machine_id}/${row.incarnation}`);
    let r: ContainerRow = row;
    let reason = row.reason;
    if (r.outcome === "creating" && r.provider_machine_id === null) {
      const named = await podsNamed(env, r.machine_id, r.incarnation);
      if (named !== "unavailable" && named.length === 1) {
        await recordContainerId(env.db, r.machine_id, r.incarnation, named[0]!);
        r = (await containerRow(env.db, r.machine_id, r.incarnation)) ?? r;
      } else if (named !== "unavailable" && named.length > 1) {
        reason = "duplicate-name";
      }
    }
    if (await terminateContainerAttempt(env, r, reason, [], later)) attempted++;
  }
  return attempted;
}

/**
 * The create-deadline alert: the launch, its pod, and the provider's word on it, its state and status word only (never
 * its reply, environment, image or command); "unavailable" when it can't be read in time, names another pod, or the
 * tick has no room left for a provider call. Best effort: nothing here throws (SEC on #726).
 */
async function deadlineAlert(env: ContainerEnv, p: ContainerProvider, r: ContainerRow, id: string): Promise<void> {
  let said = "unavailable";
  try {
    if (env.elapsedMs() + PROVIDER_CALL_DEADLINE_MS < WATCHDOG_BUDGET_MS) {
      const s = await withDeadline<ProviderMachineStatus | "unavailable">(() => p.status(id), "unavailable");
      if (s !== "unavailable" && s.providerMachineId === id) said = `${stateWord(s.state)} (${statusWord(s.rawStatus)})`;
    }
  } catch {
    said = "unavailable";
  }
  try {
    env.alert?.(`control: alert: launch ${r.machine_id}/${r.incarnation} (pod ${id}) reached its create deadline with no enroll from its agent; the provider says ${said}`);
  } catch {
    // (a log sink that fails changes nothing: the claim is already written)
  }
}

/** A provider state as one lower-case word for a log line; anything else (a provider status the adapter doesn't know) is "unknown". */
const stateWord = (x: unknown) => (typeof x === "string" && /^[a-z_]{1,32}$/.test(x) ? x : "unknown");

const statusWord = (x: string) => x.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32) || "none";

/**
 * The lifetime job's search (hard-stop.ts; exported for its query-plan test): enrolled container launches at or
 * past their time limit whose machine is running (one saving is its final save's to end), a range scan of the
 * lifetime index in its own order, stopping at the batch.
 */
export const CONTAINER_LIFETIME_SELECT = `SELECT machine_id, incarnation, watchdog_version FROM launches
     WHERE outcome = 'enrolled' AND mode = 'container' AND max_end_ms <= ?
       AND EXISTS (SELECT 1 FROM machines m WHERE m.id = launches.machine_id AND m.incarnation = launches.incarnation AND m.state = 'running')
     ORDER BY max_end_ms, machine_id, incarnation
     LIMIT ?`;
