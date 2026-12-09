// The agent is Python (stdlib only, since every GPU image has python3 but not Node), so it can't import @sbgpu/api.
// These tests run its unit tests, and check that what it sends has exactly the contract's fields.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { AgentAbortRequest, AgentEnrollRequest, AgentHeartbeatRequest, AgentSaveStatusRequest, SaveStatus } from "@sbgpu/api";
import {
  AGENT_ABORT_REASONS, AGENT_DIAGNOSTIC_EXES, AGENT_DIAGNOSTIC_MAX_EXES, AGENT_DIAGNOSTIC_MAX_OTHERS, AGENT_PID1_INIT_EXE, AGENT_ERADICATION_CHECKS, FINAL_SAVE_BYTES_PER_SECOND, FINAL_SAVE_FIXED_SECONDS, FINAL_SAVE_MAX_SECONDS,
  FINAL_SAVE_PROGRESS_BYTES, FINAL_SAVE_PROGRESS_WINDOW_SECONDS, finalSaveMayContinue, finalSaveReserveSeconds,
  AGENT_SSH_DIAGNOSTIC_MAX, HOST_LISTENER_PORT, WAY_IN_MAX_CANDIDATES,
} from "@sbgpu/api";
import { ENV_COPY_ALLOWLIST, ENV_FIXED } from "./boot/boot.ts";

const AGENT_DIR = fileURLToPath(new URL("../agent/sbgpu-agent/", import.meta.url));

function py(code: string): unknown {
  const out = execFileSync("python3", ["-c", code], { cwd: AGENT_DIR, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8" });
  return JSON.parse(out);
}

test("the agent's Python unit tests pass", () => {
  const out = execFileSync("python3", ["-m", "unittest", "discover", "-s", "tests"], {
    cwd: AGENT_DIR,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(out, ""); // (unittest reports on stderr; a failure makes execFileSync throw with it)
});

// Each Record below must name every field of its contract type, and only those (the compiler checks).
const ENROLL_FIELDS: Record<keyof AgentEnrollRequest, true> = {
  bootToken: true, agentVersion: true, agentSha256: true, providerMachineId: true, mode: true,
  eradication: true, gpu: true, hostname: true, gate: true,
};
// (the fields every heartbeat carries; setup (0049) and team (0050) are optional, sent only when there's an install or
// a team folder to report)
const HEARTBEAT_FIELDS: Record<Exclude<keyof AgentHeartbeatRequest, "setup" | "team">, true> = {
  incarnation: true, uptimeS: true, activity: true, idleSince: true, save: true,
};
const ACTIVITY_FIELDS: Record<keyof AgentHeartbeatRequest["activity"], true> = {
  lastTerminalInputAt: true, lastJupyterActivityAt: true, gpuUtilPct: true, gpuMemUsedMiB: true,
};
const SAVE_FIELDS: Record<keyof SaveStatus, true> = { state: true, lastSavedAt: true, progress: true, error: true, snapshotId: true };
const SAVE_STATUS_FIELDS: Record<keyof AgentSaveStatusRequest, true> = { incarnation: true, commandId: true, save: true };
// (the fields every abort carries; the diagnostic (SEC D2, Dec 8) is optional, sent only by an agent that has one)
const ABORT_FIELDS: Record<Exclude<keyof AgentAbortRequest, "diagnostic">, true> = { bootToken: true, reason: true };
const keys = (r: object) => Object.keys(r).sort();

test("the agent's requests have the contract's fields", () => {
  const got = py(`
import json
from sbgpu_agent import main, eradication
boot = {"controlUrl": "https://c", "mode": "container", "bootToken": "t", "providerMachineId": "", "agentSha256": "a" * 64}
report, _ = eradication.run_checks(proc="/nonexistent", root="/nonexistent", pid=1)
enroll = main.enroll_request(boot, report, None, "host")
from sbgpu_agent.control import Control
sent = []
control = Control("https://c", lambda m, u, h, b, t: (sent.append(json.loads(b)), (200, b"{}"))[1])
control.abort("t", "other")
control.token = "x"
agent = main.Agent(control, {"incarnation": 1, "heartbeatSeconds": 30})
agent.handle({"id": "cmd_1", "op": "save"})
print(json.dumps({"enroll": enroll, "heartbeat": agent.heartbeat_request(), "abort": sent[0], "saveStatus": sent[1],
                  "reasons": list(eradication.REASONS), "checks": [name for name, _ in eradication.CHECKS]}))
`) as { enroll: object; heartbeat: { activity: object; save: object }; abort: object; saveStatus: { save: object }; reasons: string[]; checks: string[] };
  assert.deepEqual(keys(got.enroll), keys(ENROLL_FIELDS).filter((k) => k !== "gate")); // (a container's enroll: gate is VM mode's)
  assert.deepEqual(keys(got.heartbeat), keys(HEARTBEAT_FIELDS));
  assert.deepEqual(keys(got.heartbeat.activity), keys(ACTIVITY_FIELDS));
  assert.deepEqual(keys(got.heartbeat.save), [...keys(SAVE_FIELDS), "dirtyBytes"].sort());
  assert.deepEqual(keys(got.saveStatus), keys(SAVE_STATUS_FIELDS));
  assert.deepEqual(keys(got.saveStatus.save), keys(SAVE_FIELDS));
  assert.deepEqual(keys(got.abort), keys(ABORT_FIELDS));
  assert.deepEqual(got.reasons, [...AGENT_ABORT_REASONS]);
  assert.deepEqual(got.checks, [...AGENT_ERADICATION_CHECKS]); // (control parses a container's report against this list)
});

test("the agent's abort diagnostic uses the contract's closed lists and bounds (SEC D2)", () => {
  // (control drops a whole diagnostic that names anything off AGENT_DIAGNOSTIC_EXES: the agent's copy must be the same)
  const got = py(`
import json
from sbgpu_agent import eradication
print(json.dumps({"exes": list(eradication.DIAGNOSTIC_EXES), "maxOthers": eradication.DIAGNOSTIC_MAX_OTHERS,
                  "maxExes": eradication.DIAGNOSTIC_MAX_EXES, "init": eradication.PID1_INIT_EXE}))
`) as { exes: string[]; maxOthers: number; maxExes: number; init: string };
  // (the allowance's path is control's P1 gate too: one value on both sides, on both exe lists)
  assert.equal(got.init, AGENT_PID1_INIT_EXE);
  assert.ok(got.exes.includes("/usr/sbin/docker-init") && AGENT_DIAGNOSTIC_EXES.some((e) => e === "/usr/sbin/docker-init"));
  assert.deepEqual(got.exes, [...AGENT_DIAGNOSTIC_EXES]);
  assert.equal(got.maxOthers, AGENT_DIAGNOSTIC_MAX_OTHERS);
  assert.equal(got.maxExes, AGENT_DIAGNOSTIC_MAX_EXES);
});

test("the agent checks the same environment lists as the launcher", () => {
  const got = py(`
import json
from sbgpu_agent import eradication
print(json.dumps([list(eradication.ENV_FIXED), list(eradication.ENV_COPY_ALLOWLIST)]))
`) as [string[], string[]];
  assert.deepEqual(got, [[...ENV_FIXED], [...ENV_COPY_ALLOWLIST]]);
});

test("the agent's provisioning bounds are the provision contract's", () => {
  // (#113's AGENT_PROVISION_HANDOFFS, PROVISION_TOKEN_MAX_BYTES and REMOTE_ID_PATTERN, as its text has them; once
  // #113 is on main these become imports from @sbgpu/api, as the reserve's constants below are)
  const got = py(`
import json
from sbgpu_agent import provision as P
print(json.dumps([P.MAX_TOKENS, P.TOKEN_MAX, P.REMOTE_ID_RE.pattern]))
`) as [number, number, string];
  assert.deepEqual(got, [3, 4096, "r[A-Za-z0-9_-]{1,127}"]);
  assert.equal(new RegExp(`^${got[2]}$`).source, /^r[A-Za-z0-9_-]{1,127}$/.source);
});

test("the agent's drain budget is the ledger's final-save reserve", () => {
  const sizes = [0, 1, 9_999_999, 10_000_000, 10_000_001, 35_389_999_999, 35_399_999_999, 35_400_000_000, 123_456_789_012, 1e15];
  const measured = [null, 1, 0.5, 16_661.112962345884, 5_000_000, 9_999_999.5, 9_999_999, 10_000_000, 50_000_000, 0, -1];
  const steps: [number, number, number][] = [[0, 100, 0], [99, 100, 0], [100, 100, 0], [100, 100, 999_999], [100, 100, 1_000_000],
    [3599, 100, 5e9], [3600, 100, 5e9], [-1, 100, 5e9]];
  const got = py(`
import json
from sbgpu_agent import provision as P
print(json.dumps([[P.FINAL_SAVE_BYTES_PER_SECOND, P.FINAL_SAVE_FIXED_SECONDS, P.FINAL_SAVE_MAX_SECONDS,
                   P.FINAL_SAVE_PROGRESS_BYTES, P.FINAL_SAVE_PROGRESS_WINDOW_SECONDS],
                  [P.final_save_reserve_seconds(n) for n in ${JSON.stringify(sizes)}],
                  [P.final_save_reserve_seconds(10 ** 10, m) for m in json.loads('${JSON.stringify(measured)}')],
                  [P.final_save_may_continue(*s) for s in ${JSON.stringify(steps)}]]))
`) as [number[], number[], number[], boolean[]];
  assert.deepEqual(got[0], [FINAL_SAVE_BYTES_PER_SECOND, FINAL_SAVE_FIXED_SECONDS, FINAL_SAVE_MAX_SECONDS,
    FINAL_SAVE_PROGRESS_BYTES, FINAL_SAVE_PROGRESS_WINDOW_SECONDS]);
  assert.deepEqual(got[1], sizes.map((n) => finalSaveReserveSeconds(n)));
  assert.deepEqual(got[2], measured.map((m) => finalSaveReserveSeconds(1e10, m ?? undefined)));
  assert.deepEqual(got[3], steps.map(([e, r, m]) => finalSaveMayContinue(e, r, m)));
});

test("the agent's ssh diagnostic bound is the contract's (SEC, Dec 9)", () => {
  const got = py(`
import json
from sbgpu_agent import eradication
print(json.dumps({"max": eradication.SSH_DIAGNOSTIC_MAX}))
`) as { max: number };
  assert.equal(got.max, AGENT_SSH_DIAGNOSTIC_MAX);
});

test("the agent's way-in bound is the contract's (SEC on #844)", () => {
  const got = py(`
import json
from sbgpu_agent import host
print(json.dumps({"max": host.WAY_IN_MAX_CANDIDATES, "port": int(host.LISTEN[0].rsplit(":", 1)[1])}))
`) as { max: number; port: number };
  assert.equal(got.max, WAY_IN_MAX_CANDIDATES);
  assert.equal(got.port, HOST_LISTENER_PORT); // (control builds the proxy URL for this port)
});
