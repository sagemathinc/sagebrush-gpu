// The storage data plane's control contract (design r2, SEC DESIGN CLEAR with S1-S6, and SEC's P1-P4 on
// the control side): the credentials an agent gets to save and restore its member's home, and the only
// keys anything builds in the bucket.
//
// - One bucket per environment. A machine's saved work is under its own prefix,
//   p/<project>/m/<member>/<machine>/, with no team in it (S6: a team move would strand the data; the team
//   stays in control's metadata). One machine, one repo, one writer (Dec 2 ruling): a member's two
//   machines have separate homes and repos, and a machine runs on at most one pod at a time.
// - An agent asks for credentials on POST /v1/agent/storage-credentials, for one purpose, at its
//   machine's incarnation. Control mints them only after checking the machine's state for that
//   purpose (S4, P4), scoped to that member's prefix, and never for another purpose: a final save's
//   credentials aren't a periodic save's.
// - A restore reads and lists, and can't write (P1). A save and a final save also write, and never delete (the
//   G3b ruling, Dec 3). Forget (delete) is its own purpose, which control refuses to mint until there's a prune
//   design; storage grows until then. The missing delete bounds only object removal, not what a pod can destroy:
//   a put overwrites (R2 keeps no versions), and the bucket lock stops overwrites only for its retention (7 days).
//   Once a repository is older than the bucket lock's retention, a pod holding a save credential can overwrite
//   keys/ or config and make ALL of its backups unreadable (every snapshot is encrypted under the key in keys/).
//   That is accepted for the pilot (the F1 ruling, Dec 3: the pod is the user's own; nothing is cross-user).
//   The follow-up that restores "backups younger than the lock survive" is the escrow of keys/ and config where
//   no pod credential reaches (sagebrush-gpu#241).
// - Scoped to the backup engine's (rustic's) layout under the machine's prefix: data/ (packs), index/,
//   snapshots/, keys/ and the config object, nothing else (storageLayout); rustic takes no locks.
// - Credentials live 15 minutes and are refreshed before each PUT; a final save's live as long as the
//   final-save reserve, at most an hour. With no per-credential revocation, the TTL is the bound (S4).

import { isId, type MachineId, type MemberId, type ProjectId, type SnapshotId, type TeamId } from "./ids.ts";
import type { IsoTime } from "./time.ts";

export const STORAGE_PURPOSES = Object.freeze(["restore", "save", "final", "forget"] as const);
export type StoragePurpose = (typeof STORAGE_PURPOSES)[number];

/** What a credential allows, by S3 operation. */
export const STORAGE_ACTIONS = Object.freeze(["get", "head", "list", "put", "delete"] as const);
export type StorageAction = (typeof STORAGE_ACTIONS)[number];

/**
 * Each purpose's actions (the backup engine's S3 operations): a restore reads and lists (config, keys,
 * index, snapshots, ranged packs); a save and a final save also write, never delete (the G3b ruling); a
 * forget lists, reads and deletes (old snapshots, repacked packs and index), and isn't minted yet.
 */
export const STORAGE_PURPOSE_ACTIONS: Readonly<Record<StoragePurpose, readonly StorageAction[]>> = Object.freeze({
  restore: Object.freeze(["get", "head", "list"] as const),
  save: Object.freeze(["get", "head", "list", "put"] as const),
  final: Object.freeze(["get", "head", "list", "put"] as const),
  forget: Object.freeze(["get", "list", "delete"] as const),
});

/**
 * The machine states each purpose is minted in, at the asking incarnation (S4), within what the agent
 * token itself admits (starting, running or saving, with the launch enrolled; tokens.ts): a restore while
 * running, before the member's session opens; a periodic save only while running; a final save only while
 * saving, the final save before a stop; a forget in none (not minted until there's a prune design). Anything
 * else is refused: a stopping machine (its launch is already marked to end), an ended or revoked one.
 */
export const STORAGE_PURPOSE_STATES: Readonly<Record<StoragePurpose, readonly ("running" | "saving")[]>> = Object.freeze({
  restore: Object.freeze(["running"] as const),
  save: Object.freeze(["running"] as const),
  final: Object.freeze(["saving"] as const),
  forget: Object.freeze([] as const),
});

/** A restore's or a periodic save's credential lifetime. */
export const STORAGE_CREDENTIAL_TTL_MS = 15 * 60_000;
/** A final save's credential lives as long as the final-save reserve, at most this. */
export const STORAGE_FINAL_TTL_MAX_MS = 60 * 60_000;
/** The agent asks again once its credential has less than this left, before each PUT. */
export const STORAGE_REFRESH_MARGIN_MS = 60_000;

/** POST /v1/agent/storage-credentials. */
export interface AgentStorageCredentialsRequest {
  incarnation: number;
  purpose: StoragePurpose;
}

/**
 * S3-compatible temporary credentials for one member's prefix. Held in the agent's memory only: never
 * on disk, never in the member's environment, never logged (the access key id at most).
 *
 * Refusals (the agent doesn't save or restore, and says so in words):
 * - `invalidState` (409): the machine isn't in a state for this purpose (STORAGE_PURPOSE_STATES), or
 *   the incarnation isn't the machine's current one, or (for a final save) its stop skips the save;
 * - `unauthenticated` (401) or `forbidden` (403): the Worker refused the agent token itself (the
 *   machine is gone or the token expired);
 * - `badRequest` (400): the body isn't exactly AgentStorageCredentialsRequest.
 */
export interface AgentStorageCredentialsResponse {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** The S3 endpoint: https; http only to a loopback host, in local mode (the agent refuses anything else). */
  endpoint: string;
  bucket: string;
  /** The member's prefix (storagePrefix): every key the credential reaches starts with it. */
  prefix: string;
  purpose: StoragePurpose;
  /** Exactly STORAGE_PURPOSE_ACTIONS[purpose]. */
  actions: readonly StorageAction[];
  expiresAt: IsoTime;
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype;
}

/** Exactly the request's shape: these two fields, an incarnation (a whole number, at least 1) and a purpose. */
export function isAgentStorageCredentialsRequest(x: unknown): x is AgentStorageCredentialsRequest {
  if (!isPlainObject(x)) return false;
  // (two own keys, no hidden, inherited or symbol key besides, and they're these two: each an enumerable plain
  // data property, as an accessor could answer one value now and another later)
  const own = Reflect.ownKeys(x);
  if (own.length !== 2) return false;
  if (!["incarnation", "purpose"].every((k) => { const d = Object.getOwnPropertyDescriptor(x, k); return d !== undefined && d.enumerable === true && "value" in d; })) return false;
  return typeof x.incarnation === "number" && Number.isSafeInteger(x.incarnation) && x.incarnation >= 1
    && (STORAGE_PURPOSES as readonly unknown[]).includes(x.purpose);
}

/**
 * POST /v1/agent/restore-point: which snapshot the restore at a start must restore (SEC's P2, Dec 3): the latest
 * save of this machine that control recorded done, across its incarnations; null for a machine never saved (a fresh
 * home). The host restores exactly it: one missing from the repository is a repository mismatch (a failed restore),
 * never "use the newest" (another writer's snapshot may be newer).
 */
export interface AgentRestorePointRequest {
  incarnation: number;
}
export interface AgentRestorePointResponse {
  snapshotId: SnapshotId | null;
}

/** Exactly the restore point request's shape: one key, an incarnation (a whole number, at least 1). */
export function isAgentRestorePointRequest(x: unknown): x is AgentRestorePointRequest {
  if (!isPlainObject(x)) return false;
  const own = Reflect.ownKeys(x);
  if (own.length !== 1) return false;
  const d = Object.getOwnPropertyDescriptor(x, "incarnation");
  if (d === undefined || d.enumerable !== true || !("value" in d)) return false;
  return typeof x.incarnation === "number" && Number.isSafeInteger(x.incarnation) && x.incarnation >= 1;
}

// ---------------------------------------------------------------- keys (S3, S5, S6)

const PREFIX = /^p\/prj_[0-9a-z]{20}\/m\/mbr_[0-9a-z]{20}\/mch_[0-9a-z]{20}\/$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** A machine's prefix: p/<project>/m/<member>/<machine>/, always ending in "/" (so no machine's is another's prefix). */
export function storagePrefix(projectId: ProjectId, memberId: MemberId, machineId: MachineId): string {
  if (!isId("project", projectId) || !isId("member", memberId) || !isId("machine", machineId)) throw new RangeError("a storage prefix needs a project id, a member id and a machine id");
  return `p/${projectId}/m/${memberId}/${machineId}/`;
}

/** The backup engine's (rustic's) repository layout under a machine's prefix: what a credential is scoped to. */
export const STORAGE_LAYOUT_DIRS = Object.freeze(["data/", "index/", "snapshots/", "keys/"] as const);
export const STORAGE_LAYOUT_OBJECTS = Object.freeze(["config"] as const);

/** A credential's paths for a machine's or a team's prefix: rustic's directories and its config object, nothing else under it. */
export function storageLayout(prefix: string): { prefixPaths: string[]; objectPaths: string[] } {
  if (!isStoragePrefix(prefix) && !isTeamStoragePrefix(prefix)) throw new RangeError("a storage layout needs a machine's or a team's prefix");
  return { prefixPaths: STORAGE_LAYOUT_DIRS.map((d) => prefix + d), objectPaths: STORAGE_LAYOUT_OBJECTS.map((o) => prefix + o) };
}

/** Whether `x` is a member's prefix exactly as storagePrefix makes one. */
export function isStoragePrefix(x: unknown): x is string {
  if (typeof x !== "string" || !PREFIX.test(x)) return false;
  const [, project, , member, machine] = x.split("/");
  return isId("project", project) && isId("member", member) && isId("machine", machine);
}

/**
 * A team's repository prefix (layout C's team folder, 0050): teams/<project>/<team>/, always ending in "/", under its
 * own top-level prefix, apart from every member's p/, so one indefinite lock rule covers every team's objects (SEC's
 * T1). Both ids in their exact formats, else a RangeError: no id can make a prefix reaching p/ or another team.
 */
export function teamStoragePrefix(projectId: ProjectId, teamId: TeamId): string {
  if (!isId("project", projectId) || !isId("team", teamId)) throw new RangeError("a team's storage prefix needs a project id and a team id");
  return `teams/${projectId}/${teamId}/`;
}

/** The R2 lock rule's prefix: every team's repository, and nothing else. */
export const TEAM_STORAGE_ROOT = "teams/";

const TEAM_PREFIX = /^teams\/prj_[0-9a-z]{20}\/team_[0-9a-z]{20}\/$/;

/** Whether `x` is a team's prefix exactly as teamStoragePrefix makes one. */
export function isTeamStoragePrefix(x: unknown): x is string {
  if (typeof x !== "string" || !TEAM_PREFIX.test(x)) return false;
  const [, project, team] = x.split("/");
  return isId("project", project) && isId("team", team);
}

function under(prefix: string): string {
  if (!isStoragePrefix(prefix)) throw new RangeError("not a member's storage prefix");
  return prefix;
}

/** A blob's key: only <prefix>b/<64 hex>, never anything a manifest names (S3). Dedupe is within a prefix only (S5). */
export function blobKey(prefix: string, sha256: string): string {
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new RangeError("a blob is named by its sha256, 64 lowercase hex digits");
  return `${under(prefix)}b/${sha256}`;
}

/** A snapshot manifest's key: <prefix>s/<snapshot id>.json. */
export function manifestKey(prefix: string, snapshotId: SnapshotId): string {
  if (!isId("snapshot", snapshotId)) throw new RangeError("a manifest is named by a snapshot id");
  return `${under(prefix)}s/${snapshotId}.json`;
}

/** The prefix's HEAD: the latest committed snapshot's id, written last with a conditional PUT. */
export function headKey(prefix: string): string {
  return `${under(prefix)}HEAD`;
}

// ---------------------------------------------------------------- the team folder (0050)

/**
 * The team folder's credentials (layout C, one writer at a time through control's lease): team-restore reads and lists
 * the team's repository; team-save also puts, never deletes, and only the lease holder's machine gets it, only while
 * this deployment's lock check on teams/ has passed (SEC's T1 condition 4). Both on teams/<project>/<team>/ only.
 */
export const TEAM_STORAGE_PURPOSES = Object.freeze(["team-restore", "team-save"] as const);
export type TeamStoragePurpose = (typeof TEAM_STORAGE_PURPOSES)[number];
export const TEAM_STORAGE_PURPOSE_ACTIONS: Readonly<Record<TeamStoragePurpose, readonly StorageAction[]>> = Object.freeze({
  "team-restore": Object.freeze(["get", "head", "list"] as const),
  "team-save": Object.freeze(["get", "head", "list", "put"] as const),
});
/** The machine states each team purpose is minted in: the team folder is restored and saved while running, and saved at the stop. */
export const TEAM_STORAGE_PURPOSE_STATES: Readonly<Record<TeamStoragePurpose, readonly ("running" | "saving")[]>> = Object.freeze({
  "team-restore": Object.freeze(["running", "saving"] as const),
  "team-save": Object.freeze(["running", "saving"] as const),
});

/** POST /v1/agent/team-storage-credentials. */
export interface AgentTeamStorageCredentialsRequest {
  incarnation: number;
  purpose: TeamStoragePurpose;
}
/** The same shape as a member's credential, on the team's prefix, with the team's purpose. */
export type AgentTeamStorageCredentialsResponse = Omit<AgentStorageCredentialsResponse, "purpose"> & { purpose: TeamStoragePurpose };

export function isAgentTeamStorageCredentialsRequest(x: unknown): x is AgentTeamStorageCredentialsRequest {
  if (!isPlainObject(x)) return false;
  const own = Reflect.ownKeys(x);
  if (own.length !== 2 || !own.includes("incarnation") || !own.includes("purpose")) return false;
  return typeof x.incarnation === "number" && Number.isSafeInteger(x.incarnation) && x.incarnation >= 1
    && typeof x.purpose === "string" && (TEAM_STORAGE_PURPOSES as readonly string[]).includes(x.purpose);
}

/** POST /v1/agent/team-restore-point: the team's latest recorded snapshot (null for a new team) and the repository's key id. */
export interface AgentTeamRestorePointResponse {
  snapshotId: string | null;
  /** The repository's key id (64 hex): the host opens with exactly this key. */
  keyId: string;
}

/** POST /v1/agent/team-save-status: the lease holder's good team save. */
export interface AgentTeamSaveStatusRequest {
  incarnation: number;
  snapshotId: string;
}
export function isAgentTeamSaveStatusRequest(x: unknown): x is AgentTeamSaveStatusRequest {
  if (!isPlainObject(x)) return false;
  const own = Reflect.ownKeys(x);
  if (own.length !== 2 || !own.includes("incarnation") || !own.includes("snapshotId")) return false;
  return typeof x.incarnation === "number" && Number.isSafeInteger(x.incarnation) && x.incarnation >= 1
    && typeof x.snapshotId === "string" && SHA256.test(x.snapshotId);
}
