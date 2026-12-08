#!/usr/bin/env python3
"""DEV's container-launch pins (scripts/dev-launch.json) as the control Worker's vars, for dev-deploy.sh's generator.

    python3 -I scripts/dev-launch.py scripts/dev-launch.json   ->  one JSON object of vars on stdout

- All of image, agentUrl and agentSha256 empty: launches stay off ({"SBGPU_CONTAINER_LAUNCH": "off"}), as before.
- All three set: launches on, with the release they pin, each checked as control checks it (app.ts
  containerLaunchFromEnv): the image either by digest (name@sha256:<64 hex>) or RunPod's own PyTorch image by a fully
  versioned tag (runpod/pytorch:<x.y.z>-cu<n>-torch<n>-ubuntu<n>, never "latest" or another floating tag, never
  another runpod/* repository): RunPod's default template image, which its hosts keep cached (William, Dec 7: "we
  should definitely be using whatever their default is"; SEC's I1). The agent URL plain https, its sha256 64
  lowercase hex; setupRequired (a boolean) becomes SBGPU_SETUP_REQUIRED.
- Anything else (some set and some empty, a bad value, an unknown key) exits 2 with a reason, so the deploy stops
  rather than deploying a half-pinned release. The Worker re-checks every value at startup.
"""
import json, re, sys

KEYS = {"image", "agentUrl", "agentSha256", "setupRequired"}
# (control's IMAGE_NAME, and Docker's reference grammar pinned by digest: an optional registry host (with a port), then
# path components of lower-case alphanumerics joined by ".", "_", "__" or dashes, then @sha256:<64 hex>; never a moving
# tag, and nothing Docker would refuse as "invalid reference format"; Codex 3 on #402)
IMAGE = re.compile(r"^[a-z0-9][a-z0-9._/:@-]{0,255}$")
_COMPONENT = r"[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*"
_HOST = r"(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?/)?"
DIGEST_REF = re.compile(rf"^{_HOST}{_COMPONENT}(?:/{_COMPONENT})*@sha256:[0-9a-f]{{64}}$")
# (exactly the launcher's own URL_RE, packages/machine/src/boot/boot.ts: renderBootCommand refuses anything else)
URL = re.compile(r"^https://[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~/-]{0,1024})?$")
SHA = re.compile(r"^[0-9a-f]{64}$")
# (RunPod's official PyTorch image, by one exact versioned tag: changing it is a reviewed one-line change of the pin)
RUNPOD_TAG_REF = re.compile(r"^runpod/pytorch:[0-9]+\.[0-9]+\.[0-9]+-cu[0-9]+-torch[0-9]+-ubuntu[0-9]+$")


class Bad(Exception):
    pass


def launch_vars(pins):
    if not isinstance(pins, dict) or set(pins) != KEYS:
        raise Bad(f"dev-launch.json needs exactly the keys {sorted(KEYS)}")
    image, url, sha, setup = pins["image"], pins["agentUrl"], pins["agentSha256"], pins["setupRequired"]
    if not all(isinstance(v, str) for v in (image, url, sha)) or not isinstance(setup, bool):
        raise Bad("image, agentUrl and agentSha256 are strings; setupRequired is true or false")
    if image == url == sha == "":
        if setup:
            raise Bad("setupRequired needs a pinned release (image, agentUrl, agentSha256)")
        return {"SBGPU_CONTAINER_LAUNCH": "off"}
    if "" in (image, url, sha):
        raise Bad("image, agentUrl and agentSha256 are all set or all empty")
    if not IMAGE.fullmatch(image) or not (DIGEST_REF.fullmatch(image) or RUNPOD_TAG_REF.fullmatch(image)):
        raise Bad("image must be pinned by digest (name@sha256:<64 hex>) or be runpod/pytorch at a fully versioned tag "
                  "(<x.y.z>-cu<n>-torch<n>-ubuntu<n>)")
    reg = re.match(r"^[^/@]+:([0-9]+)/", image)
    if reg and not 1 <= int(reg.group(1)) <= 65535:
        raise Bad("image's registry port must be 1 to 65535")
    if not URL.fullmatch(url):
        raise Bad("agentUrl must be a plain https URL (the launcher's own pattern: lower-case host, a plain path)")
    port = re.match(r"^https://[^/:]+:([0-9]+)", url)
    if port and not 1 <= int(port.group(1)) <= 65535:
        raise Bad("agentUrl's port must be 1 to 65535")
    if not SHA.fullmatch(sha):
        raise Bad("agentSha256 must be 64 lowercase hex")
    return {
        "SBGPU_CONTAINER_LAUNCH": "on",
        "SBGPU_CONTAINER_IMAGE": image,
        "SBGPU_AGENT_URL": url,
        "SBGPU_AGENT_SHA256": sha,
        "SBGPU_SETUP_REQUIRED": "on" if setup else "off",
    }


def _no_duplicates(pairs):
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)):
        raise Bad("dev-launch.json has a key twice")
    return dict(pairs)


def main(argv):
    if len(argv) != 2:
        print("usage: dev-launch.py DEV_LAUNCH_JSON|-   (- reads the pins from stdin)", file=sys.stderr)
        return 2
    try:
        raw = sys.stdin.buffer.read() if argv[1] == "-" else open(argv[1], "rb").read()
        if b"\0" in raw:
            raise Bad("dev-launch.json has a NUL byte")
        text = raw.decode("utf-8")
        pins = json.loads(text, object_pairs_hook=_no_duplicates)
        print(json.dumps(launch_vars(pins), sort_keys=True))
        return 0
    except RecursionError:
        print("dev-launch: dev-launch.json is nested too deeply", file=sys.stderr)
        return 2
    except (OSError, ValueError, Bad) as e:
        print(f"dev-launch: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
