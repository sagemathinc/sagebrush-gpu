import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FINGERPRINT_MAX,
  PAIRING_TTL_MAX_MS,
  isFleet,
  isHostMachineId,
  isMachinePairing,
  isServiceOrigin,
  parseAgentPairingRequest,
  parsePutFleetRequest,
  parsePutSshKeysRequest,
  isSshPublicKey,
  SSH_PUBLIC_KEYS_MAX,
  SSH_PUBLIC_KEY_MAX_LENGTH,
} from "./host.ts";

const T = "2027-02-01T09:00:00.000Z";
const FLEET = { fingerprint: "SHA256:abcDEF123+/=", serviceOrigin: "https://fleet.example.com" };

test("a host machine id: 32 lowercase hex", () => {
  assert.equal(isHostMachineId("0123456789abcdef0123456789abcdef"), true);
  for (const bad of ["0123456789ABCDEF0123456789ABCDEF", "0123456789abcdef0123456789abcde", "0123456789abcdef0123456789abcdef0", " 0123456789abcdef0123456789abcde", "", 5, null]) {
    assert.equal(isHostMachineId(bad), false, String(bad));
  }
  assert.deepEqual([PAIRING_TTL_MAX_MS, FINGERPRINT_MAX], [3_600_000, 128]);
});

test("a service origin: https, exactly URL's origin (no path, query, fragment, credentials or trailing slash)", () => {
  for (const ok of ["https://fleet.example.com", "https://fleet.example.com:8443", "https://10.0.0.1"]) assert.equal(isServiceOrigin(ok), true, ok);
  for (const bad of ["http://fleet.example.com", "https://fleet.example.com/", "https://fleet.example.com/x", "https://fleet.example.com?x", "https://fleet.example.com#x",
    "https://u:p@fleet.example.com", "https://FLEET.example.com", "https://fleet.example.com:443", "fleet.example.com", "", "https://" + "a".repeat(250) + ".com", 5]) {
    assert.equal(isServiceOrigin(bad), false, String(bad));
  }
});

test("a fleet: exactly a fingerprint (1-128 printable ASCII, no space) and a service origin", () => {
  assert.equal(isFleet(FLEET), true);
  assert.equal(isFleet({ ...FLEET, fingerprint: "f".repeat(FINGERPRINT_MAX) }), true);
  for (const bad of [
    { ...FLEET, fingerprint: "" }, { ...FLEET, fingerprint: "a b" }, { ...FLEET, fingerprint: "f".repeat(FINGERPRINT_MAX + 1) }, { ...FLEET, fingerprint: "é" },
    { ...FLEET, serviceOrigin: "http://x.example.com" }, { fingerprint: FLEET.fingerprint }, { ...FLEET, extra: 1 }, null, [], "x",
    Object.assign(Object.create({ fingerprint: "f" }), { serviceOrigin: FLEET.serviceOrigin }),
    Object.defineProperty({ serviceOrigin: FLEET.serviceOrigin }, "fingerprint", { get: () => "f", enumerable: true }),
  ]) {
    assert.equal(isFleet(bad), false, JSON.stringify(bad));
  }
});

test("a machine's pairing: exactly a code (XXXX-XXXX) and its expiry", () => {
  assert.equal(isMachinePairing({ code: "AB12-CD34", expiresAt: T }), true);
  for (const bad of [{ code: "ab12-cd34", expiresAt: T }, { code: "AB12CD34", expiresAt: T }, { code: "AB12-CD34", expiresAt: "soon" }, { code: "AB12-CD34" }, { code: "AB12-CD34", expiresAt: T, x: 1 }]) {
    assert.equal(isMachinePairing(bad), false, JSON.stringify(bad));
  }
});

test("the pairing route's body: exactly a code to show, or paired", () => {
  const code = { incarnation: 2, code: "AB12-CD34", hostFingerprint: "host:fp", expiresAt: T };
  assert.deepEqual(parseAgentPairingRequest(code), code);
  assert.deepEqual(parseAgentPairingRequest({ incarnation: 2, paired: true }), { incarnation: 2, paired: true });
  for (const bad of [
    { ...code, incarnation: 0 }, { ...code, incarnation: 1.5 }, { ...code, incarnation: "2" },
    { ...code, code: "AB12-CD3" }, { ...code, code: "AB12-CD345" }, { ...code, code: "ab12-cd34" }, { ...code, hostFingerprint: "" }, { ...code, hostFingerprint: "a b" },
    { ...code, expiresAt: "2027-02-01" }, { ...code, extra: 1 }, { incarnation: 2, code: "AB12-CD34", expiresAt: T },
    { incarnation: 2, paired: false }, { incarnation: 2, paired: "true" }, { incarnation: 2, paired: true, code: "AB12-CD34" }, { incarnation: 2 }, null, [],
  ]) {
    assert.equal(parseAgentPairingRequest(bad), null, JSON.stringify(bad));
  }
});

test("the fleet setting's body: exactly { fleet }, a fleet or null", () => {
  assert.deepEqual(parsePutFleetRequest({ fleet: FLEET }), { fleet: FLEET });
  assert.deepEqual(parsePutFleetRequest({ fleet: null }), { fleet: null });
  for (const bad of [{}, { fleet: undefined }, { fleet: { ...FLEET, serviceOrigin: "http://x.example.com" } }, { fleet: FLEET, extra: 1 }, null]) {
    assert.equal(parsePutFleetRequest(bad), null, JSON.stringify(bad));
  }
});

const ED = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

test("an SSH public key: one authorized_keys line, a known type, base64 data, an optional printable comment; no options, no newline", () => {
  for (const ok of [ED, `${ED} student@laptop`, "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 x", "ecdsa-sha2-nistp256 AAAAE2VjZHNh=", "sk-ssh-ed25519@openssh.com AAAAGnNr"]) {
    assert.equal(isSshPublicKey(ok), true, ok);
  }
  for (const bad of [
    `command="rm -rf /" ${ED}`, `${ED}\nssh-rsa AAAA`, `${ED} comment\nx`, `${ED}\r`, "ssh-dss AAAAB3Nz", "ssh-ed25519", "ssh-ed25519 ", "ssh-ed25519 AAAA!", ` ${ED}`,
    `${ED} \u00e9`, "x".repeat(SSH_PUBLIC_KEY_MAX_LENGTH + 1), `ssh-ed25519 ${"A".repeat(SSH_PUBLIC_KEY_MAX_LENGTH)}`, 5, null,
  ]) {
    assert.equal(isSshPublicKey(bad), false, JSON.stringify(bad));
  }
  assert.equal(isSshPublicKey(`ssh-ed25519 ${"A".repeat(SSH_PUBLIC_KEY_MAX_LENGTH - 12)}`), true, "the longest line");
  assert.deepEqual([SSH_PUBLIC_KEYS_MAX, SSH_PUBLIC_KEY_MAX_LENGTH], [16, 4096]);
});

test("the SSH keys setting's body: exactly { keys }, at most 16, each a key, no repeats", () => {
  const sixteen = Array.from({ length: 16 }, (_, i) => `${ED} k${i}`);
  assert.deepEqual(parsePutSshKeysRequest({ keys: [] }), { keys: [] });
  assert.deepEqual(parsePutSshKeysRequest({ keys: sixteen }), { keys: sixteen });
  for (const bad of [{ keys: [...sixteen, `${ED} k16`] }, { keys: [ED, ED] }, { keys: ["nope"] }, { keys: ED }, { keys: [ED], extra: 1 }, {}, null]) {
    assert.equal(parsePutSshKeysRequest(bad), null, JSON.stringify(bad).slice(0, 80));
  }
});
