// The pod-agent tarball's release workflow (.github/workflows/agent-release.yml): built only by CI, from a tagged commit
// on main, reproducibly, checked as the launcher checks it, and attached by a job that runs no repository code
// (the coordinator's ruling, Dec 6; modelled on sagebrush-agent's reviewed bundle-release.yml).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const wf = readFileSync(new URL("../../../.github/workflows/agent-release.yml", import.meta.url), "utf8");
const job = (name: string) => {
  const start = wf.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `job ${name}`);
  const next = wf.slice(start + 1).search(/\n  [a-z]+:\n/);
  return next < 0 ? wf.slice(start) : wf.slice(start, start + 1 + next);
};

test("only a published agent-v* release runs it, with no default permissions", () => {
  assert.match(wf, /\non:\n  release:\n    types: \[published\]\n/);
  assert.match(wf, /\npermissions: \{\}\n/);
  assert.match(job("build"), /if: github\.repository == 'sagemathinc\/sagebrush-gpu' && startsWith\(github\.event\.release\.tag_name, 'agent-v'\)/);
  assert.match(job("build"), /case \$TAG in agent-v\[0-9\]\*\) ;;/);
});

test("the build reads only, builds the event's commit, refuses a moved tag or one off main, and builds twice", () => {
  const b = job("build");
  assert.match(b, /permissions:\n      contents: read\n/);
  assert.doesNotMatch(b, /contents: write/);
  assert.match(b, /persist-credentials: false/);
  assert.match(b, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(b, /\[ "\$now" = "\$SHA" \] \|\|/);
  assert.match(b, /git merge-base --is-ancestor HEAD origin\/main \|\|/);
  assert.match(b, /packages\/machine\/scripts\/build-tarball\.py/);
  assert.match(b, /cmp "\$RUNNER_TEMP\/agent-a\.tar\.gz" "\$RUNNER_TEMP\/agent-b\.tar\.gz"/);
  assert.match(b, /for d in a b; do git worktree add --detach "\$RUNNER_TEMP\/\$d" HEAD; done/);  // (two worktrees)
  assert.match(b, /for d in a b; do\n\s+\(cd "\$RUNNER_TEMP\/\$d" && python3 -I packages\/machine\/scripts\/build-tarball\.py/);
});

test("the tarball is checked as the launcher checks it before anything is handed over", () => {
  const b = job("build");
  const boot = readFileSync(new URL("./boot/bootstrap.sh", import.meta.url), "utf8");
  const cap = /SBGPU_MAX_BYTES=(\d+)/.exec(boot)![1];
  assert.ok(b.includes(`-le ${cap} ]`), "the launcher's own size cap");
  // (tests4 at 53b7683: regular files and directories ONLY; a symlink or hard link entry is refused)
  assert.match(b, /if not \(m\.isfile\(\) or m\.isdir\(\)\)\n\s+or m\.name\.startswith\("\/"\)/);
  assert.doesNotMatch(b, /issym|islnk|islink|isreg\(\) or m\.is(?!dir)/);
  assert.match(b, /\.\." in m\.name\.split\("\/"\)/);
  // (Codex at 6a0c5b6: the entry point a regular file, nothing below it, exactly once; absolute names refused)
  assert.match(b, /or m\.name\.startswith\("sbgpu-agent\/__main__\.py\/"\)\]/);
  assert.match(b, /if bad or len\(entry\) != 1 or not entry\[0\]\.isfile\(\):/);
  assert.ok(b.indexOf("sys.exit(") < b.indexOf("upload-artifact"));
});

test("the attach job writes only the release, runs no repository code, checks the sha256 and never replaces", () => {
  const a = job("attach");
  assert.match(a, /permissions:\n      contents: write\n/);
  assert.doesNotMatch(a, /actions\/checkout/);
  assert.doesNotMatch(a, /build-tarball|python3/);
  assert.match(a, /\[ "\$got" = "\$WANT" \] \|\|/);
  assert.match(a, /releases\/\$RELEASE_ID\/assets\?name=\$name/);  // (by the event's release id, never by tag)
  // (tests4 at 53b7683: other bytes under the name stop the job; an asset is never deleted, clobbered or re-uploaded)
  assert.match(a, /cmp -s "\$RUNNER_TEMP\/have" "\$RUNNER_TEMP\/in\/\$name" \|\| \{ echo [^}]*>&2; exit 1; \}\n/);
  // (Codex at 6a0c5b6: both names checked before either upload; the .sha256 sidecar compared byte for byte)
  const checkLoop = a.indexOf("cmp -s \"$RUNNER_TEMP/have\"");
  assert.ok(checkLoop > 0 && checkLoop < a.indexOf("uploads.github.com"), "conflicts checked before any upload");
  assert.match(a, /cmp -s "\$RUNNER_TEMP\/want\.sha256" "\$RUNNER_TEMP\/in\/sbgpu-agent\.tar\.gz\.sha256" \\\n\s+\|\| \{ echo [^}]*exit 1; \}/);
  assert.doesNotMatch(a, /--method DELETE|-X DELETE|--clobber|gh release delete-asset/);
  assert.match(a, /for name in sbgpu-agent\.tar\.gz sbgpu-agent\.tar\.gz\.sha256; do/);
});

test("attach uploads only while the release is still the built tag at the built commit", () => {
  // (Codex final round at 6a0c5b6: a release re-tagged between the jobs never gets the old commit's tarball)
  const a = job("attach");
  assert.match(a, /SHA: \$\{\{ github\.sha \}\}/);
  assert.match(a, /now_tag=\$\(gh api "repos\/\$GITHUB_REPOSITORY\/releases\/\$RELEASE_ID" --jq \.tag_name\)\n\s+\[ "\$now_tag" = "\$TAG" \] \|\| \{ [^}]*exit 1; \}/);
  assert.match(a, /now_sha=\$\(gh api "repos\/\$GITHUB_REPOSITORY\/commits\/refs\/tags\/\$TAG" --jq \.sha\)\n\s+\[ "\$now_sha" = "\$SHA" \] \|\| \{ [^}]*exit 1; \}/);
  const first = a.indexOf("\n          still\n"), upload = a.indexOf("uploads.github.com");
  assert.ok(first > 0 && first < a.indexOf("cmp -s \"$RUNNER_TEMP/have\""), "checked before anything else touches the release");
  assert.ok(a.lastIndexOf("\n            still\n", upload) > first, "and again right before each upload");
});

test("every action is pinned by its full commit sha", () => {
  const uses = [...wf.matchAll(/uses: (\S+)/g)].map((m) => m[1]!);
  assert.ok(uses.length >= 3);
  for (const u of uses) assert.match(u, /^actions\/[a-z-]+@[0-9a-f]{40}$/, u);
});
