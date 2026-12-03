// LOCAL DEVELOPMENT ONLY (Node): the runner's end of the local full stack's provider bridge. It serves
// one container provider (the mock kit's) to the local Worker's bridge client. A create starts a local
// agent process, and any web page in the developer's browser can send requests to 127.0.0.1, so every
// request must pass all of these before a provider sees it:
//   - it is a POST to /bridge, on a listener bound to 127.0.0.1 at a random port;
//   - its Host is exactly 127.0.0.1:<that port> (no name: DNS rebinding gets a name, never this);
//   - it has no Origin header (a browser sends one on every cross-origin POST; the Worker never does);
//   - its Content-Type is exactly application/json (no "simple" request reaches a provider);
//   - its bearer token is this run's (32 random bytes, compared in constant time);
//   - its body is at most MAX_BRIDGE_BODY bytes and fits the closed schema (bridge-protocol.ts).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { ProviderError } from "@sbgpu/providers";
import type { ContainerProvider } from "../container.ts";
import { MAX_BRIDGE_BODY, encodeBridgeError, parseBridgeRequest, type BridgeRequest } from "./bridge-protocol.ts";

export interface StartedBridge {
  /** The bridge's origin, http://127.0.0.1:<port>, for the Worker's DEV_BRIDGE_URL. */
  url: string;
  /** This run's token (64 lowercase hex), for the Worker's DEV_BRIDGE_TOKEN. */
  token: string;
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  // (a refusal closes the connection once answered: nothing more of its body is read)
  const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
  if (status !== 200) {
    headers.connection = "close";
    res.on("finish", () => res.req.destroy());
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A body that isn't UTF-8. */
const MALFORMED = Symbol("malformed");

/** The request's body, null past the cap (the rest is not read), or MALFORMED when it isn't strict UTF-8. */
function readBody(req: IncomingMessage): Promise<string | null | typeof MALFORMED> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > MAX_BRIDGE_BODY) {
        req.off("data", onData);
        req.pause();
        resolve(null);
        return;
      }
      chunks.push(c);
    };
    req.on("data", onData);
    req.on("end", () => {
      // (strict UTF-8, as JSON requires: a malformed byte refuses the body rather than becoming U+FFFD)
      try {
        resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      } catch {
        resolve(MALFORMED);
      }
    });
    req.on("error", reject);
  });
}

async function dispatch(provider: ContainerProvider, r: BridgeRequest): Promise<unknown> {
  switch (r.op) {
    case "launch":
      return provider.launch(r.args.spec as unknown as Parameters<ContainerProvider["launch"]>[0]);
    case "status":
      return provider.status(r.args.providerMachineId);
    case "terminate":
      await provider.terminate(r.args.providerMachineId);
      return null;
    case "listMachines":
      return provider.listMachines();
  }
}

/** Starts the bridge on 127.0.0.1 at a random port, with a fresh token (tests may pass their own). */
export async function startBridge(o: { provider: ContainerProvider; token?: string }): Promise<StartedBridge> {
  const token = o.token ?? randomBytes(32).toString("hex");
  let host = "";
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.url !== "/bridge") return send(res, 404, { ok: false });
      if (req.method !== "POST") return send(res, 405, { ok: false });
      if (req.headers.host !== host) return send(res, 403, { ok: false });
      if (req.headers.origin !== undefined) return send(res, 403, { ok: false });
      if (req.headers["content-type"] !== "application/json") return send(res, 415, { ok: false });
      const auth = req.headers.authorization ?? "";
      if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7), token)) return send(res, 401, { ok: false });
      const text = await readBody(req);
      if (text === null) return send(res, 413, { ok: false });
      if (text === MALFORMED) return send(res, 400, { ok: false });
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return send(res, 400, { ok: false });
      }
      const r = parseBridgeRequest(body);
      if (r === null) return send(res, 400, { ok: false });
      try {
        return send(res, 200, { ok: true, result: await dispatch(o.provider, r) });
      } catch (e) {
        if (e instanceof ProviderError) return send(res, 200, { ok: false, error: encodeBridgeError(e) });
        return send(res, 500, { ok: false });
      }
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { ok: false });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  host = `127.0.0.1:${port}`;
  return {
    url: `http://${host}`,
    token,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
