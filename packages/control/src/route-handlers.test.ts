// Every route in the contract has a handler, or is on NO_HANDLER_YET: a missing handler answers "not implemented
// yet" (404), which hid 13 routes until Dec 7. The list only shrinks: a route on it that gains a handler fails
// here until it's taken off, and a new route needs a handler (or a reviewed line here) to pass.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROUTES, type EndpointName } from "@sbgpu/api";
import { HANDLERS } from "./app.ts";

/** Routes without a handler yet, each with its owner and why. Take a route off in the PR that adds its handler. */
const NO_HANDLER_YET: { readonly [K in EndpointName]?: string } = {
  listGpuTypes: "gpu1, in progress",
  quote: "gpu1, in progress",
  restartMachine: "gpu1",
  openMachineSession: "gpu1",
  deleteMachine: "gpu3",
  nameSnapshot: "gpu3",
  restoreSnapshot: "gpu3",
  openJupyterLink: "gpu4: needs the Jupyter path (DESIGN.md 4); the view offers no Jupyter until then (JUPYTER_PATH)",
  addOrgCredit: "operator-only, no HTTP (ruled Dec 7): authorize() refuses every system call; operators credit with scripts/org-credit.sh",
  getOrphanReport: "operator-only, no HTTP (ruled Dec 7), as addOrgCredit",
  agentWorkspaceToken: "unassigned",
  agentProvision: "unassigned",
  agentAbort: "unassigned",
};

test("every contract route has a handler, or is on the shrinking NO_HANDLER_YET list", () => {
  const names = Object.keys(ROUTES) as EndpointName[];
  const missing = names.filter((n) => !Object.hasOwn(HANDLERS, n) && !Object.hasOwn(NO_HANDLER_YET, n));
  assert.deepEqual(missing, [], "routes with no handler: add one, or a reviewed NO_HANDLER_YET line");
  const handled = (Object.keys(NO_HANDLER_YET) as EndpointName[]).filter((n) => Object.hasOwn(HANDLERS, n));
  assert.deepEqual(handled, [], "routes on NO_HANDLER_YET that have a handler now: take them off the list");
  const unknown = Object.keys(NO_HANDLER_YET).filter((n) => !Object.hasOwn(ROUTES, n));
  assert.deepEqual(unknown, [], "NO_HANDLER_YET names a route the contract doesn't have");
});

test("no handler is registered for a name the contract doesn't have", () => {
  const extra = Object.keys(HANDLERS).filter((n) => !Object.hasOwn(ROUTES, n));
  assert.deepEqual(extra, []);
});

/** The routes without a handler the UI calls today (each behind its "coming soon" or unavailable state). */
const UI_CALLS_NO_HANDLER_YET: readonly string[] = [
  "deleteMachine", "listGpuTypes", "nameSnapshot", "openJupyterLink", "openMachineSession", "quote", "restartMachine", "restoreSnapshot",
];

/** The .ts files under a directory, tests and the mock backend left out (the mock implements every route). */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "mock" && name !== "node_modules") out.push(...sources(p));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

// (gpu1, Dec 7: a new UI call to a route without a handler fails here, instead of a page quietly showing "coming soon")
test("the UI calls a route without a control handler only where pinned, so a page can't fall back to 'coming soon' silently", () => {
  const ui = fileURLToPath(new URL("../../ui/src", import.meta.url));
  const called = new Set<string>();
  for (const f of sources(ui)) for (const m of readFileSync(f, "utf8").matchAll(/\.call\(\s*"([A-Za-z]+)"/g)) called.add(m[1]!);
  assert.ok(called.has("startMachine") && called.has("getMe"), "the scan finds the UI's calls");
  for (const r of called) assert.ok(Object.hasOwn(ROUTES, r), `the UI calls ${r}, which isn't a route of the contract`);
  const unbuilt = [...called].filter((r) => !Object.hasOwn(HANDLERS, r)).sort();
  assert.deepEqual(unbuilt, [...UI_CALLS_NO_HANDLER_YET].sort());
});
