// The machine image (image/Dockerfile and its lock files): every input pinned, checked on the text.  The build itself
// and the smoke test inside it run in CI (.github/workflows/image.yml).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Mozilla's CA bundle (curl.se, as of 2026-11-05), committed for apt's HTTPS to the snapshot. */
const CA_SHA256 = "427c064216761a1e72a8b30f0d954d08cb6e4435a82091fb865afd20c8497285";

const read = (f: string) => readFileSync(new URL(`../image/${f}`, import.meta.url), "utf8");
const DOCKERFILE = read("Dockerfile");
/** The Dockerfile's instructions, continuation lines joined, comments dropped. */
const instructions = DOCKERFILE.replace(/\\\n/g, " ").split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
/** The host's pins: the one source (sbgpu_agent/pins.json) this fixture's literals must equal (sec2's B8). */
const PINS = JSON.parse(readFileSync(new URL("../agent/sbgpu-agent/sbgpu_agent/pins.json", import.meta.url), "utf8"));
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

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
  const source = steps.find((c) => c.startsWith("printf "))!;
  assert.ok(source);
  assert.match(source, /"URIs: https:\/\/snapshot\.ubuntu\.com\/ubuntu\/\$APT_SNAPSHOT"/);
  assert.match(source, /'Signed-By: \/usr\/share\/keyrings\/ubuntu-archive-keyring\.gpg'/);
  assert.match(source, /> \/etc\/apt\/sources\.list\.d\/snapshot\.sources$/);
  // (the update and install run inside the retry loop: its first step opens it)
  const loopAt = steps.findIndex((c) => c.startsWith("for n in 1 2 3 4; do "));
  assert.equal(loopAt, steps.indexOf(source) + 1); // (removal, the checked source, then the loop with the first apt call)
  const apt = steps.map((c) => c.replace(/^for n in 1 2 3 4; do\s+/, "")).filter((c) => c.startsWith("apt-get"));
  assert.deepEqual(apt.map((c) => c.split(/\s+/).slice(0, 5).join(" ")), [
    "apt-get -o Acquire::Retries=5 -o Acquire::https::CaInfo=/opt/sbgpu/apt-ca.pem",
    "apt-get -o Acquire::Retries=5 -o Acquire::https::CaInfo=/opt/sbgpu/apt-ca.pem",
  ]);
  assert.match(apt[0]!, / update --error-on=any$/);
  assert.match(apt[1]!, / install -y --no-install-recommends /);
  assert.doesNotMatch(DOCKERFILE, /(archive|security|ports)\.ubuntu\.com/);
  assert.doesNotMatch(DOCKERFILE, /trusted=yes|AllowInsecure|allow-unauthenticated|Acquire::Check-Date|Verify-Peer/i);
  assert.match(DOCKERFILE, /^COPY apt\/cacert\.pem \/opt\/sbgpu\/apt-ca\.pem$/m);
});

test("apt's update and install are retried against the snapshot only, then fail saying so (#292)", () => {
  // (the loop as the Dockerfile has it, run with apt-get and sleep stood in: 4 attempts, 30/60/120 s apart; a success
  // ends it at once; never another source)
  const run = instructions.find((l) => l.includes("apt-get") && l.startsWith("RUN "))!;
  const m = /for n in 1 2 3 4; do .*?\bdone\b/.exec(run);
  assert.ok(m, "the retry loop");
  const loop = m[0];
  assert.doesNotMatch(loop, /https?:\/\//); // (no URL of its own: the one source is the snapshot's)
  const dir = mkdtempSync(join(tmpdir(), "apt-retry-"));
  try {
    const log = join(dir, "log");
    writeFileSync(join(dir, "apt-get"), `#!/bin/sh\necho "apt-get $*" >> ${log}\nn=$(grep -c ' update ' ${log})\n[ "$n" -gt "$FAILS" ] || exit 100\n`, { mode: 0o755 });
    writeFileSync(join(dir, "sleep"), `#!/bin/sh\necho "sleep $1" >> ${log}\n`, { mode: 0o755 });
    const sh = (fails: number) => {
      rmSync(log, { force: true });
      const r = spawnSync("sh", ["-c", loop], { env: { PATH: `${dir}:${process.env.PATH!}`, APT_SNAPSHOT: "20261126T000000Z", FAILS: String(fails) }, encoding: "utf8" });
      const lines = readFileSync(log, "utf8").trim().split("\n");
      return { status: r.status, stderr: r.stderr, sleeps: lines.filter((l) => l.startsWith("sleep ")), updates: lines.filter((l) => l.includes(" update ")).length };
    };
    const ok = sh(0);
    assert.deepEqual([ok.status, ok.updates, ok.sleeps], [0, 1, []]);
    const late = sh(2);
    assert.deepEqual([late.status, late.updates, late.sleeps], [0, 3, ["sleep 30", "sleep 60"]]);
    const down = sh(9);
    assert.deepEqual([down.status, down.updates, down.sleeps], [1, 4, ["sleep 30", "sleep 60", "sleep 120"]]);
    assert.match(down.stderr, /the apt snapshot is unreachable: 4 attempts failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  } // (CUDA 12.6 wheels: data center driver 535 or later, the first to list every card in the plan)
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
  // (the whole source file, byte for byte, as the Dockerfile writes it: one stanza, one instant)
  assert.match(smoke, /^\[ "\$\(cat \/etc\/apt\/sources\.list\.d\/snapshot\.sources\)" = "\$\(printf '%s\\n' 'Types: deb' \\$/m);
  assert.ok(smoke.includes(`'URIs: https://snapshot.ubuntu.com/ubuntu/${snapshot}' 'Suites: noble noble-updates noble-security' \\`));
  assert.ok(smoke.includes("'Components: main universe' 'Check-Valid-Until: no' 'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg')\" ] ||"));
  const workflow = readFileSync(new URL("../../../.github/workflows/image.yml", import.meta.url), "utf8");
  assert.ok(workflow.includes(`grep -qF 'https://snapshot.ubuntu.com/ubuntu/${snapshot} noble' build.log`));
  assert.doesNotMatch(workflow, /--build-arg/);
  assert.match(smoke, /\[ "\$\(ls \/etc\/apt\/sources\.list\.d\)" = snapshot\.sources \]/);
  assert.match(smoke, /grep -rqE '\(archive\|security\|ports\)\\\.ubuntu\\\.com' \/etc\/apt/);
});

test("the snapshot build argument can't add a line or a second stanza to apt's source", () => {
  // (Codex #112: a multiline APT_SNAPSHOT wrote two stanzas, and apt fetched both instants)
  const run = instructions.find((l) => l.includes("apt-get") && l.startsWith("RUN "))!;
  const steps = run.slice(4).split("&&").map((c) => c.trim());
  const check = steps.filter((c) => c.includes("APT_SNAPSHOT") && !c.startsWith("printf")).join(" && ");
  assert.ok(check, "a check of APT_SNAPSHOT before the source is written");
  assert.ok(steps.findIndex((c) => c.includes("APT_SNAPSHOT") && !c.startsWith("printf")) < steps.findIndex((c) => c.startsWith("printf")));
  const sh = (value: string) => spawnSync("sh", ["-c", check], { env: { PATH: process.env.PATH!, APT_SNAPSHOT: value } }).status;
  assert.equal(sh("20261126T000000Z"), 0);
  for (const bad of ["20261126T000000Z\nURIs: https://snapshot.ubuntu.com/ubuntu/20261125T000000Z", "20261126T000000Z\n",
    "2026112T000000Z", "2026112\nT000000Z", "20261126T000000Z0", "20261126 000000Z", "", "../../T000000Z0Z"]) {
    assert.notEqual(sh(bad), 0, JSON.stringify(bad));
  }
  // and the source the Dockerfile writes has exactly one URIs line
  assert.equal((steps.find((c) => c.startsWith("printf"))!.match(/URIs:/g) ?? []).length, 1);
});

test("the smoke test's Python fails on any version other than the pinned one", () => {
  // (Codex #112: deleting the torch version assertion passed every test; this runs the smoke's own Python on fakes)
  const smoke = read("smoke.sh");
  const py = /<<'PY'\n([\s\S]*?)\nPY\n/.exec(smoke)![1]!;
  const dir = mkdtempSync(join(tmpdir(), "sbgpu-smoke-"));
  try {
    const fake = (torch: string, cuda: string, sb: string, jl: string) => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(join(dir, "torch"), { recursive: true });
      writeFileSync(join(dir, "torch", "__init__.py"), `__version__ = ${JSON.stringify(torch)}\nfrom . import version\n`);
      writeFileSync(join(dir, "torch", "version.py"), `cuda = ${JSON.stringify(cuda)}\n`);
      mkdirSync(join(dir, "ipykernel"));
      writeFileSync(join(dir, "ipykernel", "__init__.py"), "");
      for (const [name, v] of [["sagebrush", sb], ["jupyterlab", jl]] as const) {
        mkdirSync(join(dir, `${name}-${v}.dist-info`));
        writeFileSync(join(dir, `${name}-${v}.dist-info`, "METADATA"), `Metadata-Version: 2.1\nName: ${name}\nVersion: ${v}\n`);
      }
    };
    const run = () => spawnSync("python3", ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(dir)}); sys.argv = ["-", "2.14.1+cu126", "0.9.0", "4.5.0"]; exec(sys.stdin.read())`],
      { input: py }).status;
    fake("2.14.1+cu126", "12.6", "0.9.0", "4.5.0");
    assert.equal(run(), 0);
    for (const [t, c, sb, jl] of [["2.14.0+cu126", "12.6", "0.9.0", "4.5.0"], ["2.14.1+cu126", "12.4", "0.9.0", "4.5.0"],
      ["2.14.1+cu126", "12.6", "0.9.1", "4.5.0"], ["2.14.1+cu126", "12.6", "0.9.0", "4.5.1"]]) {
      fake(t!, c!, sb!, jl!);
      assert.notEqual(run(), 0, `${t} ${c} ${sb} ${jl}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the image fixture's pins are pins.json's, the one source the pod installs from (sec2 B1, B8)", () => {
  // (the pod installs Node, the agent and its engine at boot from sbgpu_agent/pins.json; this CI-only image must pin
  //  the very same bytes, or the two drift.  Read from the instructions (comments dropped: Codex at 9ff82f0, 2), each
  //  file is downloaded exactly once, from its pin's URL, checked against its pin, and nothing uses it before that)
  const want: Array<[string, string]> = [["node", "node.tar.xz"], ["agent", "agent.tgz"], ["engine", "backup"]];
  for (const [name, file] of want) {
    const p = PINS[name];
    const writes = instructions.join("\n").match(new RegExp(`(\\s-[A-Za-z]*[oO]\\s+|>\\s*)${esc(file)}(\\s|$)`, "gm")) ?? [];
    assert.equal(writes.length, 1, `${name}: ${file} is written exactly once`);
    const run = instructions.find((l) => l.includes(`curl -fsSLo ${file} `))!;
    assert.ok(run, `${name}: a RUN downloads ${file}`);
    const steps = run.slice(4).split("&&").map((c) => c.trim());
    const get = steps.findIndex((c) => c === `curl -fsSLo ${file} ${p.url}`);
    assert.ok(get >= 0, `${name}: ${file} is fetched from ${p.url}`);
    const check = steps.findIndex((c) => c === `echo "${p.sha256}  ${file}" | sha256sum -c -`);
    assert.ok(check > get, `${name}: ${file} is checked against ${p.sha256} after its download`);
    steps.forEach((c, i) => {
      if (i !== get && i !== check && new RegExp(`(^|[\\s/])${esc(file)}(\\s|$)`).test(c)) assert.ok(i > check, `${name}: "${c}" uses ${file} before its check`);
    });
  }
  const smoke = read("smoke.sh");
  assert.match(smoke, new RegExp(`\\[ "\\$agent_version" = ${esc(PINS.agent.version)} \\]`));
  // (the guard compares the INSTALLED version, read from the package itself, never a literal: Codex at 9ff82f0, 3)
  assert.match(smoke, /^agent_version="\$\(\/opt\/node\/bin\/node -p 'require\("\/opt\/sagebrush-agent\/package\.json"\)\.version'\)"$/m);
});

test("the agent's release is fetched from exactly the pinned release's URLs, each hash check fatal (#296)", () => {
  // (Codex auto-review at 3aa67cd: a reverted or missing URL, or a checksum made to tolerate failure, passed the pins)
  const AGENT = PINS.agent.version;
  const BASE = `https://github.com/sagemathinc/sagebrush-agent/releases/download/v${AGENT}/`;
  const text = DOCKERFILE.replace(/\\\n/g, " ");
  const urls = [...text.matchAll(/curl -fsSLo (\S+) (https:\/\/github\.com\/sagemathinc\/sagebrush-agent\/\S+)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(urls, [["agent.tgz", `${BASE}sagebrush-agent-${AGENT}.tgz`], ["backup", `${BASE}sagebrush-agent-backup`]]);
  // (every sha256 check in the Dockerfile is a step of its && chain: nothing after it can swallow its failure)
  const checks = [...text.matchAll(/\| sha256sum -c -([^&]*?)(&&|$)/g)];
  assert.equal(checks.length, 4);
  for (const c of checks) assert.equal(c[1]!.trim(), "", `a sha256 check followed by "${c[1]!.trim()}"`);
  assert.doesNotMatch(DOCKERFILE, /\|\|\s*true/);
});

test("the smoke's agent version guard fails the smoke on a mismatch (#296)", () => {
  // (Codex auto-review at 3aa67cd: a guard whose failure branch exits 0 passed the pin row; run it as written)
  const smoke = read("smoke.sh");
  const guard = /^\[ "\$agent_version" = [^\n]+$/m.exec(smoke)![0];
  const sh = (v: string) => spawnSync("sh", ["-c", `agent_version=${v}; ${guard}; echo reached`], { encoding: "utf8" });
  const ok = sh(PINS.agent.version);
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /reached/);
  const bad = sh("0.0.1-not.the.pin");
  assert.notEqual(bad.status, 0);
  assert.doesNotMatch(bad.stdout, /reached/);
});

test("the agent host's pieces are each checked against a pin written in the Dockerfile, never a build argument", () => {
  const text = instructions.join("\n");
  // (no ARG carries a pin: a build argument could replace it)
  for (const arg of instructions.filter((l) => l.startsWith("ARG "))) assert.match(arg, /^ARG APT_SNAPSHOT=/, arg);
  // Node: SHASUMS256.txt signed by the pinned release key (committed), the tarball matching its line and the pin
  assert.match(DOCKERFILE, /^COPY node-release-key\.asc \/opt\/sbgpu\/keys\/node-release-key\.asc$/m);
  assert.match(text, /gpgv --status-fd 1 --keyring \.\/node\.gpg SHASUMS256\.txt\.sig SHASUMS256\.txt > status/);
  assert.match(text, /grep -q "\^\\\[GNUPG:\\\] VALIDSIG 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356 " status/);
  assert.match(text, new RegExp(`grep -qx "${PINS.node.sha256}  node-v${esc(PINS.node.version)}-linux-x64\\.tar\\.xz" SHASUMS256\\.txt`));
  assert.match(text, new RegExp(`echo "${PINS.node.sha256}  node\\.tar\\.xz" \\| sha256sum -c -`));
  assert.match(text, /echo "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb  bun\.zip" \| sha256sum -c -/);
  assert.ok(text.includes(`= "P3HTV+yteRYLcLK4G1rnof2PqF6vKGNvQp3t4lYC1SNQLsZwPGOpS54/010+FwOZeKEG2NROv8RmDwEMgSKYPQ==" ]`));
  assert.match(text, new RegExp(`echo "${PINS.agent.sha256}  agent\\.tgz" \\| sha256sum -c -`));
  // (the host's backup engine: its own sha256, which must also be the agent's pin, before it is installed root's 0755)
  assert.match(text, new RegExp(`echo "${PINS.engine.sha256}  backup" \\| sha256sum -c -`));
  assert.ok(text.includes(`[ "$(cut -d' ' -f1 /opt/sagebrush-agent/lib/fleet/host/backup.sha256)" = ${PINS.engine.sha256} ]`));
  assert.match(text, /install -o root -g root -m 0755 backup \/opt\/sagebrush-agent\/bin\/sagebrush-agent-backup/);
  assert.ok(text.indexOf('backup" | sha256sum -c -') < text.indexOf("install -o root -g root -m 0755 backup"));
  assert.ok(text.indexOf("backup.sha256)\" = ") < text.indexOf("install -o root -g root -m 0755 backup"));
  // (each download is checked before anything of it is unpacked or installed)
  for (const [file, use] of [["node.tar.xz", "tar -xJf node.tar.xz"], ["bun.zip", "unzip -q bun.zip"],
    ["agent.tgz", "tar -xzf agent.tgz"]] as const) {
    assert.ok(text.indexOf(`${file}" | sha256sum -c -`) < text.indexOf(use), file);
  }
  assert.ok(text.indexOf("VALIDSIG") < text.indexOf("tar -xJf node.tar.xz"));
  assert.ok(text.indexOf("P3HTV+") < text.indexOf("npm install -g"));
  // no install script runs; the agent's dependencies come from its shrinkwrap
  for (const npm of text.split("&&").filter((c) => /\bnpm (install|ci)\b/.test(c))) assert.match(npm, /--ignore-scripts/, npm.trim());
  assert.match(text, /npm ci --ignore-scripts --omit=dev/);
});

test("the image has the user sagebrush (1000) with sudo, the host's state directory, and no baked SSH host key", () => {
  const text = instructions.join("\n");
  assert.match(text, /userdel -r ubuntu/); // (ubuntu:24.04's uid 1000)
  assert.match(text, /groupadd -g 1000 sagebrush && useradd -m -u 1000 -g 1000 -s \/bin\/bash sagebrush/);
  assert.match(text, /'sagebrush ALL=\(ALL\) NOPASSWD:ALL' > \/etc\/sudoers\.d\/sagebrush && chmod 0440 \/etc\/sudoers\.d\/sagebrush/);
  assert.match(text, /install -d -o 1000 -g 1000 -m 0700 \/var\/lib\/sagebrush\/host/);
  // (openssh-server's postinst makes host keys: removed in the same RUN, so no pod shares one)
  const apt = instructions.find((l) => l.includes("apt-get") && l.startsWith("RUN "))!;
  assert.match(apt, / openssh-server /);
  assert.ok(apt.indexOf("rm -f /etc/ssh/ssh_host_*") > apt.indexOf(" install -y "));
  const smoke = read("smoke.sh");
  assert.match(smoke, /ls \/etc\/ssh\/ssh_host_\* >\/dev\/null 2>&1; then echo "a host key is baked into the image"/);
  assert.match(smoke, new RegExp(`\\[ "\\$node_version" = v${esc(PINS.node.version)} \\]`));
  assert.match(smoke, new RegExp(`\\[ "\\$agent_version" = ${esc(PINS.agent.version)} \\]`));
});

test("the smoke test runs sagebrush-agent from the path the Dockerfile installs it at, with node on its PATH", () => {
  // (Codex on #215: a clean PATH without the link's directory would never find the command)
  const link = /ln -s \/opt\/sagebrush-agent\/bin\/sagebrush-agent\.mjs (\S+)/.exec(instructions.join("\n"));
  assert.ok(link, "the Dockerfile links sagebrush-agent");
  const run = /^agent_usage="\$\(env -i PATH=(\S+) HOME=\/tmp (\S+) host --help 2>&1\)" \|\| agent_rc=\$\?$/m.exec(read("smoke.sh"));
  assert.ok(run, "smoke.sh runs sagebrush-agent host --help in a clean environment");
  assert.equal(run[2], link[1]);
  assert.ok(run[1]!.split(":").includes("/opt/node/bin")); // (its shebang is #!/usr/bin/env node)
  assert.match(DOCKERFILE, /tar -xJf node\.tar\.xz -C \/opt\/node /);
});

test("the smoke test requires every agent-host version and the host's usage, exit status included", () => {
  // (Codex auto-review on #215 at 533ee08: an exit other than 2, or a dropped check, must fail the smoke)
  const smoke = read("smoke.sh");
  for (const check of [
    new RegExp(`^\\[ "\\$node_version" = v${esc(PINS.node.version)} \\]`, "m"),
    /^\[ "\$bun_version" = 1\.4\.5 \]/m,
    /^\[ "\$engine_version" = 0\.10\.4 \]/m,
    new RegExp(`^\\[ "\\$agent_version" = ${esc(PINS.agent.version)} \\]`, "m"),
    /^backup=\/opt\/sagebrush-agent\/bin\/sagebrush-agent-backup$/m,
    /^\[ "\$\(sha256sum "\$backup" \| cut -d' ' -f1\)" = "\$\(cut -d' ' -f1 \/opt\/sagebrush-agent\/lib\/fleet\/host\/backup\.sha256\)" \] \|\|$/m,
    new RegExp(`^\\[ "\\$\\(sha256sum "\\$backup" \\| cut -d' ' -f1\\)" = ${PINS.engine.sha256} \\] \\|\\|$`, "m"),
    /^\[ "\$\(stat -c '%u:%g %a' "\$backup"\)" = "0:0 755" \] \|\| \{ echo /m,
    /^agent_rc=0$/m,
    /^\[ "\$agent_rc" = 2 \] \|\| \{ echo /m,
    /^case "\$agent_usage" in \*"host run"\*"pair"\*\) ;; \*\) echo "sagebrush-agent doesn't load" >&2; exit 1 ;; esac$/m,
  ]) assert.match(smoke, check);
  // (the status is read by an assignment of its own, so set -e can't end the smoke before the check)
  assert.ok(smoke.indexOf("agent_rc=0") < smoke.indexOf('[ "$agent_rc" = 2 ]'));
  assert.doesNotMatch(smoke, /host --help[^\n]*\|\| true/);
});
