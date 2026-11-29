// The machine image (image/Dockerfile and its lock files): every byte pinned, checked on the text.  The build itself
// and the smoke test inside it run in CI (.github/workflows/image.yml).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** Mozilla's CA bundle (curl.se, as of 2026-11-05), committed for apt's HTTPS to the snapshot. */
const CA_SHA256 = "427c064216761a1e72a8b30f0d954d08cb6e4435a82091fb865afd20c8497285";

const read = (f: string) => readFileSync(new URL(`../image/${f}`, import.meta.url), "utf8");
const DOCKERFILE = read("Dockerfile");
/** The Dockerfile's instructions, continuation lines joined, comments dropped. */
const instructions = DOCKERFILE.replace(/\\\n/g, " ").split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));

/** name -> {version, hashes} of a `uv pip compile --generate-hashes` lock file. */
function lock(text: string): Map<string, { version: string; hashes: number }> {
  const out = new Map<string, { version: string; hashes: number }>();
  for (const block of text.replace(/\\\n/g, " ").split("\n")) {
    const line = block.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z0-9._-]+)==(\S+)((?:\s+--hash=sha256:[0-9a-f]{64})*)\s*$/.exec(line);
    assert.ok(m, `not a hash-pinned requirement: ${line.slice(0, 80)}`);
    out.set(m[1]!.toLowerCase(), { version: m[2]!, hashes: (m[3]!.match(/--hash=/g) ?? []).length });
  }
  return out;
}

test("the base image is pinned by digest, and apt reads only one signed snapshot, failing on any index error", () => {
  const from = instructions.filter((l) => l.startsWith("FROM "));
  assert.equal(from.length, 1);
  assert.match(from[0]!, /^FROM [a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/);
  assert.match(DOCKERFILE, /^ARG APT_SNAPSHOT=\d{8}T\d{6}Z$/m);
  // every live archive source is removed before apt runs, and the one source written is the snapshot
  const run = instructions.find((l) => l.includes("apt-get") && l.startsWith("RUN "))!;
  assert.ok(run);
  const steps = run.slice(4).split("&&").map((c) => c.trim());
  assert.equal(steps[0], "rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*");
  const source = steps[1]!;
  assert.match(source, /"URIs: https:\/\/snapshot\.ubuntu\.com\/ubuntu\/\$APT_SNAPSHOT"/);
  assert.match(source, /'Signed-By: \/usr\/share\/keyrings\/ubuntu-archive-keyring\.gpg'/);
  assert.match(source, /> \/etc\/apt\/sources\.list\.d\/snapshot\.sources$/);
  const apt = steps.filter((c) => c.startsWith("apt-get"));
  assert.deepEqual(apt.map((c) => c.split(" ").slice(0, 3).join(" ")), [
    "apt-get -o Acquire::https::CaInfo=/opt/sbgpu/apt-ca.pem",
    "apt-get -o Acquire::https::CaInfo=/opt/sbgpu/apt-ca.pem",
  ]);
  assert.match(apt[0]!, / update --error-on=any$/);
  assert.match(apt[1]!, / install -y --no-install-recommends /);
  assert.equal(steps.indexOf(apt[0]!), 2); // (removal, the source, then the first apt call)
  assert.doesNotMatch(DOCKERFILE, /(archive|security|ports)\.ubuntu\.com/);
  assert.doesNotMatch(DOCKERFILE, /trusted=yes|AllowInsecure|allow-unauthenticated|Acquire::Check-Date|Verify-Peer/i);
  assert.match(DOCKERFILE, /^COPY apt\/cacert\.pem \/opt\/sbgpu\/apt-ca\.pem$/m);
});

test("the committed CA bundle is the one pinned, and the workflow checks the same hash", () => {
  const pem = readFileSync(new URL("../image/apt/cacert.pem", import.meta.url));
  const sha = createHash("sha256").update(pem).digest("hex");
  assert.equal(sha, CA_SHA256);
  const workflow = readFileSync(new URL("../../../.github/workflows/image.yml", import.meta.url), "utf8");
  assert.ok(workflow.includes(`${CA_SHA256}  packages/machine/image/apt/cacert.pem" | sha256sum -c -`));
  // (the build log is checked for any live archive, and for the snapshot actually used)
  assert.ok(workflow.includes(String.raw`grep -nE '(archive|security|ports)\.ubuntu\.com' build.log`));
  assert.match(workflow, /set -o pipefail\n\s+docker build --pull --progress=plain .* 2>&1 \| tee build\.log/);
});

test("every Python install is hash-checked, from a lock file, with nothing fetched by a pipe to a shell", () => {
  const installs = instructions.join("\n").split("&&").filter((c) => /\b(pip|uv pip) install\b/.test(c));
  assert.equal(installs.length, 2);
  for (const c of installs) {
    assert.match(c, /--require-hashes/, c.trim());
    assert.match(c, /--no-deps/, c.trim()); // (the lock file lists every dependency itself)
  }
  // uv from the tools lock with pip, the member's environment from the env lock with uv; wheels only in both, since a
  // source archive would resolve its build dependencies outside the lock
  const [tools, env] = installs.map((c) => c.trim());
  assert.match(tools!, /^\/opt\/sbgpu\/tools\/bin\/pip install /);
  assert.match(tools!, / --only-binary :all: /);
  assert.match(tools!, / -r \/opt\/sbgpu\/lock\/tools\.txt$/);
  assert.match(env!, /^uv pip install --python \/opt\/sbgpu\/env\/bin\/python /);
  assert.match(env!, / --no-build /);
  assert.match(env!, / -r \/opt\/sbgpu\/lock\/env\.txt$/);
  const lockSh = read("lock.sh");
  assert.equal(lockSh.match(/uv pip compile \S+\.in --no-build --generate-hashes /g)?.length, 2);
  assert.doesNotMatch(DOCKERFILE, /\|\s*(sh|bash)\b/);
  assert.doesNotMatch(DOCKERFILE, /^\s*(ENTRYPOINT|CMD)\b/m); // (the launch supplies the launcher as the entrypoint)
});

test("the lock files are hash-pinned and carry exactly the .in pins", () => {
  for (const [inFile, txt] of [["env.in", "env.txt"], ["tools.in", "tools.txt"]] as const) {
    const locked = lock(read(txt));
    for (const [, entry] of locked) assert.ok(entry.hashes >= 1);
    const pins = read(inFile).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    assert.ok(pins.length > 0);
    for (const pin of pins) {
      const m = /^([A-Za-z0-9._-]+)==(\S+)$/.exec(pin);
      assert.ok(m, `${inFile}: not an exact pin: ${pin}`);
      assert.equal(locked.get(m[1]!.toLowerCase())?.version, m[2], `${txt} has ${pin}`);
    }
  }
  const env = lock(read("env.txt"));
  assert.match(env.get("torch")!.version, /\+cu126$/);
  for (const lib of ["nvidia-cuda-runtime-cu12", "nvidia-cublas-cu12", "nvidia-cudnn-cu12", "nvidia-nccl-cu12"]) {
    assert.ok(env.has(lib), lib); // (the CUDA libraries torch's wheel loads)
  } // (CUDA 12.6 wheels: drivers back to 525, the 16 GB cards in the plan)
  assert.ok(env.has("sagebrush"));
  assert.ok(env.has("jupyterlab") && env.has("ipykernel")); // (William: "click a button to run Jupyter directly on the host")
  assert.ok(lock(read("tools.txt")).has("uv"));
});

test("the smoke test checks each pin against the lock files and the launcher's tools", () => {
  const smoke = read("smoke.sh");
  for (const tool of ["sh", "python3", "curl", "tar", "gzip", "sha256sum", "wc", "timeout", "env", "sed", "uv", "sagebrush"]) {
    assert.match(smoke, new RegExp(`for tool in [^;]*\\b${tool}\\b`), tool);
  }
  assert.match(smoke, /= \/usr\/bin\/python3 \]/);
  assert.match(smoke, /^set -eu$/m);
  assert.match(smoke, /want torch env\.txt/);
  assert.match(smoke, /^assert torch\.version\.cuda == "12\.6", torch\.version\.cuda$/m);
  assert.match(smoke, /want sagebrush env\.txt/);
  assert.match(smoke, /^assert version\("sagebrush"\) == want_sb, /m);
  assert.match(smoke, /^assert version\("jupyterlab"\) == want_jl, /m);
  assert.match(smoke, /^import ipykernel\b/m);
  assert.match(smoke, /^sagebrush remote --help >\/dev\/null$/m);
  // a version is read by an assignment of its own, so under set -e a failing command fails the smoke (inside a test's
  // [ ... ] its exit status would be lost)
  assert.match(smoke, /^uv_version="\$\(uv --version\)"$/m);
  assert.match(smoke, /^\[ "\$\{uv_version%% \*\}" = "\$\(want uv tools\.txt\)" \]/m);
  assert.match(smoke, /^jl_version="\$\(\/opt\/sbgpu\/env\/bin\/jupyter lab --version\)"$/m);
  assert.match(smoke, /^\[ "\$jl_version" = "\$\(want jupyterlab env\.txt\)" \]/m);
  assert.doesNotMatch(smoke, /\[ "\$\([^)]*--version/);
  // the snapshot is the Dockerfile's, exactly, in the smoke test and in the workflow's build-log check
  const snapshot = /^ARG APT_SNAPSHOT=(\d{8}T\d{6}Z)$/m.exec(DOCKERFILE)![1]!;
  assert.match(smoke, new RegExp(`^grep -qx 'URIs: https://snapshot\\.ubuntu\\.com/ubuntu/${snapshot}' /etc/apt/sources\\.list\\.d/snapshot\\.sources \\|\\|$`, "m"));
  const workflow = readFileSync(new URL("../../../.github/workflows/image.yml", import.meta.url), "utf8");
  assert.ok(workflow.includes(`grep -qF 'https://snapshot.ubuntu.com/ubuntu/${snapshot} noble' build.log`));
  assert.doesNotMatch(workflow, /--build-arg/);
  assert.match(smoke, /\[ "\$\(ls \/etc\/apt\/sources\.list\.d\)" = snapshot\.sources \]/);
  assert.match(smoke, /grep -rqE '\(archive\|security\|ports\)\\\.ubuntu\\\.com' \/etc\/apt/);
});
