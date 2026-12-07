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

test("a machine's pairing: exactly a code (XXXX-XXXX), its expiry, the host's fingerprint and the attestation or null", () => {
  const p = { code: "AB12-CD34", expiresAt: T, hostFingerprint: "host:fp", attestation: null };
  const tok = "eyJh.eyJi.c2ln";
  assert.equal(isMachinePairing(p), true);
  assert.equal(isMachinePairing({ ...p, attestation: tok }), true);
  for (const bad of [
    { code: "AB12-CD34", expiresAt: T },
    { ...p, code: "ab12-cd34" },
    { ...p, code: "AB12CD34" },
    { ...p, expiresAt: "soon" },
    { ...p, hostFingerprint: "" },
    { ...p, attestation: "" },
    { ...p, attestation: "eyJh.eyJi" },
    { ...p, attestation: "eyJh.eyJi.c2ln!" },
    { ...p, attestation: `${tok}${"A".repeat(4096)}` },
    { ...p, attestation: 1 },
    { code: "AB12-CD34", expiresAt: T, hostFingerprint: "host:fp" },
    { ...p, x: 1 },
  ]) {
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
  // (an accessor is refused without being called, in either shape)
  let calls = 0;
  for (const keys of [["paired"], ["code", "hostFingerprint", "expiresAt"]]) {
    const x: Record<string, unknown> = Object.fromEntries(keys.map((k) => [k, k === "paired" ? true : (code as Record<string, unknown>)[k]]));
    Object.defineProperty(x, "incarnation", { get: () => (calls++, 2), enumerable: true });
    assert.equal(parseAgentPairingRequest(x), null);
  }
  assert.equal(calls, 0, "the getter never runs");
});

test("the fleet setting's body: exactly { fleet }, a fleet or null", () => {
  assert.deepEqual(parsePutFleetRequest({ fleet: FLEET }), { fleet: FLEET });
  assert.deepEqual(parsePutFleetRequest({ fleet: null }), { fleet: null });
  for (const bad of [{}, { fleet: undefined }, { fleet: { ...FLEET, serviceOrigin: "http://x.example.com" } }, { fleet: FLEET, extra: 1 }, null]) {
    assert.equal(parsePutFleetRequest(bad), null, JSON.stringify(bad));
  }
});

const ED = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
// (a key's wire form: a length and its type, then the rest; base64)
const wire = (type: string, rest: number[]) => btoa(String.fromCharCode(0, 0, 0, type.length, ...[...type].map((c) => c.charCodeAt(0)), ...rest));
const ed = (n: number) => `ssh-ed25519 ${wire("ssh-ed25519", [0, 0, 0, 32, ...Array.from({ length: 32 }, (_, i) => (n * 7 + i) & 255)])}`;
const rsa = (bytes: number) => `ssh-rsa ${wire("ssh-rsa", Array.from({ length: bytes }, (_, i) => i & 255))}`;

test("an SSH public key: one authorized_keys line, a known type, data that decodes to that type (ed25519: exactly a 32-byte key), an optional printable ASCII comment; no options, no newline", () => {
  for (const ok of [ED, `${ED} student@laptop`, ed(1), rsa(256), `ecdsa-sha2-nistp256 ${wire("ecdsa-sha2-nistp256", [1, 2, 3])}`, `sk-ssh-ed25519@openssh.com ${wire("sk-ssh-ed25519@openssh.com", [1])}`]) {
    assert.equal(isSshPublicKey(ok), true, ok);
  }
  for (const bad of [
    `command="rm -rf /" ${ED}`, `${ED}\nssh-rsa AAAA`, `${ED} comment\nx`, `${ED}\r`, "ssh-dss AAAAB3Nz", "ssh-ed25519", "ssh-ed25519 ", "ssh-ed25519 AAAA!", ` ${ED}`, `${ED} \u00e9`,
    // (data that doesn't decode, names another type, or isn't an ed25519 key's exact form)
    "ssh-ed25519 A", "ssh-ed25519 AAAA", `ssh-ed25519 ${wire("ssh-rsa", [1, 2, 3])}`, `ssh-rsa ${wire("ssh-ed25519", [0, 0, 0, 32])}`,
    `ssh-ed25519 ${wire("ssh-ed25519", [0, 0, 0, 31, ...Array(31).fill(1)])}`, `ssh-ed25519 ${wire("ssh-ed25519", [0, 0, 0, 32, ...Array(33).fill(1)])}`,
    "x".repeat(SSH_PUBLIC_KEY_MAX_LENGTH + 1), 5, null,
  ]) {
    assert.equal(isSshPublicKey(bad), false, JSON.stringify(bad));
  }
  // (the longest line, and one past it)
  let n = 0;
  while (rsa(n + 1).length <= SSH_PUBLIC_KEY_MAX_LENGTH) n++;
  assert.equal(isSshPublicKey(rsa(n)), true, `the longest: ${rsa(n).length}`);
  assert.equal(isSshPublicKey(`${rsa(n)} x`), rsa(n).length + 2 <= SSH_PUBLIC_KEY_MAX_LENGTH);
  assert.deepEqual([SSH_PUBLIC_KEYS_MAX, SSH_PUBLIC_KEY_MAX_LENGTH], [16, 2000]);
});

test("the SSH keys setting's body: exactly { keys }, at most 16, each a key, no key twice whatever its comments; 16 of the longest fit a request body", () => {
  const sixteen = Array.from({ length: 16 }, (_, i) => `${ed(i)} k${i}`);
  assert.deepEqual(parsePutSshKeysRequest({ keys: [] }), { keys: [] });
  assert.deepEqual(parsePutSshKeysRequest({ keys: sixteen }), { keys: sixteen });
  const sparse = { keys: Array(1) as unknown[] };
  let calls = 0;
  const accessor = { keys: Object.defineProperty([] as unknown[], 0, { get: () => (calls++, ED), enumerable: true }) };
  for (const bad of [{ keys: [...sixteen, `${ed(16)} k16`] }, { keys: [ED, ED] }, { keys: [`${ED} first`, `${ED} second`] }, { keys: ["nope"] }, { keys: ED }, { keys: [ED], extra: 1 }, {}, null, sparse, accessor]) {
    assert.equal(parsePutSshKeysRequest(bad), null, bad === accessor ? "accessor" : JSON.stringify(bad)?.slice(0, 80));
  }
  assert.equal(calls, 0, "the getter never runs");
  // (sixteen of the longest lines, distinct: the body stays under the Worker's 64 KiB)
  let n = 0;
  while (rsa(n + 1).length <= SSH_PUBLIC_KEY_MAX_LENGTH - 4) n++;
  const big = Array.from({ length: 16 }, (_, i) => `${rsa(n)} ${String(i).padStart(3, "0")}`.slice(0, SSH_PUBLIC_KEY_MAX_LENGTH));
  const distinct = big.map((k, i) => k.replace(/^ssh-rsa (\S+)/, (_m, d: string) => `ssh-rsa ${wire("ssh-rsa", Array.from({ length: n }, (_, j) => (j + i) & 255))}`));
  assert.ok(distinct.every(isSshPublicKey));
  assert.deepEqual(parsePutSshKeysRequest({ keys: distinct })?.keys.length, 16);
  assert.ok(JSON.stringify({ keys: distinct }).length < 64 * 1024, String(JSON.stringify({ keys: distinct }).length));
  // (and the worst case: the shortest key and the longest comment, every comment character one JSON escapes,
  // a quote or a backslash, two bytes each; as JSON.stringify encodes it, as our clients send it)
  const quoted = Array.from({ length: 16 }, (_, i) => {
    const line = `${ed(i)} `;
    return line + (i % 2 ? '"' : "\\").repeat(SSH_PUBLIC_KEY_MAX_LENGTH - line.length);
  });
  assert.ok(quoted.every((k) => k.length === SSH_PUBLIC_KEY_MAX_LENGTH && isSshPublicKey(k)));
  assert.ok(quoted.every((k) => k.length - ed(0).length - 1 > 1900), "almost all comment");
  assert.equal(parsePutSshKeysRequest({ keys: quoted })?.keys.length, 16);
  const bytes = new TextEncoder().encode(JSON.stringify({ keys: quoted })).length;
  assert.ok(bytes < 64 * 1024, String(bytes));
});
