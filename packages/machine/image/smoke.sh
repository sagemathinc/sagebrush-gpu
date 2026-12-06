#!/bin/sh
# Run inside the built image (CI does): every pinned piece is there, at its pinned version, and the launcher's tools
# are on the fixed PATH the agent gets.  No GPU is needed: torch must import and report its CUDA build, not find a GPU.
set -eu
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
for tool in sh python3 curl tar gzip sha256sum wc timeout env sed uv sagebrush; do
  command -v "$tool" >/dev/null || { echo "missing: $tool" >&2; exit 1; }
done
[ "$(command -v python3)" = /usr/bin/python3 ] || { echo "python3 is shadowed" >&2; exit 1; }
want() { grep -E "^$1==" /opt/sbgpu/lock/"$2" | sed -E 's/^[^=]+==([^ ]+).*/\1/'; }
# (each version read on its own line, so a failing command fails the smoke rather than being compared)
uv_version="$(uv --version)"
uv_version="${uv_version#uv }"
[ "${uv_version%% *}" = "$(want uv tools.txt)" ] || { echo "uv version" >&2; exit 1; }
/opt/sbgpu/env/bin/python - "$(want torch env.txt)" "$(want sagebrush env.txt)" "$(want jupyterlab env.txt)" <<'PY'
import sys
from importlib.metadata import version
import torch
want_torch, want_sb, want_jl = sys.argv[1], sys.argv[2], sys.argv[3]
assert torch.__version__ == want_torch, (torch.__version__, want_torch)
assert torch.version.cuda == "12.6", torch.version.cuda
assert version("sagebrush") == want_sb, version("sagebrush")
assert version("jupyterlab") == want_jl, version("jupyterlab")
import ipykernel  # noqa: F401  (the kernel JupyterLab starts)
print("torch", torch.__version__, "cuda", torch.version.cuda, "sagebrush", want_sb)
PY
sagebrush remote --help >/dev/null
jl_version="$(/opt/sbgpu/env/bin/jupyter lab --version)"
[ "$jl_version" = "$(want jupyterlab env.txt)" ] || { echo "jupyter lab version" >&2; exit 1; }
# apt: the snapshot is the only source, and nothing names a live archive
[ ! -e /etc/apt/sources.list ] || { echo "sources.list present" >&2; exit 1; }
[ "$(ls /etc/apt/sources.list.d)" = snapshot.sources ] || { echo "another apt source" >&2; exit 1; }
if grep -rqE '(archive|security|ports)\.ubuntu\.com' /etc/apt; then echo "a live archive in /etc/apt" >&2; exit 1; fi
# (the whole file, byte for byte: one stanza, one instant)
[ "$(cat /etc/apt/sources.list.d/snapshot.sources)" = "$(printf '%s\n' 'Types: deb' \
    'URIs: https://snapshot.ubuntu.com/ubuntu/20261126T000000Z' 'Suites: noble noble-updates noble-security' \
    'Components: main universe' 'Check-Valid-Until: no' 'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg')" ] ||
  { echo "the snapshot source" >&2; exit 1; }
# the agent host (launch contract v1): each pinned piece at its pinned version, the user, sudo, and no baked host keys
node_version="$(/opt/node/bin/node --version)"
[ "$node_version" = v22.23.5 ] || { echo "node version" >&2; exit 1; }
bun_version="$(/opt/bun/bin/bun --version)"
[ "$bun_version" = 1.4.5 ] || { echo "bun version" >&2; exit 1; }
engine_version="$(/opt/node/bin/node -p 'require("/opt/node/lib/node_modules/sagebrush/package.json").version')"
[ "$engine_version" = 0.10.4 ] || { echo "sagebrush (npm) version" >&2; exit 1; }
agent_version="$(/opt/node/bin/node -p 'require("/opt/sagebrush-agent/package.json").version')"
[ "$agent_version" = 0.8.19-dev.1795212 ] || { echo "sagebrush-agent version" >&2; exit 1; }
# (its backup engine: the agent's own pin, root's, 0755; without it every save fails)
backup=/opt/sagebrush-agent/bin/sagebrush-agent-backup
[ "$(sha256sum "$backup" | cut -d' ' -f1)" = "$(cut -d' ' -f1 /opt/sagebrush-agent/lib/fleet/host/backup.sha256)" ] ||
  { echo "the backup engine isn't the agent's pin" >&2; exit 1; }
[ "$(sha256sum "$backup" | cut -d' ' -f1)" = 01d32328aee0707367e782f5752662cad228d1af27f474c6c01065fc2189d5ae ] ||
  { echo "the backup engine" >&2; exit 1; }
[ "$(stat -c '%u:%g %a' "$backup")" = "0:0 755" ] || { echo "the backup engine's owner or mode" >&2; exit 1; }
# (the agent has no command that exits 0 without acting: host --help prints its usage and exits 2; both the status and
# the usage are required, which shows
# the whole binary and its dependencies load; called by the path the Dockerfile links, with node on PATH for its
# shebang)
agent_rc=0
agent_usage="$(env -i PATH=/opt/node/bin:/usr/bin:/bin HOME=/tmp /usr/local/bin/sagebrush-agent host --help 2>&1)" || agent_rc=$?
[ "$agent_rc" = 2 ] || { echo "sagebrush-agent host --help exited $agent_rc, not 2 (its usage)" >&2; exit 1; }
case "$agent_usage" in *"host run"*"pair"*) ;; *) echo "sagebrush-agent doesn't load" >&2; exit 1 ;; esac
[ "$(id -u sagebrush):$(id -g sagebrush)" = 1000:1000 ] || { echo "user sagebrush" >&2; exit 1; }
[ "$(getent passwd sagebrush | cut -d: -f6)" = /home/sagebrush ] || { echo "sagebrush's home" >&2; exit 1; }
sudo -n -u sagebrush sudo -n true || { echo "sagebrush's sudo" >&2; exit 1; }
[ "$(stat -c '%u:%g %a' /var/lib/sagebrush/host)" = "1000:1000 700" ] || { echo "the host's state directory" >&2; exit 1; }
[ -x /usr/sbin/sshd ] || { echo "sshd" >&2; exit 1; }
if ls /etc/ssh/ssh_host_* >/dev/null 2>&1; then echo "a host key is baked into the image" >&2; exit 1; fi
echo "SMOKE OK"
