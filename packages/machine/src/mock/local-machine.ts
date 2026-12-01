// LOCAL DEVELOPMENT ONLY: machines for the local full stack.  Hooked into the mock providers (mockProviders' onCreate
// and onTerminate), a created pod becomes a live process on this computer that enrolls with the launch's boot token,
// heartbeats, answers commands and serves real terminals through the relay: the agent's own code, run by
// sbgpu_agent/local.py, which talks only to a loopback control plane.  A terminated pod's process is stopped
// (SIGTERM, then SIGKILL after the grace, each to the machine's own process group) and stays tracked until the agent
// has exited and its group is gone.  The member's terminals are not in that group (each runs in a session of its own,
// for its PTY): local.py's supervisor, the group's leader, contains them.  It is their subreaper, lets the agent stop
// them on SIGTERM, SIGKILLs an agent that doesn't exit within its own 4 s, and then kills and reaps whatever is left
// under it (at most 20 s) before it exits; this module's grace (30 s) is past all of that, so the supervisor is never
// killed mid-containment (a row pins the three numbers together).  Never deploy it.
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
  /** How long a stopped machine gets between SIGTERM and SIGKILL (default DEFAULT_GRACE_MS: past local.py's own
   * grace and its bounded containment of what the agent leaves). */
  graceMs?: number;
  /** Where a machine's output and exit go (default: stderr lines, tagged with the pod id). */
  log?: (podId: string, line: string) => void;
  /** Starts a process (tests pass a fake; default node's spawn). */
  spawn?: typeof spawn;
  /** Signals a machine's process group (tests pass a fake; default killGroup). */
  killGroup?: (pid: number, signal: NodeJS.Signals) => void;
  /** Whether a machine's process group still has a member (tests pass a fake; default groupAlive). */
  groupAlive?: (pid: number) => boolean;
}

const LOCAL_PY = fileURLToPath(new URL("../../agent/sbgpu-agent/sbgpu_agent/local.py", import.meta.url));
/** A pid whose group a machine may be signalled through: never 0, 1 or this process's own. */
function ownGroup(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid;
}

/** Signals the machine's process group (an unsafe pid is skipped; ESRCH means the group is already gone). */
export function killGroup(pid: number, signal: NodeJS.Signals): void {
  if (!ownGroup(pid)) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // (ESRCH)
  }
}

/** Whether the machine's process group still has a member (signal 0 sends nothing).  EPERM is "gone" too: the group
 * id is no longer ours. */
export function groupAlive(pid: number): boolean {
  if (!ownGroup(pid)) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

const POLL_MS = 50;
/** Past local.py's SUPERVISOR_GRACE_S + CONTAIN_S (4 + 20 s), with room to spare. */
export const DEFAULT_GRACE_MS = 30_000;

const PIN_RE = /\bSBGPU_AGENT_SHA256='([0-9a-f]{64})'/;

/** The agent pin the launch carries in its launcher script (control checks it at enroll), or null. */
export function launchPin(launcher: readonly string[]): string | null {
  for (const arg of launcher) {
    const m = PIN_RE.exec(arg);
    if (m) return m[1]!;
  }
  return null;
}

interface Machine {
  id: string;
  child: ChildProcess;
  leaderExited: boolean;
  stopping: boolean;
  finished: boolean;
  done: Promise<void>;
  finish: () => void;
}

export function localMachines(opts: LocalMachineOptions) {
  const running = new Map<string, Machine>();
  const log = opts.log ?? ((id, line) => process.stderr.write(`[machine ${id}] ${line}\n`));
  const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
  const start = opts.spawn ?? spawn;
  const signal = opts.killGroup ?? killGroup;
  const alive = opts.groupAlive ?? groupAlive;

  function onCreate(pod: LocalPodEvent): void {
    const id = pod.providerMachineId;
    const pin = launchPin(pod.spec.launcher);
    if (!pin) {
      log(id, "no agent pin in the launcher; not started");
      return;
    }
    if (running.has(id)) {
      log(id, "already running; not started again"); // (the first stays tracked and stoppable)
      return;
    }
    const child = start(opts.python ?? "python3", ["-I", "-S", LOCAL_PY, opts.controlUrl, id, pin], {
      cwd: opts.cwd ?? process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true, // (its own process group: the supervisor, the agent, and what they start in it)
    });
    let finish!: () => void;
    const m: Machine = { id, child, leaderExited: false, stopping: false, finished: false,
      done: new Promise<void>((resolve) => (finish = resolve)), finish: () => {} };
    m.finish = () => {
      if (m.finished) return;
      m.finished = true;
      if (running.get(id) === m) running.delete(id);
      finish();
    };
    running.set(id, m);
    child.on("error", (err: NodeJS.ErrnoException) => {
      log(id, `process error ${String(err.code ?? err.name).slice(0, 40)}`);
      if (child.pid === undefined) m.finish(); // (it never started: nothing to stop, and no exit will come)
    });
    child.stdin!.on("error", () => {}); // (EPIPE from a child that already exited: its exit is what gets logged)
    child.stdin!.end(pod.spec.bootToken + "\n"); // (stdin only: never argv or the environment)
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding("utf8");
      stream.on("data", (d: string) => {
        for (const line of d.split("\n")) if (line) log(id, line);
      });
    }
    child.on("exit", (code, sig) => {
      m.leaderExited = true;
      log(id, `exited ${sig ?? code}`);
      void stop(m); // (whatever is left of its group goes too)
    });
  }

  /** SIGTERM to the machine's group, then SIGKILL to what is left of it after the grace; resolves when the agent has
   * exited and its group is gone.  After the agent's exit the group is signalled only while it is seen alive, so a
   * reused group id is never signalled. */
  function stop(m: Machine): Promise<void> {
    if (m.stopping || m.finished) return m.done;
    m.stopping = true;
    const pid = m.child.pid;
    if (pid === undefined) return m.done; // (settled by its spawn error)
    const gone = () => m.leaderExited && !alive(pid);
    if (gone()) {
      m.finish();
      return m.done;
    }
    signal(pid, "SIGTERM");
    const deadline = Date.now() + graceMs;
    let killed = false;
    const tick = () => {
      if (gone()) return m.finish();
      if (!killed && Date.now() >= deadline) {
        killed = true;
        signal(pid, "SIGKILL");
      } else if (killed && Date.now() >= deadline + graceMs) {
        log(m.id, "its process group outlived SIGKILL; no longer waited for");
        return m.finish();
      }
      setTimeout(tick, POLL_MS);
    };
    setTimeout(tick, POLL_MS);
    return m.done;
  }

  function onTerminate(pod: LocalPodEvent): Promise<void> {
    const m = running.get(pod.providerMachineId);
    return m ? stop(m) : Promise.resolve();
  }

  /** Every running machine stopped, the same way; resolves when all are gone (for the runner's own exit). */
  async function stopAll(): Promise<void> {
    await Promise.all([...running.values()].map(stop));
  }

  return { onCreate, onTerminate, stopAll, running: () => [...running.keys()] };
}
