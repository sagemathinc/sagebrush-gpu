import { test } from "node:test";
import assert from "node:assert/strict";
import { newId } from "./ids.ts";
import {
  HOST_NAME_PATTERN,
  hostNameFor,
  ACCRUING_STATES,
  ENROLL_RETRY_AFTER_SECONDS,
  QUOTE_REFUSALS,
  OFFER_MISSES,
  BILLING_MODES,
  DEFAULT_POLICY,
  MACHINE_STATES,
  MACHINE_TRANSITIONS,
  PROJECT_ROLES,
  canTransition,
  isBillingMode,
  orgRoleAtLeast,
  projectRoleAtLeast,
  type MachineState,
  VM_GATE_WORDS,
  parseGateReport,
  START_FAILURES,
  isStartFailure,
  AGENT_ERADICATION_CHECKS,
  AGENT_ABORT_REASONS,
  AGENT_PROVISION_FAILURES,
  AGENT_PROVISION_HANDOFFS,
  PROVISION_TOKEN_MAX_BYTES,
  REMOTE_ID_PATTERN,
  parseProvisionResponse,
  parseProvisionRequest,
  type AgentProvisionRequest,
} from "./objects.ts";

test("project role order", () => {
  assert.deepEqual([...PROJECT_ROLES], ["member", "assistant", "manager", "owner"]);
  assert.equal(projectRoleAtLeast("member", "member"), true);
  assert.equal(projectRoleAtLeast("member", "assistant"), false);
  assert.equal(projectRoleAtLeast("assistant", "member"), true);
  assert.equal(projectRoleAtLeast("manager", "owner"), false);
  assert.equal(projectRoleAtLeast("owner", "manager"), true);
  assert.equal(orgRoleAtLeast("viewer", "owner"), false);
  assert.equal(orgRoleAtLeast("owner", "viewer"), true);
  assert.equal(orgRoleAtLeast("owner", "owner"), true);
});

test("machine transitions", () => {
  for (const s of MACHINE_STATES) {
    assert.ok(Object.hasOwn(MACHINE_TRANSITIONS, s), s);
    assert.equal(canTransition(s, s), false, `${s} self-loop`);
  }
  assert.deepEqual(MACHINE_TRANSITIONS.deleted, []);
  // A stop always goes through stopping, and a save-before-stop through saving.
  assert.equal(canTransition("running", "stopped"), false);
  assert.equal(canTransition("saving", "stopped"), false);
  assert.equal(canTransition("saving", "running"), false);
  assert.equal(canTransition("running", "saving"), true);
  assert.equal(canTransition("saving", "stopping"), true);
  assert.equal(canTransition("stopping", "stopped"), true);
  // Deleting a machine the provider may still bill for is refused.
  for (const s of ACCRUING_STATES) assert.equal(canTransition(s, "deleted"), false, s);
  assert.equal(canTransition("stopped", "deleted"), true);
  assert.equal(canTransition("failed", "deleted"), true);
  assert.equal(canTransition("stopped", "starting"), true);
  assert.equal(canTransition("stopped", "running"), false);
  // Everything is reachable from starting, and deleted from everywhere.
  const reach = (from: MachineState): Set<MachineState> => {
    const seen = new Set<MachineState>([from]);
    const todo = [from];
    while (todo.length) for (const t of MACHINE_TRANSITIONS[todo.pop()!]) if (!seen.has(t)) (seen.add(t), todo.push(t));
    return seen;
  };
  assert.equal(reach("starting").size, MACHINE_STATES.length);
  for (const s of MACHINE_STATES) assert.ok(reach(s).has("deleted"), s);
});

test("accruing states", () => {
  assert.deepEqual([...ACCRUING_STATES].sort(), ["running", "saving", "starting", "stopping"]);
});

test("the default policy is frozen and allows nothing until configured", () => {
  assert.ok(Object.isFrozen(DEFAULT_POLICY));
  assert.deepEqual(DEFAULT_POLICY.allowedGpuTypes, []);
  assert.deepEqual(DEFAULT_POLICY.allowedProviders, []);
  assert.equal(DEFAULT_POLICY.finalSaveReserveMinutes, 10);
  assert.deepEqual([DEFAULT_POLICY.snapshotKeepLast, DEFAULT_POLICY.snapshotNamedMax], [10, 5]);
});

test("billing modes: exactly resold and byok", () => {
  assert.deepEqual(BILLING_MODES, ["resold", "byok"]);
  for (const m of BILLING_MODES) assert.equal(isBillingMode(m), true);
  for (const x of ["", "Resold", "byok ", "other", null, undefined, 0, ["resold"]]) assert.equal(isBillingMode(x), false, String(x));
});

test("the VM gate's words: 22, sorted, distinct", () => {
  assert.equal(VM_GATE_WORDS.length, 22);
  assert.deepEqual([...VM_GATE_WORDS], [...new Set(VM_GATE_WORDS)].sort());
});

test("a gate report is accepted only in its canonical form", () => {
  assert.deepEqual(parseGateReport({ v: 1, pass: true, fail: [] }), { v: 1, pass: true, fail: [] });
  assert.deepEqual(parseGateReport({ fail: ["imds", "sudo"], pass: false, v: 1 }), { v: 1, pass: false, fail: ["imds", "sudo"] });
  const all = parseGateReport({ v: 1, pass: false, fail: [...VM_GATE_WORDS] });
  assert.deepEqual(all?.fail, [...VM_GATE_WORDS]);
  const bad: unknown[] = [
    null, undefined, "x", 1, [], [1],
    { v: 2, pass: true, fail: [] }, // another version
    { v: "1", pass: true, fail: [] },
    { pass: true, fail: [] }, // a key missing
    { v: 1, pass: true, fail: [], extra: 1 }, // an extra key
    { v: 1, pass: "true", fail: [] },
    { v: 1, pass: true, fail: {} },
    { v: 1, pass: true, fail: ["imds"] }, // pass disagrees with fail
    { v: 1, pass: false, fail: [] },
    { v: 1, pass: false, fail: ["sudo", "imds"] }, // unsorted
    { v: 1, pass: false, fail: ["imds", "imds"] }, // a duplicate
    { v: 1, pass: false, fail: ["nope"] }, // an unknown word
    { v: 1, pass: false, fail: [1] },
    { v: 1, pass: false, fail: [...VM_GATE_WORDS, "zzz"] }, // longer than the vocabulary
  ];
  for (const b of bad) assert.equal(parseGateReport(b), null, JSON.stringify(b));
  // the result is a copy: changing the input after parsing changes nothing
  const input = { v: 1, pass: false, fail: ["imds"] };
  const r = parseGateReport(input)!;
  input.fail.push("sudo");
  assert.deepEqual(r.fail, ["imds"]);
});

test("quote refusals in precedence order: credentialUnusable just before noCapacity", () => {
  assert.deepEqual(
    [...QUOTE_REFUSALS],
    ["projectNotStarted", "projectEnded", "policy", "priceCap", "credentialUnusable", "noCapacity", "concurrencyCap", "allocationTooLow"],
  );
});

test("offer misses in the order a quote checks them, and the team GPU cap defaults to one per member", () => {
  assert.deepEqual([...OFFER_MISSES], ["gpuCount", "gpuTooSmall", "gpuTooLarge", "gpuTypeNotAllowed", "providerNotAllowed", "locality", "overPrice", "noStock"]);
  assert.equal(DEFAULT_POLICY.maxGpusPerTeam, null);
});

test("start failures: the two reasons a machine never starts, and nothing else", () => {
  assert.deepEqual([...START_FAILURES], ["createDeadline", "podExited", "providerRefused", "setupFailed"]);
  for (const r of START_FAILURES) assert.equal(isStartFailure(r), true, r);
  for (const bad of ["create-deadline", "pod-exited", "provider", "", null, undefined, 1]) assert.equal(isStartFailure(bad), false, String(bad));
});

test("the container agent's eradication checks and abort reasons are exactly the contract's lists", () => {
  // (control parses a container's report against the first, and an abort's reason against the second; the agent's
  // own lists are pinned to these by the machine package's agent test)
  assert.deepEqual([...AGENT_ERADICATION_CHECKS], ["env", "processes", "files", "ssh"]);
  assert.deepEqual([...AGENT_ABORT_REASONS], ["env-not-clean", "extra-process", "key-file", "ssh-access", "other"]);
});

test("provisioning: the failure outcomes, the handoff cap and the remote id's shape", () => {
  assert.deepEqual([...AGENT_PROVISION_FAILURES], ["refused", "unknown", "token-used"]);
  assert.equal(AGENT_PROVISION_HANDOFFS, 3);
  assert.equal(PROVISION_TOKEN_MAX_BYTES, 4096);
  for (const ok of ["r1", "rABC_9-x", "r" + "a".repeat(127)]) assert.ok(REMOTE_ID_PATTERN.test(ok), ok);
  for (const bad of ["", "r", "x1", "r1 2", "r" + "a".repeat(128), "r1\n", "R1", "xr1", "../r1", " r1", "r1.2", "r.."]) {
    assert.ok(!REMOTE_ID_PATTERN.test(bad), bad);
  }
});

test("provisioning: the response is exactly a token for a handoff in range, or the enrolled ack", () => {
  const tok = "t".repeat(PROVISION_TOKEN_MAX_BYTES);
  for (const remoteId of ["rABC_9-x", "r" + "a".repeat(127)]) {
    assert.deepEqual(parseProvisionResponse({ kind: "enrolled", remoteId }), { kind: "enrolled", remoteId });
  }
  for (const handoff of [1, 2, 3]) assert.deepEqual(parseProvisionResponse({ kind: "token", token: "x", handoff }), { kind: "token", token: "x", handoff });
  assert.deepEqual(parseProvisionResponse({ kind: "token", token: tok, handoff: 1 }), { kind: "token", token: tok, handoff: 1 });
  // (the cap counts UTF-8 bytes: 2048 two-byte characters are exactly 4096 bytes, accepted; one byte more is not)
  const multi = "é".repeat(2048);
  assert.deepEqual(parseProvisionResponse({ kind: "token", token: multi, handoff: 1 }), { kind: "token", token: multi, handoff: 1 });
  assert.equal(parseProvisionResponse({ kind: "token", token: multi + "t", handoff: 1 }), null);
  for (const bad of [
    null, [], "x", {}, { kind: "other" }, { kind: "acknowledged" },
    { kind: "enrolled" }, { kind: "enrolled", remoteId: "x1" }, { kind: "enrolled", remoteId: "r1", token: "x" }, { kind: "enrolled", remoteId: "r1", handoff: 1 },
    { kind: "token", token: "x" }, { kind: "token", handoff: 1 }, { token: "x", handoff: 1 },
    { kind: "token", token: "x", handoff: 1, extra: 1 },
    { kind: "token", token: "x", handoff: 0 }, { kind: "token", token: "x", handoff: 4 }, { kind: "token", token: "x", handoff: 1.5 },
    { kind: "token", token: "x", handoff: "1" }, { kind: "token", token: "", handoff: 1 }, { kind: "token", token: 7, handoff: 1 },
    { kind: "token", token: tok + "t", handoff: 1 }, { kind: "token", token: "é".repeat(2049), handoff: 1 },
  ]) {
    assert.equal(parseProvisionResponse(bad), null, JSON.stringify(bad)?.slice(0, 80));
  }
});

test("provisioning: the request names its handoff, and is exactly one of the reports", () => {
  const ok: [unknown, unknown][] = [
    [{ incarnation: 1, handoff: null, report: null }, null],
    [{ incarnation: 2, handoff: 3, report: null }, null],
    [{ incarnation: 1, handoff: 1, report: { outcome: "enrolled", remoteId: "rABC_9-x" } }, { outcome: "enrolled", remoteId: "rABC_9-x" }],
    [{ incarnation: 1, handoff: 2, report: { outcome: "enrolled", remoteId: "r" + "a".repeat(127) } }, { outcome: "enrolled", remoteId: "r" + "a".repeat(127) }],
    // (the final ack, on the last handoff the cap allows: Codex #113)
    [{ incarnation: 1, handoff: 3, report: { outcome: "enrolled", remoteId: "rA_9" } }, { outcome: "enrolled", remoteId: "rA_9" }],
    [{ incarnation: 1, handoff: 3, report: { outcome: "refused" } }, { outcome: "refused" }],
    ...(["refused", "unknown", "token-used"] as const).map((outcome) => [{ incarnation: 1, handoff: 2, report: { outcome } }, { outcome }] as [unknown, unknown]),
  ];
  for (const [req, report] of ok) {
    const r = req as { incarnation: number; handoff: number | null };
    assert.deepEqual(parseProvisionRequest(req), { incarnation: r.incarnation, handoff: r.handoff, report }, JSON.stringify(req));
  }
  for (const bad of [
    null, [], {}, { incarnation: 1, report: null }, { handoff: null, report: null }, { incarnation: 1, handoff: null },
    { incarnation: 1, handoff: null, report: null, extra: 1 },
    { incarnation: 0, handoff: null, report: null }, { incarnation: 1.5, handoff: null, report: null },
    { incarnation: 2 ** 53 + 2, handoff: null, report: null }, { incarnation: "1", handoff: null, report: null },
    { incarnation: 1, handoff: 0, report: null }, { incarnation: 1, handoff: 4, report: null }, { incarnation: 1, handoff: 1.5, report: null },
    { incarnation: 1, handoff: null, report: { outcome: "refused" } }, { incarnation: 1, handoff: null, report: { outcome: "enrolled", remoteId: "r1" } },
    { incarnation: 1, handoff: 1, report: { outcome: "other" } }, { incarnation: 1, handoff: 1, report: { outcome: "refused", why: "x" } },
    { incarnation: 1, handoff: 1, report: { outcome: "enrolled" } }, { incarnation: 1, handoff: 1, report: { outcome: "enrolled", remoteId: "xr1" } },
    { incarnation: 1, handoff: 1, report: { outcome: "enrolled", remoteId: "r1", extra: 1 } }, { incarnation: 1, handoff: 1, report: [] },
    { incarnation: 1, handoff: 1, report: "refused" },
  ]) {
    assert.equal(parseProvisionRequest(bad), null, JSON.stringify(bad));
  }
});

test("provisioning: the request type itself requires a numbered handoff with any report", () => {
  const ask: AgentProvisionRequest = { incarnation: 1, handoff: null, report: null };
  const ack: AgentProvisionRequest = { incarnation: 1, handoff: 1, report: { outcome: "enrolled", remoteId: "r1" } };
  // @ts-expect-error a report with no handoff named is not an AgentProvisionRequest (tsc -b fails if this compiles)
  const bad: AgentProvisionRequest = { incarnation: 1, handoff: null, report: { outcome: "refused" } };
  assert.equal(parseProvisionRequest(bad), null);
  assert.ok(parseProvisionRequest(ask) && parseProvisionRequest(ack));
});

test("enroll's notReady asks for a retry after 5 seconds (#165)", () => {
  assert.equal(ENROLL_RETRY_AFTER_SECONDS, 5);
});

test("hostNameFor: gpu- and the id's first 8 characters, always HOST_NAME_PATTERN; anything else null", () => {
  for (let i = 0; i < 200; i++) {
    const id = newId("machine");
    const n = hostNameFor(id)!;
    assert.equal(n, `gpu-${id.slice(id.indexOf("_") + 1, id.indexOf("_") + 9)}`);
    assert.ok(HOST_NAME_PATTERN.test(n), n);
  }
  for (const bad of ["", "mch_", "mch_abc", "MCH_abcdefgh", "mch_ABCDEFGH", "mch-abcdefgh", "_abcdefgh", "mch_abc-efgh"]) assert.equal(hostNameFor(bad), null, bad);
  // (Codex on #880: a short id, another kind's id, and a character outside the id alphabet are null, not gpu-01234567)
  for (const bad of ["mch_01234567", "prj_0123456789abcdefghjk", "mch_0123456789abcdefghji"]) assert.equal(hostNameFor(bad), null, bad);
  // the pattern: pair.mjs's NAME rule with a leading letter or digit (never a flag)
  for (const ok of ["a", "0", "gpu-abc", "a".repeat(32)]) assert.ok(HOST_NAME_PATTERN.test(ok), ok);
  for (const no of ["", "-x", "--x", "A", "a_b", "a.b", "a".repeat(33), "a b", "a\n"]) assert.equal(HOST_NAME_PATTERN.test(no), false, no);
});
