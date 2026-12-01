// The local machine against a stand-in control plane on 127.0.0.1: a created pod enrolls with its boot token and the
// launch's agent pin, heartbeats, and a terminated pod's process ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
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
  const machines = localMachines({ controlUrl, graceMs: 20_000, log: (_id, line) => lines.push(line) });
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
    await machines.onTerminate(pod);
    // (it stopped on SIGTERM to its group, inside the 20 s grace, not by the SIGKILL after it)
    assert.ok(lines.some((l) => l.startsWith("exited")) && !lines.includes("exited SIGKILL"), lines.join("|"));
    assert.deepEqual(machines.running(), []);
  } finally {
    await machines.stopAll();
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

// Fake children from here on: no real process is started, signalled or left behind, whatever a mutant removes.
// (pids past Linux's pid_max, so even a mutant that bypasses the fake kill signals no process)
let nextPid = 2 ** 30;
const fakeChildren = new Map<number, FakeChild>();

class FakeChild extends EventEmitter {
  pid: number | undefined = nextPid++;
  signals: string[] = [];
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  readonly ignoresTerm: boolean;
  constructor(ignoresTerm = false) {
    super();
    this.ignoresTerm = ignoresTerm;
    fakeChildren.set(this.pid!, this);
  }
  kill(signal: string): boolean {
    this.signals.push(signal);
    if (signal === "SIGKILL" || !this.ignoresTerm) setImmediate(() => this.emit("exit", null, signal));
    return true;
  }
}

function fakes(...children: FakeChild[]) {
  const lines: string[] = [];
  const started: FakeChild[] = [];
  const spawn = (() => {
    const c = children.shift()!;
    started.push(c);
    return c as unknown as ChildProcess;
  }) as never;
  const machines = localMachines({ controlUrl: "http://127.0.0.1:1", graceMs: 50, log: (id, l) => lines.push(`${id} ${l}`), spawn,
    killGroup: (pid, signal) => void fakeChildren.get(pid)?.kill(signal),
  });
  const create = (id: string) =>
    machines.onCreate({ provider: "runpod", providerMachineId: id, spec: { machineId: "m", incarnation: 1, bootToken: TOKEN, launcher: LAUNCHER } });
  return { machines, lines, started, create };
}

test("terminate: SIGKILL after the grace for a child that ignores SIGTERM, tracked until it exits", async () => {
  const child = new FakeChild(true);
  const { machines, create } = fakes(child);
  create("p1");
  const done = machines.onTerminate({ provider: "runpod", providerMachineId: "p1", spec: { machineId: "m", incarnation: 1, bootToken: TOKEN, launcher: LAUNCHER } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(child.signals, ["SIGTERM"]);
  assert.deepEqual(machines.running(), ["p1"]);
  await done;
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(machines.running(), []);
});

test("stopAll stops every machine the same way and resolves when all have exited", async () => {
  const quick = new FakeChild();
  const stubborn = new FakeChild(true);
  const { machines, create } = fakes(quick, stubborn);
  create("p1");
  create("p2");
  const done = machines.stopAll();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(machines.running(), ["p2"]);
  await done;
  assert.deepEqual(quick.signals, ["SIGTERM"]);
  assert.deepEqual(stubborn.signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(machines.running(), []);
});

test("a second create for a running pod is refused; the first stays tracked", async () => {
  const first = new FakeChild();
  const { machines, lines, started, create } = fakes(first, new FakeChild());
  create("p1");
  create("p1");
  assert.equal(started.length, 1);
  assert.ok(lines.includes("p1 already running; not started again"), lines.join("|"));
  await machines.stopAll();
  assert.deepEqual(first.signals, ["SIGTERM"]);
});

test("a child that fails to start is forgotten and logged; a stdin error is absorbed", () => {
  const broken = new FakeChild();
  const { machines, lines, create } = fakes(broken);
  create("p1");
  broken.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  assert.deepEqual(machines.running(), ["p1"]);
  broken.pid = undefined;
  broken.emit("error", Object.assign(new Error("spawn python3 ENOENT"), { code: "ENOENT" }));
  assert.deepEqual(machines.running(), []);
  assert.ok(lines.includes("p1 process error ENOENT"), lines.join("|"));
});

test("the default signals the group: never 0, 1 or this process", () => {
  const sent: [number, NodeJS.Signals | number | undefined][] = [];
  const real = process.kill;
  process.kill = ((pid: number, sig?: NodeJS.Signals | number) => (sent.push([pid, sig]), true)) as typeof process.kill;
  try {
    const spawn = ((..._a: unknown[]) => new FakeChild()) as never;
    for (const pid of [0, 1, process.pid, 2 ** 30 + 999]) {
      const machines = localMachines({ controlUrl: "http://127.0.0.1:1", log: () => {}, spawn });
      machines.onCreate({ provider: "runpod", providerMachineId: "p", spec: { machineId: "m", incarnation: 1, bootToken: TOKEN, launcher: LAUNCHER } });
      const [child] = [...fakeChildren.values()].slice(-1);
      fakeChildren.delete(child!.pid!);
      child!.pid = pid;
      void machines.stopAll();
      child!.emit("exit", null, "SIGTERM");
    }
  } finally {
    process.kill = real;
  }
  assert.deepEqual(sent, [[-(2 ** 30 + 999), "SIGTERM"]]);
});
