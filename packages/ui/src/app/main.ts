// The browser entry point. The production build sets SBGPU_MOCK to false, so the mock
// backend and its demo data are dropped from the bundle; the demo build (?mock=1) runs
// the whole API in the page against a fake clock.

import { render } from "preact";
import { signal } from "@preact/signals";
import { createClient, type FetchFn } from "../client.ts";
import { Store } from "./store.ts";
import { takeSignInOutcome } from "./signin.ts";
import { App, html, type DemoAccount, type Nav } from "./components.ts";

declare const SBGPU_MOCK: boolean;

async function boot(root: HTMLElement): Promise<void> {
  const params = new URLSearchParams(location.search);
  let fetchFn: FetchFn | undefined;
  let now: () => number = Date.now;
  let demoAccounts: DemoAccount[] | undefined;
  let search = "";
  let devTerminal: { url: string; token: string } | undefined;
  let pilotBar: (() => unknown) | undefined;

  if (SBGPU_MOCK && params.get("mock") === "1") {
    const { seedDemo } = await import("../mock/seed.ts");
    const { mockFetch } = await import("../mock/fetch.ts");
    // (?billing=byok: the demo organization uses its own provider keys, so the keys section shows)
    const byok = params.get("billing") === "byok";
    const demo = seedDemo(byok ? { billingMode: "byok" } : {});
    const { PilotBar, slowRestore } = await import("./pilot.ts");
    fetchFn = mockFetch(demo.backend, slowRestore(demo.backend));
    now = () => demo.backend.now();
    const account = (label: string, email: string): DemoAccount => ({
      label,
      email,
      signIn: async () => {
        if (demo.backend.signInAs(email)) await store.sessionStarted();
        else store.signInNotice.value = "refused";
      },
    });
    demoAccounts = [
      account("A member", demo.emails.member),
      account("A member low on allocation", demo.emails.lowMember),
      account("A manager", demo.emails.manager),
      account("An assistant", demo.emails.assistant),
      account("The owner", demo.emails.owner),
    ];
    // Fake seconds per real second; the default makes a boot take 9 s and a minute 6 s. The pilot bar
    // changes it (0 pauses), and its clock is redrawn each tick.
    const speed = signal(Math.max(0, Math.min(600, Number(params.get("speed") ?? "10") || 10)));
    const tick = signal(0);
    setInterval(() => {
      if (speed.value > 0) demo.backend.advance(1000 * speed.value);
      tick.value++;
    }, 1000);
    const pilot = { backend: demo.backend, orgId: demo.orgId, byok, speed, tick };
    pilotBar = () => html`<${PilotBar} pilot=${pilot} store=${store} />`;
    search = `?mock=1${params.has("speed") ? `&speed=${speed.value}` : ""}${byok ? "&billing=byok" : ""}`;
    // A local mock terminal (packages/machine's mock-terminal) for every machine: ?relay=ws://127.0.0.1:8790/api/relay/v1/page
    const relay = params.get("relay");
    if (relay != null) {
      devTerminal = { url: relay, token: "dev" };
      search += `&relay=${encodeURIComponent(relay)}`;
    }
  }

  // (in mock mode the provider keys' own requests go to the mock too, or they reach the static server and fail)
  const store = new Store(createClient(fetchFn ? { fetch: fetchFn } : {}), now, {
    ...(devTerminal ? { devTerminal } : {}),
    ...(fetchFn ? { credentialFetch: fetchFn } : {}),
  });

  // A sign-in that didn't work comes back as ?signin=<outcome>: show it once, then drop it
  // from the address bar (a reload doesn't show it again).
  const taken = takeSignInOutcome(location.search);
  if (taken != null) {
    history.replaceState(null, "", location.pathname + taken.search + location.hash);
    store.signInNotice.value = taken.outcome;
  }
  await store.loadMe();

  const path = signal(location.pathname);
  const go = (to: string) => {
    history.pushState(null, "", to);
    path.value = new URL(to, location.href).pathname;
    window.scrollTo(0, 0);
  };
  addEventListener("popstate", () => {
    path.value = location.pathname;
  });
  const Root = () => {
    const nav: Nav = { path: path.value, search, go };
    return html`<${App} store=${store} nav=${nav} demoAccounts=${demoAccounts} />${pilotBar ? pilotBar() : null}`;
  };
  render(html`<${Root} />`, root);
}

const root = document.getElementById("app");
if (root) void boot(root);
