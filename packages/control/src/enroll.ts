// Enroll: a machine's boot token, exchanged once for its first agent token. VM mode (design r3,
// SEC clear): the token was issued at the announce. Container mode (the container-launch design
// r2.1, step 5, SEC clear): the token was made at the intent, and its window opens when control
// first sees the pod running. Every request ends one of four ways:
// - refused: one fixed 403, and nothing changes (the token stays usable while it's valid);
// - not ready (container mode only): 503 notReady with Retry-After, only once every check up to the
//   fresh provider read has passed, that read doesn't show the pod running yet or failed for now, and
//   the token is still eligible as the read left it. Nothing changes; the agent retries (#165). It
//   tells nothing to anyone without the token, the pod's id and the pinned agent;
// - a definitive failure: one batch first uses the token and marks the launch to terminate
//   (a second use of a real token, a failing gate report, provider facts that disagree, a
//   signing failure after the commit), and only then is the provider called. Still the 403;
// - enrolled: one guarded batch commits (all or nothing), then the token is signed.
// The checks, in order: the signer ready (before anything else); the shape; a used token
// (a second use); the window and the launch's state; the request's claims and the gate
// report; a fresh provider read. Eligibility is bound again at the commit. Container mode has
// the eradication report in place of the gate's, and its fresh read comes before the window: a
// token still pending (no window yet) gets it from that read, when the pod is seen running.

import { takeTeamLeaseStmts } from "./team-save.ts";
import { AGENT_ABORT_REASONS, AGENT_DIAGNOSTIC_EXES, AGENT_DIAGNOSTIC_MAX_EXES, AGENT_DIAGNOSTIC_MAX_OTHERS, AGENT_DIAGNOSTIC_PID1_BASE, AGENT_PID1_INIT_EXE, AGENT_ERADICATION_CHECKS, type AgentAbortDiagnostic, AGENT_SSH_DIAGNOSTIC_MAX, type AgentSshDiagnostic, DEFAULT_POLICY, ENROLL_RETRY_AFTER_SECONDS, isBootTokenShape, mergePolicy, parseGateReport, signToken, toIso, type AgentClaims, type AgentEnrollResponse, type ProjectPolicy, type VmGateReport, HOST_LISTENER_PORT, hostNameFor, type WayInCandidate } from "@sbgpu/api";
import type { AppDeps, Ctx, Handlers } from "./app.ts";
import type { Db, Stmt } from "./db.ts";
import { hostOf } from "./host.ts";
import { HEARTBEAT_LOST_MS } from "./heartbeat.ts";
import { HttpError, base64url, json, sha256Hex } from "./http.ts";
import { CREATE_DEADLINE_MS, terminateAttempt, withDeadline, type InstanceFacts, type JobEnv } from "./vm.ts";
import { containerRow, credentialSecretsOf, observeContainer, stopMachineStmt, terminateContainerAttempt, type ClaimInfo, type ContainerEnv } from "./container.ts";

export const ENROLL_MAX_BODY_BYTES = 4096;
/** An abort's body: its boot token and one reason word. */
export const ABORT_MAX_BODY_BYTES = 1024;
/** An abort read again this many times (with ABORT_RETRY_MS between) while its launch's pod id isn't recorded yet, or its claim lost a race that left it eligible. */
export const ABORT_TRIES = 3;
export const ABORT_RETRY_MS = 500;
export const HEARTBEAT_SECONDS = 30;
/** Below this GPU use (percent) a machine counts as idle. */
export const IDLE_GPU_UTIL_PCT = 5;
const AGENT_TOKEN_TTL_S = 3600;

type EnrollFailure = "second-enroll" | "gate-failed" | "provider-facts" | "sign-failed" | "eradication-failed";

const REFUSED = () => new HttpError("forbidden", "refused");
const NOT_READY = () => new HttpError("notReady", "not running yet: retry", { "retry-after": String(ENROLL_RETRY_AFTER_SECONDS) });

const PRINTABLE = /^[\x21-\x7e]{1,64}$/;
const HOSTNAME = /^[A-Za-z0-9.-]{1,253}$/;

/** Equal strings, compared without stopping at the first difference. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function isInt(x: unknown, lo: number, hi: number): x is number {
  return Number.isSafeInteger(x) && (x as number) >= lo && (x as number) <= hi;
}

/** The fields both modes share, in their exact shapes: the agent's hash, version, hostname and GPU line. */
function commonShape(b: Record<string, unknown>): true | null {
  // (the hash is compared with the launch's own, so its form needs no check here)
  if (typeof b.agentSha256 !== "string") return null;
  if (typeof b.agentVersion !== "string" || !PRINTABLE.test(b.agentVersion)) return null;
  if (typeof b.hostname !== "string" || !HOSTNAME.test(b.hostname)) return null;
  if (b.gpu !== null) {
    const g = b.gpu as Record<string, unknown>;
    if (typeof g !== "object" || Array.isArray(g) || Object.keys(g).sort().join(",") !== "count,memoryMiB,name") return null;
    if (typeof g.name !== "string" || !/^[\x20-\x7e]{1,64}$/.test(g.name) || !isInt(g.count, 1, 64) || !isInt(g.memoryMiB, 0, 4 * 1024 * 1024)) return null;
  }
  return true;
}

interface VmEnroll {
  bootToken: string;
  agentSha256: string;
  gate: VmGateReport;
}

/** A VM enroll request in its exact shape, else null (the fixed refusal). */
function parseVmEnroll(b: Record<string, unknown>): VmEnroll | null {
  const keys = Object.keys(b).sort();
  // (no providerMachineId: a VM can't know it, and the token's launch has it)
  const base = ["agentSha256", "agentVersion", "bootToken", "gate", "gpu", "hostname", "mode"];
  const withEradication = [...base, "eradication"].sort();
  if (keys.join(",") !== base.join(",") && keys.join(",") !== withEradication.join(",")) return null;
  if (b.mode !== "vm" || !isBootTokenShape(b.bootToken)) return null;
  if (!commonShape(b)) return null;
  // (eradication is container mode's; in VM mode it may only be the empty, passing report)
  if ("eradication" in b) {
    const e = b.eradication as Record<string, unknown>;
    if (typeof e !== "object" || e === null || Object.keys(e).sort().join(",") !== "checks,ok" || e.ok !== true || !Array.isArray(e.checks) || e.checks.length !== 0) return null;
  }
  const gate = parseGateReport(b.gate);
  if (!gate) return null;
  return { bootToken: b.bootToken, agentSha256: b.agentSha256 as string, gate };
}

interface TokenRow {
  token_sha256: string;
  machine_id: string;
  incarnation: number;
  issued_ms: number;
  expires_ms: number;
  used_ms: number | null;
  provider: string;
  provider_machine_id: string | null;
  agent_sha256: string;
  ipv4: string | null;
  outcome: string;
  watchdog_version: number;
  machine_state: string;
  machine_incarnation: number;
  policy_json: string;
  final_save_reserve_minutes: number;
}

const TOKEN_SELECT = `SELECT b.token_sha256, b.machine_id, b.incarnation, b.issued_ms, b.expires_ms, b.used_ms,
       v.provider, v.provider_machine_id, v.agent_sha256, v.ipv4, v.outcome, v.watchdog_version,
       m.state AS machine_state, m.incarnation AS machine_incarnation, p.policy_json, p.final_save_reserve_minutes
     FROM boot_tokens b
     JOIN launches v ON v.machine_id = b.machine_id AND v.incarnation = b.incarnation
     JOIN machines m ON m.id = b.machine_id
     JOIN projects p ON p.id = m.project_id
     WHERE b.token_sha256 = ? AND v.mode = 'vm'`;

/** The statement that uses the token: only this token, only unused. */
function useToken(r: TokenRow, nowMs: number, inWindow: boolean): Stmt {
  return {
    sql: `UPDATE boot_tokens SET used_ms = ? WHERE token_sha256 = ? AND machine_id = ? AND incarnation = ? AND used_ms IS NULL${inWindow ? " AND issued_ms <= ? AND ? < expires_ms" : ""}`,
    params: inWindow ? [nowMs, r.token_sha256, r.machine_id, r.incarnation, nowMs, nowMs] : [nowMs, r.token_sha256, r.machine_id, r.incarnation],
  };
}

/**
 * A definitive failure: one batch uses the token (unless it already was), marks the launch to
 * terminate with `reason` (a launch holding a token is issued, enrolled or already ending), and
 * records a failing gate report; only then the provider, in the background (the watchdog retries a failure).
 * If the batch can't be written, nothing changes, and the token's expiry ends the launch.
 */
async function definitiveFailure(ctx: Ctx, r: TokenRow, reason: EnrollFailure, gate: VmGateReport | null): Promise<never> {
  const { deps } = ctx;
  const now = deps.now();
  const stmts: Stmt[] = [];
  if (reason !== "second-enroll") stmts.push(useToken(r, now, false));
  stmts.push({
    sql: `UPDATE launches SET outcome = 'terminate', terminate_reason = COALESCE(terminate_reason, ?), next_ms = ?, watchdog_version = watchdog_version + 1
          WHERE machine_id = ? AND incarnation = ? AND outcome IN ('issued', 'enrolled')`,
    params: [reason, now, r.machine_id, r.incarnation],
  });
  if (reason === "gate-failed" && gate) {
    // (a report may already be there: another holder of this token enrolled meanwhile. The mark
    // must hold all the same, so an existing report is kept rather than failing the batch.)
    stmts.push({
      sql: `INSERT INTO gate_reports (machine_id, incarnation, words, at_ms) VALUES (?, ?, ?, ?) ON CONFLICT (machine_id, incarnation) DO NOTHING`,
      params: [r.machine_id, r.incarnation, JSON.stringify(gate.fail), now],
    });
  }
  try {
    await deps.db.batch(stmts);
  } catch {
    deps.alert(`vm-enroll: ${reason} (not recorded)`);
    throw REFUSED();
  }
  deps.alert(`vm-enroll: ${reason}`);
  const cur = await deps.db.all<{ watchdog_version: number; provider_machine_id: string | null; outcome: string }>(
    `SELECT watchdog_version, provider_machine_id, outcome FROM launches WHERE machine_id = ? AND incarnation = ?`,
    [r.machine_id, r.incarnation],
  );
  const c = cur[0];
  if (c && c.outcome === "terminate") {
    const env: JobEnv = { db: deps.db, now, vm: deps.vm, elapsedMs: () => 0 };
    deps.waitUntil(terminateAttempt(env, { machine_id: r.machine_id, incarnation: r.incarnation, provider_machine_id: c.provider_machine_id, watchdog_version: c.watchdog_version }, reason));
  }
  throw REFUSED();
}

export const ENROLL_HANDLERS: Handlers = {
  async agentAbort(ctx: Ctx) {
    return containerAbort(ctx);
  },

  async agentEnroll(ctx: Ctx) {
    const { deps } = ctx;
    // 0. the signer ready, before anything else: else refused, the token untouched
    const signer = await deps.agentSigner();
    if (!signer) {
      deps.alert("vm-enroll: the agent signer isn't ready");
      throw REFUSED();
    }
    if (ctx.body.mode === "container") return containerEnroll(ctx, signer);
    // 1. the exact shape; the token's row (an unknown token is only refused)
    const req = parseVmEnroll(ctx.body);
    if (!req) throw REFUSED();
    const hash = await sha256Hex(req.bootToken);
    const r = (await deps.db.all<TokenRow>(TOKEN_SELECT, [hash]))[0];
    if (!r) throw REFUSED();
    // 2. a used token is a second use: definitive
    if (r.used_ms !== null) return definitiveFailure(ctx, r, "second-enroll", null);
    // 3. the window and the launch's state
    const now = deps.now();
    const live =
      r.issued_ms <= now && now < r.expires_ms && r.outcome === "issued" && r.machine_state === "starting" && r.machine_incarnation === r.incarnation &&
      r.provider_machine_id !== null && r.ipv4 !== null; // (the token's provider id is its launch's: the database's key)
    if (!live) throw REFUSED();
    const providerMachineId = r.provider_machine_id as string;
    // 4. the request's claims, then the gate's report (a failing one is definitive)
    if (!sameText(req.agentSha256, r.agent_sha256)) throw REFUSED();
    if (!req.gate.pass) return definitiveFailure(ctx, r, "gate-failed", req.gate);
    // 5. a fresh provider read: unavailable is retryable (token untouched); a disagreeing answer is definitive
    const vm = deps.vm;
    const facts = vm ? await withDeadline<InstanceFacts>(() => vm.instanceFacts(providerMachineId), "unavailable") : "unavailable";
    // (VM mode never answers notReady: the VM adapter's facts are "unavailable" for a refusal and a
    // failed read alike, so it can't tell one that may pass on a retry; refused, as before)
    if (facts === "unavailable") throw REFUSED();
    if (facts.state !== "active" || !facts.exclusive || facts.ipv4 !== r.ipv4) return definitiveFailure(ctx, r, "provider-facts", null);
    // (the answer's settings, read before the commit: a failure here leaves the token unused)
    const host = await hostOf(deps.db, r.machine_id);
    // 6. the enroll batch, eligibility bound again at a fresh time; all or nothing
    const at = deps.now();
    try {
      // (each conditional write is followed by a guard that fails the batch unless that write
      // changed exactly one row: changes() is the statement just before; D1 runs a batch in order,
      // on one connection, as one transaction)
      const took = { sql: `INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`, params: [] };
      await deps.db.batch([
        useToken(r, at, true),
        took,
        {
          sql: `UPDATE launches SET outcome = 'enrolled', next_ms = NULL, heartbeat_due_ms = ?, watchdog_version = watchdog_version + 1
                WHERE machine_id = ? AND incarnation = ? AND provider = ? AND provider_machine_id = ? AND outcome = 'issued' AND watchdog_version = ?`,
          params: [at + HEARTBEAT_LOST_MS, r.machine_id, r.incarnation, r.provider, providerMachineId, r.watchdog_version],
        },
        took,
        { sql: `UPDATE machines SET state = 'running' WHERE id = ? AND incarnation = ? AND state = 'starting'`, params: [r.machine_id, r.incarnation] },
        took,
        { sql: `INSERT INTO gate_reports (machine_id, incarnation, words, at_ms) VALUES (?, ?, '[]', ?)`, params: [r.machine_id, r.incarnation, at] },
      ]);
    } catch {
      // the loser, classified by what's there now: used by someone else is a second use; anything else refused
      const again = (await deps.db.all<TokenRow>(TOKEN_SELECT, [hash]))[0];
      if (again && again.used_ms !== null) return definitiveFailure(ctx, again, "second-enroll", null);
      throw REFUSED();
    }
    // after the commit: sign. A failure now is definitive (sign-failed), never a wait for heartbeats
    const iat = Math.floor(at / 1000);
    const claims: AgentClaims = { v: 1, kind: "agent", jti: base64url(deps.randomBytes(16)), iat, exp: iat + AGENT_TOKEN_TTL_S, mch: r.machine_id, inc: r.incarnation };
    let agentToken: string;
    try {
      agentToken = await signToken(claims, signer.privateKey, signer.kid);
    } catch {
      const enrolled = (await deps.db.all<TokenRow>(TOKEN_SELECT, [hash]))[0] ?? r;
      return definitiveFailure(ctx, enrolled, "sign-failed", null);
    }
    return json(200, enrolledBody(ctx, r, agentToken, claims, at, host));
  },
};

/** The project's policy for a token row. */
function policyOf(r: { policy_json: string; final_save_reserve_minutes: number }): ProjectPolicy {
  return { ...mergePolicy(DEFAULT_POLICY, JSON.parse(r.policy_json) as Partial<ProjectPolicy>), finalSaveReserveMinutes: r.final_save_reserve_minutes };
}

/**
 * The machine's relay URL, from the configured app origin only (never the request): wss for an
 * https origin, which is all configFromEnv accepts; ws only for the local full stack's http
 * loopback origin, which only its dev entry module can configure.
 */
export function relayUrlFor(appOrigin: string, machineId: string): string {
  const u = new URL(appOrigin);
  return `${u.protocol === "https:" ? "wss" : "ws"}://${u.host}/api/relay/v1/peer?machine=${machineId}`;
}

/** A RunPod pod id control will put into a URL: lowercase letters and digits only (RunPod's ids, e.g. "sz3g008q5nehiw"). */
const RUNPOD_POD_ID = /^[a-z0-9]{1,32}$/;

/**
 * The machine's ways in that control vouches for, from the launch record only: on RunPod, the pod's HTTP proxy URL for
 * the host's listener (wss://<pod>-7780.proxy.runpod.net); nothing for any other provider or a pod id of another shape.
 */
export function wayInCandidates(provider: string, providerMachineId: string | null): WayInCandidate[] {
  if (provider !== "runpod" || providerMachineId === null || !RUNPOD_POD_ID.test(providerMachineId)) return [];
  return [{ kind: "url", addr: `wss://${providerMachineId}-${HOST_LISTENER_PORT}.proxy.runpod.net` }];
}

/** The enroll response, both modes; `host` is the machine's own member's fleet and SSH keys (host.ts), read before the commit. */
function enrolledBody(
  ctx: Ctx,
  r: { machine_id: string; incarnation: number; policy_json: string; final_save_reserve_minutes: number; provider: string; provider_machine_id: string | null },
  agentToken: string,
  claims: AgentClaims,
  at: number,
  host: Awaited<ReturnType<typeof hostOf>>,
): AgentEnrollResponse {
  const policy = policyOf(r);
  return {
    machineId: r.machine_id,
    agentToken,
    agentTokenExpiresAt: toIso(claims.exp * 1000),
    incarnation: r.incarnation,
    relayUrl: relayUrlFor(ctx.deps.config.appOrigin, r.machine_id),
    heartbeatSeconds: HEARTBEAT_SECONDS,
    idle: { minutes: policy.idleStopMinutes, gpuUtilThresholdPct: IDLE_GPU_UTIL_PCT },
    maxSessionEndsAt: toIso(at + policy.maxSessionMinutes * 60_000),
    setupScript: policy.setupScript,
    workspace: { restore: true },
    // (always none: the agent makes a fresh machine-id for each pod; machineId is the stable key)
    hostMachineId: null,
    fleet: host.fleet,
    sshPublicKeys: host.sshPublicKeys,
    hostName: hostNameFor(r.machine_id),
    candidates: wayInCandidates(r.provider, r.provider_machine_id),
  };
}

// ---------------------------------------------------------------- container mode

/** The agent's eradication checks, by name, in its order: the contract's list. */
export const ERADICATION_CHECKS = AGENT_ERADICATION_CHECKS;

interface ContainerEnroll {
  bootToken: string;
  agentSha256: string;
  providerMachineId: string;
  /** Every check, and the report itself, said ok. */
  eradicated: boolean;
}

/**
 * A container enroll request in its exact shape, else null (the fixed refusal): the pod id it
 * read for itself, and the eradication report with exactly the agent's checks, in order. A
 * well-formed report that doesn't pass parses (its failure is definitive, not a refusal).
 */
function parseContainerEnroll(b: Record<string, unknown>): ContainerEnroll | null {
  const keys = ["agentSha256", "agentVersion", "bootToken", "eradication", "gpu", "hostname", "mode", "providerMachineId"];
  if (Object.keys(b).sort().join(",") !== keys.join(",")) return null;
  if (b.mode !== "container" || !isBootTokenShape(b.bootToken)) return null;
  if (!commonShape(b)) return null;
  if (typeof b.providerMachineId !== "string" || !PRINTABLE.test(b.providerMachineId)) return null;
  const e = b.eradication as Record<string, unknown>;
  if (typeof e !== "object" || e === null || Array.isArray(e) || Object.keys(e).sort().join(",") !== "checks,ok" || typeof e.ok !== "boolean") return null;
  const checks = e.checks;
  if (!Array.isArray(checks) || checks.length !== ERADICATION_CHECKS.length) return null;
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i] as Record<string, unknown>;
    if (typeof c !== "object" || c === null || Array.isArray(c) || Object.keys(c).sort().join(",") !== "name,ok") return null;
    if (c.name !== ERADICATION_CHECKS[i] || typeof c.ok !== "boolean") return null;
  }
  const eradicated = e.ok === true && checks.every((c) => (c as { ok: boolean }).ok === true);
  return { bootToken: b.bootToken, agentSha256: b.agentSha256 as string, providerMachineId: b.providerMachineId, eradicated };
}

interface ContainerTokenRow {
  token_sha256: string;
  machine_id: string;
  incarnation: number;
  issued_ms: number | null;
  expires_ms: number | null;
  used_ms: number | null;
  provider: string;
  provider_machine_id: string | null;
  agent_sha256: string;
  outcome: string;
  watchdog_version: number;
  created_ms: number;
  machine_state: string;
  machine_incarnation: number;
  policy_json: string;
  final_save_reserve_minutes: number;
}

const CONTAINER_TOKEN_SELECT = `SELECT b.token_sha256, b.machine_id, b.incarnation, b.issued_ms, b.expires_ms, b.used_ms,
       v.provider, v.provider_machine_id, v.agent_sha256, v.outcome, v.watchdog_version, v.created_ms,
       m.state AS machine_state, m.incarnation AS machine_incarnation, p.policy_json, p.final_save_reserve_minutes
     FROM boot_tokens b
     JOIN launches v ON v.machine_id = b.machine_id AND v.incarnation = b.incarnation
     JOIN machines m ON m.id = b.machine_id
     JOIN projects p ON p.id = m.project_id
     WHERE b.token_sha256 = ? AND b.mode = 'container' AND v.mode = 'container'`;

function containerEnv(ctx: Ctx): ContainerEnv | null {
  return containerEnvFor(ctx.deps);
}

/** The container env enroll's calls run in: the app's container deps, with the org adapter and the credential store's secrets (BYO). */
export function containerEnvFor(deps: Pick<AppDeps, "container" | "db" | "config" | "now" | "randomBytes" | "alert">): ContainerEnv | null {
  const c = deps.container;
  if (!c) return null;
  return {
    db: deps.db, installation: deps.config.installation, clock: deps.now, provider: c.provider, expect: c.expect, randomBytes: deps.randomBytes, elapsedMs: () => 0,
    orgProvider: c.orgProvider, credentialSecrets: credentialSecretsOf(deps.config),
    // (the app's own sink: logged, and recorded for staff (staff-alerts.ts), as every other alert on the request path; Codex 3 on #285)
    alert: (line) => deps.alert(line),
  };
}

/**
 * A definitive container failure: one batch uses the token (unless it already was) and marks the
 * launch to terminate with `reason`; only then is the pod ended, in the background, by the
 * container termination (which claims the row again and confirms the pod gone). If the batch
 * can't be written, nothing changes, and the token's window or the create deadline ends the launch.
 */
async function containerFailure(ctx: Ctx, env: ContainerEnv, r: ContainerTokenRow, reason: EnrollFailure): Promise<never> {
  const { deps } = ctx;
  const now = deps.now();
  const stmts: Stmt[] = [];
  if (reason !== "second-enroll") {
    stmts.push({
      sql: `UPDATE boot_tokens SET used_ms = ? WHERE token_sha256 = ? AND machine_id = ? AND incarnation = ? AND used_ms IS NULL`,
      params: [now, r.token_sha256, r.machine_id, r.incarnation],
    });
  }
  stmts.push({
    sql: `UPDATE launches SET outcome = 'terminate', terminate_reason = COALESCE(terminate_reason, ?), next_ms = ?, watchdog_version = watchdog_version + 1
          WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND outcome IN ('creating', 'issued', 'enrolled')`,
    params: [reason, now, r.machine_id, r.incarnation],
  });
  stmts.push(stopMachineStmt(r.machine_id, r.incarnation));
  try {
    await deps.db.batch(stmts);
  } catch {
    deps.alert(`container-enroll: ${reason} (not recorded)`);
    throw REFUSED();
  }
  deps.alert(`container-enroll: ${reason}`);
  const cur = await containerRow(deps.db, r.machine_id, r.incarnation);
  if (cur && cur.outcome === "terminate") deps.waitUntil(terminateContainerAttempt(env, cur, reason));
  throw REFUSED();
}

const plain = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype;
const isExe = (x: unknown) => AGENT_DIAGNOSTIC_EXES.some((e) => e === x);

/**
 * An abort's diagnostic (pod-supplied, untrusted; SEC D2-D3): exactly its four fields, each in its closed form, or
 * null, the whole of it dropped, for anything off that shape. It never refuses the abort itself.
 */
export function parseAbortDiagnostic(x: unknown): AgentAbortDiagnostic | null {
  if (!plain(x)) return null;
  const keys = Object.keys(x);
  // (the four fields always; PID 1's naming only with pid1_exe "unknown" or AGENT_PID1_INIT_EXE (the allowance's path
  //  with other bytes), and then both: SEC P1 as widened, P2-P3, Dec 8)
  const named = Object.hasOwn(x, "pid1_exe_sha256") || Object.hasOwn(x, "pid1_exe_base");
  if (keys.length !== (named ? 6 : 4) || !["pid1", "pid1_exe", "others", "exes", ...(named ? ["pid1_exe_sha256", "pid1_exe_base"] : [])].every((k) => Object.hasOwn(x, k))) return null;
  if (typeof x.pid1 !== "boolean" || !isExe(x.pid1_exe)) return null;
  if (!Number.isSafeInteger(x.others) || (x.others as number) < 0 || (x.others as number) > AGENT_DIAGNOSTIC_MAX_OTHERS) return null;
  if (!Array.isArray(x.exes) || x.exes.length > AGENT_DIAGNOSTIC_MAX_EXES || !x.exes.every(isExe) || new Set(x.exes).size !== x.exes.length) return null;
  const out: AgentAbortDiagnostic = { pid1: x.pid1, pid1_exe: x.pid1_exe as AgentAbortDiagnostic["pid1_exe"], others: x.others as number, exes: [...x.exes] as AgentAbortDiagnostic["exes"] };
  if (named) {
    // (PID 1 unexplained only: off the list, or the allowance's own path whose bytes didn't match; SEC P1 as widened)
    if (x.pid1_exe !== "unknown" && x.pid1_exe !== AGENT_PID1_INIT_EXE) return null;
    if (x.pid1 !== false) return null; // (the agent as PID 1 has nothing to name: Codex on #828)
    if (typeof x.pid1_exe_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(x.pid1_exe_sha256)) return null;
    if (typeof x.pid1_exe_base !== "string" || !AGENT_DIAGNOSTIC_PID1_BASE.test(x.pid1_exe_base) || x.pid1_exe_base === "." || x.pid1_exe_base === "..") return null;
    out.pid1_exe_sha256 = x.pid1_exe_sha256;
    out.pid1_exe_base = x.pid1_exe_base;
  }
  return out;
}

/**
 * An abort's body in its exact shape: the boot token, a reason word (outside the closed list it is "other"), and an
 * optional diagnostic (dropped, never refused, when off its shape).
 */
function parseAbort(b: unknown): { bootToken: string; reason: (typeof AGENT_ABORT_REASONS)[number]; diagnostic: AgentAbortDiagnostic | AgentSshDiagnostic | null } | null {
  if (!plain(b)) return null;
  const o = b;
  const keys = Object.keys(o);
  if (!Object.hasOwn(o, "bootToken") || !Object.hasOwn(o, "reason") || !keys.every((k) => k === "bootToken" || k === "reason" || k === "diagnostic")) return null;
  if (!isBootTokenShape(o.bootToken)) return null;
  const reason = AGENT_ABORT_REASONS.find((x) => x === o.reason) ?? "other";
  const diagnostic = !Object.hasOwn(o, "diagnostic") ? null : reason === "ssh-access" ? parseSshDiagnostic(o.diagnostic) : parseAbortDiagnostic(o.diagnostic);
  return { bootToken: o.bootToken, reason, diagnostic };
}

/**
 * The ssh check's diagnostic (SEC, Dec 9) in its exact shape, taken only with reason "ssh-access": {ssh: {sshd, port22,
 * keys_root, keys_other, mount_root, mount_other, unreadable}}, booleans and counts 0..AGENT_SSH_DIAGNOSTIC_MAX; null,
 * the whole of it dropped, for anything off that shape. It never refuses the abort itself.
 */
export function parseSshDiagnostic(x: unknown): AgentSshDiagnostic | null {
  if (!plain(x) || Object.keys(x).length !== 1 || !Object.hasOwn(x, "ssh") || !plain(x.ssh)) return null;
  const s = x.ssh;
  const bools = ["sshd", "port22", "unreadable"] as const;
  const counts = ["keys_root", "keys_other", "mount_root", "mount_other"] as const;
  if (Object.keys(s).length !== bools.length + counts.length) return null;
  if (!bools.every((k) => Object.hasOwn(s, k) && typeof s[k] === "boolean")) return null;
  if (!counts.every((k) => Object.hasOwn(s, k) && Number.isSafeInteger(s[k]) && (s[k] as number) >= 0 && (s[k] as number) <= AGENT_SSH_DIAGNOSTIC_MAX)) return null;
  return { ssh: { sshd: s.sshd as boolean, port22: s.port22 as boolean, keys_root: s.keys_root as number, keys_other: s.keys_other as number,
    mount_root: s.mount_root as number, mount_other: s.mount_other as number, unreadable: s.unreadable as boolean } };
}

/** A diagnostic as alert text: only its parsed, closed-form values. */
const diagnosticText = (d: AgentAbortDiagnostic | AgentSshDiagnostic | null) =>
  d === null
    ? ""
    : "ssh" in d
    ? ` (ssh: sshd ${d.ssh.sshd}, port22 ${d.ssh.port22}, keys root ${d.ssh.keys_root} other ${d.ssh.keys_other}, mount root ${d.ssh.mount_root} other ${d.ssh.mount_other}, unreadable ${d.ssh.unreadable})`
    : ` (pid1 ${d.pid1}, pid1_exe ${d.pid1_exe}${d.pid1_exe_base !== undefined ? ` [base ${d.pid1_exe_base}, sha256 ${d.pid1_exe_sha256}]` : ""}, others ${d.others}, exes ${d.exes.length > 0 ? d.exes.join(",") : "none"})`;

/**
 * A container agent's abort (POST /v1/agent/abort, the contract's agentAbort): its checks before any access failed, so
 * its launch ends now rather than at the create deadline. Authenticated by that launch's boot token alone (a hashed
 * lookup; the body names no machine): only an unused, unexpired token of a launch still creating or issued, its machine
 * starting at that incarnation. The end is the watchdog's own claim (terminateContainerAttempt: one batch that marks the
 * launch to terminate at the version read, burns the token and stops the machine; then its pod ended by id and confirmed,
 * the accrual closed), so a second abort, or one after any other claim or an enroll, finds the token used or the version
 * moved and changes nothing. The answer is {} or refused, nothing more; the reason word goes to the alert only.
 */
async function containerAbort(ctx: Ctx): Promise<Response> {
  const { deps } = ctx;
  const env = containerEnv(ctx);
  if (!env) throw REFUSED();
  const req = parseAbort(ctx.body);
  if (!req) throw REFUSED();
  const hash = await sha256Hex(req.bootToken);
  const taken = (r: { machine_id: string; incarnation: number; provider_machine_id: string | null }) => {
    deps.alert(`container-abort: launch ${r.machine_id}/${r.incarnation} (pod ${r.provider_machine_id}) was aborted by its agent: ${req.reason}${diagnosticText(req.diagnostic)}`);
    return json(200, {});
  };
  // (the answer and the alert come only from the one claim that committed (Codex final round on #809). A claim whose
  // answer was lost is pending: the token read again, and taken only if the claim on it is this one's (the token used at
  // this claim's own time, for abort); a claim refused (a constraint: an enroll or another claim got there first) never
  // is. Reads are bounded: ABORT_TRIES, and as many again once a claim is pending)
  let pending: { claim: ClaimInfo; id: string } | null = null;
  // (absolute: ABORT_TRIES reads, extended once, by ABORT_TRIES, the first time a claim's answer is lost; never again
  // (the coordinator's ruling on #809))
  let limit = ABORT_TRIES;
  let extended = false;
  for (let attempt = 1; ; attempt++) {
    const again = async () => {
      if (attempt >= limit) throw REFUSED();
      await new Promise((res) => setTimeout(res, ABORT_RETRY_MS));
    };
    let r: ContainerTokenRow | undefined;
    try {
      r = (await deps.db.all<ContainerTokenRow>(CONTAINER_TOKEN_SELECT, [hash]))[0];
    } catch {
      await again();
      continue;
    }
    if (pending && r && r.used_ms !== null) {
      const mine = await abortClaimedBy(deps.db, hash, r.machine_id, r.incarnation, pending.id);
      if (mine === true) return taken(r);
      if (mine === "unreadable") {
        await again();
        continue;
      }
      throw REFUSED();
    }
    pending = null;
    if (!r || r.used_ms !== null) throw REFUSED();
    const now = deps.now();
    if ((r.outcome !== "creating" && r.outcome !== "issued") || r.machine_state !== "starting" || r.machine_incarnation !== r.incarnation) throw REFUSED();
    if (r.expires_ms !== null && now >= r.expires_ms) throw REFUSED();
    // (only once the pod's id is recorded: its create's reply may still be on its way, and a launch ended with no id
    // is found by its name alone, which a lagging list can miss, ending it while its pod runs unbilled (Codex on #772, 2).
    // Until then it is read again; past the tries, refused, and the watchdog ends it by name at its create deadline)
    if (r.provider_machine_id !== null) {
      // (the claim at the version this read saw, while the token is still unused and unexpired at the claim's own time
      // (the coordinator's review of #772): an enroll or another claim since then moves the version and this one loses)
      const row = { machine_id: r.machine_id, incarnation: r.incarnation, provider_machine_id: r.provider_machine_id, watchdog_version: r.watchdog_version, outcome: r.outcome, created_ms: r.created_ms };
      // (at the claim's own time, the one it writes as the token's use (Codex on #795, 1))
      // (this claim's own id, written in its batch: a claim whose answer is lost is this one's only if its id is stored
      // (the coordinator's ruling on #809; times collide within a millisecond))
      const id = Array.from(deps.randomBytes(16), (b) => b.toString(16).padStart(2, "0")).join("");
      const live = (at: number): Stmt[] => [
        {
          sql: `INSERT INTO enroll_guard (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM boot_tokens WHERE token_sha256 = ? AND machine_id = ? AND incarnation = ?
                  AND mode = 'container' AND used_ms IS NULL AND (expires_ms IS NULL OR ? < expires_ms))`,
          params: [hash, r.machine_id, r.incarnation, at],
        },
        { sql: `UPDATE launches SET abort_claim = ? WHERE machine_id = ? AND incarnation = ? AND mode = 'container'`, params: [id, r.machine_id, r.incarnation] },
      ];
      const claim: ClaimInfo = {};
      let won = false;
      try {
        won = await terminateContainerAttempt(env, row, "abort", [], undefined, live, claim);
      } catch {
        // (a failure after the claim committed (its provider's account unreadable, say): the claim is durable and the
        // watchdog ends the pod (Codex backlog on #772); before that, its outcome is as the claim recorded)
      }
      if (won || claim.outcome === "committed") return taken(r);
      if (claim.outcome === "unknown") {
        pending = { claim, id };
        if (!extended) {
          extended = true;
          limit = attempt + ABORT_TRIES;
        }
      }
    }
    // (a refused claim or no id yet: read again, as the next read finds it: used or moved on is refused there; a pod id
    // just recorded, or a version moved by that record, is claimed again (Codex on #772, 1))
    await again();
  }
}

/**
 * Whether this token's launch was claimed by this abort's own claim: its id stored on the launch, the token used, the
 * launch marked to terminate (or ended) for abort; "unreadable" when it can't be read now.
 */
async function abortClaimedBy(db: Db, hash: string, machineId: string, incarnation: number, id: string): Promise<boolean | "unreadable"> {
  try {
    const x = (await db.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM boot_tokens b JOIN launches v ON v.machine_id = b.machine_id AND v.incarnation = b.incarnation
        WHERE b.token_sha256 = ? AND b.machine_id = ? AND b.incarnation = ? AND b.used_ms IS NOT NULL AND v.abort_claim = ?
          AND v.outcome IN ('terminate', 'terminated') AND v.terminate_reason = 'abort'`,
      [hash, machineId, incarnation, id],
    ))[0];
    return (x?.n ?? 0) === 1;
  } catch {
    return "unreadable";
  }
}

/** Container mode's enroll (see the header): the same three endings as VM mode's. */
async function containerEnroll(ctx: Ctx, signer: { privateKey: Parameters<typeof signToken>[1]; kid: string }): Promise<Response> {
  const { deps } = ctx;
  // 0. an adapter wired (none in production yet): else refused, the token untouched
  const env = containerEnv(ctx);
  if (!env) throw REFUSED();
  // 1. the exact shape; the token's row (an unknown token is only refused)
  const req = parseContainerEnroll(ctx.body);
  if (!req) throw REFUSED();
  const hash = await sha256Hex(req.bootToken);
  const read = async () => (await deps.db.all<ContainerTokenRow>(CONTAINER_TOKEN_SELECT, [hash]))[0];
  const r = await read();
  if (!r) throw REFUSED();
  // 2. a used token is a second use: definitive
  if (r.used_ms !== null) return containerFailure(ctx, env, r, "second-enroll");
  // 3. the launch's state, and the request's claims: the pod it names is the launch's own, and
  // the agent is the pinned one (a mismatch is only refused, as in VM mode)
  const state = (x: ContainerTokenRow) =>
    (x.outcome === "creating" || x.outcome === "issued") && x.machine_state === "starting" && x.machine_incarnation === x.incarnation && x.provider_machine_id !== null;
  if (!state(r)) throw REFUSED();
  if (!sameText(req.providerMachineId, r.provider_machine_id as string)) throw REFUSED();
  if (!sameText(req.agentSha256, r.agent_sha256)) throw REFUSED();
  // 4. the eradication report: one that doesn't pass is definitive
  if (!req.eradicated) return containerFailure(ctx, env, r, "eradication-failed");
  // 5. a fresh provider read, verified (the pod, its image, launcher, env names and settings),
  // which records first running (the token's window) if it is the earliest seen. Not running
  // yet, or unavailable, is notReady (the token untouched); a pod that disagrees or exited was
  // ended by the read (its token revoked first), and a launch gone meanwhile is refused
  const seen = await observeContainer(env, r.machine_id, r.incarnation);
  if (seen === "pending" || seen === "unavailable") {
    // (notReady only while the token is still eligible as the read left it: unused, its launch
    // still creating (before its create deadline) or issued for that pod, and its window, once
    // opened, begun and not over)
    const t = await read();
    const at = deps.now();
    const still = t !== undefined && t.used_ms === null && state(t) && t.provider_machine_id === r.provider_machine_id &&
      (t.outcome !== "creating" || at < t.created_ms + CREATE_DEADLINE_MS) &&
      (t.expires_ms === null || (t.issued_ms !== null && t.issued_ms <= at && at < t.expires_ms));
    throw still ? NOT_READY() : REFUSED();
  }
  if (seen !== "running") throw REFUSED();
  // 6. the window and the state again, as the read left them (the token used meanwhile is a second use)
  const t = await read();
  if (!t) throw REFUSED();
  if (t.used_ms !== null) return containerFailure(ctx, env, t, "second-enroll");
  const now = deps.now();
  if (!state(t) || t.outcome !== "issued" || t.provider_machine_id !== r.provider_machine_id) throw REFUSED();
  if (t.issued_ms === null || t.expires_ms === null || !(t.issued_ms <= now && now < t.expires_ms)) throw REFUSED();
  const providerMachineId = t.provider_machine_id as string;
  // (the answer's settings, read before the commit: a failure here leaves the token unused)
  const host = await hostOf(deps.db, t.machine_id);
  // 7. the enroll batch, eligibility bound again at a fresh time; all or nothing
  const at = deps.now();
  const policy = policyOf(t);
  try {
    const took = { sql: `INSERT INTO enroll_guard (ok) SELECT 0 WHERE changes() <> 1`, params: [] };
    await deps.db.batch([
      {
        sql: `UPDATE boot_tokens SET used_ms = ? WHERE token_sha256 = ? AND machine_id = ? AND incarnation = ? AND mode = 'container' AND provider_machine_id = ?
                AND used_ms IS NULL AND issued_ms <= ? AND ? < expires_ms`,
        params: [at, t.token_sha256, t.machine_id, t.incarnation, providerMachineId, at, at],
      },
      took,
      {
        sql: `UPDATE launches SET outcome = 'enrolled', next_ms = NULL, heartbeat_due_ms = ?, max_end_ms = ?, watchdog_version = watchdog_version + 1
              WHERE machine_id = ? AND incarnation = ? AND mode = 'container' AND provider = ? AND provider_machine_id = ? AND outcome = 'issued' AND watchdog_version = ?`,
        params: [at + HEARTBEAT_LOST_MS, at + policy.maxSessionMinutes * 60_000, t.machine_id, t.incarnation, t.provider, providerMachineId, t.watchdog_version],
      },
      took,
      { sql: `UPDATE machines SET state = 'running' WHERE id = ? AND incarnation = ? AND state = 'starting'`, params: [t.machine_id, t.incarnation] },
      took,
      // (the team folder's lease, when this machine can take it: never fails the enroll, team-save.ts)
      ...takeTeamLeaseStmts(t.machine_id, t.incarnation, at),
    ]);
  } catch {
    // the loser, classified by what's there now: used by someone else is a second use; anything else refused
    const again = await read();
    if (again && again.used_ms !== null) return containerFailure(ctx, env, again, "second-enroll");
    throw REFUSED();
  }
  // after the commit: sign. A failure now is definitive (sign-failed)
  const iat = Math.floor(at / 1000);
  const claims: AgentClaims = { v: 1, kind: "agent", jti: base64url(deps.randomBytes(16)), iat, exp: iat + AGENT_TOKEN_TTL_S, mch: t.machine_id, inc: t.incarnation };
  let agentToken: string;
  try {
    agentToken = await signToken(claims, signer.privateKey, signer.kid);
  } catch {
    return containerFailure(ctx, env, (await read()) ?? t, "sign-failed");
  }
  return json(200, enrolledBody(ctx, t, agentToken, claims, at, host));
}
