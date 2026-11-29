// LOCAL DEVELOPMENT ONLY: machines for the local full stack.  Hooked into the mock providers (mockProviders' onCreate
// and onTerminate), a created pod becomes a live process on this computer that enrolls with the launch's boot token,
// heartbeats, answers commands and serves real terminals through the relay: the agent's own code, run by
// sbgpu_agent/local.py, which talks only to a loopback control plane.  A terminated pod's process is stopped
// (SIGTERM, then SIGKILL).  Never deploy it.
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
}

const LOCAL_PY = fileURLToPath(new URL("../../agent/sbgpu-agent/sbgpu_agent/local.py", import.meta.url));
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

  function onCreate(pod: LocalPodEvent): void {
    const pin = launchPin(pod.spec.launcher);
    if (!pin) {
      log(pod.providerMachineId, "no agent pin in the launcher; not started");
      return;
    }
    const child = spawn(opts.python ?? "python3", ["-I", "-S", LOCAL_PY, opts.controlUrl, pod.providerMachineId, pin], {
      cwd: opts.cwd ?? process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    running.set(pod.providerMachineId, child);
    child.stdin!.end(pod.spec.bootToken + "\n"); // (stdin only: never argv or the environment)
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding("utf8");
      stream.on("data", (d: string) => {
        for (const line of d.split("\n")) if (line) log(pod.providerMachineId, line);
      });
    }
    child.on("exit", (code, signal) => {
      if (running.get(pod.providerMachineId) === child) running.delete(pod.providerMachineId);
      log(pod.providerMachineId, `exited ${signal ?? code}`);
    });
  }

  function onTerminate(pod: LocalPodEvent): void {
    const child = running.get(pod.providerMachineId);
    if (!child) return;
    running.delete(pod.providerMachineId);
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    timer.unref();
    child.on("exit", () => clearTimeout(timer));
  }

  /** Every running machine stopped (for the runner's own exit). */
  function stopAll(): void {
    for (const child of running.values()) child.kill("SIGTERM");
    running.clear();
  }

  return { onCreate, onTerminate, stopAll, running: () => [...running.keys()] };
}
