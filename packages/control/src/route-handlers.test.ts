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

/**
 * Reserved words after which a `/` starts a regex literal rather than a division (never when they're a property, `x.in`).
 * Only words that can't name a variable: contextual ones such as `of`, `yield` or `await` can, so `of / 2` divides
 * (Codex 2, round 2 on #531).
 */
const REGEX_AFTER_WORDS = new Set(["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw", "case", "do", "else"]);

/** A string literal's value, its escapes decoded as JavaScript would (Codex backlog, round 1 on #531). */
function unescapeLiteral(raw: string): string {
  return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g, (_, e: string) => {
    if (e.startsWith("u{")) return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
    if (e.startsWith("u") && e.length === 5) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e.startsWith("x") && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0", "\n": "", "\r": "", "\r\n": "", "\u2028": "", "\u2029": "" };
    return simple[e] ?? e;
  });
}

/**
 * The route names the UI passes to `.call(...)`. A small lexer skips comments, strings and regex literals, so any
 * quote style counts and text that merely mentions a call doesn't (Codex 2 on #473; the repo's TypeScript 7 has no
 * compiler API to walk the tree). It reads code inside template interpolations; takes comments, whitespace, `?.` and
 * type arguments before the `(`; decodes the literal's escapes; and tells a regex from a division by the token before
 * the `/` (a punctuator or a keyword such as `return` starts a regex; a value, a property name or a postfix `++`
 * divides). A first argument that isn't a plain string literal on its own (a variable, a template with `${}`, or a
 * literal followed by more expression) is reported, so a computed route name can't slip past. Known gap: a regex right
 * after a control-flow header, `if (x) /re/`, is read as a division.
 */
function uiCalls(file: string, out: Set<string>, computed: string[], text: string = readFileSync(file, "utf8")): void {
  const n = text.length;
  let i = 0;
  let line = 1;
  // the token before the current position: a punctuator character, a word, or "v" for a value (a literal or a property)
  let prev = "";
  let prevPrev = "";
  // where the last two punctuator characters were, so `++` (adjacent) is told from `+ +` (Codex 3, round 2 on #531)
  let prevAt = -2;
  let prevPrevAt = -3;
  const setPrev = (t: string, at = -1) => { prevPrev = prev; prevPrevAt = prevAt; prev = t; prevAt = at; };
  const newlines = (from: number, to: number) => { for (let k = from; k < to; k++) if (text[k] === "\n") line++; };
  const skipQuoted = (q: string): string => {
    // i is at the opening quote; returns the literal's raw text, with i just past the closing quote
    const start = ++i;
    while (i < n && text[i] !== q) {
      if (text[i] === "\\") i++;
      else if (text[i] === "\n") line++;
      i++;
    }
    return text.slice(start, i++);
  };
  const skipSpaceAndComments = (): void => {
    for (;;) {
      if (i < n && /\s/.test(text[i]!)) { if (text[i] === "\n") line++; i++; continue; }
      if (text[i] === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") i++; continue; }
      if (text[i] === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        const stop = end < 0 ? n : end + 2;
        newlines(i, stop);
        i = stop;
        continue;
      }
      return;
    }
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
        setPrev("{"); // (an interpolation starts like a block: a / there starts a regex, Codex 3 on #531)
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
  const regexAllowed = (): boolean => {
    if (prev === "") return true;
    if (prev.length === 1 && "(,=:[!&|?{};*%<>~^".includes(prev)) return true;
    // (+ or - starts an expression, unless it's the second half of a postfix ++ or --, two adjacent characters: tests4 on
    // #531; `+ +/re/` is a unary plus, then a regex: Codex 3, round 2 on #531)
    if (prev === "+" || prev === "-") return !(prevPrev === prev && prevPrevAt === prevAt - 1);
    return REGEX_AFTER_WORDS.has(prev);
  };
  // the first argument of a call whose "(" is just behind i
  const firstArgument = (): void => {
    const at = line;
    skipSpaceAndComments();
    const q = text[i];
    if (q === "'" || q === '"') {
      const name = unescapeLiteral(skipQuoted(q));
      skipSpaceAndComments();
      // (only a literal on its own is a static route name: "a".replace(...) is computed, Codex backlog on #531)
      if (text[i] === ")" || text[i] === ",") out.add(name);
      else computed.push(`${file}:${at}`);
    } else if (q === "`") {
      const start = i + 1;
      const interpolated = skipTemplate();
      const name = text.slice(start, i - 1);
      skipSpaceAndComments();
      if (!interpolated && (text[i] === ")" || text[i] === ",")) out.add(unescapeLiteral(name));
      else computed.push(`${file}:${at}`);
    } else computed.push(`${file}:${at}`);
    setPrev("v");
  };
  // At a "." or "[": `.call` or `["call"]`, then comments or whitespace, an optional `?.`, optional (nested) type arguments,
  // and the "(" all in linear time; leaves i just past the "(" and returns true, or leaves i alone and returns false.
  // (A regex here hung on many adjacent comments: Codex 1, round 2 on #531.)
  const callAhead = (): boolean => {
    const save = i;
    const saveLine = line;
    const fail = () => { i = save; line = saveLine; return false; };
    if (text[i] === ".") {
      i++;
      skipSpaceAndComments();
      if (!(text.startsWith("call", i) && !/[\w$]/.test(text[i + 4] ?? ""))) return fail();
      i += 4;
    } else {
      i++;
      skipSpaceAndComments();
      const q = text[i];
      if (q !== '"' && q !== "'") return fail();
      if (unescapeLiteral(skipQuoted(q)) !== "call") return fail();
      skipSpaceAndComments();
      if (text[i] !== "]") return fail();
      i++;
    }
    skipSpaceAndComments();
    if (text[i] === "?" && text[i + 1] === ".") { i += 2; skipSpaceAndComments(); }
    if (text[i] === "<") {
      let depth = 0;
      for (; i < n; i++) {
        const ch = text[i];
        if (ch === "<") depth++;
        else if (ch === ">") { depth--; if (depth === 0) { i++; break; } }
        else if (ch === "(" || ch === ")" || ch === ";" || ch === "{" || ch === "}") return fail();
        else if (ch === "\n") line++;
      }
      skipSpaceAndComments();
    }
    if (text[i] !== "(") return fail();
    i++;
    return true;
  };
  // code until the end, or (inTemplate) until the } that closes a template interpolation
  function code(inTemplate: boolean): void {
    let depth = 0;
    while (i < n) {
      const c = text[i]!;
      if (c === "\n") { line++; i++; continue; }
      if (/\s/.test(c)) { i++; continue; }
      if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) { skipSpaceAndComments(); continue; }
      if (c === "'" || c === '"') { skipQuoted(c); setPrev("v"); continue; }
      if (c === "`") { skipTemplate(); setPrev("v"); continue; }
      if (c === "/" && regexAllowed()) { skipRegex(); setPrev("v"); continue; }
      if (c === "{") depth++;
      if (c === "}") {
        if (inTemplate && depth === 0) return;
        depth--;
      }
      if (c === "." || c === "[") {
        if (callAhead()) { firstArgument(); continue; }
        if (c === ".") {
          // (a word right after a dot is a property, never a keyword: `counters.in / 2` divides, Codex 2 on #531)
          const prop = /^\.\s*[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 256));
          if (prop) { newlines(i, i + prop[0].length); i += prop[0].length; setPrev("v"); continue; }
        }
      }
      const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 256));
      if (word) { setPrev(word[0]); i += word[0].length; continue; }
      if (/[0-9]/.test(c)) {
        const num = /^[0-9][\w.]*/.exec(text.slice(i, i + 64))!;
        setPrev("v");
        i += num[0].length;
        continue;
      }
      // (a "!" right after a value is TypeScript's non-null assertion, so a following "/" divides: Codex backlog, round 2)
      const afterValue = prev === "v" || (/^[A-Za-z_$]/.test(prev) && !REGEX_AFTER_WORDS.has(prev));
      setPrev(c === ")" || c === "]" || (c === "!" && afterValue) ? "v" : c, i);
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
  // (round 1 on #531, and tests4 on #531)
  assert.deepEqual(scan('const x = counters.in / Number(client.call("getOrphanReport"));'), { called: ["getOrphanReport"], computed: 0 }, "a property named in divides");
  assert.deepEqual(scan('const t = `${value}${/[.call("getOrphanReport")]/}`;'), { called: [], computed: 0 }, "a regex inside an interpolation");
  assert.deepEqual(scan('let y = 1; y++ / 2; client.call("getMe");'), { called: ["getMe"], computed: 0 }, "a postfix ++ then a division");
  assert.deepEqual(scan('client.call<Me>("getMe"); client.call /* c */ ("quote"); client.call?.("addOrgCredit"); client.call(/* c */ "listGpuTypes");'), { called: ["addOrgCredit", "getMe", "listGpuTypes", "quote"], computed: 0 });
  assert.deepEqual(scan(`client.call${" ".repeat(59)}("getOrphanReport");`), { called: ["getOrphanReport"], computed: 0 }, "any whitespace before the paren");
  assert.deepEqual(scan('client.call("\\u0061gentProvision");'), { called: ["agentProvision"], computed: 0 }, "escapes are decoded");
  assert.deepEqual(scan('client.call("getMe".replace("getMe", "agentProvision"));'), { called: [], computed: 1 }, "a literal followed by more expression is computed");
  // (round 2 on #531: linear in adjacent comments; contextual words name variables; unary plus then a regex; and backlog)
  const started = Date.now();
  assert.deepEqual(scan(`const fn = client.call ${"/*x*/ ".repeat(2000)};`), { called: [], computed: 0 });
  assert.ok(Date.now() - started < 1000, "many adjacent comments scan in linear time");
  assert.deepEqual(scan('const of = 4; of / Number(client.call("getOrphanReport"));'), { called: ["getOrphanReport"], computed: 0 }, "of names a variable here");
  assert.deepEqual(scan('const x = 1 + +/[.call("getOrphanReport")]/.test("");'), { called: [], computed: 0 }, "+ + is a unary plus, then a regex");
  assert.deepEqual(scan('client["call"]("getOrphanReport"); client.call // c\n("quote"); client.call<NonNullable<"x">>("getMe");'), { called: ["getMe", "getOrphanReport", "quote"], computed: 0 });
  assert.deepEqual(scan('const y = counters.in! / Number(client.call("listGpuTypes"));'), { called: ["listGpuTypes"], computed: 0 }, "a non-null assertion, then a division");
  assert.deepEqual(scan('client.call("agent\\\rProvision");'), { called: ["agentProvision"], computed: 0 }, "a lone CR line continuation");
  assert.deepEqual(scan("const n = 'getMe'; client.call(n); client.call(`get${n}`);"), { called: [], computed: 2 }, "a computed route name, plain or templated, is reported");
});
