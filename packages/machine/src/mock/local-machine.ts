// LOCAL DEVELOPMENT ONLY: machines for the local full stack.  Hooked into the mock providers (mockProviders' onCreate
// and onTerminate), a created pod becomes a live process on this computer that enrolls with the launch's boot token,
// heartbeats, answers commands and serves real terminals through the relay: the agent's own code, run by
// sbgpu_agent/local.py, which talks only to a loopback control plane.  A terminated pod's process is stopped
// (SIGTERM, then SIGKILL after the grace, each to the machine's own process group, so its terminals go with it) and
// stays tracked until it exits.  Never deploy it.
//
//   const machines = localMachines({ controlUrl: process.env.MOCK_CONTROL_URL! });
//   mockProviders({ ..., onCreate: machines.onCreate, onTerminate: machines.onTerminate });
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

/** What the mock providers report for a pod (gpu2's MockPodEvent, the fields used here). */
export interface LocalPodEvent {
  provider: string;
  providerMachineId: string;
  spec: { machineId: string; incarnation: number; bootToken: string; launcher: readonly string[] };
}

export interface LocalMachineOptions {
  /** The local control plane, http://127.0.0.1:<port> (local.py refuses anything not on this computer). */
  controlUrl: string;
  python?: string;
  /** The directory the member's terminals open in (default: this process's). */
  cwd?: string;
  /** How long a stopped machine gets between SIGTERM and SIGKILL. */
  graceMs?: number;
  /** Where a machine's output and exit go (default: stderr lines, tagged with the pod id). */
  log?: (podId: string, line: string) => void;
  /** Starts a process (tests pass a fake; default node's spawn). */
  spawn?: typeof spawn;
  /** Signals a machine's process group (tests pass a fake; default process.kill(-pid)). */
  killGroup?: (pid: number, signal: NodeJS.Signals) => void;
}

const LOCAL_PY = fileURLToPath(new URL("../../agent/sbgpu-agent/sbgpu_agent/local.py", import.meta.url));
/** The machine's own group only: never 0, -1 or this process's group (a pid that isn't a started child's is skipped). */
function killGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // (ESRCH: the group is already gone)
  }
}

const PIN_RE = /\bSBGPU_AGENT_SHA256='([0-9a-f]{64})'/;

/** The agent pin the launch carries in its launcher script (control checks it at enroll), or null. */
export function launchPin(launcher: readonly string[]): string | null {
  for (const arg of launcher) {
    const m = PIN_RE.exec(arg);
    if (m) return m[1]!;
  }
  return null;
}

export function localMachines(opts: LocalMachineOptions) {
  const running = new Map<string, ChildProcess>();
  const log = opts.log ?? ((id, line) => process.stderr.write(`[machine ${id}] ${line}\n`));
  const graceMs = opts.graceMs ?? 5000;
  const start = opts.spawn ?? spawn;
  const signal = opts.killGroup ?? killGroup;
  const exited = new Map<ChildProcess, Promise<void>>();

  function onCreate(pod: LocalPodEvent): void {
    const pin = launchPin(pod.spec.launcher);
    if (!pin) {
      log(pod.providerMachineId, "no agent pin in the launcher; not started");
      return;
    }
    if (running.has(pod.providerMachineId)) {
      log(pod.providerMachineId, "already running; not started again"); // (the first stays tracked and stoppable)
      return;
    }
    const child = start(opts.python ?? "python3", ["-I", "-S", LOCAL_PY, opts.controlUrl, pod.providerMachineId, pin], {
      cwd: opts.cwd ?? process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true, // (its own process group: the agent and every terminal it starts)
    });
    running.set(pod.providerMachineId, child);
    exited.set(child, new Promise((resolve) => child.once("exit", () => resolve())));
    child.on("error", (err: NodeJS.ErrnoException) => {
      // (a child that never started is forgotten; one that did stays tracked until its exit)
      if (child.pid === undefined && running.get(pod.providerMachineId) === child) {
        running.delete(pod.providerMachineId);
        exited.delete(child);
      }
      log(pod.providerMachineId, `process error ${String(err.code ?? err.name).slice(0, 40)}`);
    });
    child.stdin!.on("error", () => {}); // (EPIPE from a child that already exited: its exit is what gets logged)
    child.stdin!.end(pod.spec.bootToken + "\n"); // (stdin only: never argv or the environment)
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding("utf8");
      stream.on("data", (d: string) => {
        for (const line of d.split("\n")) if (line) log(pod.providerMachineId, line);
      });
    }
    child.on("exit", (code, signal) => {
      if (running.get(pod.providerMachineId) === child) running.delete(pod.providerMachineId);
      exited.delete(child);
      log(pod.providerMachineId, `exited ${signal ?? code}`);
    });
  }

  const stopping = new Set<ChildProcess>();

  /** SIGTERM, then SIGKILL if it hasn't exited after the grace; resolves at its exit. */
  function stop(child: ChildProcess): Promise<void> {
    const done = exited.get(child) ?? Promise.resolve();
    if (stopping.has(child)) return done;
    stopping.add(child);
    const pid = child.pid;
    if (pid === undefined) return done;
    signal(pid, "SIGTERM");
    const timer = setTimeout(() => signal(pid, "SIGKILL"), graceMs);
    void done.then(() => {
      clearTimeout(timer);
      stopping.delete(child);
    });
    return done;
  }

  function onTerminate(pod: LocalPodEvent): Promise<void> {
    const child = running.get(pod.providerMachineId);
    return child ? stop(child) : Promise.resolve();
  }

  /** Every running machine stopped, the same way; resolves when all have exited (for the runner's own exit). */
  async function stopAll(): Promise<void> {
    await Promise.all([...running.values()].map(stop));
  }

  return { onCreate, onTerminate, stopAll, running: () => [...running.keys()] };
}
