// The local Worker as Miniflare runs it (workerd, its fetch): the bundled dev entry reaches the runner's bridge
// (a scheduled run's container watchdog and sweep call it), and a bridge URL that answers with a redirect is
// refused, never followed. Node's fetch takes request options workerd refuses (redirect "error"), so the
// bridge client is checked here, in the runtime it ships to.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mockProviders } from "@sbgpu/providers";
import { startWorker, type StartedWorker } from "@sbgpu/testing/worker";
import type { ContainerProvider } from "../container.ts";
import { startBridge, type StartedBridge } from "./bridge-server.ts";

const RELEASE = {
  SBGPU_CONTAINER_LAUNCH: "on",
  SBGPU_INSTALLATION: "local",
  SBGPU_CONTAINER_IMAGE: "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404",
  SBGPU_AGENT_URL: "https://cdn.example.com/agent/sbgpu-agent.tar.gz",
  SBGPU_AGENT_SHA256: "0123456789abcdef".repeat(4),
};

const cleanup: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c();
});

/** The mock's RunPod provider, counting the calls that reach it. */
function counted(): { provider: ContainerProvider; calls: string[] } {
  const inner = mockProviders({ podDelayMs: 1, clock: () => 1_800_000_000_000 }).container.runpod;
  const calls: string[] = [];
  const provider: ContainerProvider = {
    launch: (s) => (calls.push("launch"), inner.launch(s)),
    status: (id) => (calls.push("status"), inner.status(id)),
    terminate: (id) => (calls.push("terminate"), inner.terminate(id)),
    listMachines: () => (calls.push("listMachines"), inner.listMachines()),
  };
  return { provider, calls };
}

async function localWorker(bridgeUrl: string, token: string): Promise<StartedWorker> {
  const w = await startWorker({
    entry: "packages/control/src/dev/entry-local.ts",
    durableObjects: { MACHINE_RELAY: "MachineRelay" },
    bindings: { APP_ORIGIN: "http://127.0.0.1:8787", MACHINE_DOMAIN: "m.example.com", ...RELEASE, DEV_BRIDGE_URL: bridgeUrl, DEV_BRIDGE_TOKEN: token },
    d1Databases: ["DB"],
    migrations: { DB: ["packages/control/migrations"] },
  });
  cleanup.push(() => w.dispose());
  return w;
}

async function scheduled(w: StartedWorker): Promise<string> {
  const worker = await w.mf.getWorker();
  try {
    const r = (await worker.scheduled({ cron: "* * * * *", scheduledTime: new Date() })) as { outcome?: string } | undefined;
    return r?.outcome ?? "ok";
  } catch {
    return "exception";
  }
}

test("under workerd, the local Worker's scheduled run reaches the bridge and the mock provider", async () => {
  const { provider, calls } = counted();
  const b: StartedBridge = await startBridge({ provider });
  cleanup.push(() => b.close());
  const w = await localWorker(b.url, b.token);
  assert.equal(await scheduled(w), "ok");
  assert.ok(calls.includes("listMachines"), `the sweep listed the mock's machines through the bridge (calls: ${calls.join(", ")})`);
});

test("under workerd, a bridge URL that answers with a redirect is refused, and its target is never called", async () => {
  const { provider, calls } = counted();
  const b = await startBridge({ provider });
  cleanup.push(() => b.close());
  // (a listener that redirects every request to the real bridge, and one that counts what reaches it)
  let reached = 0;
  const target: Server = createServer((_req, res) => {
    reached++;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: [] }));
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  cleanup.push(() => new Promise((r) => target.close(() => r())));
  const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}/bridge`;
  const redirector: Server = createServer((_req, res) => res.writeHead(307, { location: targetUrl }).end());
  await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", () => r()));
  cleanup.push(() => new Promise((r) => redirector.close(() => r())));
  const w = await localWorker(`http://127.0.0.1:${(redirector.address() as AddressInfo).port}`, b.token);
  assert.notEqual(await scheduled(w), "ok", "the run fails: the bridge didn't answer");
  assert.equal(reached, 0, "the redirect was not followed");
  assert.deepEqual(calls, [], "the mock was never called");
});
