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
  deleteMachine: "gpu3",
  nameSnapshot: "gpu3",
  restoreSnapshot: "gpu3",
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
  // (every line names its owner or its documented exception: Codex 3 on #473)
  const blank = Object.entries(NO_HANDLER_YET).filter(([, why]) => typeof why !== "string" || why.trim().length < 3).map(([n]) => n);
  assert.deepEqual(blank, [], "a NO_HANDLER_YET line with no owner or reason");
});

test("no handler is registered for a name the contract doesn't have", () => {
  const extra = Object.keys(HANDLERS).filter((n) => !Object.hasOwn(ROUTES, n));
  assert.deepEqual(extra, []);
});

/** The routes without a handler the UI calls today (each behind its "coming soon" or unavailable state). */
const UI_CALLS_NO_HANDLER_YET: readonly string[] = [
  "deleteMachine", "listGpuTypes", "nameSnapshot", "quote", "restartMachine", "restoreSnapshot",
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

/** Words after which a `/` starts a regex literal rather than a division. */
const REGEX_AFTER_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

/**
 * The route names the UI passes to `.call(...)`. A small lexer skips comments, strings and regex literals, so any
 * quote style counts and text that merely mentions a call doesn't (Codex 2 on #473; the repo's TypeScript 7 has no
 * compiler API to walk the tree). It reads code inside template interpolations, allows whitespace before the `(`,
 * and treats a `/` after a punctuator or a keyword such as `return` as a regex (Codex backlog, round 2 on #473). A
 * first argument that isn't a plain string literal is reported, so a computed route name can't slip past.
 */
function uiCalls(file: string, out: Set<string>, computed: string[], text: string = readFileSync(file, "utf8")): void {
  const n = text.length;
  let i = 0;
  let line = 1;
  // the last significant token outside comments and literals: a punctuator character, or a whole word
  let prev = "";
  const skipQuoted = (q: string): string => {
    // i is at the opening quote; returns the literal's text (escapes kept raw), with i just past the closing quote
    const start = ++i;
    while (i < n && text[i] !== q) {
      if (text[i] === "\\") i++;
      else if (text[i] === "\n") line++;
      i++;
    }
    return text.slice(start, i++);
  };
  // i is at the opening backtick: scans the template, reading each ${...} as code; returns whether it had any
  const skipTemplate = (): boolean => {
    let interpolated = false;
    i++;
    while (i < n && text[i] !== "`") {
      if (text[i] === "\\") i += 2;
      else if (text[i] === "$" && text[i + 1] === "{") {
        interpolated = true;
        i += 2;
        code(true);
        i++; // the closing }
      } else {
        if (text[i] === "\n") line++;
        i++;
      }
    }
    i++;
    return interpolated;
  };
  const skipRegex = (): void => {
    let inClass = false;
    i++;
    while (i < n && text[i] !== "\n") {
      const c = text[i]!;
      if (c === "\\") i++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
      i++;
    }
    i++;
    while (i < n && /[a-z]/i.test(text[i]!)) i++;
  };
  const regexAllowed = () => prev === "" || (prev.length === 1 && "(,=:[!&|?{};+-*%<>~^".includes(prev)) || REGEX_AFTER_WORDS.has(prev);
  // code until the end, or (inTemplate) until the } that closes a template interpolation
  function code(inTemplate: boolean): void {
    let depth = 0;
    while (i < n) {
      const c = text[i]!;
      if (c === "\n") { line++; i++; continue; }
      if (/\s/.test(c)) { i++; continue; }
      if (c === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") i++; continue; }
      if (c === "/" && text[i + 1] === "*") {
        i += 2;
        while (i < n && !(text[i] === "*" && text[i + 1] === "/")) { if (text[i] === "\n") line++; i++; }
        i += 2;
        continue;
      }
      if (c === "'" || c === '"') { skipQuoted(c); prev = "a"; continue; }
      if (c === "`") { skipTemplate(); prev = "a"; continue; }
      if (c === "/" && regexAllowed()) { skipRegex(); prev = "a"; continue; }
      if (c === "{") depth++;
      if (c === "}") {
        if (inTemplate && depth === 0) return;
        depth--;
      }
      const call = /^\.\s*call\s*\(/.exec(text.slice(i, i + 64));
      if (call) {
        for (const ch of call[0]) if (ch === "\n") line++;
        i += call[0].length;
        while (i < n && /\s/.test(text[i]!)) { if (text[i] === "\n") line++; i++; }
        const q = text[i];
        const at = line;
        if (q === "'" || q === '"') out.add(skipQuoted(q));
        else if (q === "`") {
          const start = i + 1;
          if (skipTemplate()) computed.push(`${file}:${at}`);
          else out.add(text.slice(start, i - 1));
        } else computed.push(`${file}:${at}`);
        prev = "a";
        continue;
      }
      const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 64));
      if (word) { prev = word[0]; i += word[0].length; continue; }
      prev = c;
      i++;
    }
  }
  code(false);
}

// (gpu1, Dec 7: a new UI call to a route without a handler fails here, instead of a page quietly showing "coming soon")
test("the UI calls a route without a control handler only where pinned, so a page can't fall back to 'coming soon' silently", () => {
  const ui = fileURLToPath(new URL("../../ui/src", import.meta.url));
  const called = new Set<string>();
  const computed: string[] = [];
  for (const f of sources(ui)) uiCalls(f, called, computed);
  assert.deepEqual(computed, [], "a .call(...) whose route name isn't a string literal");
  assert.ok(called.has("startMachine") && called.has("getMe"), "the scan finds the UI's calls");
  for (const r of called) assert.ok(Object.hasOwn(ROUTES, r), `the UI calls ${r}, which isn't a route of the contract`);
  const unbuilt = [...called].filter((r) => !Object.hasOwn(HANDLERS, r)).sort();
  assert.deepEqual(unbuilt, [...UI_CALLS_NO_HANDLER_YET].sort());
});

test("the UI-call scan: any quote style counts; comments, strings and regexes don't; a computed name is reported", () => {
  const scan = (text: string) => {
    const called = new Set<string>();
    const computed: string[] = [];
    uiCalls("probe.ts", called, computed, text);
    return { called: [...called].sort(), computed: computed.length };
  };
  assert.deepEqual(scan([
    "class Store { a() { return this.client.call('getOrphanReport'); } b() { return this.client.call(`addOrgCredit`); } }",
    '// client.call("deleteMachine") in a comment',
    'const s = "client.call(\\"quote\\") in a string";',
    "const re = /client.call\\('restartMachine'\\)/; const q = 'x'.replace(/'/g, '');",
  ].join("\n")), { called: ["addOrgCredit", "getOrphanReport"], computed: 0 });
  // (round 2 on #473: whitespace before the paren, a call inside a template interpolation, a regex after return)
  assert.deepEqual(scan("x() { return this.client.call ('getOrphanReport'); }"), { called: ["getOrphanReport"], computed: 0 });
  assert.deepEqual(scan("const t = `id: ${await this.client.call(\"quote\")}`;"), { called: ["quote"], computed: 0 });
  assert.deepEqual(scan('f() { return /[.call("getOrphanReport")]/; }'), { called: [], computed: 0 });
  assert.deepEqual(scan("const a = b / c; d.call('getMe'); const e = f / g;"), { called: ["getMe"], computed: 0 }, "division isn't a regex");
  assert.deepEqual(scan("const n = 'getMe'; client.call(n); client.call(`get${n}`);"), { called: [], computed: 2 }, "a computed route name, plain or templated, is reported");
});
