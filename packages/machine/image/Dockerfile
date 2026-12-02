# The machine image for container mode (RunPod) and the userland for VM mode: CUDA (from the PyTorch wheels), PyTorch,
# uv, and `sagebrush remote`, every input pinned.  DESIGN.md section 4.3; lock.sh regenerates the two lock files.
#   base:   ubuntu 24.04, by digest
#   apt:    ONLY snapshot.ubuntu.com at one fixed instant (the live archives removed), signed as usual, over HTTPS
#           checked against a committed CA bundle (apt/cacert.pem, Mozilla's, by sha256); any index failure is fatal
#   tools:  uv, hash-pinned (tools.txt), in its own venv
#   env:    /opt/sbgpu/env, torch for CUDA 12.6 and the sagebrush CLI, hash-pinned (env.txt)
# The launcher needs only python3, sh, curl (or its python fallback), tar, gzip, sha256sum, wc, timeout and env, all
# here.  Nothing on the image's PATH shadows the system python3 the launcher and agent run on.
FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b

ARG APT_SNAPSHOT=20261126T000000Z
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8

# (APT_SNAPSHOT must be exactly 16 characters of digits, T and Z, so no build argument can add a line or a second
# stanza.  Check-Valid-Until: no, because a snapshot's Release files outlive their Valid-Until; the instant in the URI
# is the freshness pin, and the Ubuntu archive signature is still required.)
COPY apt/cacert.pem /opt/sbgpu/apt-ca.pem
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
 && [ "${#APT_SNAPSHOT}" -eq 16 ] && case "$APT_SNAPSHOT" in *[!0-9TZ]*) false ;; esac \
 && printf '%s\n' 'Types: deb' "URIs: https://snapshot.ubuntu.com/ubuntu/$APT_SNAPSHOT" \
      'Suites: noble noble-updates noble-security' 'Components: main universe' 'Check-Valid-Until: no' \
      'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg' > /etc/apt/sources.list.d/snapshot.sources \
 && apt-get -o Acquire::https::CaInfo=/opt/sbgpu/apt-ca.pem update --error-on=any \
 && apt-get -o Acquire::https::CaInfo=/opt/sbgpu/apt-ca.pem install -y --no-install-recommends \
      python3 python3-venv ca-certificates curl tar gzip coreutils \
 && rm -rf /var/lib/apt/lists/*

COPY tools.txt env.txt /opt/sbgpu/lock/

# uv itself, hash-checked, in a venv of its own
RUN python3 -m venv /opt/sbgpu/tools \
 && /opt/sbgpu/tools/bin/pip install --no-cache-dir --no-deps --require-hashes --only-binary :all: -r /opt/sbgpu/lock/tools.txt \
 && ln -s /opt/sbgpu/tools/bin/uv /usr/local/bin/uv

# the member's environment: torch (CUDA 12.6 wheels, which carry the CUDA libraries), sagebrush and JupyterLab,
# hash-checked, wheels only (--no-build: a source archive would resolve its build dependencies outside the lock)
RUN uv venv --python /usr/bin/python3 /opt/sbgpu/env \
 && uv pip install --python /opt/sbgpu/env/bin/python --no-cache --require-hashes --no-deps --no-build \
      --index-url https://download.pytorch.org/whl/cu126 --extra-index-url https://pypi.org/simple \
      --index-strategy unsafe-best-match -r /opt/sbgpu/lock/env.txt \
 && ln -s /opt/sbgpu/env/bin/sagebrush /usr/local/bin/sagebrush

COPY smoke.sh /opt/sbgpu/smoke.sh
