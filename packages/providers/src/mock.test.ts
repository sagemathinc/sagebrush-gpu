import { test } from "node:test";
import assert from "node:assert/strict";
import { newId } from "@sbgpu/api";
import { BOOT_TOKEN_ENV } from "@sbgpu/machine";
import { ProviderError } from "./errors.ts";
import { machineName } from "./machine-name.ts";
import { MOCK_FAILURES, mockProviders } from "./mock.ts";
import { runpodCountry } from "./runpod/catalog.ts";
import { vastMachineId } from "./vast/catalog.ts";
import type { LaunchSpec, Offer } from "./types.ts";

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
const vspec = () => ({ ...spec(newId("machine"), "machine-4242"), gpuType: "RTX-3090" });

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
  assert.deepEqual([r.image, r.command, r.envNames, r.exposedPorts, r.unexpectedSettings], [s.image, [...s.launcher], [BOOT_TOKEN_ENV], ["7780/http", "22/tcp"], []]);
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
  t.now = 10; // (the pods so far reach running before the knob is armed)
  m.fail("pod_exits", { times: 2 });
  const a = (await m.container.vast.launch(vspec())).providerMachineId;
  const b = (await m.container.vast.launch(vspec())).providerMachineId;
  const c = (await m.container.vast.launch(vspec())).providerMachineId;
  t.now = 20;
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

test("Codex HOLD r2 (#152): which pod exits never depends on which pod is read first", async () => {
  for (const read of ["b-first", "pods-first", "list-first"] as const) {
    const t = { now: 0 };
    const m = mockProviders({ podDelayMs: 10, clock: () => t.now });
    const a = (await m.container.runpod.launch(spec())).providerMachineId; // (due at 10)
    t.now = 5;
    m.fail("pod_exits");
    const b = (await m.container.runpod.launch(spec())).providerMachineId; // (due at 15)
    t.now = 15;
    if (read === "pods-first") m.pods("runpod");
    if (read === "list-first") await m.container.runpod.listMachines();
    assert.equal((await m.container.runpod.status(b)).state, "running", read);
    assert.equal((await m.container.runpod.status(a)).state, "failed", read);
  }
  // a pod that reached running before the knob was armed isn't the one that exits
  const t = { now: 0 };
  const m = mockProviders({ podDelayMs: 10, clock: () => t.now });
  const a = (await m.container.runpod.launch(spec())).providerMachineId;
  t.now = 12;
  m.fail("pod_exits");
  const b = (await m.container.runpod.launch(spec())).providerMachineId;
  t.now = 30;
  assert.deepEqual([(await m.container.runpod.status(a)).state, (await m.container.runpod.status(b)).state], ["running", "failed"]);
  // nor one terminated before it ran
  const c = (await m.container.runpod.launch(spec())).providerMachineId;
  m.fail("pod_exits");
  await m.container.runpod.terminate(c);
  const d = (await m.container.runpod.launch(spec())).providerMachineId;
  t.now = 50;
  assert.deepEqual([(await m.container.runpod.status(c)).state, (await m.container.runpod.status(d)).state], ["terminated", "failed"]);
});

test("Codex HOLD r2 (#152): GPU counts and prices as each real lister has them", async () => {
  const m = mockProviders({ clock: () => 0 });
  for (const n of [17, 1e308]) await assert.rejects(m.listers.runpod.listOffers({ gpuCount: n }), RangeError, String(n));
  assert.equal((await m.listers.runpod.listOffers({ gpuCount: 16 })).length, 6);
  assert.deepEqual(await m.listers.vast.listOffers({ gpuCount: 1e308 }), [], "no price it could quote");
  for (const n of [1, 2, 16, 1000]) {
    for (const o of [...(await m.listers.runpod.listOffers({ gpuCount: Math.min(n, 16) })), ...(await m.listers.vast.listOffers({ gpuCount: n }))]) {
      assert.ok(Number.isSafeInteger(o.providerCostPerHour) && o.providerCostPerHour > 0 && o.providerCostPerHour <= 1_000_000_000, `${o.dataCenter} ${n}`);
    }
  }
});

test("Codex HOLD r2 (#152): a launch is priced from its offer; Vast refuses an ask above the cap with no pod, RunPod refuses its pod by id", async () => {
  const m = mockProviders({ clock: () => 0 });
  const v = { ...vspec(), maxProviderCostPerHour: 219_999 }; // (RTX-3090 at machine-4242: 220,000)
  await assert.rejects(m.container.vast.launch(v), (e) => e instanceof ProviderError && e.kind === "unplaceable" && e.providerMachineId === null);
  assert.equal(m.pods("vast").length, 0);
  const id = (await m.container.vast.launch({ ...v, maxProviderCostPerHour: 220_000 })).providerMachineId;
  assert.equal((await m.container.vast.status(id)).providerCostPerHour, 220_000, "its price, not the cap");
  await assert.rejects(m.container.runpod.launch({ ...spec(), maxProviderCostPerHour: 399_999 }), (e) => e instanceof ProviderError && e.kind === "price_above_cap" && e.providerMachineId === "mock-runpod-0001");
  assert.equal(m.pods("runpod").length, 1, "RunPod's pod exists, for the caller to end by its id");
  const two = (await m.container.runpod.launch({ ...spec(), gpuCount: 2 })).providerMachineId; // (A40 at EU-SE-1: 400,000 a GPU)
  assert.equal((await m.container.runpod.status(two)).providerCostPerHour, 800_000);
  await assert.rejects(m.container.runpod.launch({ ...spec(), gpuType: "L40S" }), (e) => e instanceof ProviderError && e.kind === "no_capacity", "no such offer");
});

test("Codex HOLD r2 (#152): a failure a create hook arms is the next create's, not its own", async () => {
  let first = true;
  const m = mockProviders({
    clock: () => 0,
    onCreate: () => {
      if (first) m.fail("lost_reply");
      first = false;
    },
  });
  assert.equal((await m.container.runpod.launch(spec())).providerMachineId, "mock-runpod-0001");
  await assert.rejects(m.container.runpod.launch(spec()), (e) => e instanceof ProviderError && e.kind === "outcome_unknown");
});

test("Codex HOLD r2 (#152): the offer tables, exactly, and every offer launches at its own price", async () => {
  const m = mockProviders({ clock: () => 0 });
  // (every field of every offer: a change to the tables is a change to these lines)
  const fields = (o: Offer) => [o.provider, o.gpuType, o.gpuCount, o.dataCenter, o.country, o.providerCostPerHour, o.stock, o.observedAt];
  const at = new Date(0).toISOString();
  const vast = await m.listers.vast.listOffers({ gpuCount: 1 });
  assert.deepEqual(vast.map(fields), [
    ["vast", "RTX-3090", 1, "machine-4242", "CA", 220_000, "high", at],
    ["vast", "RTX-4090", 1, "machine-5150", "US", 380_000, "medium", at],
    ["vast", "L4", 1, "machine-6011", "NO", 360_000, "low", at],
    ["vast", "A100-80GB-SXM", 1, "machine-7337", "US", 1_200_000, "medium", at],
  ]);
  const runpod = await m.listers.runpod.listOffers({ gpuCount: 1 });
  assert.deepEqual(runpod.map(fields), [
    ["runpod", "L4", 1, "EU-SE-1", "SE", 430_000, "high", at],
    ["runpod", "RTX-A4000", 1, "EU-RO-1", "RO", 250_000, "medium", at],
    ["runpod", "A40", 1, "EU-SE-1", "SE", 400_000, "high", at],
    ["runpod", "RTX-4090", 1, "US-TX-3", "US", 690_000, "low", at],
    ["runpod", "A100-80GB-PCIE", 1, "US-KS-2", "US", 1_640_000, "medium", at],
    ["runpod", "H100-80GB-SXM", 1, "US-GA-1", "US", 2_990_000, "none", at],
  ]);
  assert.deepEqual((await m.listers.runpod.listOffers({ gpuCount: 3 })).map((o) => o.providerCostPerHour), [1_290_000, 750_000, 1_200_000, 2_070_000, 4_920_000, 8_970_000]);
  for (const [p, offers] of [["vast", vast], ["runpod", runpod]] as const) {
    for (const o of offers) {
      const s = { ...spec(newId("machine"), o.dataCenter), gpuType: o.gpuType, maxProviderCostPerHour: o.providerCostPerHour };
      const id = (await m.container[p].launch(s)).providerMachineId;
      assert.equal((await m.container[p].status(id)).providerCostPerHour, o.providerCostPerHour, `${p} ${o.dataCenter}`);
    }
  }
});

test("Codex HOLD r3 (#152): a hook changing the caller's spec changes no outcome; the cap is the launch's own", async () => {
  for (const [cap, hookCap, ok] of [[399_999, 500_000, false], [400_000, 1, true]] as const) {
    const s: LaunchSpec = { ...spec(), maxProviderCostPerHour: cap };
    const m = mockProviders({ clock: () => 0, onCreate: () => { (s as { maxProviderCostPerHour: number }).maxProviderCostPerHour = hookCap; throw new Error("and fails"); } });
    if (ok) assert.equal((await m.container.runpod.launch(s)).providerMachineId, "mock-runpod-0001");
    else await assert.rejects(m.container.runpod.launch(s), (e) => e instanceof ProviderError && e.kind === "price_above_cap" && e.providerMachineId === "mock-runpod-0001");
  }
});

test("Codex HOLD r3 (#152): a spec either adapter refuses before its create is refused here the same way, with no pod made", async () => {
  const m = mockProviders({ clock: () => 0 });
  const bad: Array<[string, (s: LaunchSpec) => LaunchSpec]> = [
    ["empty launcher", (s) => ({ ...s, launcher: [] })],
    ["empty boot token", (s) => ({ ...s, bootToken: "" })],
    ["GPU type the provider doesn't have", (s) => ({ ...s, gpuType: "NOT-A-GPU" })],
  ];
  for (const [what, f] of bad) {
    await assert.rejects(m.container.runpod.launch(f(spec())), (e) => e instanceof ProviderError && e.kind === "invalid_request", `runpod: ${what}`);
    await assert.rejects(m.container.vast.launch(f(vspec())), (e) => e instanceof ProviderError && e.kind === "invalid_request", `vast: ${what}`);
  }
  await assert.rejects(m.container.vast.launch({ ...vspec(), image: "Not An Image" }), (e) => e instanceof ProviderError && e.kind === "invalid_request");
  assert.deepEqual([m.pods("runpod").length, m.pods("vast").length], [0, 0]);
});

test("Codex HOLD r4 (#152): what an adapter refuses before its create leaves an armed capacity failure for the create", async () => {
  const m = mockProviders({ clock: () => 0 });
  m.fail("no_capacity", { provider: "vast" });
  await assert.rejects(m.container.vast.launch({ ...vspec(), maxProviderCostPerHour: 219_999 }), (e) => e instanceof ProviderError && e.kind === "unplaceable");
  await assert.rejects(m.container.vast.launch({ ...vspec(), maxProviderCostPerHour: 220_000 }), (e) => e instanceof ProviderError && e.kind === "no_capacity", "the create's");
  assert.equal((await m.container.vast.launch(vspec())).providerMachineId, "mock-vast-0001");
  m.fail("no_capacity", { provider: "runpod" });
  await assert.rejects(m.container.runpod.launch({ ...spec(), gpuCount: 17 }), (e) => e instanceof ProviderError && e.kind === "unplaceable");
  await assert.rejects(m.container.runpod.launch(spec()), (e) => e instanceof ProviderError && e.kind === "no_capacity", "the create's");
});

test("Codex HOLD r4 (#152): RunPod refuses a GPU count its lister refuses, with no pod; no launch is priced at zero or less", async () => {
  const m = mockProviders({ clock: () => 0 });
  for (const n of [17, 0, -1, 1.5, 1e308]) {
    await assert.rejects(m.container.runpod.launch({ ...spec(), gpuCount: n, maxProviderCostPerHour: 10_000_000 }), (e) => e instanceof ProviderError && (e.kind === "unplaceable" || e.kind === "invalid_request") && e.providerMachineId === null, String(n));
    // (Vast has no fixed maximum: only a count that isn't one, or one priced past what it would quote)
    if (n !== 17) await assert.rejects(m.container.vast.launch({ ...vspec(), gpuCount: n, maxProviderCostPerHour: 10_000_000 }), (e) => e instanceof ProviderError && e.providerMachineId === null, `vast ${n}`);
  }
  assert.deepEqual([m.pods("runpod").length, m.pods("vast").length], [0, 0]);
  const sixteen = (await m.container.runpod.launch({ ...spec(), gpuCount: 16, maxProviderCostPerHour: 10_000_000 })).providerMachineId;
  assert.equal((await m.container.runpod.status(sixteen)).providerCostPerHour, 6_400_000);
});

test("Codex HOLD r5 (#152): a clock that steps back never makes a pod that ran read provisioning again", async () => {
  const t = { now: 0 };
  const m = mockProviders({ podDelayMs: 10, clock: () => t.now });
  m.fail("pod_exits");
  const a = (await m.container.runpod.launch(spec())).providerMachineId;
  const b = (await m.container.runpod.launch(spec())).providerMachineId;
  const states: string[] = [];
  for (const at of [9, 10, 9, 0]) {
    t.now = at;
    states.push(`${(await m.container.runpod.status(a)).state}/${(await m.container.runpod.status(b)).state}`);
  }
  assert.deepEqual(states, ["provisioning/provisioning", "failed/running", "failed/running", "failed/running"]);
});

test("Codex HOLD r5 (#152): Vast reports a launcher past its limits as unreadable, and refuses that instance by its id", async () => {
  const m = mockProviders({ clock: () => 0, podDelayMs: 0 });
  const at = (chars: number) => ({ ...vspec(), launcher: ["/opt/sbgpu/launcher", "x".repeat(chars - "/opt/sbgpu/launcher".length)] });
  const ok = (await m.container.vast.launch(at(8192))).providerMachineId;
  assert.equal((await m.container.vast.status(ok)).command.join("").length, 8192);
  await assert.rejects(m.container.vast.launch(at(8193)), (e) => e instanceof ProviderError && e.kind === "spec_mismatch" && e.providerMachineId === "mock-vast-0002");
  assert.deepEqual((await m.container.vast.status("mock-vast-0002")).command, ["<unreadable>"]);
  await assert.rejects(m.container.vast.launch({ ...vspec(), launcher: Array.from({ length: 65 }, () => "a") }), (e) => e instanceof ProviderError && e.kind === "spec_mismatch");
  // (RunPod reports any launcher it was given)
  const r = (await m.container.runpod.launch({ ...spec(), launcher: at(8193).launcher })).providerMachineId;
  assert.equal((await m.container.runpod.status(r)).command.join("").length, 8193);
});

test("Codex HOLD r5 (#152): a Vast ask it can't price is unplaceable, not no capacity", async () => {
  const m = mockProviders({ clock: () => 0 });
  // (RTX-3090 at 220,000 a GPU: 4,546 of them is $1,000.12/hour, past the $1,000 ceiling)
  await assert.rejects(m.container.vast.launch({ ...vspec(), gpuCount: 4546, maxProviderCostPerHour: 1_000_000_000 }), (e) => e instanceof ProviderError && e.kind === "unplaceable");
  await assert.rejects(m.container.vast.launch({ ...vspec(), gpuType: "L4" }), (e) => e instanceof ProviderError && e.kind === "no_capacity", "no such ask on that machine");
  assert.deepEqual(await m.listers.vast.listOffers({ gpuCount: 4546 }), [], "and none is listed");
});

test("Codex HOLD r5 (#152): offers and pods carry the clock's time as observedAt", async () => {
  const now = Date.parse("2026-12-01T00:00:01.234Z");
  const m = mockProviders({ clock: () => now, podDelayMs: 0 });
  for (const o of [...(await m.listers.runpod.listOffers({ gpuCount: 1 })), ...(await m.listers.vast.listOffers({ gpuCount: 1 }))]) assert.equal(o.observedAt, "2026-12-01T00:00:01.234Z");
  const r = (await m.container.runpod.launch(spec())).providerMachineId;
  const v = (await m.container.vast.launch(vspec())).providerMachineId;
  for (const s of [await m.container.runpod.status(r), await m.container.vast.status(v), ...m.pods("runpod"), ...(await m.container.vast.listMachines()), await m.container.vast.status("mock-vast-9999")]) {
    assert.equal(s.observedAt, "2026-12-01T00:00:01.234Z", s.providerMachineId);
  }
});

test("Codex HOLD r6 (#152): a pod's state follows the latest time any call read, offers included, so a first poll after the clock steps back still sees it ran", async () => {
  for (const armed of [true, false]) {
    const t = { now: 0 };
    const m = mockProviders({ podDelayMs: 10, clock: () => t.now });
    if (armed) m.fail("pod_exits");
    const id = (await m.container.runpod.launch(spec())).providerMachineId;
    t.now = 10;
    await m.listers.runpod.listOffers({ gpuCount: 1 }); // (the only read at 10)
    t.now = 9;
    const r = await m.container.runpod.status(id);
    assert.equal(r.state, armed ? "failed" : "running", String(armed));
    assert.equal(r.observedAt, new Date(9).toISOString(), "observedAt is the call's own time");
  }
});

test("Codex HOLD r6 (#152): a Vast launcher whose first argument is literally <unreadable> is echoed and accepted", async () => {
  const m = mockProviders({ clock: () => 0, podDelayMs: 0 });
  const id = (await m.container.vast.launch({ ...vspec(), launcher: ["<unreadable>", "--boot"] })).providerMachineId;
  assert.deepEqual((await m.container.vast.status(id)).command, ["<unreadable>", "--boot"]);
});

test("Codex HOLD r6 (#152): a hook returning a callable thenable that rejects never becomes an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const thenable = () => {
      const f = () => undefined;
      const rejected = Promise.reject(new Error("forwarded"));
      return Object.assign(f, { then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => rejected.then(ok, bad) });
    };
    const m = mockProviders({ clock: () => 0, onCreate: thenable, onTerminate: thenable });
    const { providerMachineId: id } = await m.container.runpod.launch(spec());
    await m.container.runpod.terminate(id);
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("Codex HOLD r7 (#152): a pod made after the clock steps back still waits its own delay", async () => {
  for (const [armed, resetFirst] of [[false, false], [true, false], [false, true], [true, true]] as const) {
    const t = { now: 100 };
    const m = mockProviders({ podDelayMs: 10, clock: () => t.now });
    await m.listers.runpod.listOffers({ gpuCount: 1 }); // (the latest time read: 100)
    t.now = 0;
    if (resetFirst) m.reset();
    if (armed) m.fail("pod_exits");
    const id = (await m.container.runpod.launch(spec())).providerMachineId;
    const states: string[] = [];
    for (const at of [0, 9, 10]) {
      t.now = at;
      states.push((await m.container.runpod.status(id)).state);
    }
    assert.deepEqual(states, ["provisioning", "provisioning", armed ? "failed" : "running"], `armed ${armed}, reset ${resetFirst}`);
  }
});

test("Codex HOLD r7 (#152): RunPod refuses by its id a pod whose disk size isn't a whole number of GB", async () => {
  const m = mockProviders({ clock: () => 0 });
  await assert.rejects(m.container.runpod.launch({ ...spec(), diskGb: 20.5 }), (e) => e instanceof ProviderError && e.kind === "spec_mismatch" && e.providerMachineId === "mock-runpod-0001");
  assert.equal(m.pods("runpod").length, 1, "the pod exists, for the caller to end by its id");
  assert.equal((await m.container.runpod.launch(spec())).providerMachineId, "mock-runpod-0002");
});

test("Codex HOLD r8 (#152): RunPod reads back a disk size that isn't a whole non-negative number as NaN and refuses the pod by its id; Vast reads a non-string argument as unreadable", async () => {
  const m = mockProviders({ clock: () => 0, podDelayMs: 0 });
  for (const [i, disk] of [[1, -1], [2, 20.5]] as const) {
    const id = `mock-runpod-000${i}`;
    await assert.rejects(m.container.runpod.launch({ ...spec(), diskGb: disk }), (e) => e instanceof ProviderError && e.kind === "spec_mismatch" && e.providerMachineId === id, String(disk));
    assert.ok(Number.isNaN((await m.container.runpod.status(id)).diskGb), `${disk} reads NaN`);
  }
  const sparse = new Array<string>(1);
  await assert.rejects(m.container.vast.launch({ ...vspec(), launcher: sparse }), (e) => e instanceof ProviderError && e.kind === "spec_mismatch" && e.providerMachineId === "mock-vast-0001");
  assert.deepEqual((await m.container.vast.status("mock-vast-0001")).command, ["<unreadable>"]);
  assert.equal((await m.container.vast.listMachines()).length, 1, "listing still works");
  await m.container.vast.terminate("mock-vast-0001");
  assert.equal((await m.container.vast.status("mock-vast-0001")).state, "terminated");
});

test("a RunPod pod exposes the launch's two ports and publishes its sshd once running; a Vast pod neither", async () => {
  const t = { now: 0 };
  const m = mockProviders({ podDelayMs: 10, clock: () => t.now });
  const r = (await m.container.runpod.launch(spec())).providerMachineId;
  const v = (await m.container.vast.launch(vspec())).providerMachineId;
  assert.equal((await m.container.runpod.status(r)).sshEndpoint, null, "not while provisioning");
  t.now = 10;
  const rs = await m.container.runpod.status(r);
  assert.deepEqual([rs.exposedPorts, rs.sshEndpoint], [["7780/http", "22/tcp"], { host: "ssh.mock.invalid", port: 20_001 }]);
  const vs = await m.container.vast.status(v);
  assert.deepEqual([vs.exposedPorts, vs.sshEndpoint], [[], null]);
  await m.container.runpod.terminate(r);
  assert.equal((await m.container.runpod.status(r)).sshEndpoint, null, "not once terminated");
});
