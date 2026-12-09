// The API's objects, as they appear on the wire. Generic words throughout: a project
// can choose display labels ("course", "student"), but the API never uses them.

import type { BasisPoints, Micros, PriceSplit } from "./money.ts";
import type {
  AllocationId,
  CommandId,
  LedgerEntryId,
  MachineId,
  MemberId,
  OrgId,
  ProjectId,
  SnapshotId,
  TeamId,
  UserId,
} from "./ids.ts";
import { isId } from "./ids.ts";
import type { IsoTime } from "./time.ts";
import type { Fleet, MachinePairing } from "./host.ts";
import type { CountryCode, GpuTypeId, ProviderId, SshEndpoint, StockLevel } from "./providers.ts";

// ---------------------------------------------------------------- roles

/** Project roles, lowest first. */
export const PROJECT_ROLES = ["member", "assistant", "manager", "owner"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

/** Organization roles, lowest first. Org owners own every project in the org. */
export const ORG_ROLES = ["viewer", "owner"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

/** True when `role` is at least `min` in the project role order. */
export function projectRoleAtLeast(role: ProjectRole, min: ProjectRole): boolean {
  return PROJECT_ROLES.indexOf(role) >= PROJECT_ROLES.indexOf(min);
}

export function orgRoleAtLeast(role: OrgRole, min: OrgRole): boolean {
  return ORG_ROLES.indexOf(role) >= ORG_ROLES.indexOf(min);
}

// ---------------------------------------------------------------- users

export interface User {
  id: UserId;
  email: string;
  name: string | null;
  createdAt: IsoTime;
}

/** GET /v1/me: the user and their roles, so the UI can hide what the server would refuse. */
export interface Me {
  user: User;
  orgs: Array<{ orgId: OrgId; name: string; role: OrgRole }>;
  projects: Array<{ projectId: ProjectId; orgId: OrgId; name: string; role: ProjectRole; memberId: MemberId }>;
  /**
   * How long, in milliseconds from when the server answers, the user may still change the
   * provider keys of the organization the request names (GET /v1/me?orgId=): the remaining life
   * of their newest live, unused assurance (verifyCredentialAssurance) for it, an integer from 0
   * to RECENT_AUTH_WINDOW_MS. An assurance is for exactly one organization, so this is null
   * without orgId, for an organization the caller isn't an owner of, and when they would have to
   * sign in again and enter a code first. Anything that isn't isRecentAuthForMs means the same.
   * The page counts it from just before it sent the request, so the window it shows never
   * outlasts the server's.
   */
  recentAuthForMs?: number | null;
}

// ---------------------------------------------------------------- organizations

/**
 * How an organization pays for machines. "resold": our provider account, our margin, our
 * invoices. "byok": the organization's own provider account, so the provider bills it; our
 * ledger runs at margin 0, and its credit is a budget it grants itself rather than money
 * owed to us. (A byok organization pays a negotiated flat fee by contract, outside the
 * ledger; the ledger still enforces its members' budgets.)
 */
export const BILLING_MODES = ["resold", "byok"] as const;
export type BillingMode = (typeof BILLING_MODES)[number];

export function isBillingMode(x: unknown): x is BillingMode {
  return typeof x === "string" && (BILLING_MODES as readonly string[]).includes(x);
}

export interface Organization {
  id: OrgId;
  name: string;
  /** Fixed when the organization is created. */
  billingMode: BillingMode;
  /** The default margin for its projects; negotiated per organization (3000 = 30%). */
  marginBps: BasisPoints;
  /** Credit bought and not yet assigned to a project. */
  unassignedCredit: Micros;
  /** All credit ever added, for the record. */
  totalCredit: Micros;
  createdAt: IsoTime;
}

// ---------------------------------------------------------------- projects

/**
 * Named sets of countries for where machines may run and data may live. "europe" is the
 * EU, the rest of the EEA (IS, LI, NO) and GB; "eu" is the EU only. The country sets
 * themselves are in @sbgpu/providers (localityFor).
 */
export const LOCALITY_PRESETS = ["any", "europe", "uk", "eu", "us", "ca"] as const;
export type LocalityPreset = (typeof LOCALITY_PRESETS)[number];

export interface ProjectPolicy {
  /** Empty means none: nothing can start until a manager allows a GPU type. */
  allowedGpuTypes: GpuTypeId[];
  allowedProviders: ProviderId[];
  locality: LocalityPreset;
  /** Extra restriction to these countries; null for no extra restriction. */
  allowedCountries: CountryCode[] | null;
  /** A cap on the total hourly price (provider + margin) per machine. */
  maxPricePerHour: Micros;
  maxConcurrentMachines: number;
  maxMachinesPerMember: number;
  /**
   * The most GPUs a team's members may run at once, counted in GPUs (the sum of gpuCount),
   * against the team a machine was admitted under. Null means the team's active member count
   * at each admission. It only gates new starts; lowering it stops nothing.
   */
  maxGpusPerTeam: number | null;
  idleStopMinutes: number;
  maxSessionMinutes: number;
  /** The least a start must be able to pay for, beyond the reserve. */
  minStartMinutes: number;
  /** At least this much running time is held back for the final save. */
  finalSaveReserveMinutes: number;
  /** Run on each new machine, e.g. "pip install peft datasets"; null for none. */
  setupScript: string | null;
  storageQuotaBytesPerMember: number;
  storageQuotaBytesPerTeam: number;
  /**
   * Snapshots: how many unnamed ones each area keeps, the newest. The current snapshot is always the
   * newest, so when it is unnamed it is one of these; every named one is kept besides (within
   * snapshotNamedMax), and so is a named current one. Retention runs at ordinary saves only: a
   * restore's commit, or any retry of it, prunes nothing (snapshots.ts).
   */
  snapshotKeepLast: number;
  /** Snapshots: the most named ones per area. */
  snapshotNamedMax: number;
}

export const DEFAULT_POLICY: Readonly<ProjectPolicy> = Object.freeze({
  allowedGpuTypes: [],
  allowedProviders: [],
  locality: "any",
  allowedCountries: null,
  maxPricePerHour: 2_000_000,
  maxConcurrentMachines: 10,
  maxMachinesPerMember: 1,
  maxGpusPerTeam: null,
  idleStopMinutes: 30,
  maxSessionMinutes: 8 * 60,
  minStartMinutes: 15,
  finalSaveReserveMinutes: 10,
  setupScript: null,
  storageQuotaBytesPerMember: 50 * 1024 ** 3,
  storageQuotaBytesPerTeam: 50 * 1024 ** 3,
  snapshotKeepLast: 10,
  snapshotNamedMax: 5,
});

/** Display words a project may choose; the API itself always uses the generic ones. */
export interface ProjectLabels {
  project: string;
  member: string;
  manager: string;
  assistant: string;
  team: string;
}

export interface Project {
  id: ProjectId;
  orgId: OrgId;
  /** The organization's (read-only here), so the project's pages can word prices without the org. */
  billingMode: BillingMode;
  name: string;
  labels: ProjectLabels | null;
  startsAt: IsoTime;
  endsAt: IsoTime;
  /** The project's margin; null means the organization's. */
  marginBpsOverride: BasisPoints | null;
  /** Credit assigned to the project from the organization. */
  budget: Micros;
  /** Of the budget, how much is given out as allocations. */
  allocated: Micros;
  /** Total charged so far, across all allocations. */
  spent: PriceSplit;
  policy: ProjectPolicy;
  createdAt: IsoTime;
}

// ---------------------------------------------------------------- members and teams

export const MEMBER_STATUSES = ["invited", "active", "removed"] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

export interface Member {
  id: MemberId;
  projectId: ProjectId;
  /** Null until the invitation is accepted. */
  userId: UserId | null;
  email: string;
  name: string | null;
  role: ProjectRole;
  status: MemberStatus;
  teamId: TeamId | null;
  allocationId: AllocationId;
  createdAt: IsoTime;
}

export interface Team {
  id: TeamId;
  projectId: ProjectId;
  name: string;
  /** How many members (not removed) the team has; list them with listMembers?teamId=. */
  memberCount: number;
  allocationId: AllocationId;
  createdAt: IsoTime;
}

// ---------------------------------------------------------------- allocations and spend

export type AllocationHolder = { kind: "member"; memberId: MemberId } | { kind: "team"; teamId: TeamId };

/** A sub-budget. Each machine is charged to exactly one allocation, chosen at start. */
export interface Allocation {
  id: AllocationId;
  projectId: ProjectId;
  holder: AllocationHolder;
  /** The amount granted (total price, provider + margin). */
  amount: Micros;
  updatedAt: IsoTime;
}

/** The spend meter for one allocation. remaining = amount - spent.total - reserved. */
export interface SpendMeter {
  allocationId: AllocationId;
  holder: AllocationHolder;
  amount: Micros;
  spent: PriceSplit;
  /** Held back for the final save of running machines. */
  reserved: Micros;
  remaining: Micros;
  /** The sum over this allocation's running machines. */
  currentRatePerHour: PriceSplit;
  storage: { usedBytes: number; quotaBytes: number };
  /** The last ledger minute included. */
  asOf: IsoTime;
  /**
   * Set exactly when the holder is a team: who is spending. One line per member who has
   * spent from this allocation or is running on it, former members included, marked so.
   * Non-compute entries go in `other`; the members' spent plus `other` equals spent.total.
   */
  members?: MemberSpend[];
  other?: Micros;
}

export interface MemberSpend {
  memberId: MemberId;
  /** No longer in this team (moved or removed); their spend stays here. */
  former: boolean;
  /** Total price, provider + margin. */
  spent: Micros;
  /** Their machines running on this allocation now. */
  running: Array<{ machineId: MachineId; gpuType: GpuTypeId; gpuCount: number }>;
}

export const LEDGER_ENTRY_KINDS = ["compute", "storage", "egress", "adjustment"] as const;
export type LedgerEntryKind = (typeof LEDGER_ENTRY_KINDS)[number];

/** One ledger row. Compute entries are per machine per minute, and idempotent on that pair. */
export interface LedgerEntry {
  id: LedgerEntryId;
  orgId: OrgId;
  projectId: ProjectId;
  allocationId: AllocationId;
  kind: LedgerEntryKind;
  machineId: MachineId | null;
  provider: ProviderId | null;
  /** The start of the period charged (a UTC minute for compute). */
  periodStart: IsoTime;
  seconds: number;
  /** The provider's rate when the entry was made. */
  providerCostPerHour: Micros | null;
  marginBps: BasisPoints;
  amount: PriceSplit;
  note: string | null;
  createdAt: IsoTime;
}

/** GET /v1/projects/:projectId/spend.csv?by=... */
export const SPEND_CSV_GROUPINGS = ["member", "team", "day"] as const;
export type SpendCsvGrouping = (typeof SPEND_CSV_GROUPINGS)[number];

// ---------------------------------------------------------------- prices and quotes

/** A GPU type as a member sees it in a project: the cheapest allowed offer's price. */
export interface PriceListItem {
  gpuType: GpuTypeId;
  gpuCount: number;
  gpuMemoryGb: number;
  /** Per hour, provider + margin, for the cheapest allowed offer with stock. */
  pricePerHour: PriceSplit | null;
  stock: StockLevel;
}

export interface PricedOffer {
  provider: ProviderId;
  gpuType: GpuTypeId;
  gpuCount: number;
  dataCenter: string;
  country: CountryCode;
  pricePerHour: PriceSplit;
  stock: StockLevel;
}

/**
 * In precedence order: when several apply, a quote reports the first. "policy" covers a
 * GPU type, provider or locality the project doesn't allow, and chargeTo "team" without a
 * team allocation. "credentialUnusable": offers on a provider whose organization key is
 * paused (see ProviderPause) are dropped, and every allowed offer was dropped that way; it
 * comes before "noCapacity" because it says why no offers remain.
 */
export const QUOTE_REFUSALS = [
  "projectNotStarted",
  "projectEnded",
  "policy",
  "priceCap",
  "credentialUnusable",
  "noCapacity",
  "concurrencyCap",
  "allocationTooLow",
] as const;
export type QuoteRefusal = (typeof QUOTE_REFUSALS)[number];

/**
 * Why an offer falls outside the project's policy, in the order a quote checks them; the
 * first that applies is reported.
 */
export const OFFER_MISSES = [
  "gpuCount",
  "gpuTooSmall",
  "gpuTooLarge",
  "gpuTypeNotAllowed",
  "providerNotAllowed",
  "locality",
  "overPrice",
  "noStock",
] as const;
export type OfferMiss = (typeof OFFER_MISSES)[number];

export interface QuoteRequest {
  /** Absent: intent first, across every allowed type, with gpuCount 1 unless given. */
  gpuType?: GpuTypeId;
  gpuCount?: number;
  /** Charge a team's allocation instead of the member's own. */
  chargeTo?: "member" | "team";
}

export interface Quote {
  /** The requested type; for an intent-first quote, the first offer's type, or null with none. */
  gpuType: GpuTypeId | null;
  gpuCount: number;
  /** Allowed offers, cheapest first; placement tries them in this order. At most 3 when intent first. */
  offers: PricedOffer[];
  /**
   * Set exactly on an intent-first quote: the cheapest offer outside the policy with its
   * reason, or null when there is none. Never a sold-out or wrong-count offer.
   */
  outside?: { offer: PricedOffer; reason: OfferMiss } | null;
  allocationId: AllocationId | null;
  remaining: Micros;
  /** What a start needs at the cheapest offer: minStartMinutes plus the final-save reserve. */
  requiredToStart: Micros | null;
  canStart: boolean;
  /** Set exactly when canStart is false. */
  reason?: QuoteRefusal;
  /**
   * Set exactly when reason is "credentialUnusable": the paused provider, the first in
   * PROVIDER_IDS order when several are.
   */
  reasonProvider?: ProviderId;
}

// ---------------------------------------------------------------- machines

export const MACHINE_STATES = ["starting", "running", "saving", "stopping", "stopped", "failed", "deleted"] as const;
/**
 * starting: placed and booting. running: the agent is enrolled. saving: the final save
 * before a stop (a "Save now" while running shows only in `save`). stopping: the
 * provider is stopping it. stopped: no provider cost accrues. failed: it never started
 * or the provider lost it. deleted: gone, kept for the record.
 */
export type MachineState = (typeof MACHINE_STATES)[number];

/** Allowed transitions; anything else is a bug or a race to refuse. */
export const MACHINE_TRANSITIONS: Readonly<Record<MachineState, readonly MachineState[]>> = Object.freeze({
  starting: ["running", "stopping", "failed"],
  running: ["saving", "stopping", "failed"],
  saving: ["stopping", "failed"],
  stopping: ["stopped", "failed"],
  stopped: ["starting", "deleted"],
  failed: ["stopping", "deleted"],
  deleted: [],
});

export function canTransition(from: MachineState, to: MachineState): boolean {
  return MACHINE_TRANSITIONS[from].includes(to);
}

/** States in which the provider may be charging us, so the ledger accrues. */
export const ACCRUING_STATES: readonly MachineState[] = ["starting", "running", "saving", "stopping"];

export const STOP_REASONS = [
  "user",
  "idle",
  "maxSession",
  "budget",
  "watchdog",
  "provider",
  "manager",
  "projectEnded",
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

/**
 * Why a machine never started (it is then failed, with stoppedAt when charging ended):
 * createDeadline, the provider didn't have it running in time; podExited, its container exited
 * before it was ready; providerRefused, the provider refused to create it; setupFailed, its setup was never
 * completed (it didn't enroll in time, or control couldn't verify that it ran or finish recording it).
 * Control maps them from its launch record's terminate_reason: create-deadline and pod-exited by name;
 * providerRefused only from a record that says the provider itself refused the create (control has none
 * yet: its create-failed is written both for a refusal and for a create the provider took whose id or
 * accrual couldn't be saved, so it can't tell them apart and never blames the provider); and setupFailed
 * for create-failed, duplicate-name (a lost create found more than once), connect-deadline,
 * eradication-failed, provider-facts, and second-enroll before that incarnation ran. What ends a machine
 * that was already running is a stop, not a start failure: sign-failed (it comes after enrollment), a
 * second-enroll replay after it ran, and member-stop, abort, hard-stop, max-session and heartbeat-lost.
 * stopReason carries it. A stop that ends a machine still starting (a budget hard-stop before it enrolled)
 * leaves it failed with no start failure, and stopReason says why.
 */
export const START_FAILURES = ["createDeadline", "podExited", "providerRefused", "setupFailed"] as const;
export type StartFailure = (typeof START_FAILURES)[number];

export function isStartFailure(x: unknown): x is StartFailure {
  return typeof x === "string" && (START_FAILURES as readonly string[]).includes(x);
}

export interface SaveStatus {
  /**
   * restoring: the host restoring the member's home at start (progress as it goes); awaiting_key: waiting for the
   * member's device to unlock it. A failed restore is failed, with error "restoring".
   */
  state: "idle" | "saving" | "failed" | "restoring" | "awaiting_key";
  lastSavedAt: IsoTime | null;
  /** bytesTotal is null while the total is unknown. */
  progress: { bytesDone: number; bytesTotal: number | null } | null;
  error: string | null;
  snapshotId: SnapshotId | null;
}

export interface Machine {
  id: MachineId;
  projectId: ProjectId;
  /** The member who started it. */
  memberId: MemberId;
  /** The one allocation it is charged to. */
  allocationId: AllocationId;
  gpuType: GpuTypeId;
  gpuCount: number;
  provider: ProviderId;
  dataCenter: string;
  pricePerHour: PriceSplit;
  state: MachineState;
  /** Increments on every start; machine-scoped tokens of an older incarnation are dead. */
  incarnation: number;
  /** Set once it has stopped (or failed). */
  stopReason: StopReason | null;
  /** True when it stopped before the final save was confirmed. */
  finalSaveIncomplete: boolean;
  /**
   * While its FIRST final save didn't finish by its deadline: until when its pod is kept running (billed at its
   * rate) so a retried save ("save now") can still keep its files; a skip, a completed retry or this time ends it.
   * Null otherwise.
   */
  saveHeldUntil: IsoTime | null;
  /**
   * Where a start is (G13r): provisioning (the pod not yet running), booting (running, its agent not yet enrolled),
   * installing (enrolled, installing the agent host at boot, before the home), awaiting_key (enrolled, waiting for the
   * member's device to unlock the home), restoring (enrolled, restoring the home). Null once it's ready, or not
   * starting. The machine isn't ready while installing, awaiting_key or restoring, whatever its state (these run after
   * enroll, so usually running).
   */
  startStage: "provisioning" | "booting" | "installing" | "awaiting_key" | "restoring" | null;
  /** Only while restoring: whole percent 0..100 of the restore, or null when its total isn't known yet. */
  restorePercent: number | null;
  /** Set when it never started (state failed); null otherwise. */
  startFailure: StartFailure | null;
  /**
   * The team folder (layout C, 0050), null when the member is in no team with a repository, or the launch doesn't save
   * the team folder. access: write while this machine holds the team's lease, else read. holder: the name of the member
   * whose machine holds it, only for a reader (null for the writer, or with no holder). state: the agent's report.
   * readOnlySince: when a manager broke this machine's lease (its changes since are kept in the home at its stop).
   * rescued: the stop copied unsaved team edits into the home (~/team.unsaved-<date>).
   */
  team: {
    access: "write" | "read";
    holder: string | null;
    state: "restoring" | "restored" | "restore_failed" | "save_failed" | null;
    readOnlySince: IsoTime | null;
    rescued: boolean;
  } | null;
  save: SaveStatus;
  /** Charged so far by this machine. */
  spent: PriceSplit;
  createdAt: IsoTime;
  startedAt: IsoTime | null;
  stoppedAt: IsoTime | null;
  /** When the max session length stops it, if it is still running. */
  maxSessionEndsAt: IsoTime | null;
  /**
   * Whether the machine is ready (running, enrolled, its home restored). Read by no UI since the GPU UI's terminal and
   * Jupyter left (Dec 7); both happen in Sagebrush's hosts frontend. jupyterAvailable is always false (control's
   * JUPYTER_PATH). Both fields go when the "Open in Sagebrush" card lands.
   */
  terminalAvailable: boolean;
  jupyterAvailable: boolean;
  error: string | null;
  /**
   * The host's pairing code while it waits for the member's approval in their own fleet (host.ts); null
   * otherwise, and always null to anyone but the machine's own member (staff see paired: false only).
   */
  pairing: MachinePairing | null;
  /** True once the agent reports the pod paired, for this incarnation. */
  paired: boolean;
  /** The name its host takes in the member's fleet (hostNameFor): the card shows this same string. */
  hostName: string | null;
  /**
   * The paired host's id in the member's fleet (its host key fingerprint, as the host reported it with its code), for
   * the hosts page's link to this one host: only once paired at this incarnation, while the machine runs, and only to
   * its own member; null otherwise. Not a secret (the code is), but nobody else needs it.
   */
  hostId: string | null;
  /**
   * Where its sshd is reached (the terminal fallback: `ssh -p <port> sagebrush@<host>`), once the provider reports it
   * AND the deployment's pods run sshd; null otherwise. Today it is always null: product pods run no sshd yet (control's
   * SSH_ENDPOINT_SHOWN is off), though the provider's mapping is recorded.
   */
  sshEndpoint: SshEndpoint | null;
}

export interface StartMachineRequest {
  gpuType: GpuTypeId;
  gpuCount?: number;
  chargeTo?: "member" | "team";
  /** Refuse if the best offer is above this total per hour (the member saw a quote). */
  maxPricePerHour?: Micros;
}

export interface StopMachineRequest {
  /** Default true: save first, then stop. A manager may skip the save. */
  save?: boolean;
}

// ---------------------------------------------------------------- agent

export const AGENT_MODES = ["container", "vm"] as const;
export type AgentMode = (typeof AGENT_MODES)[number];

/**
 * The machine asserts no provider: control knows it from the boot token's record (the
 * launch bound it), and the launcher can't know it.
 */
/**
 * The Retry-After (seconds) control sends with an enroll's notReady. Every other refusal is the one
 * fixed 403 (forbidden), which is final for that boot token.
 */
export const ENROLL_RETRY_AFTER_SECONDS = 5;

export interface AgentEnrollRequest {
  bootToken: string;
  agentVersion: string;
  /** Lowercase hex SHA-256 of the agent; must equal the pin control put in this launch. */
  agentSha256: string;
  /**
   * VM mode: absent. The VM can't know its provider instance id (its boot script is rendered
   * before the create), so control uses the id bound to the boot token's launch, and refuses a
   * request that carries one. Container mode: as the container design says.
   */
  providerMachineId?: string | null;
  mode: AgentMode;
  /**
   * The launcher's credential-eradication checks. In container mode, enroll is refused
   * and the machine terminated unless ok is true. There is no re-enroll in container mode.
   */
  eradication: { ok: boolean; checks: Array<{ name: string; ok: boolean }> };
  gpu: { name: string; count: number; memoryMiB: number } | null;
  hostname: string;
  /** VM mode only (and required there): the second gate run's report, canonical (see parseGateReport). */
  gate?: VmGateReport;
}

/**
 * The VM gate's failure words: a closed list, the same as the gate's own (vmgate.WORDS),
 * pinned by a shared fixture that both sides test against. Sorted.
 */
export const VM_GATE_WORDS = [
  "agent-active", "authorized-keys", "config-drive", "console-login", "container-runtime", "credential-shape",
  "gate-budget", "imds", "known-value", "listener-22", "listener-loopback", "listener-public", "mount-crossing",
  "password", "process", "process-churn", "provider-agent", "ssh-running", "ssh-unit", "sudo", "unreadable", "user-session",
] as const;
export type VmGateWord = (typeof VM_GATE_WORDS)[number];

/**
 * What the gate printed, as the machine reports it: the machine's own claim about its
 * in-guest state, never evidence against a hostile guest.
 */
export interface VmGateReport {
  v: 1;
  pass: boolean;
  fail: VmGateWord[];
}

/**
 * The report if it is canonical, else null: exactly the keys v, pass and fail; v is 1;
 * fail is sorted, without duplicates, every word known; pass is true exactly when fail is
 * empty. So one report has one spelling. (An array has no such keys; a longer `fail` than the
 * vocabulary can't be sorted, distinct and known.)
 */
export function parseGateReport(x: unknown): VmGateReport | null {
  if (typeof x !== "object" || x === null) return null;
  const o = x as Record<string, unknown>;
  if (Object.keys(o).sort().join(",") !== "fail,pass,v") return null;
  if (o.v !== 1 || typeof o.pass !== "boolean" || !Array.isArray(o.fail)) return null;
  const fail = o.fail as unknown[];
  for (let i = 0; i < fail.length; i++) {
    const w = fail[i];
    if (typeof w !== "string" || !(VM_GATE_WORDS as readonly string[]).includes(w)) return null;
    if (i > 0 && !((fail[i - 1] as string) < w)) return null;
  }
  if (o.pass !== (fail.length === 0)) return null;
  return { v: 1, pass: o.pass, fail: [...fail] as VmGateWord[] };
}

/**
 * VM mode (draft 5): the launcher's one announce, from the VM's own IPv4, after its local
 * gate. Exactly these keys. A refusal of any kind is one fixed 403; a second announce
 * terminates the machine.
 */
export interface AgentAnnounceRequest {
  machineId: MachineId;
  /** The launch's single-use nonce (16 random bytes, base64url, from user_data). */
  nonce: string;
  /** SHA-256 (lowercase hex) of the exact UTF-8 bytes of the VM-mode boot script the VM received. */
  bootScriptSha256: string;
}
export const ANNOUNCE_NONCE_PATTERN = /^[A-Za-z0-9_-]{22}$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface AgentAnnounceResponse {
  /** Single use, for enroll, within 120 s. */
  bootToken: string;
  expiresAt: IsoTime;
}

/**
 * The container agent's eradication checks, by name, in its order (sbgpu_agent/eradication.py
 * CHECKS; the machine package's agent test pins that list to this one). A container enroll's
 * eradication.checks is exactly these, in this order.
 */
export const AGENT_ERADICATION_CHECKS = ["env", "processes", "files", "ssh"] as const;

/** Closed list: the machine never sends free text here. */
export const AGENT_ABORT_REASONS = ["env-not-clean", "extra-process", "key-file", "ssh-access", "other"] as const;
export type AgentAbortReason = (typeof AGENT_ABORT_REASONS)[number];

/**
 * The executables an abort's diagnostic may name (the extra-process check, SEC D2, Dec 8): resolved paths, as
 * readlink(/proc/N/exe) gives them. Anything else is "unknown"; a readlink error is "unreadable". A closed list: the
 * machine never sends a path of its own choosing. The agent's copy is pinned to this one by its test.
 */
export const AGENT_DIAGNOSTIC_EXES = [
  "/sbin/docker-init", "/usr/bin/docker-init", "/usr/sbin/docker-init", "/dev/init", "/sbin/tini", "/usr/bin/tini", "/usr/local/bin/tini",
  "/usr/bin/dumb-init", "/usr/local/bin/dumb-init", "/usr/bin/dash", "/bin/dash", "/usr/bin/bash", "/bin/bash", "/usr/bin/bash.real",
  "/usr/bin/env", "/usr/bin/python3.10", "/usr/bin/python3.11", "/usr/bin/python3.12", "/usr/bin/python3.13", "/usr/local/bin/python3",
  "/usr/local/bin/python3.12", "/usr/bin/sleep", "/usr/bin/tail", "/usr/bin/nvidia-smi", "/usr/sbin/sshd", "/usr/sbin/nginx",
  "/usr/bin/curl", "/usr/bin/tar", "/usr/bin/xz", "/usr/bin/sha256sum", "/usr/bin/flock", "/usr/bin/ttyd", "/usr/local/bin/ttyd",
  "/usr/sbin/cron", "/usr/bin/sudo", "unknown", "unreadable",
] as const;
export type AgentDiagnosticExe = (typeof AGENT_DIAGNOSTIC_EXES)[number];
/** At most this many processes are counted, and this many distinct executables named. */
export const AGENT_DIAGNOSTIC_MAX_OTHERS = 64;
export const AGENT_DIAGNOSTIC_MAX_EXES = 8;

/** Why the processes check failed, in closed form (report only: the check aborts as before; SEC D1-D3). */
export interface AgentAbortDiagnostic {
  /** Whether the agent is PID 1. */
  pid1: boolean;
  /** PID 1's executable (the agent's own when it is PID 1). */
  pid1_exe: AgentDiagnosticExe;
  /** How many other processes there are, capped at AGENT_DIAGNOSTIC_MAX_OTHERS. */
  others: number;
  /** Their executables, distinct, at most AGENT_DIAGNOSTIC_MAX_EXES. */
  exes: AgentDiagnosticExe[];
  /**
   * Only when PID 1 is unexplained (SEC P1-P2 and A5, Dec 8): pid1_exe "unknown", or AGENT_PID1_INIT_EXE whose bytes
   * didn't match the agent's pinned list. Then both: the sha256 of PID 1's binary CONTENTS (64 lowercase hex), and its
   * basename when it matches AGENT_DIAGNOSTIC_PID1_BASE (and isn't "." or ".."), else "unknown". Never a directory,
   * the bytes, argv or environment. The agent omits both when the bytes couldn't be hashed.
   */
  pid1_exe_sha256?: string;
  pid1_exe_base?: string;
}
/** The one PID 1 the agent may allow above it, by path and pinned content sha (SEC A1; RunPod's --init). */
export const AGENT_PID1_INIT_EXE = "/usr/sbin/docker-init";
/** The shape of a diagnostic's pid1_exe_base (SEC P2). */
export const AGENT_DIAGNOSTIC_PID1_BASE = /^[a-z0-9._-]{1,32}$/;

/**
 * The ssh check's diagnostic (SEC, Dec 9), only with reason "ssh-access": which sub-check failed, by the home's class
 * (root's /root, or any other passwd home) and counts. Never a path, a name, a key or a file's contents.
 */
export interface AgentSshDiagnostic {
  ssh: {
    /** An sshd process (by name or executable). */
    sshd: boolean;
    /** A socket of any kind on local port 22. */
    port22: boolean;
    /** Homes holding a non-empty or non-regular authorized_keys or authorized_keys2: root's, others'. */
    keys_root: number;
    keys_other: number;
    /** Homes whose .ssh walk crosses into another mount: root's, others'. */
    mount_root: number;
    mount_other: number;
    /** A home that couldn't be read. */
    unreadable: boolean;
  };
}
/** The cap on each of the ssh diagnostic's counts. */
export const AGENT_SSH_DIAGNOSTIC_MAX = 64;

/** Uses up the boot token; control terminates the machine at once. */
export interface AgentAbortRequest {
  bootToken: string;
  reason: AgentAbortReason;
  /** Optional, untrusted: control drops the whole of it if anything is off its shape (the ssh form only with ssh-access). */
  diagnostic?: AgentAbortDiagnostic | AgentSshDiagnostic;
}

export interface AgentEnrollResponse {
  machineId: MachineId;
  agentToken: string;
  agentTokenExpiresAt: IsoTime;
  incarnation: number;
  relayUrl: string;
  heartbeatSeconds: number;
  idle: { minutes: number; gpuUtilThresholdPct: number };
  maxSessionEndsAt: IsoTime;
  setupScript: string | null;
  workspace: { restore: boolean };
  /**
   * Always null (host.ts): the agent derives the host's machine-id from machineId above, the same across
   * the machine's incarnations; machineId is also the stable key for its host binding and repo.
   */
  hostMachineId: null;
  /** The member's own fleet the host pairs with (host.ts); null when they have none set. */
  fleet: Fleet | null;
  /** The member's SSH public keys for ~/.ssh/authorized_keys (host.ts), as of this enroll. */
  sshPublicKeys: string[];
  /**
   * The host's name in the member's fleet (`sagebrush-agent host --user pair --name`), the same string the GPU card shows
   * (Machine.hostName): built by control from the machine id, never from the request; null if it can't fit
   * HOST_NAME_PATTERN, and then the host's own hostname default applies.
   */
  hostName: string | null;
  /**
   * The host's ways in that only control can know (the provider's URL for this pod), for host.json's "candidates":
   * built by control from the launch record, never from the request; empty where the provider gives none (VM mode, or a
   * pod id control can't vouch for). The agent copies them only when every entry has exactly this shape.
   */
  candidates: WayInCandidate[];
}

/** One way in to a host: a wss URL, host and port only (no path, query, userinfo or fragment). */
export interface WayInCandidate {
  kind: "url";
  addr: string;
}
/** At most this many candidates in an enroll answer (the agent's bound too). */
export const WAY_IN_MAX_CANDIDATES = 16;
/** The host's one listener's port on a container machine (the agent's host.json LISTEN, RunPod's "7780/http"). */
export const HOST_LISTENER_PORT = 7780;

/**
 * A fleet host name the agent passes to `--name`: pair.mjs's NAME rule (^[a-z0-9-]{1,32}$) with a leading letter or
 * digit, so it never reads as a flag. The agent's copy is pinned to this one by its contract test.
 */
export const HOST_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * A machine's host name: "gpu-" and the first 8 characters of its id's random part (ids are lowercase base32); null
 * for anything that isn't a well-formed machine id (isId: the prefix, the length, the alphabet; Codex on #880).
 */
export function hostNameFor(machineId: string): string | null {
  if (!isId("machine", machineId)) return null;
  // ("gpu-" and 8 lowercase letters or digits always fits HOST_NAME_PATTERN: the test pins it)
  return `gpu-${machineId.slice(machineId.indexOf("_") + 1, machineId.indexOf("_") + 9)}`;
}

export const AGENT_COMMAND_OPS = ["save", "stop", "stop-after-save", "revoke"] as const;
export type AgentCommandOp = (typeof AGENT_COMMAND_OPS)[number];

export interface AgentCommand {
  id: CommandId;
  op: AgentCommandOp;
}

export interface AgentHeartbeatRequest {
  incarnation: number;
  uptimeS: number;
  activity: {
    lastTerminalInputAt: IsoTime | null;
    lastJupyterActivityAt: IsoTime | null;
    gpuUtilPct: number | null;
    gpuMemUsedMiB: number | null;
  };
  idleSince: IsoTime | null;
  /**
   * measuredBytesPerSecond: the agent's own rate over its last completed save, optional. Control takes a finite
   * value from 1 B/s to 10 GB/s and ignores anything else; it only ever lowers the assumed rate below the floor, so
   * it can only lengthen this member's own final-save reserve, within the hour (as dirtyBytes can).
   */
  save: SaveStatus & { dirtyBytes: number; measuredBytesPerSecond?: number };
  /** The host install at boot (0049): only on a launch that requires it; a VM's is refused. */
  setup?: { state: "installing" | "done" | "failed"; step: string; error: string | null; detail: string | null };
  /** The team folder (0050): its state, and whether the stop copied unsaved team edits into the home; a VM's is refused. */
  team?: { state: "restoring" | "restored" | "restore_failed" | "save_failed"; rescued: boolean };
}

export interface AgentHeartbeatResponse {
  /** A fresh agent token, sent before the current one expires. */
  agentToken?: string;
  agentTokenExpiresAt?: IsoTime;
  commands: AgentCommand[];
}

export interface AgentWorkspaceTokenResponse {
  token: string;
  expiresAt: IsoTime;
  gatewayUrl: string;
}

/**
 * Provisioning the machine's one member (classroom GPU; enrollment design r11, remote-compute's PROVISIONED r2).
 * After enroll, the agent asks for the member's single-use `sagebrush remote --provisioned` token, hands it to the
 * daemon through the handoff the enrollment design (r11) allows, a private handoff file or an inherited FD (this
 * agent uses a pipe's FD), unlinked or closed before the daemon's first request, and never in argv, the environment,
 * user data or a log; and it reports how that went on the same route.
 *
 * Every request names the handoff it is about: `handoff` is the latest handoff the agent holds (1..3), or null when
 * it holds none. Handoffs are numbered per machine incarnation, and control records each one bound to (machine,
 * incarnation, member, n) before answering it.
 * - `report: null` asks for a token. With `handoff: null` (none held, or a lost answer) or the latest handoff,
 *   control mints handoff n+1. Minting n+1 kills handoff n's token first: its record is marked dead, and the remote
 *   side's redemption refuses a dead token (the hub's revoke is remote-compute's, not this route's).
 * - `{outcome: "refused" | "unknown" | "token-used"}` with `handoff: n` says handoff n's token didn't enroll (the
 *   daemon's exit 10, 11 or 13). Only the latest handoff, not yet acked, is reported on; control then mints n+1. A
 *   token is never re-sent.
 * - `{outcome: "enrolled", remoteId}` with `handoff: n` acks the daemon's remote id for the latest handoff: once,
 *   and idempotent (the same handoff and id again are accepted; another id is refused). The answer is
 *   `{kind: "enrolled", remoteId}`.
 *
 * Refusals, so the agent can tell "stop, and wait to be replaced or ended" from "retry":
 * - `invalidState` (409): the machine isn't enrolled (its eradication checks or gate not passed), is terminating, or
 *   its member is no longer active (removed; a member moved to another team keeps their machine); a stale handoff
 *   (not the latest); any report after the enrolled ack but the same ack again; an ack with another remote id; or a
 *   mint past AGENT_PROVISION_HANDOFFS. The agent stops; control replaces or ends the machine.
 * - `unauthenticated` (401) or `forbidden` (403): the Worker refused the agent token itself before the handler ran
 *   (the machine is starting, stopping or gone, or the token expired). The agent stops, exactly as for invalidState.
 * - `badRequest` (400): the body isn't exactly this shape. The agent stops.
 * - A network failure or a 5xx: the agent may retry the same request, with what that means for each report:
 *   - `report: null` with `handoff: null`: a retry after a lost answer mints the next handoff, spending one of the
 *     three (the answer that was lost carried a token the agent never saw, and that token dies with the new mint);
 *   - `report: null` with `handoff: n`: if its first try was answered, n+1 was minted, so n is stale and the retry is
 *     refused (invalidState); the agent stops. Control never mints n+2 on it (that would kill the n+1 token);
 *   - the enrolled ack: a retry is the same ack again, which is accepted;
 *   - a failure report: if its first try was answered, control has minted n+1, so the retry on n is stale and refused
 *     (invalidState); the agent then stops and the machine is replaced. That can't be avoided: a single-use token is
 *     never re-sent, a late duplicate can't be told from a retry, and minting n+2 would kill the n+1 token the daemon
 *     may be using.
 */
export type AgentProvisionRequest =
  /** Asks for a token: `handoff` is the latest handoff the agent holds, or null for none. */
  | { incarnation: number; handoff: number | null; report: null }
  /** Reports on handoff `handoff` (always a number with a report). */
  | { incarnation: number; handoff: number; report: { outcome: "enrolled"; remoteId: string } | { outcome: AgentProvisionFailure } };
export const AGENT_PROVISION_FAILURES = ["refused", "unknown", "token-used"] as const;
export type AgentProvisionFailure = (typeof AGENT_PROVISION_FAILURES)[number];
/** Token handoffs per machine incarnation, the first included. */
export const AGENT_PROVISION_HANDOFFS = 3;
/** A remote id as the daemon prints it. */
export const REMOTE_ID_PATTERN = /^r[A-Za-z0-9_-]{1,127}$/;
/** The longest provisioned token the agent hands over (the daemon refuses more). */
export const PROVISION_TOKEN_MAX_BYTES = 4096;

function isHandoff(x: unknown): x is number {
  return typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= AGENT_PROVISION_HANDOFFS;
}

/** The request if it is exactly AgentProvisionRequest's shape (see there), else null (control answers badRequest). */
export function parseProvisionRequest(x: unknown): AgentProvisionRequest | null {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  if (Object.keys(o).sort().join(",") !== "handoff,incarnation,report") return null;
  if (typeof o.incarnation !== "number" || !Number.isSafeInteger(o.incarnation) || o.incarnation < 1) return null;
  if (o.handoff !== null && !isHandoff(o.handoff)) return null;
  const r = o.report;
  if (r === null) return { incarnation: o.incarnation, handoff: o.handoff, report: null };
  if (o.handoff === null || typeof r !== "object" || Array.isArray(r)) return null;
  const rep = r as Record<string, unknown>;
  const keys = Object.keys(rep).sort().join(",");
  if (rep.outcome === "enrolled") {
    if (keys !== "outcome,remoteId" || typeof rep.remoteId !== "string" || !REMOTE_ID_PATTERN.test(rep.remoteId)) return null;
    return { incarnation: o.incarnation, handoff: o.handoff, report: { outcome: "enrolled", remoteId: rep.remoteId } };
  }
  if (keys !== "outcome" || !(AGENT_PROVISION_FAILURES as readonly unknown[]).includes(rep.outcome)) return null;
  return { incarnation: o.incarnation, handoff: o.handoff, report: { outcome: rep.outcome as AgentProvisionFailure } };
}

/**
 * Exactly one of two answers, and a parser (control's and the agent's) accepts nothing else: a token for a handoff
 * (to `report: null`, or a failure report), with `handoff` in 1..AGENT_PROVISION_HANDOFFS and `token` a non-empty
 * string of at most PROVISION_TOKEN_MAX_BYTES UTF-8 bytes; or the enrolled ack, echoing the remote id. No other key,
 * and neither alternative's keys on the other.
 */
export type AgentProvisionResponse =
  | { kind: "token"; token: string; handoff: number }
  | { kind: "enrolled"; remoteId: string };

/** The response if it is exactly one of AgentProvisionResponse's alternatives (see there), else null. */
export function parseProvisionResponse(x: unknown): AgentProvisionResponse | null {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(",");
  if (o.kind === "enrolled") {
    if (keys !== "kind,remoteId" || typeof o.remoteId !== "string" || !REMOTE_ID_PATTERN.test(o.remoteId)) return null;
    return { kind: "enrolled", remoteId: o.remoteId };
  }
  if (o.kind !== "token" || keys !== "handoff,kind,token") return null;
  const { token, handoff } = o;
  if (!isHandoff(handoff)) return null;
  if (typeof token !== "string" || token.length === 0 || new TextEncoder().encode(token).length > PROVISION_TOKEN_MAX_BYTES) return null;
  return { kind: "token", token, handoff };
}

export interface AgentSaveStatusRequest {
  incarnation: number;
  /** The command this answers, or null for a periodic save. */
  commandId: CommandId | null;
  save: SaveStatus;
}
