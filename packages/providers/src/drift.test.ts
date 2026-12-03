import assert from "node:assert/strict";
import { test } from "node:test";
import { commandShape, driftMarkers, expectedSpec, fieldShape, isDriftMarker, specDrift } from "./drift.ts";
import { bootEnvNames, COMMAND_UNOBSERVABLE, type AdapterInfo, type LaunchSpec, type ProviderMachineStatus } from "./types.ts";

const info: AdapterInfo = { provider: "runpod", selfIdentity: { env: "RUNPOD_POD_ID" }, bootDelivery: { kind: "env", name: "SBGPU_BOOT_TOKEN" } };
const spec: LaunchSpec = {
  machineId: "mch_a",
  incarnation: 1,
  name: "sbg-test-a-1",
  gpuType: "L4",
  gpuCount: 1,
  dataCenter: "EU-SE-1",
  image: "runpod/pytorch:x",
  diskGb: 40,
  bootToken: "tok",
  launcher: ["/bin/sh", "-c", "script"],
  maxProviderCostPerHour: 700_000,
};
const expected = expectedSpec(spec, info, "pod1");

const clean: ProviderMachineStatus = {
  provider: "runpod",
  providerMachineId: "pod1",
  parsedName: null,
  machineId: "mch_a",
  state: "running",
  rawStatus: "RUNNING",
  gpuType: "L4",
  gpuCount: 1,
  dataCenter: "EU-SE-1",
  image: "runpod/pytorch:x",
  diskGb: 40,
  volumeGb: 0,
  envNames: ["SBGPU_BOOT_TOKEN"],
  exposedPorts: [],
  unexpectedSettings: [],
  command: ["/bin/sh", "-c", "script"],
  providerCostPerHour: 690_000,
  observedAt: "2026-11-24T12:00:00.000Z",
};

test("expectedSpec takes everything from the launch spec and the adapter", () => {
  assert.deepEqual(expected, {
    provider: "runpod",
    providerMachineId: "pod1",
    machineId: "mch_a",
    gpuType: "L4",
    gpuCount: 1,
    dataCenter: "EU-SE-1",
    image: "runpod/pytorch:x",
    diskGb: 40,
    envNames: ["SBGPU_BOOT_TOKEN"],
    exposedPorts: [],
    command: ["/bin/sh", "-c", "script"],
    maxProviderCostPerHour: 700_000,
  });
});

test("announce delivery: a VM's expected environment is exactly empty", () => {
  const vmInfo: AdapterInfo = { provider: "hyperstack", selfIdentity: null, bootDelivery: { kind: "announce" } };
  const e = expectedSpec({ ...spec, bootToken: "" }, vmInfo, "4242");
  assert.deepEqual(e.envNames, []);
  // A VM's command can't be observed: expected and reported as the unobservable marker, never as the launcher.
  assert.deepEqual(e.command, [COMMAND_UNOBSERVABLE]);
  const vm = { ...clean, provider: "hyperstack" as const, providerMachineId: "4242", envNames: [], command: [COMMAND_UNOBSERVABLE] };
  assert.deepEqual(specDrift(e, vm), []);
  assert.deepEqual(specDrift(e, { ...vm, command: [...spec.launcher] }).map((d) => d.field), ["command"]);
  // A container's expected command stays its launcher.
  assert.deepEqual(expectedSpec(spec, info, "pod1").command, [...spec.launcher]);
  assert.deepEqual(specDrift(e, { ...vm, envNames: [] }).filter((d) => d.field === "envNames"), []);
  for (const envNames of [["SBGPU_BOOT_TOKEN"], [""], ["<unreadable>"]]) {
    assert.deepEqual(specDrift(e, { ...vm, envNames }).map((d) => d.field), ["envNames"], JSON.stringify(envNames));
  }
});

test("bootEnvNames: the env variable, or none", () => {
  assert.deepEqual(bootEnvNames({ kind: "env", name: "SBGPU_BOOT_TOKEN" }), ["SBGPU_BOOT_TOKEN"]);
  assert.deepEqual(bootEnvNames({ kind: "announce" }), []);
});

test("a machine as launched has no drift", () => {
  assert.deepEqual(specDrift(expected, clean), []);
  assert.deepEqual(specDrift(expected, { ...clean, providerCostPerHour: 700_000 }), [], "a rate at the cap is fine");
});

const cases: Array<[string, Partial<ProviderMachineStatus>]> = [
  ["provider", { provider: "hyperstack" }],
  ["providerMachineId", { providerMachineId: "pod2" }],
  ["machineId", { machineId: "mch_b" }],
  ["machineId", { machineId: null }],
  ["gpuType", { gpuType: "RTX-4090" }],
  ["gpuType", { gpuType: null }],
  ["gpuCount", { gpuCount: 2 }],
  ["dataCenter", { dataCenter: "EU-RO-1" }],
  ["dataCenter", { dataCenter: null }],
  ["image", { image: "attacker/miner:latest" }],
  ["diskGb", { diskGb: 41 }],
  ["diskGb", { diskGb: 39 }],
  ["volumeGb", { volumeGb: 10 }],
  ["volumeGb", { volumeGb: Number.POSITIVE_INFINITY }],
  ["volumeGb", { volumeGb: Number.NaN }],
  ["diskGb", { diskGb: Number.NaN }],
  ["gpuCount", { gpuCount: Number.NaN }],
  ["exposedPorts", { exposedPorts: ["<unreadable>"] }],
  ["envNames", { envNames: ["<unreadable>"] }],
  ["command", { command: ["<unreadable>"] }],
  ["image", { image: "<unreadable>" }],
  ["envNames", { envNames: ["SBGPU_BOOT_TOKEN", "EXTRA"] }],
  ["envNames", { envNames: [] }],
  ["envNames", { envNames: ["OTHER"] }],
  ["exposedPorts", { exposedPorts: ["22/tcp"] }],
  ["unexpectedSettings", { unexpectedSettings: ["cloud:COMMUNITY"] }],
  ["unexpectedSettings", { unexpectedSettings: ["ssh:proxy"] }],
  ["command", { command: ["/bin/sh", "-c", "other"] }],
  ["command", { command: ["/bin/sh", "-c"] }],
  ["command", { command: [] }],
  ["providerCostPerHour", { providerCostPerHour: 700_001 }],
  ["providerCostPerHour", { providerCostPerHour: null }],
];

for (const [field, change] of cases) {
  test(`drift in ${field}: ${JSON.stringify(change)}`, () => {
    const drift = specDrift(expected, { ...clean, ...change });
    assert.deepEqual(drift.map((d) => d.field), [field]);
  });
}

test("env names are compared as a set", () => {
  const e = expectedSpec(spec, info, "pod1");
  const two = { ...e, envNames: ["B", "A"] };
  assert.deepEqual(specDrift(two, { ...clean, envNames: ["A", "B"] }), []);
});

test("a terminated machine has no drift; other states are checked", () => {
  assert.deepEqual(specDrift(expected, { ...clean, state: "terminated", image: "x" }), []);
  for (const state of ["provisioning", "running", "stopping", "failed", "unknown"] as const) {
    assert.equal(specDrift(expected, { ...clean, state, image: "x" }).length, 1, state);
  }
});

test("drift reports both values", () => {
  assert.deepEqual(specDrift(expected, { ...clean, image: "y" }), [
    { field: "image", expected: '"runpod/pytorch:x"', observed: '"y"' },
  ]);
  assert.deepEqual(specDrift(expected, { ...clean, providerCostPerHour: 900_000 }), [
    { field: "providerCostPerHour", expected: "<= 700000", observed: "900000" },
  ]);
});

test("driftMarkers: field names, and settings in a fixed vocabulary only", () => {
  const d = (field: string) => ({ field, expected: "e", observed: "o" });
  assert.deepEqual(driftMarkers([], clean), []);
  assert.deepEqual(driftMarkers([d("image"), d("command"), d("envNames"), d("providerCostPerHour")], clean), ["image", "command", "envNames", "providerCostPerHour"]);
  for (const f of ["provider", "providerMachineId", "machineId", "gpuType", "gpuCount", "dataCenter", "diskGb", "volumeGb", "exposedPorts"]) {
    assert.deepEqual(driftMarkers([d(f)], clean), [f]);
  }
  // A field specDrift never reports is "other", never its own name.
  assert.deepEqual(driftMarkers([d("MARKER")], clean), ["other"]);
  const withSettings = (unexpectedSettings: string[]) => ({ ...clean, unexpectedSettings });
  assert.deepEqual(
    driftMarkers([d("unexpectedSettings")], withSettings(["cloud:COMMUNITY", "ssh:proxy", "ssh:direct:<unreadable>", "template:MARKER", "globalNetworking:enabled", "ssh:key", "shade_cloud:false", "rental:spot", "template_id:set", "cluster_id:<unreadable>", "commitment_id:set", "MARKER"])),
    [
      "unexpectedSettings:cloud:other", "unexpectedSettings:ssh:proxy", "unexpectedSettings:ssh:direct:unreadable", "unexpectedSettings:template:other",
      "unexpectedSettings:globalNetworking:enabled", "unexpectedSettings:ssh:key", "unexpectedSettings:shade_cloud:false", "unexpectedSettings:rental:other",
      "unexpectedSettings:template_id:set", "unexpectedSettings:cluster_id:unreadable", "unexpectedSettings:commitment_id:set", "unexpectedSettings:other",
    ],
  );
  // The field without any setting to name, and prototype names are not vocabulary.
  assert.deepEqual(driftMarkers([d("unexpectedSettings")], withSettings([])), ["unexpectedSettings"]);
  assert.deepEqual(driftMarkers([d("unexpectedSettings")], withSettings(["constructor:toString"])), ["unexpectedSettings:other:other"]);
  assert.deepEqual(driftMarkers([d("toString")], clean), ["other"]);
});

test("isDriftMarker accepts exactly what driftMarkers can produce", () => {
  // Everything driftMarkers produces passes.
  const d = (field: string) => ({ field, expected: "e", observed: "o" });
  const all = driftMarkers(
    ["provider", "image", "command", "MARKER", "unexpectedSettings"].map(d),
    { ...clean, unexpectedSettings: ["cloud:COMMUNITY", "ssh:direct:<unreadable>", "MARKER:x:y", "shade_cloud:false", "a:b:c:d:e"] },
  );
  for (const m of all) assert.equal(isDriftMarker(m), true, m);
  for (const m of ["SYNTHETICSECRET", "unexpectedSettings:SYNTHETICSECRET", "image:other", "other:other", "", "unexpectedSettings:",
    "unexpectedSettings:ssh:proxy:other:other", "toString", "unexpectedSettings:constructor", "__proto__", "Image", 7, null, undefined]) {
    assert.equal(isDriftMarker(m), false, String(m));
  }
  assert.equal(isDriftMarker("unexpectedSettings:ssh:proxy:other"), true);
  assert.deepEqual(driftMarkers([d("unexpectedSettings")], { ...clean, unexpectedSettings: ["a:b:c:d", "a:b:c"] }), ["unexpectedSettings:other", "unexpectedSettings:other:other:other"]);
});

test("fieldShape gives a field's form and size, never its value", () => {
  assert.deepEqual(fieldShape(undefined), { kind: "absent", length: null });
  assert.deepEqual(fieldShape(null), { kind: "null", length: null });
  assert.deepEqual(fieldShape("abc"), { kind: "string", length: 3 });
  assert.deepEqual(fieldShape(""), { kind: "string", length: 0 });
  assert.deepEqual(fieldShape([1, 2]), { kind: "array", length: 2 });
  assert.deepEqual(fieldShape(0), { kind: "number", length: null });
  assert.deepEqual(fieldShape(false), { kind: "boolean", length: null });
  assert.deepEqual(fieldShape({ a: 1 }), { kind: "object", length: null });
});

test("commandShape compares a provider's command fields with the launcher, without their text", () => {
  const launcher = ["/bin/sh", "-c", "script MARKER"];
  const same = commandShape({ entrypoint: [...launcher], cmd: [] }, launcher);
  assert.deepEqual(same, {
    entrypoint: { kind: "array", length: 3 }, cmd: { kind: "array", length: 0 },
    entrypointItems: [{ length: 7, matches: true, commonPrefix: 7 }, { length: 2, matches: true, commonPrefix: 2 }, { length: 13, matches: true, commonPrefix: 13 }],
    entrypointMatches: true,
  });
  // The entrypoint alone is compared: a split between entrypoint and cmd never matches.
  const split = commandShape({ entrypoint: ["/bin/sh"], cmd: ["-c", "script MARKER"] }, launcher);
  assert.equal(split.entrypointMatches, false);
  assert.deepEqual(split.cmd, { kind: "array", length: 2 });
  assert.equal(commandShape({ entrypoint: [], cmd: [...launcher] }, launcher).entrypointMatches, false);
  // cmd null or absent: the entrypoint still matches; cmd's form is reported.
  const nullCmd = commandShape({ entrypoint: [...launcher], cmd: null }, launcher);
  assert.equal(nullCmd.entrypointMatches, true);
  assert.deepEqual(nullCmd.cmd, { kind: "null", length: null });
  assert.deepEqual(commandShape({ entrypoint: [...launcher] }, launcher).cmd, { kind: "absent", length: null });
  // An altered script: where the two first differ, not how.
  const altered = commandShape({ entrypoint: ["/bin/sh", "-c", "script MARKEX trailing"], cmd: [] }, launcher);
  assert.deepEqual(altered.entrypointItems[2], { length: 22, matches: false, commonPrefix: 12 });
  assert.equal(altered.entrypointMatches, false);
  // A string entrypoint, and RunPod's args: args is not read at all.
  assert.equal(commandShape({ entrypoint: launcher.join(" ") }, launcher).entrypointMatches, false);
  const withArgs = commandShape({ entrypoint: [...launcher], cmd: [], args: "MARKER display" }, launcher);
  assert.deepEqual(withArgs, same);
  assert.ok(!("args" in withArgs));
  // Non-string items, extra items, and at most 8 items described.
  const odd = commandShape({ entrypoint: ["/bin/sh", 5, "-c", "x", "a", "b", "c", "d", "e", "f"], cmd: [] }, launcher);
  assert.equal(odd.entrypointItems.length, 8);
  assert.deepEqual(odd.entrypointItems[1], { length: null, matches: false, commonPrefix: 0 });
  assert.deepEqual(odd.entrypointItems[3], { length: 1, matches: false, commonPrefix: 0 });
  assert.equal(odd.entrypointMatches, false);
  assert.equal(commandShape({ entrypoint: [...launcher, "extra"], cmd: [] }, launcher).entrypointMatches, false);
  assert.equal(commandShape({ entrypoint: launcher.slice(0, 2), cmd: [] }, launcher).entrypointMatches, false);
  for (const s of [same, altered, odd, withArgs]) assert.ok(!JSON.stringify(s).includes("MARKER"));
});

test("an adapter's exposed ports are held exactly, in any order: one more, one fewer or one changed is drift", () => {
  const withPorts: AdapterInfo = { ...info, exposedPorts: ["7780/http", "22/tcp"] };
  const e = expectedSpec(spec, withPorts, "pod1");
  assert.deepEqual(e.exposedPorts, ["7780/http", "22/tcp"]);
  assert.deepEqual(specDrift(e, { ...clean, exposedPorts: ["22/tcp", "7780/http"] }), [], "any order");
  for (const ports of [[], ["22/tcp"], ["7780/http", "22/tcp", "8888/http"], ["7780/http", "2222/tcp"], ["<unreadable>"]]) {
    assert.deepEqual(specDrift(e, { ...clean, exposedPorts: ports }).map((d) => d.field), ["exposedPorts"], JSON.stringify(ports));
  }
  // (an adapter without ports expects none, as before)
  assert.deepEqual(expectedSpec(spec, info, "pod1").exposedPorts, []);
});
