// The mock providers (local full-stack mode) against control's real container path: a mock pod
// launches, is recorded, and passes first-running verification as a real one would; each failure
// knob produces the flow it names.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { newId } from "@sbgpu/api";
import { BOOT_TOKEN_ENV } from "@sbgpu/machine";
import { RUNPOD_CONTAINER_PORTS, mockProviders, type MockProviders } from "@sbgpu/providers";
import { stmt } from "./db.ts";
import { launchContainer, observeContainer, type ContainerEnv, type ContainerLaunch } from "./container.ts";
import { T0, addMember, world, type World } from "./testing/world.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const IMAGE = "runpod/pytorch:2.8";
const LAUNCHER = ["/opt/sbgpu/launcher", "--boot"];
let w: World;
let m: MockProviders;
let memberId: string;
let allocationId: string;

beforeEach(async () => {
  w = await world({});
  m = mockProviders({ podDelayMs: 5_000, clock: () => w.clock.t });
});

let rnd = 0; // (one counter for the whole file: every launch gets its own boot token)
function env(): ContainerEnv {
  return {
    installation: "test",
    db: w.db,
    clock: () => w.clock.t,
    provider: m.container.runpod,
    expect: { image: IMAGE, launcher: LAUNCHER, bootEnv: BOOT_TOKEN_ENV, ports: RUNPOD_CONTAINER_PORTS },
    randomBytes: (n) => Uint8Array.from({ length: n }, (_, i) => (++rnd * 37 + i * 11) & 255),
    elapsedMs: () => 0,
  };
}

let members = 0;
/** A starting machine of its own member (a member's area is written by one live machine at a time). */
async function machine(): Promise<string> {
  memberId = await addMember(w, `m${++members}@example.com`, "member", { allocation: 0 });
  allocationId = (await w.db.all<{ id: string }>(`SELECT id FROM allocations WHERE holder_id = ?`, [memberId]))[0]!.id;
  const machineId = newId("machine");
  await w.db.batch([
    stmt(
      `INSERT INTO machines (member_area_key, id, project_id, allocation_id, member_id, provider, gpu_type, gpu_count, data_center, state, incarnation, created_ms)
       VALUES (?, ?, ?, ?, ?, 'runpod', 'A40', 1, 'EU-SE-1', 'starting', 1, ?)`,
      `m:${w.projectId}:${memberId}`, machineId, w.projectId, allocationId, memberId, T0,
    ),
  ]);
  return machineId;
}

const req = (machineId: string): ContainerLaunch => ({
  machineId,
  incarnation: 1,
  agentSha256: sha("agent"),
  credentialKind: "ours",
  rate: { providerCostPerHour: 400_000, marginBps: 3000 },
  spec: { machineId, gpuType: "A40", gpuCount: 1, dataCenter: "EU-SE-1", image: IMAGE, diskGb: 20, launcher: LAUNCHER, maxProviderCostPerHour: 1_000_000 },
});

test("a mock pod launches, is recorded, and passes first-running verification after its delay", async () => {
  const id = await machine();
  assert.equal(await launchContainer(env(), req(id)), "created");
  assert.equal(await observeContainer(env(), id, 1), "pending");
  w.clock.t += 5_000;
  assert.equal(await observeContainer(env(), id, 1), "running");
  const [l] = await w.db.all<{ outcome: string; provider_machine_id: string }>(`SELECT outcome, provider_machine_id FROM launches WHERE machine_id = ?`, [id]);
  assert.deepEqual({ ...l }, { outcome: "issued", provider_machine_id: "mock-runpod-0001" });
});

test("the failure knobs: no capacity is next-offer once the launch reads terminated; a lost reply leaves it unknown (the pod exists); a pod that exits ends it", async () => {
  m.fail("no_capacity");
  assert.equal(await launchContainer(env(), req(await machine())), "next-offer");
  m.fail("lost_reply");
  assert.equal(await launchContainer(env(), req(await machine())), "unknown");
  assert.equal(m.pods("runpod").length, 1);
  w.clock.t += 5_000; // (the lost reply's pod runs first, so the knob is for the next pod to reach running)
  m.fail("pod_exits");
  const id = await machine();
  assert.equal(await launchContainer(env(), req(id)), "created");
  w.clock.t += 5_000;
  assert.equal(await observeContainer(env(), id, 1), "ended");
});
