// The agent host on a container machine (the agent-host launch contract v1): the machine's host
// machine id and the member's own fleet, given to the agent in its enroll answer; the pairing code the
// host shows until the member approves the pod in their fleet (POST /v1/agent/pairing); and each user's
// own fleet setting. A pod joins its student's fleet only: the saved work is readable by that student's
// devices alone, never an instructor's.
//
// - A host machine id belongs to one machine (a member's machine in a project: the unit of saved work,
//   one repo, one writer), the same across that machine's incarnations and never shared with another
//   machine or member: 32 lowercase hex, random when control assigns it. null: control assigns none, and
//   the agent makes a fresh one for each pod.
// - The fleet is the member's own: its fingerprint and its service's origin (https). With none set
//   (null), the agent runs the host unpaired, and it serves nothing.
// - A pairing code lives at most an hour; the member sees it on their own machine (staff see only that
//   it waits), until the agent reports the pod paired.
// - A user's SSH public keys (the terminal fallback): set on their account, given to each of their
//   machines in the enroll answer for ~/.ssh/authorized_keys. One key per entry, one line, no options.

import { isIsoTime, type IsoTime } from "./time.ts";

/** A machine's host machine id: 32 lowercase hex. */
export const HOST_MACHINE_ID_PATTERN = /^[0-9a-f]{32}$/;
/** A pairing code as the host shows it: two groups of four uppercase letters or digits. */
export const PAIRING_CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
/** A pairing code lives at most this long. */
export const PAIRING_TTL_MAX_MS = 60 * 60_000;
/** A fleet fingerprint or a host fingerprint: 1 to 128 printable ASCII characters other than a space. */
export const FINGERPRINT_MAX = 128;

const PRINTABLE = /^[\x21-\x7e]+$/;

export interface Fleet {
  fingerprint: string;
  /** The fleet service's origin: https, a host, no path. */
  serviceOrigin: string;
}

export interface MachinePairing {
  code: string;
  expiresAt: IsoTime;
}

export type AgentPairingRequest =
  | { incarnation: number; code: string; hostFingerprint: string; expiresAt: IsoTime }
  | { incarnation: number; paired: true };

/** A user's own fleet setting; null clears it (their pods then run their hosts unpaired). */
export interface FleetSetting {
  fleet: Fleet | null;
}

export function isHostMachineId(x: unknown): x is string {
  return typeof x === "string" && HOST_MACHINE_ID_PATTERN.test(x);
}

export function isFingerprint(x: unknown): x is string {
  return typeof x === "string" && x.length <= FINGERPRINT_MAX && PRINTABLE.test(x);
}

/** An https origin exactly as URL serializes it: no credentials, path, query or fragment. */
export function isServiceOrigin(x: unknown): x is string {
  if (typeof x !== "string" || x.length > 256) return false;
  let u: URL;
  try {
    u = new URL(x);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.origin === x;
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype;
}

/** Exactly these own keys, each a plain enumerable data property (no accessor, symbol or inherited key). */
function exactKeys(x: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(x);
  if (own.length !== keys.length) return false;
  return keys.every((k) => {
    const d = Object.getOwnPropertyDescriptor(x, k);
    return d !== undefined && d.enumerable === true && "value" in d;
  });
}

export function isFleet(x: unknown): x is Fleet {
  return isPlainObject(x) && exactKeys(x, ["fingerprint", "serviceOrigin"]) && isFingerprint(x.fingerprint) && isServiceOrigin(x.serviceOrigin);
}

export function isMachinePairing(x: unknown): x is MachinePairing {
  return isPlainObject(x) && exactKeys(x, ["code", "expiresAt"]) && typeof x.code === "string" && PAIRING_CODE_PATTERN.test(x.code) && isIsoTime(x.expiresAt);
}

const isIncarnation = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 1;

/** The pairing route's body, exactly one of its two shapes, or null. (How soon expiresAt falls is the handler's check.) */
export function parseAgentPairingRequest(x: unknown): AgentPairingRequest | null {
  if (!isPlainObject(x) || !isIncarnation(x.incarnation)) return null;
  if (exactKeys(x, ["incarnation", "paired"])) return x.paired === true ? { incarnation: x.incarnation as number, paired: true } : null;
  if (!exactKeys(x, ["incarnation", "code", "hostFingerprint", "expiresAt"])) return null;
  if (typeof x.code !== "string" || !PAIRING_CODE_PATTERN.test(x.code) || !isFingerprint(x.hostFingerprint) || !isIsoTime(x.expiresAt)) return null;
  return { incarnation: x.incarnation as number, code: x.code, hostFingerprint: x.hostFingerprint, expiresAt: x.expiresAt };
}

/** The fleet setting's body, exactly { fleet: Fleet | null }, or null. */
export function parsePutFleetRequest(x: unknown): FleetSetting | null {
  if (!isPlainObject(x) || !exactKeys(x, ["fleet"])) return null;
  if (x.fleet === null) return { fleet: null };
  return isFleet(x.fleet) ? { fleet: { fingerprint: x.fleet.fingerprint, serviceOrigin: x.fleet.serviceOrigin } } : null;
}

/** Where a machine's sshd is reached (the provider's public host and port for its 22/tcp). */
export interface SshEndpoint {
  host: string;
  port: number;
}

/** A user's SSH public keys: at most this many. */
export const SSH_PUBLIC_KEYS_MAX = 16;
/** One key's line: at most this many characters (a 16384-bit RSA key fits). */
export const SSH_PUBLIC_KEY_MAX_LENGTH = 4096;

// (one authorized_keys line: a key type, its base64 data, and an optional printable comment; never options
// before the type, and never a newline, so one entry is exactly one key)
const SSH_PUBLIC_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,2}( [\x20-\x7e]*)?$/;

export interface SshKeys {
  keys: string[];
}

export function isSshPublicKey(x: unknown): x is string {
  return typeof x === "string" && x.length <= SSH_PUBLIC_KEY_MAX_LENGTH && SSH_PUBLIC_KEY.test(x);
}

/** The SSH keys setting's body, exactly { keys }: at most SSH_PUBLIC_KEYS_MAX keys, each one line, no repeats; or null. */
export function parsePutSshKeysRequest(x: unknown): SshKeys | null {
  if (!isPlainObject(x) || !exactKeys(x, ["keys"]) || !Array.isArray(x.keys)) return null;
  const keys = x.keys as unknown[];
  if (keys.length > SSH_PUBLIC_KEYS_MAX || !keys.every(isSshPublicKey) || new Set(keys).size !== keys.length) return null;
  return { keys: [...keys] as string[] };
}
