// The local full stack's fences (sagebrush-gpu#164; SEC's design conditions L1, L2 and L4):
//   L1: the bridge client and the loopback origin are in the local entry's bundle and never in the
//       deployed entry's (bundled as deploy bundles it), and configFromEnv stays https only;
//   L2: the bridge refuses every request that isn't the Worker's own (no token or the wrong one, a
//       "simple" content type, an Origin header, a Host that isn't exactly 127.0.0.1:<port>, an
//       oversized body, anything outside the closed schema), and a refused request starts nothing;
//   L4: the loopback origin rule takes an IP literal with an explicit port and nothing else, and the
//       relay URL comes from the configured origin.
// And the bridge itself: the mock's pods and its failures cross it intact.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { newId } from "@sbgpu/api";
import { ProviderError, machineName, mockProviders, type LaunchSpec, type MockPodEvent } from "@sbgpu/providers";
import { bundle } from "@sbgpu/testing/worker";
import { configFromEnv } from "../app.ts";
import { relayUrlFor } from "../enroll.ts";
import { BridgeProvider, BRIDGE_CLIENT_MARKER } from "./bridge-client.ts";
import { MAX_BRIDGE_BODY } from "./bridge-protocol.ts";
import { startBridge, type StartedBridge } from "./bridge-server.ts";
import { LOCAL_ORIGIN_MARKER, localConfig, parseLoopbackOrigin } from "./local-origin.ts";
import { localExpect, localLauncher } from "./local-worker.ts";

const spec = (machineId = newId("machine")): LaunchSpec => ({
  machineId,
  incarnation: 1,
  name: machineName("local", machineId, 1),
  gpuType: "A40",
  gpuCount: 1,
  dataCenter: "EU-SE-1",
  image: "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404",
  diskGb: 20,
  bootToken: "t".repeat(43),
  launcher: ["sbgpu-local-agent"],
  maxProviderCostPerHour: 1_000_000,
});

test("L1: the bridge client and the loopback origin are bundled for the local entry, never for the deployed one", async () => {
  const deployed = await bundle("packages/control/src/entry.ts");
  const local = await bundle("packages/control/src/dev/entry-local.ts");
  for (const marker of [BRIDGE_CLIENT_MARKER, LOCAL_ORIGIN_MARKER]) {
    assert.ok(local.includes(marker), `the local bundle has ${marker} (so its absence below means something)`);
    assert.ok(!deployed.includes(marker), `the deployed bundle has no ${marker}`);
  }
  for (const word of ["DEV_BRIDGE_URL", "DEV_BRIDGE_TOKEN", "/bridge"]) assert.ok(!deployed.includes(word), `the deployed bundle has no ${word}`);
});

test("L1: configFromEnv stays https only; only the local config takes a loopback origin", () => {
  const vars = { MACHINE_DOMAIN: "m.example.com" };
  for (const o of ["http://127.0.0.1:8787", "http://[::1]:8787"]) {
    assert.throws(() => configFromEnv({ ...vars, APP_ORIGIN: o }), /https origin/, o);
    assert.equal(localConfig({ ...vars, APP_ORIGIN: o }).appOrigin, o);
  }
  assert.throws(() => localConfig({ ...vars, APP_ORIGIN: "https://gpu.example.com" }), new RegExp(LOCAL_ORIGIN_MARKER));
});

test("L4: a loopback origin is an IP literal with an explicit port, and nothing else", () => {
  for (const ok of ["http://127.0.0.1:8787", "http://127.0.0.1:1", "http://127.0.0.1:65535", "http://[::1]:8787"]) assert.equal(parseLoopbackOrigin(ok), ok, ok);
  for (const bad of [
    "http://localhost:8787",
    "http://127.0.0.2:8787",
    "http://0.0.0.0:8787",
    "http://127.1:8787",
    "http://127.0.0.1",
    "http://127.0.0.1:80",
    "http://127.0.0.1:0",
    "http://127.0.0.1:8787/",
    "http://127.0.0.1:8787/x",
    "http://127.0.0.1:8787?x",
    "http://127.0.0.1:8787#x",
    "http://u@127.0.0.1:8787",
    "https://127.0.0.1:8787",
    "ws://127.0.0.1:8787",
    "http://[::2]:8787",
    "not a url",
  ]) {
    assert.equal(parseLoopbackOrigin(bad), null, bad);
  }
});

test("L4: the relay URL comes from the configured origin: wss for https (all the deployed config takes), ws only for loopback", () => {
  assert.equal(relayUrlFor("https://gpu.example.com", "mch_1"), "wss://gpu.example.com/api/relay/v1/peer?machine=mch_1");
  assert.equal(relayUrlFor("http://127.0.0.1:8787", "mch_1"), "ws://127.0.0.1:8787/api/relay/v1/peer?machine=mch_1");
});

const bridges: StartedBridge[] = [];
after(async () => {
  for (const b of bridges) await b.close();
});

async function started() {
  const created: MockPodEvent[] = [];
  let t = 1_800_000_000_000;
  const m = mockProviders({ podDelayMs: 1000, clock: () => t, onCreate: (p) => void created.push(p) });
  const b = await startBridge({ provider: m.container.runpod });
  bridges.push(b);
  const client = new BridgeProvider({ url: b.url, token: b.token, fetch });
  return { m, b, client, created, advance: (ms: number) => void (t += ms) };
}

test("the bridge: the mock's pods cross it intact (launch, status, list, terminate)", async () => {
  const { m, client, created, advance } = await started();
  const s = spec();
  const { providerMachineId } = await client.launch(s);
  assert.equal(created.length, 1);
  assert.deepEqual(await client.status(providerMachineId), await m.container.runpod.status(providerMachineId));
  advance(1000);
  const running = await client.status(providerMachineId);
  assert.equal(running.state, "running");
  assert.equal(running.dataCenter, s.dataCenter);
  assert.equal(running.gpuType, s.gpuType);
  assert.deepEqual(await client.listMachines(), await m.container.runpod.listMachines());
  await client.terminate(providerMachineId);
  assert.equal((await client.status(providerMachineId)).state, "terminated");
});

test("the bridge: a provider's failure crosses as the same ProviderError (kind, status, retry, machines left)", async () => {
  const fields = (e: unknown) => {
    assert.ok(e instanceof ProviderError, String(e));
    return { provider: e.provider, kind: e.kind, message: e.message, httpStatus: e.httpStatus, retryAfterSeconds: e.retryAfterSeconds, machinesLeft: e.machinesLeft, drift: e.drift };
  };
  for (const failure of ["no_capacity", "lost_reply", "over the cap"] as const) {
    const { m, client } = await started();
    const direct = mockProviders({ podDelayMs: 1000, clock: () => 1_800_000_000_000 });
    if (failure !== "over the cap") {
      m.fail(failure, { provider: "runpod" });
      direct.fail(failure, { provider: "runpod" });
    }
    // (RunPod makes the pod, then refuses it by its id: the one failure here that leaves a machine)
    const s = failure === "over the cap" ? { ...spec(), maxProviderCostPerHour: 1 } : spec();
    const viaBridge = await client.launch(s).then(() => null, (e: unknown) => e);
    const viaMock = await direct.container.runpod.launch(s).then(() => null, (e: unknown) => e);
    assert.deepEqual(fields(viaBridge), fields(viaMock), failure);
    if (failure === "over the cap") assert.equal(fields(viaBridge).machinesLeft.length, 1, "the pod it left is named");
  }
});

test("L2: the bridge refuses every request that isn't the Worker's own, and a refused request starts nothing", async () => {
  const { b, created } = await started();
  const body = JSON.stringify({ op: "launch", args: { spec: spec() } });
  const host = new URL(b.url).host;
  const good = { "content-type": "application/json", authorization: `Bearer ${b.token}` };
  const raw = (headers: Record<string, string>, payload: string | Buffer = body, path = "/bridge", method = "POST") =>
    new Promise<number>((resolve, reject) => {
      // (node:http, so Host and Origin are exactly what each row sends)
      import("node:http").then(({ request }) => {
        let answered = false;
        const req = request({ host: "127.0.0.1", port: Number(new URL(b.url).port), path, method, headers: { host, ...headers } }, (res) => {
          answered = true;
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        // (a refusal may close the connection while a long body is still being written: the answer counts)
        req.on("error", (e) => (answered ? undefined : reject(e)));
        req.end(payload);
      }, reject);
    });
  const rows: Array<[string, Promise<number>]> = [
    ["no token", raw({ "content-type": "application/json" })],
    ["the wrong token", raw({ ...good, authorization: `Bearer ${"0".repeat(64)}` })],
    ["a short token", raw({ ...good, authorization: "Bearer abc" })],
    ["text/plain (a simple request)", raw({ ...good, "content-type": "text/plain" })],
    ["application/json with a charset", raw({ ...good, "content-type": "application/json; charset=utf-8" })],
    ["an Origin header", raw({ ...good, origin: "http://127.0.0.1:5180" })],
    ["Host localhost:<port>", raw({ ...good, host: `localhost:${new URL(b.url).port}` })],
    ["Host a name", raw({ ...good, host: "evil.example" })],
    ["Host without its port", raw({ ...good, host: "127.0.0.1" })],

    ["an unknown key", raw(good, JSON.stringify({ op: "launch", args: { spec: { ...spec(), extra: 1 } } }))],
    ["an unknown op", raw(good, JSON.stringify({ op: "exec", args: {} }))],
    ["not JSON", raw(good, "{")],
    ["another path", raw(good, body, "/")],
    ["GET", raw(good, "", "/bridge", "GET")],
  ];
  for (const [what, status] of rows) assert.notEqual(await status, 200, what);
  // (a body the schema would take, if it were read, refused for its size alone)
  const long = JSON.stringify({ op: "launch", args: { spec: { ...spec(), launcher: Array.from({ length: 6 }, () => "x".repeat(4000)) } } });
  assert.ok(long.length > MAX_BRIDGE_BODY && long.length < 2 * MAX_BRIDGE_BODY);
  assert.equal(await raw(good, long), 413, "an oversized body");
  // (a body that isn't strict UTF-8, as JSON requires: refused, not read with U+FFFD in place of the byte)
  const malformed = Buffer.concat([Buffer.from('{"op":"status","args":{"providerMachineId":"1'), Buffer.from([0xff]), Buffer.from('"}}')]);
  assert.equal(await raw(good, malformed), 400, "malformed UTF-8");
  assert.equal(created.length, 0, "no pod was made, so no local machine started");
  assert.equal(await raw(good), 200, "the same request, as the Worker sends it, is taken");
  assert.equal(created.length, 1);
});

test("the local launcher carries the release's agent pin, as the local machines read it and the agent presents it at enroll", () => {
  const sha = "0123456789abcdef".repeat(4);
  const launcher = localLauncher(sha);
  // (local-machine.ts launchPin's pattern: one argument holding SBGPU_AGENT_SHA256='<64 hex>')
  const pins = launcher.flatMap((a) => [.../\bSBGPU_AGENT_SHA256='([0-9a-f]{64})'/.exec(a)?.slice(1) ?? []]);
  assert.deepEqual(pins, [sha]);
});

test("L2: the bridge listens on 127.0.0.1 only: its port refuses a connection on every other address of this computer", async () => {
  const b = await startBridge({ provider: mockProviders({ podDelayMs: 1, clock: () => 0 }).container.runpod });
  const port = Number(new URL(b.url).port);
  const addrs = Object.values(networkInterfaces()).flat().filter((a) => a !== undefined && !a.internal && a.family === "IPv4").map((a) => a!.address);
  try {
    assert.ok(addrs.length > 0, "a non-loopback address to try");
    for (const host of addrs) {
      const r = await new Promise<string>((resolve) => {
        const sock = connect({ host, port }, () => {
          sock.destroy();
          resolve("connected");
        });
        sock.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
      });
      assert.equal(r, "ECONNREFUSED", host);
    }
  } finally {
    await b.close();
  }
});

test("the bridge client refuses a non-loopback bridge or a malformed token before any call", () => {
  const token = "a".repeat(64);
  for (const url of ["http://localhost:1234", "https://127.0.0.1:1234", "http://10.0.0.1:1234"]) {
    assert.throws(() => new BridgeProvider({ url, token, fetch }), new RegExp(BRIDGE_CLIENT_MARKER), url);
  }
  assert.throws(() => new BridgeProvider({ url: "http://127.0.0.1:1234", token: "short", fetch }), new RegExp(BRIDGE_CLIENT_MARKER));
});

test("a bridged mock pod passes first running's port check: it exposes exactly the ports the local expectation holds it to", async () => {
  const { client, advance } = await started();
  const { providerMachineId } = await client.launch(spec());
  advance(1000);
  const running = await client.status(providerMachineId);
  assert.equal(running.state, "running");
  const e = localExpect(localConfig({ APP_ORIGIN: "http://127.0.0.1:8787", MACHINE_DOMAIN: "machines.localhost" } as never), { image: "x", agentUrl: "https://example.invalid/a.tgz", agentSha256: "0".repeat(64) } as never);
  assert.ok(!("unusable" in e));
  // (observeContainer's comparison: the pod's ports and the expectation's, each sorted, exactly equal)
  assert.deepEqual([...running.exposedPorts].sort(), [...((e as { ports?: readonly string[] }).ports ?? [])].sort());
  assert.deepEqual([...running.exposedPorts].sort(), ["22/tcp", "7780/http"]);
});
