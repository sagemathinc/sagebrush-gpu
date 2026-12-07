# The machine side: design (r2)

*Draft r2, Nov 24 2026 (after SEC, LIMITS and TESTS review of r1). Lane: machine. For review by SEC (boot, tokens, relay, gateway), LIMITS (quotas, reserve) and TESTS.*

This covers everything that runs on, or talks directly to, a member's GPU machine:

1. the **boot script** (the provider's start command or cloud-init), which installs and starts
2. the **agent** (Python 3, stdlib only), which enrolls with the control plane, dials out to
3. the **relay** (a Cloudflare Worker with a Durable Object per machine), which carries the browser terminal and Jupyter, and
4. the **storage gateway** (a Worker in front of R2) with its client **`ws-sync`**, which restore and save the workspace.

Control-plane endpoints and their types live in `@sbgpu/api` (lane: control). This note proposes their shapes for the machine; the contract is the source of truth once it lands.

## 0. Principles

- **A GPU machine is an ordinary Sagebrush agent host** (William, Dec 6 2026; settled once before and lost, so written here first). Sagebrush's existing hosts frontend is its UI: notebooks on the host's kernel (a native CPython kernel with the GPU, for the first release), `.py` and `.ipynb` editing on the host's files, terminals and agents. There is no GPU-only notebook, terminal, file or Jupyter UI. The GPU UI keeps only the course flows (price list, quote, start and stop, credit, snapshots), and its one "Open in Sagebrush" action lands in the hosts frontend. The machine serves no pages and sets no cookies: the browser reaches the host the way it reaches every host, through a WebSocket way in from the host's signed candidates list, with Noise IK end to end inside. A plan that adds a GPU-only UI, a browser-facing machine origin, or a second path to the machine's kernel or files contradicts this principle and needs William's ruling first. (The plan: "Open in Sagebrush", Dec 7 2026. Later and not for the pilot: the Sagebrush engine itself on GPU machines; nothing here may block it.)
- **The member has root on the machine.** Anything on the machine is the member's to read and copy: the agent, its tokens, the setup script's output. So nothing on the machine is worth more than "this member's own areas, for minutes, while this machine runs". No provider keys, no R2 keys, no long-lived secrets.
- **Dial out, except the host's one listener.** The agent connects out to the relay and the control plane over HTTPS/WSS. The only thing that accepts connections is the Sagebrush host's WebSocket listener, reachable through **one or more** ways in from the host's signed candidates list (William, Dec 6: a host has one or more addresses): the provider's HTTP proxy (RunPod `7780/http`), a tunnel, and later host-to-host LAN peers through the list's sealed section. It is never a raw public TCP port (SEC's G2). (The pod's own sshd on the provider's `22/tcp` mapping, keys only and started by our agent after enroll, is the member's root access to their own pod, not a way in for the browser: section 1.2.) It serves its two upgrade paths and answers everything else with a bare 404, with no page and no cookie (W1), and Noise IK runs end to end inside it, whatever TLS a proxy or tunnel ends. Noise is never "optimized away" because a way in is HTTPS.
- **No images of our own.** The boot script needs only `sh`, `curl` (or `wget`), `sha256sum` (or `shasum`), `tar` and `python3`, which every provider's CUDA/PyTorch image has. Nightly, each provider's current image is test-launched (later; costs money, needs approval).
- **Fail closed.** A bad hash, a refused enroll or a revoked token stops the agent. It never falls back to something less checked.

## 1. Boot

### 1.1 The launcher

The control plane renders it with `renderBootCommand()` from this package; providers never build it by hand. It's one POSIX `sh` script, `boot/bootstrap.sh`, with four values set at its top:

```sh
SBGPU_AGENT_URL='https://<cdn>/agent/agent-<version>.tar.gz'
SBGPU_AGENT_SHA256='<64 hex>'
SBGPU_CONTROL_URL='https://<api>'
SBGPU_MODE='container'            # or 'vm'
```

The **boot token** is the only value in the provider's environment for the machine (`SBGPU_BOOT_TOKEN`), never in the script text.

- **Container providers (RunPod):** the launcher is the container's entrypoint, so it runs as **PID 1** and is the first code in the container: `entrypoint: ["/bin/sh", "-c", "<script>"]`, no `cmd`, `ports` exactly `["7780/http", "22/tcp"]` (`RUNPOD_CONTAINER_PORTS`; drift detection refuses any other list), the provider's own SSH key injection and Jupyter off, no template, and the environment is the boot token alone. `7780/http` is the host's one listener's way in through RunPod's HTTP proxy (section 0). `22/tcp` is mapped for the pod's own sshd, keys only, which our agent starts after enroll: the member's root shell on their own pod, as on any machine they own, not a browser path. It serves no page, sets no cookie, and is no second path from the GPU UI. Until it listens, the machine response shows no SSH line. The image's own entrypoint (RunPod's `/start.sh`: nginx, sshd, Jupyter, and a dump of the whole environment into `/etc/rp_environment`) **never runs**. Notebooks come from the host's own kernel, in Sagebrush's hosts frontend (section 0); there's no Jupyter on the machine.
- **VM providers (cloud-init: Hyperstack, Nebius):** `user_data` would be the same script with `SBGPU_MODE='vm'`, installing a systemd unit for the agent. **VM mode is refused for now** (the launcher exits on it; SEC, Nov 24): see section 2. (Whether a VM provider injects anything like RunPod's key is checked per provider, before it's admitted.)

### 1.2 What the launcher does

Everything runs in the foreground: the launcher starts no background process, so nothing that inherited the original environment survives it.

1. Read `SBGPU_BOOT_TOKEN` into a shell variable. Check that it matches `^[A-Za-z0-9_-]{43}$`.
2. Download the agent tarball to `/run/sbgpu/` (`curl -fsS --proto =https --max-filesize 16 MiB`, with `python3 -I` urllib as the fallback when curl is missing). There are 3 tries, each with a time limit.
3. Compute its sha256 (`sha256sum`, else `python3 -I` hashlib) and compare it in full with `SBGPU_AGENT_SHA256`. A mismatch, an empty or oversized file, or a missing tool means exit 2 with nothing unpacked or run.
4. Unpack into `/opt/sbgpu/agent/<sha256>/`, refusing links, special files, and absolute or `..` member names.
5. Write `/run/sbgpu/boot.json` (mode 0600, directory 0700): the control URL, the mode and the boot token. The agent reads it and deletes it before it enrolls.
6. `exec env -i <allowlist> python3 -I -S /opt/sbgpu/agent/<sha256>/sbgpu-agent`: the agent **replaces** the launcher as PID 1, with an environment rebuilt from an allowlist (1.4), not the original minus some names.

**Integrity: the hash is pinned per launch, with no signature check on the machine (SEC, Nov 24: approved on three conditions).** The control plane puts the exact sha256 of the current release into every launch's command, which travels over the provider's API. A pinned hash fixes the bytes completely, and a key sent in the same launch command would add no independent root of trust. The conditions:
1. Release CI signs the release manifest `{version, immutable URL, sha256}`; the signing key lives only in release CI.
2. The control plane verifies that signature before it pins a hash for any launch.
3. Enroll compares the agent's reported `agentSha256` with the hash recorded for that launch, and refuses a mismatch.

### 1.3 PID 1 (container mode)

The agent is PID 1, so it reaps orphans (`waitpid(-1, WNOHANG)` on SIGCHLD) and handles SIGTERM (a provider stop: a final save within the grace period, then exit). The PID 1 process keeps very little state: the terminal sessions, the sync and Jupyter run in child processes, so a crash in one of them doesn't end the container. If PID 1 itself exits, the container ends.

**No re-enroll in container mode.** A container restart runs the launcher again with the provider's original environment, and the boot token has already been used. So a restarted container can't enroll. The control plane sees the missed heartbeats and terminates the pod, and the member's work is safe up to the last periodic save. (VM mode, where systemd restarts the agent, could use a re-enroll secret. That's an open question.)

### 1.4 Credential eradication (the RunPod condition; SEC ruling, Nov 24)

RunPod injects a pod-scoped `RUNPOD_API_KEY` into the container's initial environment, and that key can change or delete the pod. SEC admits RunPod only if that key is gone before any member access, and only after a paid adversarial probe proves it (1.5). The machine side does three things:

1. **Replace the environment, don't edit it.** The launcher's `exec env -i` starts the agent with only:
   - fixed values: `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, `HOME=/root`, `LANG=C.UTF-8`, and `SBGPU_PREFIX` (empty on a real machine; a test directory standing in for `/` in tests);
   - copied from the original environment only if present, and only if the name matches one of these exactly: `LD_LIBRARY_PATH`, `CUDA_HOME`, `CUDA_VERSION`, `NVIDIA_VISIBLE_DEVICES`, `NVIDIA_DRIVER_CAPABILITIES`, `NVIDIA_REQUIRE_CUDA`, `NV_CUDA_LIB_VERSION`, `PYTORCH_VERSION`, `TZ`.
   Every other name is dropped, `RUNPOD_*` included, and so is the boot token. The list is a constant in the launcher and in the agent, and a test checks that they are the same. A copied value must not contain the key's value either: the launcher compares each copied value with `$RUNPOD_API_KEY` (in memory, never written or logged) and exits if any matches or contains it.
2. **Check before any access.** Before it enrolls or opens anything, the agent checks:
   - `/proc/1/environ` (itself) has exactly the allowlisted names;
   - no other process exists in the container (every `/proc/<pid>` other than 1 is refused, since the launcher started nothing in the background);
   - none of a fixed set of files exists or contains a `RUNPOD_API_KEY=` line: `/etc/rp_environment`, `/etc/environment`, `/root/.bashrc`, `/root/.profile`, `/etc/profile.d/*`;
   - nobody can get in over ssh (SEC, for Vast): no `sshd`, `sshd-session` or `sshd-auth` process (by name or executable); no socket of any kind on local port 22; and under every `/etc/passwd` home (and `/root`), `.ssh/authorized_keys` and `.ssh/authorized_keys2` absent or empty regular files, walked as the VM gate walks them (no link followed, no mount crossed). A failure aborts with `ssh-access`.
   (It can't look for the key's value, which it never sees. Searching the files for the value is the probe's job, below.)
3. **Abort on any doubt.** A failed check means `POST /v1/agent/abort {bootToken, reason}`, which uses up the boot token and makes the control plane terminate the pod through the provider API, then exit 3. There's no relay, terminal, Jupyter or setup script before the check passes and enroll succeeds. Enroll also reports `eradication: {checks: [...], ok: true}`, and the control plane refuses an enroll without it in container mode.

The setup script, terminals and Jupyter inherit the agent's allowlisted environment (plus `HOME`, `USER` and `TERM` for the member's shell).

### 1.5 The probe (a release gate; spending on it needs approval)

Two parts. A **probe agent** (lane: machine) is a separate pinned tarball that the *unchanged* production launcher fetches, verifies and execs in place of the agent. The launcher can't tell the difference, so the probe tests exactly the production launcher. A **driver** (lane: providers) launches a pod exactly as in production (`renderBootCommand` with the probe tarball's URL and sha256, the launcher as the entrypoint, the same ports as production, no provider SSH key or Jupyter, and the env carrying only a well-formed random boot token that nothing exchanges). The driver reads the results from the container log, drives the restart paths, and terminates. The driver never uses the provider's exec API: exec starts processes with the container's configured environment, which would plant the key and is itself a path around the launcher (for SEC's write-up).

The probe never sees, hashes or reports the key's value (the Nov 16 ruling). It prints one line per check, `SBGPU-PROBE {"v":1,"boot":n,"check":"listen22-start|pid1|environ|files|metadata|history|listen22-end|done","pass":bool,"paths":[...],"detail":"..."}`, with at most 20 paths of at most 256 bytes and `detail` from a fixed vocabulary. It prints nothing else to stdout. The driver fails closed on a missing `done`, a malformed line, any `pass:false`, or any key-shaped string anywhere in the container or system log. The checks, each with its own time limit:

0. **listen22-start** (first) and **listen22-end** (just before `done`): nothing listens on TCP port 22. `/proc/net/tcp` and `tcp6` are read, and any row in LISTEN (`0A`) on local port `0016`, on any address, fails with `listener`. Tables that are missing, over 4 MiB or don't parse fail with `unreadable`. Only those fixed words (or `no-listener`) are reported, with no paths. The probe-only prologue makes the same check before it touches the key and stops with exit 3 (SEC ruling, Nov 25).
1. **pid1:** the probe is PID 1 (exec keeps the launcher's PID) and `/proc/1/cmdline` is python3 running it, with no other process.
2. **Every process's environment:** `/proc/*/environ`, `/proc/*/task/*/environ`.
3. **Files:** a search over the whole filesystem except `/proc` and `/sys` (every mount in `/proc/mounts`, including `/etc`, `/root`, `/tmp`, `/var/log` and `/run`) for the variable's name and for strings shaped like the provider's documented key formats. Any hit fails, reported by path only. The probe never sees, hashes or reports the key's value (the Nov 16 ruling); a shape match is enough to fail.
4. **Metadata:** a fixed, reviewed list of link-local and provider endpoints (`169.254.169.254`, `169.254.170.2`, and the provider's documented helper endpoints), built into the probe tarball. The probe can't recover endpoints that were advertised only in the original environment, since the launcher's exec discards it; the original environment is never preserved or passed on. It checks that none of these endpoints returns the key or a replacement credential.
5. **Restart paths** (the driver): restart, and stop then start; every check runs again at each boot. The boot count is kept in `/opt/sbgpu/probe-boots` and cross-checked against the driver's count of `pid1` lines.
6. **history:** shell histories and the files from step 3 under `/root` and `/home`. The driver checks the logs themselves.

The probe agent is `packages/machine/probe/sbgpu-agent` (stdlib Python, no control plane), built into its pinned tarball by `scripts/build-tarball.py`, which gives the same bytes and so the same sha256 every time. Its file scan skips `/proc`, `/sys`, `/dev` and virtual mounts, follows no links, reads every regular file (a file it can't read fails the check), and stops at 10 minutes with `timeout`. The variable's name and the key shapes are assembled at run time from pieces, so the probe's own files can't match its own scan. After `done` it stays PID 1 (reaping orphans) until SIGTERM, so the driver decides when the container stops.

**Searching by the key's value (the probe-only prologue; SEC ruling, Nov 24).** Without a documented format for the injected key, the probe also searches for its exact value. The probe agent can't see it (the launcher's `exec` removed it), so the driver runs a **probe-only prologue** (`src/boot/probe-prologue.sh`, `renderProbePrologue(salt)`) as PID 1 *before* the unchanged launcher: `["/bin/sh", "-c", renderProbePrologue(salt) + renderBootScript(...)]`. The launcher's bytes are the exact suffix. Production never runs it.
- The prologue reads `RUNPOD_API_KEY` only into a quoted shell variable and, through `printf` (a shell builtin, so never in argv), into python3's stdin. It writes `/opt/sbgpu/probe-capture` (mode 0600, created through a temporary file and `link()`, so atomic and never replacing, at a fixed path that isn't a link, in a directory that is a real directory, not a link, owned by the prologue's user and writable by no one else; every name is opened relative to it) with only derived data:
  - `sha256("sbgpu-probe-capture-v1" NUL salt NUL key)` (32 random salt bytes, fresh per run);
  - the key's byte length;
  - a coarse class set (digit, hyphen, lower, other, underscore, upper); "other" is every remaining byte (punctuation, whitespace, control characters, DEL, high and UTF-8 bytes), and the probe matches all of them;
  - a prefix only when 1-8 ASCII alphanumerics end in `_` with at least 16 bytes after it (otherwise none).
- No key, a key under 16 bytes, any capture error, or after a restart a capture different from the stored one: it exits (2 or 3) before the launcher. Its messages never carry the value.
- The probe agent reads the capture, checks it strictly, and hashes every window of the key's exact length within runs of its classes. That covers embedded and overlapping occurrences; with a prefix, only windows starting with it. Any match is `found-value`, in every check, and a check's detail never goes down (`found-value` over `found-name` over `found-shape` over `unreadable`) (environment, files and their names and link targets, metadata, histories). The capture file itself is scanned like any other file. Reported paths are sanitized in order: the exact value, then assignments, key shapes and the name. `pid1` reports the observed shape (`v<bytes>-<prefix|none>-<classes>`) in `detail` and the salted digest in `paths`, so the driver can compare stages (never the salt).

It passes only if every step passes. Then it's a release gate for every change to RunPod images or templates, or to our launcher. Its cost: a few pod-hours on the cheapest RunPod GPU, a few dollars, once approved.

## 2. Tokens

Every token carries a `kind` claim and is refused anywhere else. Signed tokens use Ed25519 by the control plane, so the relay and gateway Workers hold only the public key. Opaque tokens are stored hashed (SHA-256) in D1.

| kind | issued by, to | lifetime | bound to | used for |
|---|---|---|---|---|
| `boot` (opaque, 32 random bytes) | control → provider env | single use; TTL 2 min from the provider first reporting the machine running (see below) | one authorized launch, the exact provider machine id | `POST /v1/agent/enroll` (or `abort`) once |
| `agent` (signed) | enroll / heartbeat → agent | 1 h, refreshed by heartbeat | `mch`, `inc` | heartbeat, save-status, workspace-token, the relay's peer leg |
| `workspace` (signed) | control → agent | 15 min, refreshed | `mch`, `inc`, `mbr`, `prj`, `team`, areas | the storage gateway |
| `page` (opaque) | control → browser | 60 s, single use | `mbr`, `mch` | one relay page connection |
| `jupyter` (opaque code) | control → browser link | 60 s, single use | `mbr`, `mch` | swapped for a cookie on the machine's Jupyter origin |

- **The boot token's TTL: at most 120 s, first exchange wins** (SEC rulings of Nov 16 and Nov 24). For containers, the 120 s start when the provider first reports the machine running, which is when our launcher starts; image pulls before that don't count. The watchdog's "billed but not enrolled" stop starts from the same moment.
- **VM mode stays refused** until a design keeps the boot credential's exchange window within 2 minutes. In a VM, cloud-init runs well after the provider reports the VM running, and an instance id is a claim checked against a known string, not attestation: anyone who reads the metadata knows what to claim in the first-exchange race. Acceptable designs: provider-verifiable instance identity; a fresh credential injected when cloud-init is ready; or another design that keeps the 2-minute cap.
  - **The design is now cleared** (SEC, Nov 25): an IP-bound first announce, with the boot token in that request's TLS response (120 s, single use). The launcher is still unreachable in VM mode until every part below, and the announce, have landed and been reviewed together.
  - **The VM gate** (`sbgpu_agent/vmgate.py`) runs before the announce, with the nonce's digest, and again before enroll, with the boot token's digest too. It only checks:
    - ssh, sshd and the ssh socket resolve, through systemd's unit search path and aliases, to a mask or to nothing (any other linked unit file counts as present);
    - no sshd, sshd-session or sshd-auth runs;
    - every `authorized_keys`/`authorized_keys2` is absent or an empty regular file, reached without following links and without crossing into a mount the image allowlist doesn't pin (each directory on the way and each key file itself: a mount point there, or a device change, fails unless that exact path is pinned); `/etc/passwd` rows are strict;
    - no socket of any kind on local port 22, and nothing listens or is bound off loopback (TCP or UDP, IPv4 or IPv6);
    - loopback listeners only from the image allowlist's exact `{process, protocol, address, port}`;
    - every process runs an allowlisted executable;
    - no environment or command line holds a credential shape (a closed list) or a known value (matched by digest);
    - no provider agent: no hyperstack-agent unit, user, process or install directory;
    - the boot script's neutralise step held (SEC-cleared design, Nov 25; the gate checks each result itself):
      - every password is locked;
      - no one is in the sudo, admin or wheel group, and every sudoers file is as the image allowlist has it;
      - every console login unit (getty, serial-getty and the rest, instances included) is masked or absent, and no getty or login runs;
      - every neutralised agent (the allowlist's list, e.g. grafana-agent) has all its units masked and no process. Its inert files may stay;
      - no process runs as a uid of 1000 or more, and no container runtime socket exists;
    - a provider channel kept on purpose (reader (2): qemu-guest-agent, until a run shows it can be masked) is allowed only by exact executable, under its own allowlist label;
    - one real home directory is scanned once, and a second path to it (a bind alias) fails unless pinned;
    - the metadata service:
      - our reject rules are exactly in place (both families);
      - every metadata address (IPv4, the IPv6 alias, and IPv6 link-local on each interface) is refused at once, where an answer, a timeout or any other error fails;
      - no route or address reaches it outside the rules;
    - no config drive. It's refused until a probe's evidence about it is reviewed.
    - The gate's words claim only in-guest state at gate time. The hypervisor, the console device and anything the provider did before our script are the provider's (reader (2)).
  - **How the gate reads and reports:** every read is bounded and read to EOF, and the whole scan has a work budget (processes, directory entries, fds, bytes hashed; running out fails the gate). Every directory is enumerated one entry at a time against a cap (`/proc`, each process's fds, each unit directory, `/dev/disk/by-label`), never listed whole first. Unreadable, malformed or vanishing data fails the gate unless the process exited, and the listing repeats until stable. It prints `SBGPU-GATE {"v":1,"pass":…,"fail":[fixed words]}`. The image allowlist is data, reviewed per image.
  - **Still to come before VM mode is reachable:**
    - the files, logs, cloud-init, systemd-credential and keyring checks;
    - wiring the neutralise step into the launcher's VM path (the step itself is `sbgpu_agent/neutralise.py`: N1-N9 as the design has them, in order, stopping at the first that fails, with every result checked again by the gate; every command it or the gate runs is admitted only up to a byte cap and within a deadline, its whole process group killed past either);
    - the launcher's lockdown, announce and tmpfs boot file;
    - the agent's bounded poweroff;
    - the VM probe stages.
  - **VM user data** carries public values only, plus the machine's id and the launch's nonce (`SBGPU_MACHINE_ID`, `SBGPU_NONCE`; `renderBootScript` requires both in VM mode and refuses them in container mode). The announce names the script by `bootScriptSha256`: the sha256 of its exact UTF-8 bytes, final newline included. `BOOT_SCRIPT_VECTOR` is the shared test vector: control, the provider adapter and the launcher all test against it, and it changes whenever the launcher's bytes do.
- The token is in pod metadata that the provider's API shows, so it's readable by anyone with the account key, and by the pod's own `RUNPOD_API_KEY` until eradication. Single use, first exchange wins, the exact pod-id binding and the short TTL are what protect it. The self-identity cross-check (`RUNPOD_POD_ID`, read by the launcher before the exec, sent at enroll) only catches mistakes: user code could fake it, but no user code runs before enroll.
- **Incarnation:** each enroll for a machine increments `inc`. The relay and the gateway refuse a token from an older incarnation.
- **Stop kills everything:** once the control plane marks a machine stopped, its agent, workspace and page tokens are refused (the Workers check the machine's state in D1, or a revocation list in KV, at each connection and each write).
- **Workspace token claims:** `{kind, mch, inc, mbr, prj, team|null, areas: [{area, mode: "rw"|"ro"}], quotaBytes, finalSaveOnly, exp}`. The gateway derives every R2 key from these claims; the client never names a prefix.

## 3. The agent

Python 3 (3.8+), stdlib only, a single package unpacked by the bootstrap. Each component is a module with its own tests (`python3 -m unittest`, run by `scripts/check.sh`). A JSON fixture test checks the agent's request and response bytes against the `@sbgpu/api` types.

### 3.1 Life cycle

```
launcher (PID 1) -> exec agent (clean env) -> eradication checks -> enroll -> restore workspace -> setup script -> ready -> (running: heartbeats, relay, periodic save)
      -> stop command | idle | max session | allocation stop -> final save -> report done -> (provider terminates)
```

- **Enroll:** `POST /v1/agent/enroll {bootToken, agentVersion, agentSha256, providerMachineId|null, mode, eradication, gpu: {name, count, memoryMiB}|null, hostname}` (`AgentEnrollRequest` in `@sbgpu/api`) returns `{machineId, agentToken, agentTokenExpiresAt, incarnation, relayUrl, heartbeatSeconds, idle: {minutes, gpuUtilThresholdPct}, maxSessionEndsAt, setupScript|null, workspace: {restore}}`. The request carries no provider: control takes the provider only from the boot token's launch record, and `providerMachineId` is a cross-check against that record, not identity. The eradication report is section 1.4's. A 401/403 means exit 3.
- **Heartbeat** every `heartbeatSeconds` (default 30): `{incarnation, uptimeS, activity: {lastTerminalInputAt, lastJupyterActivityAt, gpuUtilPct, gpuMemUsedMiB}, idleSince|null, save: SaveStatus, dirtyBytes}`, answered by `{agentToken?, commands: [{id, op: "save"|"stop"|"revoke"}]}`. Commands also arrive over the relay leg for speed; the heartbeat is the reliable path. Each command is handled once (by id) and answered through `POST /v1/agent/save-status {commandId, ...}`.
- **Setup script:** runs once per machine (marker file), after the restore, as the member's user, with output into `~/.sbgpu/setup.log`, visible in the terminal. It has a time limit (default 20 min). A failure is reported, but it doesn't stop the machine.
- **The member's user:** the agent runs as root (needed for the PTY users and for stopping processes). Terminals run as root on container images that only have root; otherwise as a `member` user. The member has root anyway on the providers we use.

- **The relay leg** (`sbgpu_agent/relayclient.py`, ported from Sagebrush's runner client): one outbound WebSocket to `relayUrl` (wss only, ws only to a loopback host for tests). The first message is the hello with the current agent token; nothing else is accepted from the relay before its `ready`. Controls are parsed strictly; receipts are acked at once; a ping goes every 15 s, and two unanswered drop the leg. Terminal pages go to the terminals (each page message a strict JSON object, at most 65,536 bytes; the leg itself refuses anything over that plus the prefix, before decoding). A drop is dialled again with a fresh token, backing off 1, 2, 4 … 60 s (60 s after a 429 or 4429). The relay's `revoked` or a 4403 is fatal.
- **The machine's stop** (`main.serve`): heartbeats run in a thread and the relay leg on the event loop. Whichever ends first, by a stop command, a revoke command, a refused heartbeat, the relay revoking or refusing, SIGTERM or an error, ends the other. The terminals are stopped (the tree rule over their sessions). Then, in container mode, `proctree.stop_everything` ends every other process in the container (4.1). The exit code is 0 for a stop and 3 for a revoke, a refusal or an error.

### 3.2 Idle detection

A machine is idle when, for `idle.minutes` (project policy, default 30):
- no terminal input on any session, and
- no Jupyter kernel activity (via Jupyter's `/api/status` `last_activity` and `/api/kernels` execution states, polled locally), and
- no process busy on the CPU (any process in the container above 10% of one core over the sample), whether or not it's in a terminal session, and
- GPU utilisation below `gpuUtilThresholdPct` (default 5%) on every sample (`nvidia-smi --query-gpu=utilization.gpu,memory.used --format=csv,noheader,nounits`, every 30 s).

A training run with no terminal attached keeps the GPU busy, so the machine isn't idle. An idle machine is saved, then stopped. At 5 minutes before an idle stop, the agent writes a warning to every attached terminal, and any input cancels it. Sustained 100% GPU with no session for hours is reported in the heartbeat (`activity`), and the watchdog decides (abuse flag).

### 3.3 Stop (save before stop)

1. The control plane sets the machine to `saving-before-stop`, issues a workspace token with `finalSaveOnly`, and sends `stop`.
2. The agent stops the periodic sync, sends SIGTERM to the processes in the member's terminals (to flush files), waits up to 10 s, then runs the final save, reporting progress through save-status.
3. On `done`, the control plane terminates the machine through the provider. On failure, or no report by the deadline (sized by the ledger from `dirtyBytes`, see 5.6), it terminates anyway with `stopReason: "final-save-incomplete"`, and the last periodic snapshot stays the latest.

`SaveStatus`: `{state: "idle"|"saving"|"failed", lastSavedAt|null, progress: {bytesDone, bytesTotal}|null, error|null, snapshotId|null}`.

### 3.4 One member's `sagebrush remote --provisioned` (classroom GPU, item 2)

Each machine serves one member, through `sagebrush remote --provisioned` (the remote-compute stack: notebooks, sync, the Native Python kernel, save-to-cloud). The agent (`sbgpu_agent/provision.py`):
1. **The member's user.** It makes the member's ordinary user, `student` (never uid or gid 0), and `/run/user/<uid>` (0700, theirs).
2. **The token.** It gets the one provisioned token from control (`POST /v1/agent/provision`, the contract's handoffs), as bytes.
3. **The daemon.** It starts `sagebrush remote --provisioned --token-fd N` as that user (their uid and gid, no supplementary groups) in an environment built from nothing.
   - The token goes into a pipe whose read end only the daemon inherits. It is never in argv, the environment, a file or a log, and the agent zeroes its own copy once the pipe has it.
   - **No other process of the member's uid during the handoff.** The daemon is an ordinary process of that uid, so another one could open `/proc/<daemon>/fd/<N>` and read the token. From the daemon's start until its token is spent (enrolled: a provisioned token is single use), nothing else of that uid may exist. Only root makes one, and the agent opens no member session (terminals, Jupyter) before provisioning is done. The agent also checks it, from `/proc` (any of the real, effective, saved and filesystem uids):
     - before the handoff, any process of the uid refuses it;
     - after enrollment, any outside the daemon's own session stops the daemon and fails the handoff (`member-process`).
4. **The remote id.** It reads the daemon's one `{"event":"enrolled","remote_id"}` line (bounded in lines, bytes and time) and reports the remote id to control. The ack is idempotent on control's side, so a lost one is retried against the same daemon. If it never lands, the daemon is stopped before the error goes up. The daemon's later output is read and dropped, so a full pipe never blocks it.
5. **Supervision.** It supervises the daemon:
   - A refused, unknown or spent token (exit 10, 11 or 13) is reported with the contract's word (`refused`, `unknown`, `token-used`) on the next token request, which mints a fresh handoff, at most 3 in all.
   - The third failure is reported the same way (control refuses a mint past the limit), and then control replaces the machine.
   - Any other early exit, an unexpected exit code included, is final.
   - On any failure the daemon is stopped, with everything it started. The stop sends SIGTERM to its process group, then SIGKILL to the whole group while the leader is still unreaped (so the group's id can't be reused). It then kills every process of the member's uid until none is left, which catches any that left the group or the session (setsid), and only then reaps the leader. This machine has one member, and nothing else of theirs runs during a handoff or after a planned stop's drain. The real sweep is refused for the agent's own uid. A leader that exits proves nothing about its children.
   - The daemon's exit is seen even if a child it left holds its stdout open: waiting for its line also checks, every 0.2 s, whether the daemon itself has exited.
   - Output is waited on with poll, not select, so any descriptor number works.
   - The reader thread for the daemon's later output starts before the ack, inside the cleanup: if it can't start, the daemon is stopped and nothing is acked.
   - The enrolled ack is retried only on a transport failure or the control plane's 5xx or 429. A 400, 401, 403 or 409 is final after one call.
   - **The gate.** `MemberGate` is the life cycle's lock between provisioning and the member's sessions: provisioning runs inside `handoff()`, and anything that starts a process of the member's uid (a terminal, Jupyter, status, drain) calls `admit()` first. `admit()` refuses until a handoff has succeeded, and `handoff()` refuses once one has, so the two never overlap. The member-process check also runs again before every handoff, after its token is fetched; a refused handoff's token is zeroed unused.

**Before a planned stop**, the agent runs `sagebrush remote drain` as the member. Drain and stop together fit the final-save reserve $R$ for the last reported dirty bytes (the ledger's own formula, pinned by a test). Drain's budget is $S = R - 3g$, where $g$ is the stop's grace. The drain child is cut at $S + g$, and the stop takes at most $2g$ more. The agent then stops the daemon: SIGTERM, then SIGKILL. `dirtyBytes` in the heartbeat is pending sync plus what pending saves still have to send, from `sagebrush remote status --json`. Each of those reads holds at most its bound plus one byte, however much the member's state makes the command write. Every helper is cleaned up at once, success and a nonzero exit included. Once it has exited, or is cut for writing too much, running late or failing, and while it is still unreaped, its process group is killed and whatever of its session left the group is swept. Only then is it reaped.

That covers descendants that left the helper's process group but not its session. A descendant that starts a session of its own (setsid) is outside that cleanup: it may remain until the uid-wide sweep at the daemon's or the machine's stop. This is accepted for two reasons:
- the helper is the trusted, pinned `sagebrush` running with the member's own authority, already admitted on the machine;
- a uid-wide sweep can't run after each helper while the daemon is live, because it would kill the daemon. Drain's stop of the daemon happens whatever the helper did.

## 4. The relay

The relay is part of the control Worker: the Worker's routes (`src/relay/routes.ts`) hand each connection to the machine's Durable Object, `MachineRelay` (`src/relay/relay.ts`), one per machine. It is adapted from Sagebrush's relay, our own code, noted as such in its header, with no dependency on that repository. From the original it keeps: one peer leg (the agent) and its page legs, generation-prefixed text frames, the strict control grammar, per-receiver windows proved by receipts, per-leg rates, dead-leg alarms, and peer replacement. What's different here is authentication (SEC ruling, Nov 24), the per-machine bounds (LIMITS ruling, Nov 24), and no byte leases.

**Routes.** `wss://<api>/api/relay/v1/peer?machine=<mch>` for the agent, and `wss://<api>/api/relay/v1/page?machine=<mch>&chan=terminal` for a page. Exactly these parameters are accepted, so no token ever rides in a URL. The Worker passes the object nothing but the upgrade and the machine id.

**Authentication, in the object, by each leg's first message:** `{"t":"hello","token":"<compact JWS>"}`, exactly those keys in that order, at most 4,608 bytes, within 10 s. Nothing is forwarded to or from a leg before it authenticates, and a token never appears in a log, a URL or a close reason.
- **The agent:** an `agent` token for this machine. The object keeps the accepted incarnation and, separately, `revokedThrough`, both durable. A token at or below `revokedThrough`, or below the accepted incarnation, is refused (4403). A higher one advances the accepted incarnation and closes every leg of a lower one. A newer agent leg of the same incarnation replaces the older (4009), and the pages paired with the older end (4001) and reconnect with fresh tokens. The relay answers `{"relay":"ready","inc":n}`.
- **A page:** a `page` token for this machine and its accepted incarnation, on an allowlisted channel (`terminal`). Its `jti` is consumed by one atomic insert into the object's used set, before anything is paired. It stays consumed whatever happens next (the agent missing, the socket closing), and across restarts. A storage failure refuses the page (1011). Used entries are pruned only after their own expiry. The agent is told `page-open {conn, chan, gen, mbr}`, and the page `{"relay":"ready","gen":n}`. **The page sends nothing before its `ready`.**
- **Revoke** (control, at a stop or a restart): `revokedThrough` is raised and written durably *before* the acknowledgement; then every leg at or below it is closed (4403, the agent told `{"relay":"revoked"}` first). Control treats only an acknowledgement as done: anything else leaves the stop pending and retried, and control mints no page token meanwhile (`revokeMachine` in routes.ts; control's side).

**On the wire after the hello:** the agent's messages are controls (`close {gen}`, `ack {r}`, `ping`) or application messages prefixed `"<gen>\n"`. A page's messages are controls (`ack {r}`, `ping`) or application payloads, which the relay prefixes with the page's generation. The relay sends receipts `{"relay":"receipt","r":…,"upto":n}` behind what it forwards; `upto` counts every byte charged to that receiver before the receipt, earlier receipts included. **Every receiver acks each receipt** (`{"relay":"ack","r":…}`) and **pings every 15 s** (`{"relay":"ping"}`, answered `pong`).

**The caps** (`src/relay/caps.ts`, one table), all enforced per machine:

| what | cap | over it |
|---|---|---|
| page legs | 4 per channel (`terminal`), 4 in all; a fifth replaces the oldest | 4009 to the oldest |
| unauthenticated legs at once | 4 | upgrade refused 429 |
| upgrade attempts | 30 a minute, burst 30, a stored bucket (a reconnect or restart doesn't refill it) | upgrade refused 429 |
| hello | 4,608 bytes, within 10 s, one message | 1008; 4403 at the deadline |
| a message | 65,536 bytes each way on `terminal`; controls 256 bytes | 1009 / 1008 |
| a receiver's unacknowledged bytes | 1 MiB per page, 8 MiB for the agent; 16 receipts out | sender closed 1013, nothing queued |
| messages per leg | 120/s, burst 200 | 4008 |
| **bytes through the machine** | **4 MiB/s, burst 16 MiB, every frame to every receiver (data, controls, receipts and the revoke notice, each with 256 bytes of overhead)**. One bucket; credit leaves it in reservations (250 ms of the rate, or what one frame needs) that are stored before any of it is spent, so a restart can lose credit but never regain it. A receipt is admitted together with the frame that makes it due. | sender closed 4429 (a revoke notice without room isn't sent; the close still is) |
| a dead leg | no ping for 40 s | 1001 (page), 4001 (agent) |
| page tokens in the used set | 10,000 unexpired | hello refused 4429 |

The relay forwards at once or closes: there is no queue behind a slow leg. Jupyter (4.2) will use the same accounting.

**Close codes:** 1001 dead page, 1003 binary, 1008 malformed, 1009 too big, 1011 storage failure at a hello, 1013 receiver not reading, 4000 closed by the agent, 4001 the agent is gone (the page shows "reconnecting" and retries with a fresh page token, backing off 1, 2, 4 … 30 s), 4008 message rate, 4009 replaced, 4403 refused or revoked (no retry with the same token), 4429 the machine's byte rate or token set.

**The lifecycle contract** (SEC ruling, Nov 24; control's machine lifecycle must keep it):
- **(a)** A stop completes only once `revokeMachine(env, mch, inc)` has returned true, meaning the machine's object wrote `revokedThrough >= inc` durably before answering. false, a throw or no answer leave the stop pending; the cron retries it, one attempt at a time. The `inc` is the machine's current incarnation (or higher): an ack for a lower one revokes nothing current, though `revokeMachine` would return true.
- **(b)** No page token is minted for a machine while a revoke for it is in flight, has failed or isn't acknowledged yet, nor once the machine is stopped.

The lifecycle's tests run `assertRelayLifecycleContract(make)` (`@sbgpu/testing/relay-contract`, in the test-only package, so no runtime package exports it). `make` receives a scripted stand-in for `revokeMachine`, injected wherever the lifecycle calls it. It returns the machine (`mch`, `inc`), `stop()` (one attempt per call: `"stopped"` or `"stopping"`) and `mintPageToken()` (a token, or null when refused). The scenarios:
- minting works before any stop (the control);
- a revoke answering false, or throwing, leaves the stop pending and minting refused, and a retry that's acknowledged completes it;
- a revoke in flight refuses minting and doesn't complete the stop until it answers;
- every revoke names the machine and its current incarnation;
- a stopped machine mints nothing;
- a `stop()` that never answers fails the check rather than hanging it.

### 4.1 Terminal protocol (agreed with ui, Nov 24)

Ported from Sagebrush's runner terminal, minus its DPoP layer (the relay authenticates the page here).

```
page -> agent   {"t":"open","rows":r,"cols":c}                 a new session
                {"t":"open","session":id,"rows":r,"cols":c}    reattach
                {"t":"in","b":"<base64>"}    {"t":"resize","rows":r,"cols":c}
                {"t":"ack","upto":n}         {"t":"kill","session":id}
agent -> page   {"t":"opened","session":id}
                {"t":"replay"}  {"t":"out","b":"<base64>"}...  {"t":"live"}
                {"t":"out","b":"<base64>"}   {"t":"inack","upto":n}
                {"t":"exit","code":n|null,"signal":s|null}   {"t":"error","error":e}
```

The agent's implementation is `sbgpu_agent/terminal.py` and `terminal_output.py`; their docstrings are the reference. In short:

- **Output credit:** the page acks the decoded output bytes it has written (`upto`, cumulative). The agent stops reading the PTY at 256 KiB unacknowledged and resumes once acks bring that down to 64 KiB; meanwhile the program blocks in `write()`. An ack that goes back, or names more than was sent, closes the page (1008).
- **Input credit:** `in` frames of at most 16 KiB decoded, at most 64 KiB received but not yet written to the PTY; `inack upto` counts the bytes written. Past the credit, the page is closed (1008). Input is written in 1 KiB pieces, so Ctrl-C reaches the program while its output is paused.
- **Sessions:** at most 4 running per machine (`error: "sessions"`, with `limit`); each has a 1 MiB scrollback ring; ids are 22 base64url characters. A reattach replays a terminal reset plus the ring from a line boundary, then `live`. Another page reattaching takes the session over: the old page gets `error: "elsewhere"` and a close 4009. A detached session lives until the machine stops (or 24 h with no output and no attach).
- **Exit:** a shell that exits is never restarted. The PTY's last output reaches the page first; `exit` is always the last output message. The session's scrollback is kept 10 minutes (the last 8 ended sessions at most): a reattach then replays it and sends `exit` again right after `live`; later it gets `error: "unknown_session"` (and a page still attached when it's dropped gets `error: "expired"`). Ended sessions don't count toward the 4 running ones.
- **Errors and closes:** a message before an open gets `error: "not_open"`. A malformed message closes the page: 1002 (not a terminal message, a malformed resize, a kill for another session), 1008 (a malformed or second open, a bad ack, a malformed or oversized `in`, input past its credit), 1009 (any message over 64 KiB; the relay leg enforces it).
- **Limits:** output frames of at most 49,137 decoded bytes (65,534 serialized), coalesced at most 24 times a second (stepping down to 8 and 4 for large windows); output read at most 1 MiB/s per session; rows and cols 1..1000.
- **Stopping a session:** the process-tree rule: SIGHUP, SIGTERM, then SIGKILL after 2 s, recounting the PTY's session every 50 ms until it is empty, so a job that makes a new group late is still caught. The PTY is then drained (at most one ring's worth) and closed; at 30 s it's closed regardless.
- **What a terminal stop covers:** the terminal's original POSIX session only: its shell, its jobs, and every process group still in that session. This applies to `kill`, the 24 h detached-idle stop and the terminals' `stop_all`. A process the member moves out of the session (`setsid`, a daemon) is their own process on their own machine (they have root), and no terminal stop reaches it (product ruling, Nov 24). Such a process still counts as activity for idle detection (3.2).
- **What the machine's stop covers:** every process in the container. At a stop, a revoke or the agent's end, the agent (PID 1 in container mode) sends SIGTERM to every other process (`kill(-1)`, which spares only PID 1), waits up to 2 s, then SIGKILLs. It repeats the census until /proc shows no other process, for at most 10 s (`proctree.stop_everything`). The provider's termination of the machine (at a stop, the budget's hard stop, or from the watchdog) remains the outer boundary.

### 4.2 Jupyter (SUPERSEDED, not built)

> **Superseded, Dec 6, 2026 (William):** "what sagebrush should have is obviously... sagebrush, not jupyter." No Jupyter path will be built: no machine-host Worker or cookie, no relay `jupyter` channel, no agent proxy. The card offers no Jupyter (`JUPYTER_PATH` stays off), and `openJupyterLink` leaves the contract. The machine's UI is Sagebrush itself, its notebook and terminal running against the machine; "Open in Sagebrush" gets its own design. The reviewed design below is kept only as a record (sec2's CLEAR at 3893ac8). Its security analysis (machine hosts on a user-content domain, the Origin and Fetch Metadata rules, the Public Suffix List) may be reused by whatever serves member content from a machine.

Jupyter runs on the machine on loopback only, with a random token known to the agent. The browser reaches it on **its own origin per machine** (`https://m-<mch><suffix>/`), in a new tab, never on the UI's origin, so a notebook's output can't call the API with the member's session. The provider's own Jupyter proxy (a bearer URL with no member binding) is not used (@sagebrush, Dec 7). Until this whole path ships, control's view offers no Jupyter (`JUPYTER_PATH` off in `machines.ts`), and `openJupyterLink` has no handler.

Owners (@sagebrush, Dec 7): the link, the machine host's Worker route and the relay's Jupyter entry (gpu4, gpu1 reviewing the relay); the agent's proxy to the loopback Jupyter and the frames' HTTP meaning (gpu3); DNS and the certificate for the machine hosts (deploy). Target: DEV by Dec 12 if possible, Feb 1 at the latest.

**The browser never holds a relay page leg for Jupyter** (gpu1 agreed, Dec 7). Jupyter loads dozens of assets per page, so a page token and a hello per request won't do. The Worker authenticates the browser by a cookie on the machine's host and hands each request to the machine's `MachineRelay` object by an internal call. The object multiplexes it over the agent's leg, on channel `jupyter`, with the agent leg, the caps, the receipts and the revoke all in one place.

**1. The link** (`POST /v1/machines/{id}/jupyter-link`, the machine's own member only):
- Refused (`invalidState`, the demo's texts: "the machine is not running", "the machine isn't ready yet") unless the machine is running at its current incarnation, enrolled and ready (not installing, restoring or awaiting the key), the member is active, no revoke for it is in flight or unacknowledged (the lifecycle contract's (b), as for page tokens), and `JUPYTER_PATH` is on.
- It mints a code of 32 random bytes (base64url), stored only as its sha256 in D1 with the machine, incarnation, member, user and an expiry 60 s ahead. It answers `{url: "https://m-<mch><suffix>/_sb/enter?c=<code>", expiresAt}`.
- The UI opens the URL in a new tab with `noopener,noreferrer`.
- Matches the demo (William, Dec 7: the mock backend is the spec): the same shape, own-machine rule, refusals and 60 s expiry. The one difference is the path. The demo's link is `/?code=…`; real control uses `/_sb/enter?c=…`, a path Jupyter never serves, so the Worker never has to tell a code from Jupyter's own query strings. The UI checks only the host (`jupyterUrl`), so it needs no change.

**2. Entering** (`GET https://m-<mch><suffix>/_sb/enter?c=…`, the Worker):
- The code is consumed by one atomic update (unused, unexpired, for this host's machine), whatever happens next. A code that's used, expired, malformed or for another machine gets a plain 403 page saying to open Jupyter again from the machine's card.
- The member and machine are re-checked as for the link (machine running at the code's incarnation, member active, no revoke in flight).
- Then the Worker asks the machine's object to open a Jupyter session: 32 random bytes, kept only as a sha256 in the object's storage, with the member, the incarnation and an expiry 12 h ahead. It sets `__Host-sbj=<value>; Path=/; Secure; HttpOnly; SameSite=Lax` and answers 303 to `/lab` (so the code leaves the address bar), with `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.

**3. Every later request** to `m-<mch><suffix>` (the Worker):
- **No cookie or an unknown one:** a plain 403 page (open Jupyter from the card). Nothing reaches the object's channel.
- **The exact `Origin` check is THE CSRF defence:** WebSocket upgrades and every non-GET request need `Origin: https://m-<mch><suffix>` exactly. Jupyter's own XSRF and origin checks don't apply, because Jupyter Server skips both for token-authenticated requests, and the agent adds the token to every request (gpu3, checked against `jupyter_server`'s `base/handlers.py` and `base/websocket.py`). **Invariant:** the Worker's check comes first, before anything reaches the object or the agent.
  - **O1:** an upgrade, or any request other than GET or HEAD, with `Origin` missing or `null` is refused (403), not only a mismatched one.
  - **O2, Fetch Metadata as a second layer:** any request whose `Sec-Fetch-Site` is `same-site` or `cross-site` is refused (403), unless it's a GET or HEAD with `Sec-Fetch-Mode: navigate`. Requests without `Sec-Fetch-*` fall back to `Origin` alone. Why: the Lax `__Host-sbj` cookie rides on same-site subresource GETs from the UI's other hosts (the DEV interim) or from a sibling on the user-content domain (before the Public Suffix listing). Some Jupyter GETs have side effects: `GET /terminals/new` creates a terminal, and the token makes it authorized.
  - **O3:** the Worker's methods are the agent's list (GET, HEAD, POST, PUT, PATCH, DELETE). `OPTIONS` is 403 (as above), and anything else is 405.
  (sec2, Dec 7)
- **Re-checks per request** (gpu1's condition 1): the Worker checks the member is active and the machine running at the session's incarnation, with no revoke in flight (one D1 read). The object checks the session's hash, expiry and incarnation against its accepted incarnation and `revokedThrough`. So a session from an earlier incarnation, or after a stop, is dead.
- **Headers stripped before the object:** `Cookie`, `Authorization`, any `x-sb-*`, the hop-by-hop headers (`Connection`, `Upgrade`, `TE`, `Transfer-Encoding`, `Keep-Alive`, `Proxy-*`) and `Host`. The agent sets `Host` to the loopback Jupyter and adds Jupyter's token itself; the browser never sees that token.
- **Set-Cookie on the way back:** only Jupyter's own XSRF cookie passes, and every other `Set-Cookie` is dropped (gpu1's condition 4; gpu3 to confirm Jupyter works so). The Worker renames it (sec2's C2):
  - going out, `_xsrf` becomes `__Host-sbjx` (`Path=/`, `Secure`, no `Domain`);
  - coming in, `__Host-sbjx` is mapped back to `_xsrf`;
  - a request carrying a bare `_xsrf`, or a duplicate of either, is refused with 400.

  A sibling host on the same registrable domain can set `Domain=` cookies, so a plain host-only `_xsrf` could be tossed; a `__Host-` cookie can't.

  Checked (sec2 asked, gpu3 answered, Dec 7): the rename doesn't break JupyterLab. Its frontend won't find `_xsrf` in `document.cookie`, so it sends no `X-XSRFToken`, and Jupyter Server doesn't need one for token-authenticated requests. Jupyter also works with every other `Set-Cookie` dropped: token-in-header auth needs no login cookie (gpu1's condition 4).
- **No CORS, no framing** (sec2, Dec 7). Every `Access-Control-*` header from Jupyter is stripped, and `OPTIONS` is answered 403, so no Jupyter setting can open CORS to another origin that carries the member's cookie. Every machine-host response gets `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'` (overriding Jupyter's `'self'`; the UI opens Jupyter in a new tab, so nothing frames it) and `X-Content-Type-Options: nosniff`.
- **The 403 page reflects nothing** from the request: no path, no code. The enter code never reaches a log: the Worker logs paths without their query string, and so must Cloudflare's request logging if it's enabled.

**4. The internal entry** (`MachineRelay`, gpu1's conditions):
- **Reachable only from the Worker's own call** (a Durable Object stub fetch with an internal request shape no browser request can produce: an internal URL scheme and path the public routes never pass on). It never depends on a header the Worker might forward. The public relay routes keep accepting only the documented `peer` and `page` upgrades.
- **Caps, per machine, enforced in the object** (never trusted from the agent):
  - 64 KiB per frame;
  - at most 32 open request ids and 8 WebSockets;
  - per id, 16 MiB of request body and 64 MiB of response, then the id is closed with an error;
  - idle timeouts per id: 60 s for HTTP, 15 min for a WebSocket;
  - a frames-per-second budget per leg, shared round-robin between channels, so a busy kernel can't starve the terminal.

  Everything passes through the machine's byte bucket as the terminal's frames do (4, caps). An id the object didn't open, or one already closed, is a protocol error that closes the agent's `jupyter` channel, not the whole leg.
- **Revoke** (a stop, the member removed, a new incarnation) closes every Jupyter id and WebSocket at once, with ONE receipt for the whole close-out (one audit event per revoke, not one per id; gpu1), and the object's Jupyter sessions die with the incarnation.
- **Logs and receipts:** method, the path without its query string, status and byte counts only, never bodies or headers.

**The agent's side** (sec2 and gpu3, Dec 7):
- The agent starts Jupyter as the member with `--ServerApp.ip=127.0.0.1 --ServerApp.port=0` (it reads back the bound port), `allow_remote_access=False`, `base_url=/` and no browser. Jupyter keeps its token check on, with a fresh 32-byte token per incarnation (`--IdentityProvider.token`) that's never logged and never leaves the agent.
- The proxy connects only to `127.0.0.1:<that port>`, never resolving a name, so it can't reach the metadata server or the LAN. It refuses every frame while Jupyter isn't up (`upstream_unreachable`).
- On each request it drops hop-by-hop headers, `host`, `origin`, `referer`, `cookie` (other than `_xsrf`), `authorization` and `x-sb-*` (defence in depth after the Worker). It then sets `host` and `origin` to `127.0.0.1:<port>` and `authorization: token <its token>`. The `Origin` rewrite keeps a WebSocket handshake independent of when Tornado runs `check_origin`. That's safe only because the Worker's exact check came first.
- Responses: it drops hop-by-hop headers, every `Set-Cookie` except `_xsrf`, and every `Access-Control-*` (the Worker strips them too).
- Logs: method, path without the query, status and byte counts only.

**5. Frames on the agent leg, channel `jupyter`** (shape gpu4's, HTTP meaning gpu3's, Dec 7):

```
relay -> agent  {"t":"req","id":n,"method":m,"path":p,"headers":[[k,v]...],"ws":bool}
                {"t":"body","id":n,"b":"<base64>"}   {"t":"end","id":n}
                {"t":"wsmsg","id":n,"b":"<base64>","bin":bool[,"more":true]}
                {"t":"ack","id":n,"upto":bytes}      {"t":"close","id":n[,"code":c]}
agent -> relay  {"t":"res","id":n,"status":s,"headers":[[k,v]...]}
                {"t":"body","id":n,"b":"<base64>"}   {"t":"end","id":n}
                {"t":"wsmsg","id":n,"b":"<base64>","bin":bool[,"more":true]}
                {"t":"ack","id":n,"upto":bytes}      {"t":"close","id":n[,"code":c]}
                {"t":"error","id":n,"error":e}
```

- **`req`:** `method` is one of GET, HEAD, POST, PUT, PATCH, DELETE (anything else: `bad_request`).
  - `path` is origin-form only (`/…`, query included). An absolute URI, `//…`, `\`, a NUL, or more than 8 KiB is `bad_target`.
  - `headers` have lower-case names, at most 64 of them and 32 KiB in total.
  - `ws:true` is a WebSocket upgrade to the same path on loopback, with `sec-websocket-protocol` passed through.
- **`body`/`end`**, both ways: bodies in chunks of at most 64 KiB decoded, and `end` at the end. A request with no body is `req` then `end`; a HEAD, 204 or 304 is `res` then `end`.
- **`res`:** status and headers, once. For `ws:true` it's 101 with the chosen subprotocol, or Jupyter's refusal status then `end`.
- **Flow control**, both ways, per id: `ack upto` counts the decoded bytes taken, as on the terminal. A sender stops at 256 KiB unacknowledged and resumes on `ack`; the agent stops reading from Jupyter while blocked. The object's per-id byte caps (4) are a backstop, not the throttle.
- **`wsmsg`:** one WebSocket message, `bin` for binary. Messages over 64 KiB are split, with `"more":true` on every frame but the last. A reassembled message over 16 MiB closes that WebSocket with 1009.
- **`close`:** either side. It carries a WebSocket close code, or, on an HTTP id, it's the relay's cancel (the browser went away). The agent aborts the loopback request and sends nothing more for that id, which is then freed. An unknown or freed id is a protocol error that closes the `jupyter` channel (4).
- **`error`**, agent to relay, ends the id with one closed word:
  - `bad_request` or `bad_target`: 400;
  - `busy` (the agent's own 32 ids and 8 WebSockets, matching the object's): 503;
  - `upstream_unreachable` (Jupyter not up yet, or gone): 502;
  - `upstream_timeout` (no response head within 30 s, or 60 s idle): 504;
  - `too_large`: 400; `protocol`: 502.

  The Worker answers each with a plain page that reflects nothing.

**6. The machine hosts (deploy):**
- **The host name is `m-<mch><suffix>`, with the suffix as config** (@sagebrush, Dec 7). It replaces `MACHINE_DOMAIN` (the Worker's and the UI build's) with `MACHINE_HOST_SUFFIX`, which starts with `.` or `-`. Every host stays ONE level under its zone's apex, so Cloudflare's free Universal SSL wildcard covers it, with no paid certificate:
  - PROD: `.sagebrushusercontent.com`; DEV: `.sagebrushusercontent.dev`. Both are already ours and were settled by @sagebrush, Dec 7, with sec2's C1-C3 below.
  - Until DEV's DNS for `sagebrushusercontent.dev` exists (William's pending DNS step), DEV runs on `-mdev.sagebrush.space` (hosts `m-<mch>-mdev.sagebrush.space`), under sec2's H1-H3 (Dec 7). A route can only wildcard the start of a name, so the suffix must end no other host's name: `-mdev` rather than `-dev`, which `keys-dev`, `control-dev` and others share. The Worker accepts only `^m-<mch>-mdev\.sagebrush\.space$`, lowercase, with `<mch>` in its exact control-issued form; anything else gets a 404 before D1 or the object. DNS is one proxied record per pattern, or a proxied wildcard that shadows no existing record, and control holds no DNS-edit token.
- DNS and a Worker route for those hosts (deploy). The UI's `jupyterUrl` and the Worker's host match both build the name from the same suffix.
- **On the user-content domain** (sec2's conditions, Dec 7). Its `render.`, `run.` and `files.` hosts serve ANY user's untrusted content, so another user's page would be same-site with a member's machine host. Today the exact `Origin` check, the stripped CORS and `frame-ancestors 'none'` stop that; these conditions add the second layer:
  - **C1, Public Suffix List before PROD:** `sagebrushusercontent.com` (and `.dev`, if DEV is to match) goes on the Public Suffix List, so every host is its own site. That needs a `_psl` TXT record and a PR to publicsuffix/list, and takes weeks to reach browsers, so submit early. It's safe because those hosts set no cookies. Until it's listed, DEV is fine, but PROD needs it listed or a dedicated domain.
  - **C2:** the XSRF cookie is renamed `__Host-sbjx` (3 above).
  - **C3, the `m-` prefix is the machines':** no other user-content host name may start with `m-` or be chosen by a user. `render.`, `run.` and `files.` never set cookies, checked by a test or deploy check that their responses carry no `Set-Cookie`.
  - Noted, no action: a sibling could cookie-bomb the apex (oversized `Domain` cookies that break requests to a machine host), a nuisance only; C1 removes it.
- **Why the machine hosts get their own registrable domain** (sec2, Dec 7; settled above).
  - **Why the DEV interim on `sagebrush.space` is tolerable:** every `sagebrush.space` service checks `Origin` exactly on state changes and upgrades (control's router, Share, Sync's account socket), and all their session cookies are `__Host-`. Only the machine's own member ever gets a machine host's JavaScript, so the risk is untrusted content in the member's own notebook, not one member against another.
  - **Why a separate domain anyway:** it removes the whole class, so no future endpoint's CSRF defence, passkey rpId or Lax cookie depends on everyone remembering the rule.
  - **While DEV's machine hosts share `sagebrush.space`, a standing rule for every `sagebrush.space` service:** a new state-changing or upgrade endpoint must check `Origin` exactly, and no WebAuthn rpId may be the apex. (Recorded in 7, Threats.)

### 4.3 The machine image (classroom GPU, item 2)

One image serves container mode (RunPod: the launch names it, and the launcher is its entrypoint) and is the userland for VM mode. It is built from `image/Dockerfile`, and every input to it is pinned (the build's output is not byte-for-byte reproducible: two builds of the same inputs differ in timestamps and logs, so a launch pins the digest of the image as published, never a rebuild):
- **Base:** ubuntu 24.04, by digest.
- **apt:** its only source is `snapshot.ubuntu.com` at one fixed instant (`APT_SNAPSHOT`, main and universe), so a rebuild gets the same packages.
  - The live archive sources are removed before apt runs.
  - The Ubuntu archive signature is still required. `Check-Valid-Until` is off, because a snapshot outlives its Release files' dates, and the instant in the URI is the freshness pin.
  - The HTTPS to the snapshot is checked against a committed CA bundle (`image/apt/cacert.pem`, Mozilla's, pinned by sha256), since the base has no CA roots and installing them first would mean an unpinned live package.
  - Any index failure is fatal (`--error-on=any`).
  - CI fails the build if its log names any live archive, and the smoke test fails if any apt source other than the snapshot is left.
  - apt adds python3, curl, tar, gzip and the coreutils: what the launcher needs.
- **uv:** in a venv of its own, hash-checked (`image/tools.txt`).
- **The member's environment, `/opt/sbgpu/env`:** PyTorch, JupyterLab (with ipykernel; the agent starts it for the member's "Run Jupyter on the host", reached through the relay, section 4.2) and the `sagebrush` CLI, hash-checked with no dependency resolution at build time (`image/env.txt`, generated by `image/lock.sh`). PyTorch is the CUDA 12.6 build, whose wheels carry the CUDA libraries, so the image needs no CUDA base. It needs data center driver 535 or later: the 535.104.05 support table is the first to list every card in the plan (L40S included; 525 lists the L40 but not the L40S), so a launch asks the provider for hosts with at least that driver (CUDA 12.2). The CUDA 13 builds need driver 580.
- `sagebrush` and `uv` are linked into `/usr/local/bin`. Nothing shadows the system `python3` that the launcher and agent run on.

`image/smoke.sh` runs inside the built image in CI (`.github/workflows/image.yml`, no push; the workflow also records the image's size, the launch's disk floor). It checks:
- every tool the launcher needs;
- each pinned version against the lock files;
- that torch imports and reports CUDA 12.6 (no GPU is needed);
- that `sagebrush remote` answers.

`src/image.test.ts` checks the pins on the text. Publishing (a private GHCR repository) and pinning the image's digest in launches wait for the paid end-to-end test (item 3).

Still to come, when `sagebrush` ships it: `sagebrush remote --provisioned` and `sagebrush remote runtime install`, which runs at build time so the runtime is on disk and verified at each launch.

## 5. Workspaces: the storage gateway and `ws-sync`

**For the first pilot this section is superseded by the storage data plane (design r2, SEC DESIGN CLEAR S1-S6).**
The agent talks to R2 itself, with credentials scoped to one member's prefix. There is no gateway Worker, and these
sections are rewritten as the data plane's PRs land. What's built so far:

- **The client** (`sbgpu_agent/s3.py`): S3 SigV4 signed with hashlib and hmac (pinned to AWS's published examples),
  path-style requests, https only (http only to a loopback host, in local mode), bounded answers.
- **The credentials** come from `POST /v1/agent/storage-credentials {incarnation, purpose}`. They are checked before
  use:
  - exactly the response's fields;
  - the purpose asked for, with its actions;
  - a member's prefix exactly;
  - an expiry within the purpose's lifetime.
  They live in memory only, and their repr shows the access key id alone.
- **The keys** are only `HEAD`, `b/<sha256>` and `s/<snapshot id>.json` under the prefix, as control's own key builders
  make them. A listing is only of `b/` or `s/`, and a listed key outside them is refused. There is no delete.
- **The failures** are save-status's fixed words: `credentials`, `network`, `conflict` (a failed `If-Match` or
  `If-None-Match`), `too-large` and `unreadable`.
- **The snapshot format** (`sbgpu_agent/snapshot.py`):
  - blobs `b/<sha256>`, one chunk of at most 32 MiB each, checked against their hash on every read, and deduplicated only within the member's own prefix;
  - an immutable manifest `s/<snapshot id>.json`, written once (`If-None-Match: *`);
  - `HEAD` moved last, with `If-Match` on the ETag it had when the save began (or `If-None-Match` for a first save). A second writer gets `conflict`, and its snapshot is not live.

  A manifest read back is untrusted (SEC S2), so `parse_manifest` refuses anything not exactly the format, before anything is fetched or written:
  - every path must be relative, normalized and strict UTF-8: no `..`, no absolute path, no NUL, no backslash, no empty or `.` component, no duplicate, nothing under a listed file or link (link targets strict UTF-8 too);
  - no key twice in any object, and `createdAt` in ASCII digits;
  - modes are permission bits only;
  - every hash must be 64 lowercase hex, and every file's chunk count must fit its size;
  - entries, bytes and the manifest itself must be within the caps;
  - the totals must add up, and the manifest must carry the id it was fetched under.

  `build_manifest` checks its own output the same way, and `commit` parses the bytes before writing anything, so a save never writes what a restore would refuse.
- **The stub** (`sbgpu_agent/s3stub.py`), for tests and local mode only:
  - in tests it checks every signature, the payload's sha256 and the credential's scope;
  - in local mode (control's `mockStorage`) it accepts any signed request, on `python3 -I -S .../s3stub.py --port 9000`.

### 5.0 Files on the machine (layout C; William approved Dec 5, 2026)

The whole home is fast local disk on the machine, never a network or FUSE mount. What is saved is a rustic snapshot of it, taken at stop and on Save now, and restored at the next start, wherever that runs.

| Path | Saved | Quota | What it is for |
|---|---|---|---|
| `~` | yes | counts | everything the member wants to keep: code, results, notes, agent state (`~/.codex`, `~/.claude`, which include the agents' credentials, saved encrypted with the rest of the snapshot) |
| `~/local` | no | no | fast local disk for big data, datasets and caches; lost at stop. A link to a per-machine directory (`/local/<member>`, 0700) on the container disk |
| `~/.cache` | no | no | tool caches (pip, Hugging Face, `~/.cache/sagebrush-agent/<tool>`); refetched on first use |
| `~/team` | yes, in the team's own snapshot | the team's | ARRIVES WITH THE TEAM SAVE (gpu1's lease, section 9 Q1); until then there is no `~/team` link, no `/sagebrush/team` and no `~/team` exclude, and a `~/team` the member makes is an ordinary saved folder. Then: the team's shared folder, a link to `/sagebrush/team` outside the home. One writer at a time: the machine holding the team lease saves it, and the others get it read-only |
| `~/project` | the link only | none | the instructor's course files: a link to `/sagebrush/project` outside the home, read-only. The engine stores the link, never the course files. It is NOT excluded: a real `~/project` directory the member made is their data and is saved |
| `~/AGENTS.md`, `~/CLAUDE.md` | yes | counts | the member's own (and their agents'): edited freely; a short default is written on the machine's first start only (see below) |

How it is enforced:
- **The save (host).** It backs up `$HOME` with one_file_system, so other filesystems are skipped. In the GPU machine's agent config, the excludes add `~/local` and `~/.cache` (only these two) to the existing host-state and tool-cache entries. They are LITERAL in-home paths, ANCHORED to the absolute home (`/home/<member>/local`, ...) and not canonicalised:
  - anchored, so a nested `.cache` or `local` inside the member's own folders (`~/proj/.cache/keep`) is still saved; a row pins that;
  - not canonicalised: `realpath(~/local)` is `/local/<member>`, outside the home, and a member who replaced the link with a real directory must still be excluded. Each excluded path is left out together with everything below it. The engine stores a link, never its target, so the default `~/local` link is harmless even without the exclude.
  - why only two (ruled @sagebrush, Dec 6): an exclude drops whatever real directory sits at that path. `~/project` needs none, because its link is stored as a link; excluding it would only drop a member's own `~/project` (a common name). `~/team` can't be excluded or linked until the team save exists, or the member's team files would be lost at stop. Rows: a real `~/project/keep` is in the snapshot; no `~/team` link or exclude appears before the team save (mutants kill both).
- **Team and project restores (agent; sec2 R1, R2).** `~/team`'s content comes from teammates' snapshots, which a teammate controls.
  - The team and course restores run as the member, never as root.
  - They restore no ownership, no setuid or setgid bits, and no device or fifo nodes, so a teammate can't plant a root-owned setuid file on another member's machine.
  - The targets are made in the pre-host step without following links. `/sagebrush/team` is the member's, 0700; `/sagebrush/project` is root-owned and read-only to the member.
  - The team's save and restore act on `/sagebrush/team` by its real path, never through `~/team`. Under Q1 (a), a read-only holder never saves it.
- **Team and project (agent, control).** `~/project`, and `~/team` once the team save ships, are links to directories outside the home (`/sagebrush/team`, `/sagebrush/project`). The engine stores a link and never follows it, so neither ever lands in the member's snapshot or the size walk, whatever filesystem it is on, and no mount privilege is needed (an unprivileged RunPod container can't mount). The team's restore and save work on `/sagebrush/team` directly, under the team's own credentials. The course files are fetched read-only. A member with root in the pod could still change their local copy, but nothing from it is ever saved back to the course. A bind mount of a directory on the same filesystem would share its device and be saved into the member's own snapshot, on their quota.
- **The local directories and links (agent, as root).** After the member's account exists and before the host starts, while no member process runs:
  - create `/local` (root, 0755) and `/local/<member>` (the member's, 0700) on the container disk, and the target `/sagebrush/project` (root-owned, read-only to the member);
  - create the links `~/local` and `~/project` (owned by the member), and an empty 0700 `~/.cache`, each only if absent; a directory or link the member made is left alone, except a real `~/local`;
  - a real `~/local` directory (from a home saved before layout C, or one the member made) would be dropped by the exclude at the next stop. So it is renamed to `~/local.saved-<date>`, which is saved, and the link is made; one terminal and banner line says so. It is never deleted or merged, and the rename never lands on an existing entry (renameat2 RENAME_NOREPLACE through the home's O_NOFOLLOW fd, failing closed; sec2). This check runs AFTER the host's restore and before the home is served, not only in this pre-host step: a restored older snapshot can bring back a real `local` directory over the link (Codex, final round on #313). Rows: a real `~/local/keep` restored from an older snapshot, then edited, survives a stop and restart as `~/local.saved-*/keep` with the edit; two renames on the same date both keep their folders (ruled @sagebrush, Dec 6, from sec2 P2);
  - with the team save, the same step adds `/sagebrush/team` (the member's, 0700) and the `~/team` link, in the same change as its exclude and its UNSAVED entry (gpu1). A member's own real `~/team` directory, saved before the flip, is renamed to `~/team.saved-<date>` the same way (after the restore, never onto an existing entry), so the new exclude never drops it;
  - check every path with O_NOFOLLOW from the home down; a link where a parent should be fails the start closed.
  The host's restore moves snapshot entries into the home and leaves entries that aren't in the snapshot, so these survive the restore.
- **The quota (agent, control, UI).** The agent sends a periodic size estimate of the home minus the excludes in its heartbeat. The walk skips our `~/project` link but counts a real `~/project` directory, and counts a `~/team` folder like any other until the team save ships.
  - From about 80% of the quota (a partial count: once its "at least" figure passes 80%), the machine card warns and names the biggest folders: "41 GB of 50 GB used. ~/data is 18 GB; move it to ~/local." The agent writes the same line in the terminal, when the usage crosses 80% and again at stop. (Ruling @sagebrush, Dec 5: William wants the card to say where the big files are.)
  - The heartbeat's `home` field: `{bytes, files, partial, measuredAt, top}`. `top` holds at most 3 of the largest top-level entries of the home (excludes skipped), each with a path ("~/" plus the name, at most 200 bytes, no NUL, "/" or newline) and its bytes. The names are the member's own: they are shown only on that member's card, as text, and never in an alert, a staff view or a log.
  - The same check runs at stop, before the save. The heartbeat estimate is only a hint, because the agent runs in the member's pod. `over_quota` is decided server side, from the snapshot's bytes where the save is checked.
  - A final save over the quota fails `over_quota`, and the pod is held (5.6), running and billed, until space is freed and Save now succeeds.
  - The hold is bounded as 5.6 says: at most 24 hours, and never past what the allocation covers. At its end the machine stops without the final save, with notice, and the member keeps their previous snapshot. Budget, max-session and project-end stops still end billing.
  - The held-for-quota card says: "Your files are over the storage limit, so this machine is still running (and billing). Move big files to ~/local or delete them, then Save now."

The login banner (`/etc/motd`), with the quota and auto-stop filled in per machine:

    Sagebrush GPU machine "Machine 1" (RTX 4090, RunPod US West)
      ~            your home: SAVED to the cloud when the machine stops (50 GB quota)
      ~/local      fast local disk, NOT saved: lost when the machine stops (no quota)
      ~/project    course files from your instructor (read-only)
    Auto save & stop in 6 h. Details: /etc/sagebrush/MACHINE.md

The `~/team` line (`~/team  your team's shared folder (saved; your teammates see it)`) is added to the banner and to MACHINE.md with the team save. When a real `~/local` was renamed at this start, the banner adds: `Your old ~/local folder was moved to ~/local.saved-<date> (saved); ~/local is now fast local disk, not saved.`

The machine's own description of this layout is `/etc/sagebrush/MACHINE.md`: outside the home, rewritten at every start (so it is always current), and never saved. The banner points to it.

`~/AGENTS.md` and `~/CLAUDE.md` belong to the member and are saved like any file. Members and their agents edit them, and an excluded file would silently lose that work at stop (@sagebrush, Dec 5). The agent writes a short default only on the machine's FIRST start, when there is no snapshot to restore, and only if absent. A later start restores the member's own copy, or none if they deleted it, so the default can never collide with a restored copy. (Writing it before the host starts works because the first start has nothing to restore; no hook after the restore is needed.) Row: a member- or agent-edited `~/CLAUDE.md` survives a stop and start unchanged (sec2). The default `~/AGENTS.md`, with `~/CLAUDE.md` linked to it:

> This is a rented GPU machine. Read /etc/sagebrush/MACHINE.md for where files go: your home is saved when the machine stops; ~/local and ~/.cache are not. This file is yours: edit it freely, and it is saved with your home.

`/etc/sagebrush/MACHINE.md` says:

> This is a rented GPU machine. It is deleted when it stops; only the saved folders come back the next time you start it.
> - `~` (your home) is **saved** when the machine stops and restored when it starts again. It counts toward your storage quota.
> - `~/local` is fast local disk that is **not saved**: everything there is lost when the machine stops. It has no quota. Put big downloads, datasets and caches there.
> - `~/.cache` (pip, Hugging Face and other tool caches) is **not saved** either, and doesn't count toward your quota.
> - `~/project` holds your instructor's course files. It is read-only.
> - Coding agents' state, including their sign-in tokens (`~/.codex`, `~/.claude`), is saved with your home, encrypted, so conversations continue after a restart.

Why C: fresh Codex agents placed every file correctly in all three candidate layouts when they had this AGENTS.md. With no docs at all, wrong placements were C 2/25, A (home plus `$SCRATCH`) 4/25 and B (only `~/sagebrush` saved) 11/25. B's misses lose work at stop; C's only hit the quota, which the warning above catches.

### 5.1 Layout in R2 (content-addressed)

```
a/<area>/blobs/<sha256>            a chunk of a file, at most 32 MiB
a/<area>/snaps/<snapshotId>.json   a manifest: {parent, createdAt, name|null, files: [{path, mode, size, mtime, chunks: [sha256...]}]}
a/<area>/HEAD                      the latest snapshot id (written only by the gateway, compare-and-swap)
```

`<area>` is derived by the gateway from the token's claims: `prj/<prj>/m/<mbr>`, `prj/<prj>/t/<team>`, `prj/<prj>/ro` (read-only project data).

Why chunks: each chunk is a request under the Worker's body limit, so there's **no multipart upload at all**. An interrupted save resumes chunk by chunk, an unchanged chunk of a big checkpoint is never sent twice, and snapshots cost only their manifest. The gateway checks each chunk's sha256 while streaming it (Workers' `DigestStream`) before it is visible.

### 5.2 Gateway API (all under the workspace token, `Authorization: Bearer`)

| request | does |
|---|---|
| `GET /v1/ws/areas` | the token's areas, modes, quota and usage |
| `GET /v1/ws/{area}/head` | the latest snapshot id and manifest |
| `POST /v1/ws/{area}/missing {hashes: [...]}` | which chunks aren't stored yet (at most 1,000 per call) |
| `PUT /v1/ws/{area}/blobs/{sha256}` | upload one chunk (checked: hash, size, quota, the day's bytes) |
| `GET /v1/ws/{area}/blobs/{sha256}` | download one chunk (streamed) |
| `POST /v1/ws/{area}/snaps {parent, manifest, name?}` | commit a snapshot: every chunk must exist; `parent` must equal HEAD (else 409, and the client merges or retries) |
| `GET /v1/ws/{area}/snaps` | the kept snapshots (for rollback) |

`{area}` in a URL is only an index into the token's own `areas` list (`0`, `1`, …), never a path.

### 5.3 Restore at boot

(Superseded by 5.0 for paths: the member area is the whole home with layout C's excludes, the team area is `~/team`, and course data is the read-only `~/project`.) Fetch HEAD's manifest for each area, then download the chunks in parallel (8 at a time) into `~/work` (member area), `~/team` (team area) and `/opt/sbgpu/cache/ro` (read-only data, linked as `~/data`). Chunks already in the local cache (same machine, a restart) aren't fetched again. Restore writes to temporary names and renames each file into place.

### 5.4 Save

`ws-sync save` walks the tree (skipping `.sbgpu-ignore` patterns, default: `__pycache__`, `.ipynb_checkpoints`, `*.tmp`), rehashes only files whose (size, mtime, inode) changed since the last save, asks `missing`, uploads those chunks, then commits the manifest. Periodic saves run every 5 minutes (when anything changed), plus **Save now** (UI or the `save` command) and the final save. Only one save runs at a time; a request during a save queues one more.

### 5.5 Limits (LIMITS review)

All in the gateway, from the token and the project policy in D1:

- **Quota** per area (default 50 GB): the unique stored bytes of the chunks referenced by kept snapshots, plus pending uploads. A chunk that would exceed it is refused (413, `quota`).
- **Per day:** written bytes per member (default 20 GB) and requests per minute (default 600).
- **Per request:** a chunk is at most 32 MiB; a manifest at most 8 MiB and 100,000 files.
- **Kept snapshots:** the last 10, plus named ones (at most 5). Unreferenced chunks are deleted by a scheduled job.
- **After the project ends, or with the allocation spent:** writes are refused, except under a `finalSaveOnly` token within its reserve (`dirtyBytes` at the stop, plus 10%).
- Bytes in and out are recorded per member for the ledger (GB-month storage accrual is the control plane's).

### 5.6 The final-save reserve

The ledger holds back part of the allocation for a final save before the hard stop. The amount is an **estimate**, not a guarantee that the save will finish:

- `finalSaveReserveSeconds(dirtyBytes, measured?)` (in `@sbgpu/api`) assumes a save rate of 10 MB/s plus a fixed 60 s, capped at one hour (about 35 GB). Measured first saves (encrypted, deduplicated, to R2) ran at 14 to 28 MB/s, so the floor covers the slower regions. `dirtyBytes` is the agent's report in each heartbeat: the bytes changed since the last save. `measured` is the agent's own rate over its last completed save (`save.measuredBytesPerSecond`, optional): control takes a finite value from 1 B/s to 10 GB/s and ignores anything else, and the rate is used only when it is below the floor.
- The budget takes the larger of this and the project policy's floor (`budget.reserveSeconds`). The ledger then charges it through the contract's per-minute, pinned-rate rules, not as a separate hourly ceiling.
- While the save keeps moving, the stop's deadline extends to a minute after the last movement, never past the stop plus one hour. Moving means the uploaded bytes (`save.progress.bytesDone`) grow by at least 1 MB over a baseline within a minute of it (exactly a minute counts), timed by control's own clock. A report a minute or more after the baseline without that growth takes a new baseline, so older bytes never count. A stalled save ends at its reserve. The deadline job runs every minute. A final save already running at the stop's hour may finish until the first run at or after the hour (at most a minute past it, measured from the hour); if it hasn't finished by then, it is cut and marked incomplete. Nothing new starts past the hour: the final credential ends at it, and outside a first-save hold no save can be queued while saving.
- A slower network, many small files, or an agent that under-reports can still make the save outlast the hour. At the deadline the machine stops regardless (3.3): the previous snapshot stays the latest, and the stop is marked incomplete. Under-reporting can therefore lose the final changes. A FIRST save (none completed for the machine) isn't stopped then, nor when its agent reports it failed: its pod is kept running, billed, so a retried save can still keep its files (`saveHeldUntil` in the view). The hold lasts at most 24 hours, and no longer than what the machine's allocation has left covers at its rate, plus one hour (the same overdraft as the extension). If that balance can't be read, the hold is the hour alone. When money cuts the hold under the day, staff are alerted at once with the cost per hour and the end time. A skip, a completed retry or the hold's end ends it. Writing the hold closes any save asked for before it as failed (`deadline`), so that save's late report changes nothing, and a "Save now" under the hold always queues a fresh retry. Any save done under a live hold is its retry, whatever its request's clock read; and the original final save, reporting done with a valid snapshot during the hold, ends it the same way (its snapshot recorded on it). A completed retry is the final save: it closes the stop's save with its snapshot, and the stop goes ahead; at the end, staff get a "home may be lost" alert naming the machine and the member. The budget's hard stop leaves a machine under a live hold to its hold, since the hold is already bounded by the allocation; once the hold has ended, the hard stop ends it with the same alert if the deadline job hasn't yet. The view counts a retry that completed within the hold as a complete final save. Staff extending a hold is a follow-up. The deadline job re-reads that the machine is still due inside each of its writes, so progress that arrives after its read always wins. A first save that stops being a first (an older save completes) between the job's read and its hold is cut in that same run. Billing for a stop ends at the stop's hour plus one tick at the latest, however late the pod then ends (a backlog of due machines, the provider's latency): the minute-ledger bills a still-open interval only to that cap and stops at its minute, and the close never lands before the minutes already billed. The budget's hard stop counts such an interval's charge only to its cap, never as a running machine's. A final save is never first delivered to the agent at or past its deadline (unless held): nothing starts past the hour. A held machine is billed to its hold's end.
- Over-reporting `dirtyBytes`, or reporting a low `measuredBytesPerSecond`, only reserves more (within the hour), which can shorten running time on the same allocation. That includes a team allocation shared with others, not just the reporting member's machine.

## 6. Team git (later)

A repository per team, served behind the same gateway and token scheme, cloned at boot into `~/team/repo`. Where it's hosted is an open question in the plan. It comes after the pilot's critical path.

## 7. Threats (for SEC)

| threat | answer |
|---|---|
| A machine host on the user-content domain, same-site with other users' `render.`/`run.`/`files.` pages (4.2) | the exact `Origin` check on non-GET requests and WebSockets, CORS stripped, `frame-ancestors 'none'`; the XSRF cookie `__Host-sbjx`; the `m-` prefix reserved for machines; no cookies from those hosts; the domain on the Public Suffix List before PROD (sec2's C1-C3, Dec 7) |
| A machine host shares the UI's site (the DEV interim `-mdev.sagebrush.space`, until DEV's `sagebrushusercontent.dev` DNS exists; 4.2): a notebook's own content runs same-site | every `sagebrush.space` service checks `Origin` exactly on each state-changing or upgrade endpoint; all their session cookies are `__Host-`; no WebAuthn rpId may be `sagebrush.space` itself (sec2, Dec 7) |
| A tampered agent (CDN or transit) | the hash pinned per launch from a CI-signed manifest that control verifies; enroll compares the agent's hash with the launch record; HTTPS only; installed only after a full match |
| A copied boot token | single use, at most 120 s from first running (containers), bound to the launch and the provider machine id (a cross-check, not attestation); a reuse attempt flags the machine; VM mode refused until it can meet the same window |
| RunPod's pod API key, readable by root | the launcher is PID 1 and execs the agent with an allowlisted environment; the agent checks before any access, and aborts on doubt (1.4); the probe (1.5) gates admission |
| A copied agent or workspace token (the member has root) | worth only this member's own areas and machine, for at most 1 h / 15 min; dead at stop or re-enroll; quotas apply |
| A member's notebook attacking the UI | Jupyter on a separate origin per machine; cookie host-scoped |
| A stranger attaching to a terminal | page tokens are single use, 60 s, bound to member and machine |
| Free file hosting on R2 | no R2 keys anywhere on machines; quotas, day caps, writes stop at project end |
| A forgotten machine | idle stop, maximum session length, hard stop by the ledger, the watchdog |
| Path tricks in the gateway | the area comes from claims; blob names must be 64 lowercase hex; manifest paths are checked (relative, no `..`, no NUL, at most 4 KiB) before restore writes anything |

## 8. Build order

1. This note; the bootstrap and its tests; the agent skeleton (enroll, heartbeat) against a mock control plane.
2. The host's listener and its ways in (the relay, and the provider's HTTP proxy, from the signed candidates list), tested locally end to end. The browser side is Sagebrush's own hosts frontend; there's no GPU terminal page (section 0).
3. The gateway Worker and `ws-sync` (restore, save, save before stop), tested with an in-memory R2.
4. Idle detection, the setup script and the commands.
5. (Superseded: no Jupyter proxying. Notebooks run on the host's kernel in the hosts frontend, section 0 and 4.2.)
6. Team git.

## 9. Open questions

- **Q1 (layout C, ~/team with several writers): ruled (a).** William, Dec 5: "Yes, (a)." A snapshot is a whole tree with no merge, so two writers would silently overwrite each other.
  - Control leases `~/team` to one machine of the team. Only that machine gets the team-save credential and saves `/sagebrush/team` at stop.
  - Every other teammate's machine restores it read-only, from the snapshot control recorded, and never saves it. The card says: "Read-only: <teammate>'s machine has the team folder open."
  - The lease ends with its launch (bounded by the machine's max session). A manager can break it, which writes an audit row.
- **T1 (layout C, team writes are not create-only): ruled.** R2 has no create-only permission: PutObject overwrites. So a teammate's pod, holding root and its own team-save credential, could overwrite the team repository's `config`, its `keys/` or a pack, and break everyone's snapshots. Options (gpu1):
  - (iii) control writes `config` and `keys/` once at team creation and leaves them out of team-save's paths;
  - (i) an R2 lock rule on `p/*/t/*`, if lock rules fit;
  - (ii) team saves through a control Worker that allows only `If-None-Match: *` PUTs.
  Ruled (sec2, confirmed by @sagebrush, Dec 5):
  - (i) the lock rule is REQUIRED on a common top-level prefix (`teams/<prj>/<team>/`) so that one rule covers every team. Superseded on retention, Dec 6 (Q-A, FINAL): the lock is INDEFINITE, because current snapshots still reference deduplicated packs from the first save and a 30-day lock would let those be overwritten; pruning is a migration to a fresh prefix. sec2's six conditions apply (gpu1's team save PR);
  - (iii) is defence in depth;
  - (ii) is the fallback only;
  - a team restore uses the snapshot control recorded, never "latest";
  - rows: a pod's PUT onto an existing key and its DELETE both fail.
- **Q2 (layout C, mounts): resolved.** No mounts are needed: `~/team` and `~/project` are links to directories outside the home, which the engine stores and never follows (gpu3).

1. SEC: is a hash pinned per launch enough, or do you also want Ed25519 checked on the machine (section 1.2)?
2. VM mode: which provider offers verifiable instance identity, or a way to inject a fresh credential when cloud-init is ready, so the boot credential stays within 2 minutes (section 2). Until then VM mode is refused.
3. Control: in VM mode, once it exists, re-enroll after an agent crash, or always stop the machine (section 1.3)?
4. Providers: whether each VM provider injects any credential into the machine (metadata, cloud-init, environment) before it's admitted.
