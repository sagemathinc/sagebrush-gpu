// The local machine against a stand-in control plane on 127.0.0.1: a created pod enrolls with its boot token and the
// launch's agent pin, heartbeats, and a terminated pod's process ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_GRACE_MS, killGroup, launchPin, localMachines } from "./local-machine.ts";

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
    assert.deepEqual(machines.running(), ["runpod/pod-local-1"]);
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
const POD = { provider: "runpod", spec: { machineId: "m", incarnation: 1, bootToken: TOKEN, launcher: LAUNCHER } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A machine's supervisor, the leader of its process group, as the fake group kill reaches it. */
class FakeChild extends EventEmitter {
  pid: number | undefined = nextPid++;
  signals: string[] = [];
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exited = false;
  readonly ignoresTerm: boolean;
  readonly ignoresKill: boolean;
  constructor(ignoresTerm = false, ignoresKill = false) {
    super();
    this.ignoresTerm = ignoresTerm;
    this.ignoresKill = ignoresKill;
    fakeChildren.set(this.pid!, this);
  }
  kill(signal: string): boolean {
    this.signals.push(signal);
    const ends = signal === "SIGKILL" ? !this.ignoresKill : !this.ignoresTerm;
    if (!this.exited && ends) this.exit(null, signal);
    return true;
  }
  exit(code: number | null, signal: string | null) {
    this.exited = true;
    setImmediate(() => this.emit("exit", code, signal));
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
  const machines = localMachines({ controlUrl: "http://127.0.0.1:1", graceMs: 200, log: (id, l) => lines.push(`${id} ${l}`), spawn,
    killGroup: (pid, signal) => void fakeChildren.get(pid)?.kill(signal),
  });
  const create = (id: string) => machines.onCreate({ ...POD, providerMachineId: id });
  return { machines, lines, started, create };
}

test("terminate: SIGKILL after the grace for a supervisor that ignores SIGTERM, tracked until it exits", async () => {
  const child = new FakeChild(true);
  const { machines, create } = fakes(child);
  create("p1");
  const done = machines.onTerminate({ ...POD, providerMachineId: "p1" });
  await sleep(10);
  assert.deepEqual(child.signals, ["SIGTERM"]);
  assert.deepEqual(machines.running(), ["runpod/p1"]);
  await done;
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(machines.running(), []);
});

test("after the supervisor's exit its group id is never signalled, even when another group has taken it", async () => {
  // (Codex #161 F2: once Node has reaped the leader, the id is no longer ours; nothing is sent to it again)
  const child = new FakeChild(true);
  const { machines, create } = fakes(child);
  create("p1");
  const done = machines.onTerminate({ ...POD, providerMachineId: "p1" });
  await sleep(10);
  child.exit(0, null); // (the supervisor finishes its containment and exits inside the grace)
  await done;
  const replacement = new FakeChild();
  fakeChildren.set(child.pid!, replacement); // (the same number, now someone else's group)
  await sleep(450); // (past the grace and the give-up: no timer of the stop is left to fire)
  await machines.stopAll();
  await machines.onTerminate({ ...POD, providerMachineId: "p1" });
  assert.deepEqual(child.signals, ["SIGTERM"]);
  assert.deepEqual(replacement.signals, []);
  assert.deepEqual(machines.running(), []);
});

test("a supervisor that exits on its own is done at once, and nothing is signalled", async () => {
  const child = new FakeChild();
  const { machines, lines, create } = fakes(child);
  create("p1");
  child.exit(3, null);
  await sleep(10);
  assert.deepEqual(machines.running(), []);
  assert.ok(lines.includes("p1 exited 3"), lines.join("|"));
  await machines.stopAll();
  assert.deepEqual(child.signals, []);
});

test("a supervisor that outlives SIGKILL is given up on after another grace, and logged", async () => {
  const child = new FakeChild(true, true);
  const { machines, lines, create } = fakes(child);
  create("p1");
  assert.equal(await machines.onTerminate({ ...POD, providerMachineId: "p1" }), false); // (reported, not hidden)
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.ok(lines.includes("p1 its supervisor outlived SIGKILL; no longer waited for"), lines.join("|"));
  assert.deepEqual(machines.running(), []);
});

test("the same pod id from two providers is two machines; terminating one stops only it", async () => {
  const a = new FakeChild();
  const b = new FakeChild();
  const { machines, started } = fakes(a, b);
  machines.onCreate({ ...POD, provider: "runpod", providerMachineId: "same" });
  machines.onCreate({ ...POD, provider: "vast", providerMachineId: "same" });
  assert.equal(started.length, 2);
  assert.equal(await machines.onTerminate({ ...POD, provider: "vast", providerMachineId: "same" }), true);
  assert.deepEqual([a.signals, b.signals], [[], ["SIGTERM"]]);
  assert.deepEqual(machines.running(), ["runpod/same"]);
  await machines.stopAll();
});

test("a stop asked for from inside the exit's own log line signals nothing", async () => {
  const child = new FakeChild();
  const spawn = (() => child as unknown as ChildProcess) as never;
  const machines: ReturnType<typeof localMachines> = localMachines({ controlUrl: "http://127.0.0.1:1", graceMs: 200, spawn,
    killGroup: (pid, signal) => void fakeChildren.get(pid)?.kill(signal),
    log: (_id, line) => { if (line.startsWith("exited")) void machines.stopAll(); }, // (a runner that shuts down here)
  });
  machines.onCreate({ ...POD, providerMachineId: "p1" });
  child.exit(0, null);
  await sleep(10);
  assert.deepEqual(child.signals, []);
  assert.deepEqual(machines.running(), []);
});

test("a real machine's grace is never below the default; only fake children may shorten it", () => {
  assert.equal(localMachines({ controlUrl: "http://127.0.0.1:1", graceMs: 150 }).graceMs, DEFAULT_GRACE_MS);
  assert.equal(localMachines({ controlUrl: "http://127.0.0.1:1", graceMs: 60_000 }).graceMs, 60_000);
  assert.equal(fakes().machines.graceMs, 200);
});

test("stopAll stops every machine the same way and resolves when all have exited", async () => {
  const quick = new FakeChild();
  const stubborn = new FakeChild(true);
  const { machines, create } = fakes(quick, stubborn);
  create("p1");
  create("p2");
  const done = machines.stopAll();
  await sleep(120);
  assert.deepEqual(machines.running(), ["runpod/p2"]);
  assert.deepEqual(stubborn.signals, ["SIGTERM"]);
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
  assert.deepEqual(machines.running(), ["runpod/p1"]);
  broken.pid = undefined;
  broken.emit("error", Object.assign(new Error("spawn python3 ENOENT"), { code: "ENOENT" }));
  assert.deepEqual(machines.running(), []);
  assert.ok(lines.includes("p1 process error ENOENT"), lines.join("|"));
});

test("a stop raced with a failed spawn settles at its error", async () => {
  const broken = new FakeChild();
  broken.pid = undefined; // (SEC H2: no pid yet, and the error comes after stopAll began)
  const { machines, create } = fakes(broken);
  create("p1");
  let settled = false;
  const done = machines.stopAll().then(() => (settled = true));
  await sleep(20);
  assert.ok(!settled);
  broken.emit("error", Object.assign(new Error("spawn python3 ENOENT"), { code: "ENOENT" }));
  await done;
  assert.deepEqual(broken.signals, []);
  assert.deepEqual(machines.running(), []);
});

test("the default kill: the group only, never 0, 1 or this process", () => {
  const sent: [number, NodeJS.Signals | number | undefined][] = [];
  const real = process.kill;
  let answer: "yes" | "ESRCH" = "yes";
  process.kill = ((pid: number, sig?: NodeJS.Signals | number) => {
    sent.push([pid, sig]);
    if (answer !== "yes") throw Object.assign(new Error(answer), { code: answer });
    return true;
  }) as typeof process.kill;
  const big = 2 ** 30 + 999;
  try {
    for (const pid of [0, 1, process.pid, -5, 1.5]) killGroup(pid, "SIGKILL");
    killGroup(big, "SIGTERM");
    answer = "ESRCH";
    killGroup(big, "SIGKILL"); // (a gone group: no throw)
  } finally {
    process.kill = real;
  }
  assert.deepEqual(sent, [[-big, "SIGTERM"], [-big, "SIGKILL"]]);
});

test("the mock's grace outlasts local.py's own grace and its bounded containment", () => {
  // (SEC #161: the outer SIGKILL must never land on a supervisor still containing what the agent left)
  const py = readFileSync(fileURLToPath(new URL("../../agent/sbgpu-agent/sbgpu_agent/local.py", import.meta.url)), "utf8");
  const num = (name: string) => Number(new RegExp(`^${name} = (\\d+)`, "m").exec(py)![1]);
  const inner = (2 * num("SUPERVISOR_GRACE_S") + num("CONTAIN_S")) * 1000; // (grace, the wait after SIGKILL, containment)
  assert.ok(inner > 0 && DEFAULT_GRACE_MS >= inner + 5000, `${DEFAULT_GRACE_MS} vs ${inner}`);
});
