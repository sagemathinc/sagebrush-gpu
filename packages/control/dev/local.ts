// The local full stack for UX work: the real control app (createApp, every route and guard) over node:sqlite with
// every migration applied and demo data seeded, the real UI build, and no network or spend. One command:
//
//   pnpm dev:local            (or: node packages/control/dev/local.ts [--port 5190])
//
// then open http://localhost:5190/__dev and pick a person to sign in as. Everything is in memory: a restart starts
// fresh. Sign-in is a local-only route of this runner (/__dev/signin), which makes a session the way the tests do;
// the app itself is unchanged and WorkOS is never called. It refuses anything but its own in-memory database (the
// seed adds operator credit, so it must never reach a real one).
//
// What lights up as the pieces land (each found by path, none required):
// - packages/control/src/dev/seed.ts (seedDemo): the demo org, project, people, a team, a machine and ledger rows;
//   without it, a minimal org and project with an owner and a member;
// - packages/providers' mockProviders: container starts that boot, run and stop locally;
// - packages/machine's local machine: an enrolled machine with a terminal.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { newId } from "@sbgpu/api";
import { DEFAULT_CONFIG, HANDLERS, createApp, type AppDeps } from "../src/app.ts";
import { stmt } from "../src/db.ts";
import { sqliteDb } from "../src/testing/sqlite.ts";
import { startSession } from "../src/testing/sessions.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const arg = (name: string, d: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : d;
};
const PORT = Number(arg("--port", "5190"));
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) throw new Error("--port must be 1024..65535");
if (process.argv.includes("--remote") || process.env.CLOUDFLARE_API_TOKEN) {
  // (nothing here can reach Cloudflare; refuse a run that looks like it means to)
  throw new Error("dev-local is local only: no --remote, and no CLOUDFLARE_API_TOKEN in its environment");
}
const ORIGIN = `http://localhost:${PORT}`;
const MACHINE_DOMAIN = "machines.localhost";

// ---------------------------------------------------------------- the UI build (real, not the mock)
const UI = join(ROOT, "packages/ui");
execFileSync(process.execPath, ["build.mjs"], { cwd: UI, env: { ...process.env, MACHINE_DOMAIN }, stdio: "inherit" });
const WEB = join(UI, "dist/web");

// ---------------------------------------------------------------- control, in memory
const db = sqliteDb(); // (node:sqlite in memory, every migration applied: never a remote or configured database)
const alerts: string[] = [];
const deps: AppDeps = {
  db,
  now: () => Date.now(),
  randomBytes: (n) => new Uint8Array(randomBytes(n)),
  config: { ...DEFAULT_CONFIG, appOrigin: ORIGIN, machineDomain: MACHINE_DOMAIN, auth: null, installation: "devl", containerLaunch: null },
  fetch: async () => {
    throw new Error("dev-local: no network");
  },
  vm: null,
  container: null,
  waitUntil: (p) => void p.catch((e) => console.error("waitUntil:", e)),
  agentSigner: async () => null,
  agentPublicKeys: async () => null,
  alert: (line) => {
    alerts.push(line);
    console.log(`alert: ${line}`);
  },
  credentialCheck: null,
};

async function optional<T>(path: string, name: string): Promise<T | null> {
  if (!existsSync(join(ROOT, path))) return null;
  const m = (await import(join(ROOT, path))) as Record<string, unknown>;
  return (m[name] as T | undefined) ?? null;
}

// The providers, when the providers package's mocks are on this tree.
const mockProviders = await optional<(o: { podDelayMs: number }) => { container: AppDeps["container"] }>("packages/providers/src/mock.ts", "mockProviders");
if (mockProviders) {
  deps.container = mockProviders({ podDelayMs: 5_000 }).container;
  console.log("providers: mock (no network)");
} else console.log("providers: none yet (starts are refused until packages/providers' mockProviders lands)");

// The demo data: control's dev seed when it's on this tree, else a minimal one.
const people: Array<{ email: string; what: string }> = [];
const seedDemo = await optional<(db: unknown, nowMs: number) => Promise<unknown>>("packages/control/src/dev/seed.ts", "seedDemo");
if (seedDemo) {
  await seedDemo(db, Date.now());
  const rows = await db.all<{ email: string; role: string; project: string }>(
    `SELECT m.email, m.role, p.name AS project FROM members m JOIN projects p ON p.id = m.project_id ORDER BY m.role DESC, m.email`,
    [],
  );
  for (const r of rows) people.push({ email: r.email, what: `${r.role} of ${r.project}` });
  console.log("seed: packages/control/src/dev/seed.ts");
} else {
  const now = Date.now();
  const orgId = newId("org");
  const projectId = newId("project");
  const budget = 1_000_000_000;
  await db.batch([
    stmt(`INSERT INTO orgs (id, name, billing_mode, margin_bps, created_ms, total_credit) VALUES (?, 'Local Org', 'resold', 3000, ?, ?)`, orgId, now, budget),
    stmt(`INSERT INTO projects (id, org_id, name, starts_ms, ends_ms, budget, created_ms) VALUES (?, ?, 'Local course', ?, ?, ?, ?)`, projectId, orgId, now - 86_400_000, now + 60 * 86_400_000, budget, now),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, reference, created_ms) VALUES (?, ?, 'credit', ?, 'local seed', ?)`, newId("creditEvent"), orgId, budget, now),
    stmt(`INSERT INTO credit_events (id, org_id, kind, amount, project_id, created_ms) VALUES (?, ?, 'to_project', ?, ?, ?)`, newId("creditEvent"), orgId, budget, projectId, now),
  ]);
  for (const [email, role, allocation] of [["owner@local.test", "owner", 0], ["student@local.test", "member", 25_000_000]] as const) {
    const memberId = newId("member");
    await db.batch([
      stmt(`INSERT INTO members (id, project_id, email, role, status, created_ms) VALUES (?, ?, ?, ?, 'invited', ?)`, memberId, projectId, email, role, now),
      stmt(`INSERT INTO allocations (id, project_id, holder_kind, holder_id, amount, updated_ms) VALUES (?, ?, 'member', ?, ?, ?)`, newId("allocation"), projectId, memberId, allocation, now),
    ]);
    people.push({ email, what: `${role} of Local course` });
  }
  const owner = await startSession(deps, "owner@local.test");
  await db.batch([stmt(`INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, 'owner')`, orgId, owner.userId)]);
  console.log("seed: minimal (packages/control/src/dev/seed.ts not on this tree yet)");
}

const app = createApp(deps, HANDLERS);

// ---------------------------------------------------------------- the server
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".map": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

function serveStatic(path: string, res: ServerResponse): void {
  const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
  let file = join(WEB, safe);
  if (!file.startsWith(WEB) || !existsSync(file) || statSync(file).isDirectory()) file = join(WEB, "index.html"); // (the app's paths)
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  res.end(readFileSync(file));
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

async function dev(url: URL, res: ServerResponse): Promise<void> {
  if (url.pathname === "/__dev/signin") {
    const email = url.searchParams.get("email") ?? "";
    if (!people.some((p) => p.email === email)) {
      res.writeHead(404).end("not a seeded person");
      return;
    }
    const { setCookie } = await startSession(deps, email);
    res.writeHead(303, { "set-cookie": setCookie, location: "/" }).end();
    return;
  }
  const list = people.map((p) => `<li><a href="/__dev/signin?email=${encodeURIComponent(p.email)}">${esc(p.email)}</a> · ${esc(p.what)}</li>`).join("");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><meta charset="utf-8"><title>dev-local</title><body style="font-family:system-ui;max-width:40rem;margin:2rem auto">
<h1>Local full stack</h1><p>The real control app over an in-memory database, the real UI, no network. Sign in as:</p><ul>${list}</ul>
<p>Alerts so far: ${alerts.length}</p></body>`);
}

async function toApp(req: IncomingMessage, url: URL, res: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks);
  const r = await app.fetch(new Request(`${ORIGIN}${url.pathname}${url.search}`, { method: req.method, headers, ...(body ? { body } : {}) }));
  const out: Record<string, string | string[]> = {};
  r.headers.forEach((v, k) => (out[k] = v));
  const cookies = r.headers.getSetCookie?.() ?? [];
  if (cookies.length) out["set-cookie"] = cookies;
  // (what the UI asked for that control refused or hasn't built: the gaps a local run shows)
  if (r.status >= 400) console.log(`${r.status} ${req.method} ${url.pathname}`);
  res.writeHead(r.status, out);
  res.end(Buffer.from(await r.arrayBuffer()));
}

createServer((req, res) => {
  const url = new URL(req.url ?? "/", ORIGIN);
  const go = url.pathname.startsWith("/__dev") ? dev(url, res) : url.pathname.startsWith("/v1/") ? toApp(req, url, res) : Promise.resolve(serveStatic(url.pathname, res));
  go.catch((e) => {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end("dev-local: internal error (see the terminal)");
  });
}).listen(PORT, "127.0.0.1", () => console.log(`dev-local: ${ORIGIN}/__dev  (sign in there; the app is at ${ORIGIN}/)`));
