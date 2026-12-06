# The machine image for container mode (RunPod) and the userland for VM mode: CUDA (from the PyTorch wheels), PyTorch,
# uv, and `sagebrush remote`, every input pinned.  DESIGN.md section 4.3; lock.sh regenerates the two lock files.
#   base:   ubuntu 24.04, by digest
#   apt:    ONLY snapshot.ubuntu.com at one fixed instant (the live archives removed), signed as usual, over HTTPS
#           checked against a committed CA bundle (apt/cacert.pem, Mozilla's, by sha256); any index failure is fatal
#   tools:  uv, hash-pinned (tools.txt), in its own venv
#   env:    /opt/sbgpu/env, torch for CUDA 12.6 and the sagebrush CLI, hash-pinned (env.txt)
# The agent host (launch contract v1): Node 22, bun, sagebrush (npm) and sagebrush-agent, every one checked against a
# pin written in its RUN below (never an ARG, so no build argument can change it), and the user sagebrush (1000).
# The launcher needs only python3, sh, curl (or its python fallback), tar, gzip, sha256sum, wc, timeout and env, all
# here.  Nothing on the image's PATH shadows the system python3 the launcher and agent run on.
FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b

ARG APT_SNAPSHOT=20261126T000000Z
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8

# (APT_SNAPSHOT must be exactly 16 characters of digits, T and Z, so no build argument can add a line or a second
# stanza.  Check-Valid-Until: no, because a snapshot's Release files outlive their Valid-Until; the instant in the URI
# is the freshness pin, and the Ubuntu archive signature is still required.  The snapshot is the only source: a 5xx from
# it is retried (apt's own Acquire::Retries for each file, then the whole update and install up to 4 times, 30, 60 and
# 120 s apart), never answered with another archive, and a snapshot still unreachable fails the build, saying so.)
COPY apt/cacert.pem /opt/sbgpu/apt-ca.pem
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
 && [ "${#APT_SNAPSHOT}" -eq 16 ] && case "$APT_SNAPSHOT" in *[!0-9TZ]*) false ;; esac \
 && printf '%s\n' 'Types: deb' "URIs: https://snapshot.ubuntu.com/ubuntu/$APT_SNAPSHOT" \
      'Suites: noble noble-updates noble-security' 'Components: main universe' 'Check-Valid-Until: no' \
      'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg' > /etc/apt/sources.list.d/snapshot.sources \
 && for n in 1 2 3 4; do \
      apt-get -o Acquire::Retries=5 -o Acquire::https::CaInfo=/opt/sbgpu/apt-ca.pem update --error-on=any \
      && apt-get -o Acquire::Retries=5 -o Acquire::https::CaInfo=/opt/sbgpu/apt-ca.pem install -y --no-install-recommends \
           python3 python3-venv ca-certificates curl tar gzip coreutils xz-utils unzip gpg gpgv sudo openssh-server \
      && break; \
      [ "$n" -lt 4 ] || { echo "the apt snapshot is unreachable: 4 attempts failed" >&2; exit 1; }; \
      sleep $((15 << n)); \
    done \
 && rm -f /etc/ssh/ssh_host_* \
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

# Node 22 at /opt/node: SHASUMS256.txt must carry a good signature by the pinned Node release key (committed, from
# nodejs/release-keys), and the tarball must match both the line in it and the sha256 pinned here
COPY node-release-key.asc /opt/sbgpu/keys/node-release-key.asc
RUN d="$(mktemp -d)" && cd "$d" \
 && gpg --dearmor < /opt/sbgpu/keys/node-release-key.asc > node.gpg \
 && curl -fsSLo SHASUMS256.txt https://nodejs.org/dist/v22.23.5/SHASUMS256.txt \
 && curl -fsSLo SHASUMS256.txt.sig https://nodejs.org/dist/v22.23.5/SHASUMS256.txt.sig \
 && gpgv --status-fd 1 --keyring ./node.gpg SHASUMS256.txt.sig SHASUMS256.txt > status \
 && grep -q "^\[GNUPG:\] VALIDSIG 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356 " status \
 && grep -qx "cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8  node-v22.23.5-linux-x64.tar.xz" SHASUMS256.txt \
 && curl -fsSLo node.tar.xz https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz \
 && echo "cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8  node.tar.xz" | sha256sum -c - \
 && mkdir /opt/node && tar -xJf node.tar.xz -C /opt/node --strip-components=1 --no-same-owner \
 && cd / && rm -rf "$d"

# bun at /opt/bun/bin, by sha256
RUN d="$(mktemp -d)" && cd "$d" \
 && curl -fsSLo bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip \
 && echo "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb  bun.zip" | sha256sum -c - \
 && unzip -q bun.zip && install -D -m 0755 bun-linux-x64/bun /opt/bun/bin/bun \
 && cd / && rm -rf "$d"

# the sagebrush engine (npm, no dependencies) by its registry sha512, and sagebrush-agent by sha256 (a dev build of its
# main, published as a GitHub pre-release) with its backup engine, the host's one save and restore path, by sha256,
# which must also be the agent's own pin (lib/fleet/host/backup.sha256: the host refuses any other); the agent's dependencies are pinned by integrity in its npm-shrinkwrap.json; no
# install script runs for either
RUN d="$(mktemp -d)" && cd "$d" \
 && curl -fsSLo sagebrush.tgz https://registry.npmjs.org/sagebrush/-/sagebrush-0.10.4.tgz \
 && [ "$(python3 -c 'import base64, hashlib, sys; print(base64.b64encode(hashlib.sha512(open(sys.argv[1], "rb").read()).digest()).decode())' sagebrush.tgz)" \
      = "P3HTV+yteRYLcLK4G1rnof2PqF6vKGNvQp3t4lYC1SNQLsZwPGOpS54/010+FwOZeKEG2NROv8RmDwEMgSKYPQ==" ] \
 && PATH=/opt/node/bin:$PATH npm install -g --ignore-scripts --no-audit --no-fund ./sagebrush.tgz \
 && curl -fsSLo agent.tgz https://github.com/sagemathinc/sagebrush-agent/releases/download/v0.8.19-dev.1795212/sagebrush-agent-0.8.19-dev.1795212.tgz \
 && echo "94cf9d6e605c68ef8120d772afd39a66e9f30ca09a255d185fcbebdeddf173df  agent.tgz" | sha256sum -c - \
 && curl -fsSLo backup https://github.com/sagemathinc/sagebrush-agent/releases/download/v0.8.19-dev.1795212/sagebrush-agent-backup \
 && echo "01d32328aee0707367e782f5752662cad228d1af27f474c6c01065fc2189d5ae  backup" | sha256sum -c - \
 && mkdir /opt/sagebrush-agent && tar -xzf agent.tgz -C /opt/sagebrush-agent --strip-components=1 --no-same-owner \
 && [ "$(cut -d' ' -f1 /opt/sagebrush-agent/lib/fleet/host/backup.sha256)" = 01d32328aee0707367e782f5752662cad228d1af27f474c6c01065fc2189d5ae ] \
 && install -o root -g root -m 0755 backup /opt/sagebrush-agent/bin/sagebrush-agent-backup \
 && cd /opt/sagebrush-agent && PATH=/opt/node/bin:$PATH npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
 && ln -s /opt/sagebrush-agent/bin/sagebrush-agent.mjs /usr/local/bin/sagebrush-agent \
 && cd / && rm -rf "$d" /root/.npm

# the user sagebrush (uid and gid 1000, the base image's ubuntu user removed), passwordless sudo, and the host's state
# directory; sshd has no host keys here (each pod makes its own at start)
RUN userdel -r ubuntu \
 && groupadd -g 1000 sagebrush && useradd -m -u 1000 -g 1000 -s /bin/bash sagebrush \
 && printf '%s\n' 'sagebrush ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/sagebrush && chmod 0440 /etc/sudoers.d/sagebrush \
 && install -d -m 0755 /var/lib/sagebrush && install -d -o 1000 -g 1000 -m 0700 /var/lib/sagebrush/host
