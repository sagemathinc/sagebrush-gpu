// The local machine against a stand-in control plane on 127.0.0.1: a created pod enrolls with its boot token and the
// launch's agent pin, heartbeats, and a terminated pod's process ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { launchPin, localMachines } from "./local-machine.ts";

const TOKEN = "A".repeat(20) + "b-_" + "9".repeat(20);
const PIN = "c".repeat(64);
const LAUNCHER = ["/bin/sh", "-c", `#!/bin/sh\nSBGPU_AGENT_URL='https://cdn.example.com/a.tgz'\nSBGPU_AGENT_SHA256='${PIN}'\n`];

test("the launch's agent pin is read from the launcher script", () => {
  assert.equal(launchPin(LAUNCHER), PIN);
  assert.equal(launchPin(["/bin/sh", "-c", "SBGPU_AGENT_SHA256='abc'"]), null);
  assert.equal(launchPin([]), null);
});

test("a created pod enrolls and heartbeats; terminating it ends the process", { timeout: 30_000 }, async () => {
  const seen: { path: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", body: JSON.parse(raw || "{}") });
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/agent/enroll") {
        res.end(JSON.stringify({ agentToken: "agent-1", incarnation: 1, heartbeatSeconds: 5, relayUrl: "ws://127.0.0.1:9/api/relay/v1/peer?machine=mch_1" }));
      } else {
        res.end(JSON.stringify({ commands: [] }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const controlUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const lines: string[] = [];
  const machines = localMachines({ controlUrl, graceMs: 2000, log: (_id, line) => lines.push(line) });
  const pod = { provider: "runpod", providerMachineId: "pod-local-1", spec: { machineId: "mch_1", incarnation: 1, bootToken: TOKEN, launcher: LAUNCHER } };
  try {
    machines.onCreate(pod);
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(ok());
    };
    await until(() => seen.some((s) => s.path === "/v1/agent/heartbeat"));
    const enroll = seen.find((s) => s.path === "/v1/agent/enroll")!;
    assert.equal(enroll.body.bootToken, TOKEN);
    assert.equal(enroll.body.agentSha256, PIN);
    assert.equal(enroll.body.providerMachineId, "pod-local-1");
    assert.equal(enroll.body.mode, "container");
    assert.deepEqual(machines.running(), ["pod-local-1"]);
    const stopped = Date.now();
    machines.onTerminate(pod);
    await until(() => lines.some((l) => l.startsWith("exited")));
    // (it stopped on SIGTERM, well inside the 2 s grace, not by the SIGKILL after it)
    assert.ok(Date.now() - stopped < 1500, `took ${Date.now() - stopped} ms`);
    assert.ok(!lines.includes("exited SIGKILL"), lines.join("|"));
    assert.deepEqual(machines.running(), []);
  } finally {
    machines.stopAll();
    server.close();
  }
});

test("a launcher without a pin starts nothing", () => {
  const lines: string[] = [];
  const machines = localMachines({ controlUrl: "http://127.0.0.1:1", log: (_id, l) => lines.push(l) });
  machines.onCreate({ provider: "runpod", providerMachineId: "p", spec: { machineId: "m", incarnation: 1, bootToken: TOKEN, launcher: [] } });
  assert.deepEqual(machines.running(), []);
  assert.match(lines[0]!, /no agent pin/);
});
