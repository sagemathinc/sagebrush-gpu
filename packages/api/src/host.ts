// The agent host on a container machine (the agent-host launch contract v1): the member's own fleet, given to the agent in its enroll answer; the pairing code the
// host shows until the member approves the pod in their fleet (POST /v1/agent/pairing); and each user's
// own fleet setting. A pod joins its student's fleet only: the saved work is readable by that student's
// devices alone, never an instructor's.
//
// - The host machine id is always null: the agent derives /etc/machine-id from the enroll answer's
//   machineId, the same for every incarnation of the machine (the host's identity marker keeps the machine
//   id it was made on, and a different one reads as a clone). That machineId is the stable key, for the
//   machine's repo and its backup binding too (one machine, one repo, one writer), never a per-pod id.
// - The fleet is the member's own: its fingerprint and its service's origin (https). With none set
//   (null), the agent runs the host unpaired, and it serves nothing.
// - A pairing code lives at most an hour; the member sees it on their own machine (staff see only that
//   it waits), until the agent reports the pod paired.
// - A user's SSH public keys (the terminal fallback): set on their account, given to each of their
//   machines in the enroll answer for ~/.ssh/authorized_keys. One key per entry, one line, no options.

import { TOKEN_MAX_CHARS } from "./jws.ts";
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
  /** 1 to 128 printable ASCII characters other than a space. */
  fingerprint: string;
  /** The fleet service's origin: https, exactly as URL serializes it (no path), at most 256 characters. */
  serviceOrigin: string;
}

export interface MachinePairing {
  code: string;
  expiresAt: IsoTime;
  /** The host's key fingerprint, as the host reported it with the code. */
  hostFingerprint: string;
  /**
   * Control's signed pair attestation for this code, host key, machine, incarnation and member (a "pair-attestation"
   * token, P1'), for Sagebrush's approve page and only its tier's fleet service (its `aud`); null where no attestation
   * key or verifier is configured (the hand-typed flow).
   */
  attestation: string | null;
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
  return (
    isPlainObject(x) &&
    exactKeys(x, ["code", "expiresAt", "hostFingerprint", "attestation"]) &&
    typeof x.code === "string" &&
    PAIRING_CODE_PATTERN.test(x.code) &&
    isIsoTime(x.expiresAt) &&
    isFingerprint(x.hostFingerprint) &&
    (x.attestation === null || (typeof x.attestation === "string" && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(x.attestation) && x.attestation.length <= TOKEN_MAX_CHARS))
  );
}

const isIncarnation = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 1;

/** The pairing route's body, exactly one of its two shapes, or null. (How soon expiresAt falls is the handler's check.) */
export function parseAgentPairingRequest(x: unknown): AgentPairingRequest | null {
  if (!isPlainObject(x)) return null;
  // (the shape first, so no accessor is ever invoked: every key a plain data property)
  if (exactKeys(x, ["incarnation", "paired"])) return isIncarnation(x.incarnation) && x.paired === true ? { incarnation: x.incarnation as number, paired: true } : null;
  if (!exactKeys(x, ["incarnation", "code", "hostFingerprint", "expiresAt"]) || !isIncarnation(x.incarnation)) return null;
  if (typeof x.code !== "string" || !PAIRING_CODE_PATTERN.test(x.code) || !isFingerprint(x.hostFingerprint) || !isIsoTime(x.expiresAt)) return null;
  return { incarnation: x.incarnation as number, code: x.code, hostFingerprint: x.hostFingerprint, expiresAt: x.expiresAt };
}

/** The fleet setting's body, exactly { fleet: Fleet | null }, or null. */
export function parsePutFleetRequest(x: unknown): FleetSetting | null {
  if (!isPlainObject(x) || !exactKeys(x, ["fleet"])) return null;
  if (x.fleet === null) return { fleet: null };
  return isFleet(x.fleet) ? { fleet: { fingerprint: x.fleet.fingerprint, serviceOrigin: x.fleet.serviceOrigin } } : null;
}

/** A user's SSH public keys: at most this many. */
export const SSH_PUBLIC_KEYS_MAX = 16;
/**
 * One key's line: at most this many characters (an 8192-bit RSA key with a comment fits). 16 of them fit a request
 * body's 64 KiB as JSON.stringify encodes them (as our clients send them), even when every comment character is
 * one it escapes (a quote or a backslash, two bytes); a client that \u-escapes every character can exceed it.
 */
export const SSH_PUBLIC_KEY_MAX_LENGTH = 2000;

// (one authorized_keys line: a key type, its base64 data, and an optional printable ASCII comment; never options
// before the type, and never a newline, so one entry is exactly one key)
const SSH_PUBLIC_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) ([A-Za-z0-9+/]+={0,2})( [\x20-\x7e]*)?$/;

/**
 * The key itself, `<type> <base64>` without its comment (two lines naming one key are one key), when its data
 * decodes and names its own type first (the SSH wire form: a length, then the type); an ed25519 key's blob is
 * exactly its type and a 32-byte key. Else null.
 */
function sshKeyOf(x: string): string | null {
  const m = SSH_PUBLIC_KEY.exec(x);
  if (!m) return null;
  const [, type, data] = m as unknown as [string, string, string];
  let blob: string;
  try {
    blob = atob(data);
  } catch {
    return null;
  }
  const n = ((blob.charCodeAt(0) << 24) | (blob.charCodeAt(1) << 16) | (blob.charCodeAt(2) << 8) | blob.charCodeAt(3)) >>> 0;
  if (n !== type.length || blob.slice(4, 4 + n) !== type) return null;
  if (type === "ssh-ed25519" && (blob.length !== 4 + n + 4 + 32 || blob.slice(4 + n, 8 + n) !== "\x00\x00\x00\x20")) return null;
  return `${type} ${data}`;
}

export interface SshKeys {
  keys: string[];
}

export function isSshPublicKey(x: unknown): x is string {
  return typeof x === "string" && x.length <= SSH_PUBLIC_KEY_MAX_LENGTH && sshKeyOf(x) !== null;
}

/**
 * The SSH keys setting's body, exactly { keys }: at most SSH_PUBLIC_KEYS_MAX keys, each one line, no key twice
 * (whatever its comments); or null.
 */
export function parsePutSshKeysRequest(x: unknown): SshKeys | null {
  if (!isPlainObject(x) || !exactKeys(x, ["keys"]) || !Array.isArray(x.keys)) return null;
  const arr = x.keys as unknown[];
  if (arr.length > SSH_PUBLIC_KEYS_MAX) return null;
  const keys: string[] = [];
  const seen = new Set<string>();
  // (each index an own property holding a key: a hole, or an accessor, has no value)
  for (let i = 0; i < arr.length; i++) {
    const d = Object.getOwnPropertyDescriptor(arr, i);
    if (!d || !isSshPublicKey(d.value)) return null;
    const key = sshKeyOf(d.value)!;
    if (seen.has(key)) return null;
    seen.add(key);
    keys.push(d.value);
  }
  return { keys };
}
