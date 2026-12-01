import { test } from "node:test";
import assert from "node:assert/strict";
import { newId } from "@sbgpu/api";
import { BOOT_TOKEN_ENV } from "@sbgpu/machine";
import { ProviderError } from "./errors.ts";
import { machineName } from "./machine-name.ts";
import { MOCK_FAILURES, mockProviders } from "./mock.ts";
import { runpodCountry } from "./runpod/catalog.ts";
import { vastMachineId } from "./vast/catalog.ts";
import type { LaunchSpec } from "./types.ts";

const spec = (machineId = newId("machine"), dataCenter = "EU-SE-1"): LaunchSpec => ({
  machineId,
  incarnation: 1,
  name: machineName("local", machineId, 1),
  gpuType: "A40",
  gpuCount: 1,
  dataCenter,
  image: "runpod/pytorch:2.8",
  diskGb: 20,
  bootToken: "t".repeat(43),
  launcher: ["/opt/sbgpu/launcher", "--boot"],
  maxProviderCostPerHour: 1_000_000,
});

/** A spec for a Vast launch: its data center is a Vast host machine, as the Vast adapter requires. */
const vspec = () => spec(newId("machine"), "machine-4242");

test("a pod provisions, then runs after podDelayMs, reporting exactly what it was launched with", async () => {
  const t = { now: 1_000 };
  const m = mockProviders({ podDelayMs: 500, clock: () => t.now });
  const s = spec();
  const { providerMachineId: id } = await m.container.runpod.launch(s);
  assert.equal(id, "mock-runpod-0001");
  assert.equal((await m.container.runpod.status(id)).state, "provisioning");
  t.now += 499;
  assert.equal((await m.container.runpod.status(id)).state, "provisioning");
  t.now += 1;
  const r = await m.container.runpod.status(id);
  assert.equal(r.state, "running");
  assert.equal(r.machineId, s.machineId);
  assert.deepEqual([r.image, r.command, r.envNames, r.exposedPorts, r.unexpectedSettings], [s.image, [...s.launcher], [BOOT_TOKEN_ENV], [], []]);
  assert.equal(r.parsedName?.incarnation, 1);
});

test("deterministic: ids count up per provider, offers are a fixed table, reset starts over", async () => {
  const m = mockProviders({ clock: () => 0 });
  assert.equal((await m.container.runpod.launch(spec())).providerMachineId, "mock-runpod-0001");
  assert.equal((await m.container.runpod.launch(spec())).providerMachineId, "mock-runpod-0002");
  assert.equal((await m.container.vast.launch(vspec())).providerMachineId, "mock-vast-0001");
  const a = await m.listers.runpod.listOffers({ gpuCount: 2 });
  const b = await mockProviders({ clock: () => 0 }).listers.runpod.listOffers({ gpuCount: 2 });
  assert.deepEqual(a, b);
  assert.ok(a.length > 0 && a.every((o) => o.provider === "runpod" && o.gpuCount === 2 && Number.isSafeInteger(o.providerCostPerHour)));
  assert.ok((await m.listers.vast.listOffers({ gpuCount: 1 })).every((o) => o.provider === "vast"));
  const one = await m.listers.runpod.listOffers({ gpuCount: 1 });
  assert.deepEqual(a.map((o) => o.providerCostPerHour), one.map((o) => o.providerCostPerHour * 2)); // (priced per GPU)
  m.fail("no_capacity");
  m.reset(); // (clears pending failures too)
  assert.equal(m.pods("runpod").length, 0);
  assert.equal((await m.container.runpod.launch(spec())).providerMachineId, "mock-runpod-0001");
});

test("terminate ends a pod; an unknown id reads terminated; listMachines lists every pod", async () => {
  const m = mockProviders({ clock: () => 0 });
  const { providerMachineId: id } = await m.container.vast.launch(vspec());
  assert.equal((await m.container.vast.listMachines()).length, 1);
  await m.container.vast.terminate(id);
  await m.container.vast.terminate(id); // (idempotent)
  assert.equal((await m.container.vast.status(id)).state, "terminated");
  const gone = await m.container.vast.status("mock-vast-9999");
  assert.deepEqual([gone.state, gone.providerMachineId, gone.machineId], ["terminated", "mock-vast-9999", null]);
});

test("failure knobs: no capacity, a lost reply (the pod exists), a pod that exits; each once, per provider", async () => {
  const t = { now: 0 };
  const m = mockProviders({ podDelayMs: 10, clock: () => t.now });
  m.fail("no_capacity", { provider: "runpod" });
  await assert.rejects(m.container.runpod.launch(spec()), (e) => e instanceof ProviderError && e.kind === "no_capacity" && e.providerMachineId === null);
  assert.equal(m.pods("runpod").length, 0);
  assert.equal((await m.container.vast.launch(vspec())).providerMachineId, "mock-vast-0001"); // (runpod's knob only)
  assert.equal((await m.container.runpod.launch(spec())).providerMachineId, "mock-runpod-0001"); // (once)
  m.fail("no_capacity", { provider: "vast" }); // (scoped: another provider's launch doesn't consume it)
  assert.equal((await m.container.runpod.launch(spec())).providerMachineId, "mock-runpod-0002");
  await assert.rejects(m.container.vast.launch(vspec()), (e) => e instanceof ProviderError && e.kind === "no_capacity");
  m.fail("lost_reply");
  await assert.rejects(m.container.runpod.launch(spec()), (e) => e instanceof ProviderError && e.kind === "outcome_unknown");
  assert.equal(m.pods("runpod").length, 3); // (the lost reply's pod exists, findable by name)
  m.fail("pod_exits", { times: 2 });
  const a = (await m.container.vast.launch(vspec())).providerMachineId;
  const b = (await m.container.vast.launch(vspec())).providerMachineId;
  const c = (await m.container.vast.launch(vspec())).providerMachineId;
  t.now = 10;
  assert.deepEqual([(await m.container.vast.status(a)).state, (await m.container.vast.status(b)).state, (await m.container.vast.status(c)).state], ["failed", "failed", "running"]);
  assert.throws(() => m.fail("nope" as never), RangeError);
  assert.throws(() => m.fail("no_capacity", { times: 0 }), RangeError);
  assert.deepEqual([...MOCK_FAILURES], ["no_capacity", "lost_reply", "pod_exits"]);
});

test("a spec whose name isn't its machine's is refused, with no pod made", async () => {
  const m = mockProviders({ clock: () => 0 });
  await assert.rejects(m.container.runpod.launch({ ...spec(), name: machineName("local", newId("machine"), 1) }), (e) => e instanceof ProviderError && e.kind === "invalid_request");
  assert.equal(m.pods("runpod").length, 0);
});

test("hooks: onCreate after a pod is made (a lost reply's too) with its spec; onTerminate once; a throwing hook changes nothing", async () => {
  const created: string[] = [];
  const ended: string[] = [];
  const m = mockProviders({
    clock: () => 0,
    onCreate: (p) => {
      created.push(`${p.provider}:${p.providerMachineId}:${p.spec.bootToken.length}`);
      throw new Error("the hook fails");
    },
    onTerminate: (p) => void ended.push(`${p.provider}:${p.providerMachineId}`),
  });
  const { providerMachineId: id } = await m.container.runpod.launch(spec());
  m.fail("lost_reply");
  await assert.rejects(m.container.runpod.launch(spec()), (e) => e instanceof ProviderError && e.kind === "outcome_unknown");
  m.fail("no_capacity");
  await assert.rejects(m.container.vast.launch(vspec()), (e) => e instanceof ProviderError && e.kind === "no_capacity");
  assert.deepEqual(created, ["runpod:mock-runpod-0001:43", "runpod:mock-runpod-0002:43"]);
  await m.container.runpod.terminate(id);
  await m.container.runpod.terminate(id);
  await m.container.runpod.terminate("mock-runpod-9999");
  assert.deepEqual(ended, ["runpod:mock-runpod-0001"]);
});

test("Codex HOLD (#152): offers in each adapter's own data-center form; a Vast launch elsewhere is refused as the adapter refuses it", async () => {
  const m = mockProviders({ clock: () => 0 });
  for (const o of await m.listers.vast.listOffers({ gpuCount: 1 })) assert.notEqual(vastMachineId(o.dataCenter), null, o.dataCenter);
  for (const o of await m.listers.runpod.listOffers({ gpuCount: 1 })) assert.equal(runpodCountry(o.dataCenter), o.country, o.dataCenter);
  await assert.rejects(m.container.vast.launch(spec(newId("machine"), "EU-SE-1")), (e) => e instanceof ProviderError && e.kind === "invalid_request");
  assert.equal(m.pods("vast").length, 0);
});

test("Codex HOLD (#152): pod_exits hits the next pod to reach running, not the next launch", async () => {
  const t = { now: 0 };
  const m = mockProviders({ podDelayMs: 10, clock: () => t.now });
  const a = (await m.container.runpod.launch(spec())).providerMachineId;
  t.now = 5;
  m.fail("pod_exits"); // (armed while A provisions)
  const b = (await m.container.runpod.launch(spec())).providerMachineId;
  t.now = 10;
  assert.equal((await m.container.runpod.status(b)).state, "provisioning", "B, polled first, isn't running yet");
  assert.equal((await m.container.runpod.status(a)).state, "failed", "A reaches running first, and exits");
  t.now = 15;
  assert.equal((await m.container.runpod.status(b)).state, "running");
  assert.equal((await m.container.runpod.status(a)).state, "failed", "and stays exited");
});

test("Codex HOLD (#152): a hook's event is a copy (mutating it changes no pod fact); a rejected async hook is caught", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const m = mockProviders({
      podDelayMs: 0,
      clock: () => 0,
      onCreate: async (p) => {
        assert.throws(() => ((p.spec as { image: string }).image = "evil"), TypeError);
        assert.throws(() => (p.spec.launcher as string[]).push("--evil"), TypeError);
        throw new Error("async onCreate fails");
      },
      onTerminate: () => Promise.reject(new Error("async onTerminate fails")),
    });
    const s = spec();
    const { providerMachineId: id } = await m.container.runpod.launch(s);
    (s.launcher as string[]).push("--after"); // (the caller's own spec, mutated after the launch)
    const r = await m.container.runpod.status(id);
    assert.deepEqual([r.image, r.command], ["runpod/pytorch:2.8", ["/opt/sbgpu/launcher", "--boot"]]);
    await m.container.runpod.terminate(id);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("Codex HOLD (#152): an invalid GPU count is refused as the real listers refuse it; an unknown pod reports no env names and no price", async () => {
  const m = mockProviders({ clock: () => 0 });
  for (const n of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(m.listers.runpod.listOffers({ gpuCount: n }), RangeError, String(n));
    await assert.rejects(m.listers.vast.listOffers({ gpuCount: n }), RangeError, String(n));
  }
  const gone = await m.container.vast.status("mock-vast-9999");
  assert.deepEqual([gone.state, gone.envNames, gone.command, gone.providerCostPerHour], ["terminated", [], [], null]);
});
