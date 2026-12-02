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
echo "SMOKE OK"
