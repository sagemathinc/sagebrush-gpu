// The pilot bar: in the demo build only (?mock=1), a strip at the bottom of every page that runs the
// simulation. The clock's speed (paused, 1×, 10×, 60×) and scenarios that put the in-page mock backend
// into the states worth showing: a start that fails each way, a machine that dies, a GPU type selling
// out, a provider key rejected, a slow restore. Nothing here exists in the production build.

import { signal } from "@preact/signals";
import { START_FAILURES } from "@sbgpu/api";
import type { MockBackend } from "../mock/backend.ts";
import type { Store } from "./store.ts";
import { html } from "./components.ts";

/** Fake seconds per real second; 0 is paused. */
export const SPEEDS = [0, 1, 10, 60] as const;

export interface Pilot {
  readonly backend: MockBackend;
  readonly orgId: string;
  readonly byok: boolean;
  readonly speed: { value: number };
  /** Bumped every real second: the bar reads it, so its clock is redrawn. */
  readonly tick: { value: number };
}

/** The bar's last word: what a scenario did, or why it couldn't. */
const note = signal<string | null>(null);

/** Short words for each start failure the contract has (a newer one shows by its name until it gets words). */
const FAILURE_WORDS: Readonly<Record<string, string>> = {
  providerRefused: "provider refused it",
  createDeadline: "not ready in time",
  podExited: "container exited",
  setupFailed: "setup not completed",
};

/** The newest machine in a state, any member's. */
function newest(b: MockBackend, state: string): string | null {
  let best: { id: string; at: string } | null = null;
  for (const [id, rec] of b.machines) {
    if (rec.m.state !== state) continue;
    if (best === null || rec.m.createdAt > best.at) best = { id, at: rec.m.createdAt };
  }
  return best?.id ?? null;
}

/** The scenarios: each acts on the mock, then the page reads it again. */
function scenarios(p: Pilot): ReadonlyArray<{ label: string; run: () => string }> {
  const b = p.backend;
  const list: Array<{ label: string; run: () => string }> = START_FAILURES.map((reason) => ({
    label: `Starting machine fails: ${FAILURE_WORDS[reason] ?? reason}`,
    run: () => {
      const id = newest(b, "starting");
      if (id === null) return "Start a machine first: none is starting.";
      b.failStart(id, reason);
      return `The starting machine failed (${FAILURE_WORDS[reason] ?? reason}).`;
    },
  }));
  list.push(
    {
      label: "Running machine dies",
      run: () => {
        const id = newest(b, "running");
        if (id === null) return "No machine is running.";
        b.failMachine(id, "the machine stopped responding");
        return "The running machine failed.";
      },
    },
    {
      label: "Running machine goes idle",
      run: () => {
        const id = newest(b, "running");
        if (id === null) return "No machine is running.";
        b.markIdle(id);
        return "The running machine is marked idle.";
      },
    },
    {
      label: "L4 sells out",
      run: () => {
        b.offers = b.offers.map((o) => (o.gpuType === "L4" ? { ...o, stock: "none" } : o));
        return "Every L4 offer is out of stock.";
      },
    },
    {
      label: "L4 back in stock",
      run: () => {
        b.offers = b.offers.map((o) => (o.gpuType === "L4" ? { ...o, stock: "high" } : o));
        return "L4 offers are back.";
      },
    },
  );
  if (p.byok) {
    list.push({
      label: "RunPod key rejected",
      run: () => {
        b.setKeyStatus(p.orgId, "runpod", "rejected");
        return "The organization's RunPod key is now rejected.";
      },
    });
  }
  return list;
}

export function PilotBar({ pilot, store }: { pilot: Pilot; store: Store }) {
  const setSpeed = (s: number) => {
    pilot.speed.value = s;
    note.value = s === 0 ? "The clock is paused." : `The clock runs at ${s}×.`;
  };
  const run = async (s: { label: string; run: () => string }) => {
    document.querySelector("aside.pilot details.pilot-menu")?.removeAttribute("open");
    note.value = s.run();
    await store.refresh();
  };
  void pilot.tick.value;
  const clock = new Date(pilot.backend.now()).toISOString().slice(11, 19);
  const byokHref = pilot.byok ? "/?mock=1" : "/?mock=1&billing=byok";
  return html`<aside class="pilot" aria-label="Demo controls">
    <span class="pilot-tag">Demo</span>
    <span class="pilot-clock" title="The simulated clock (UTC)">${clock}</span>
    <span class="pilot-speeds" role="group" aria-label="Clock speed">
      ${SPEEDS.map(
        (s) =>
          html`<button class=${pilot.speed.value === s ? "on" : "secondary"} aria-pressed=${pilot.speed.value === s} onClick=${() => setSpeed(s)}>
            ${s === 0 ? "Pause" : `${s}×`}
          </button>`,
      )}
    </span>
    <details class="pilot-menu">
      <summary>Scenarios</summary>
      <ul>
        ${scenarios(pilot).map((s) => html`<li><button class="secondary" onClick=${() => void run(s)}>${s.label}</button></li>`)}
        <li><a href=${byokHref}>${pilot.byok ? "Switch to resold billing (restarts the demo)" : "Switch to own provider keys (restarts the demo)"}</a></li>
        <li><a href=${pilot.byok ? "/?mock=1&billing=byok" : "/?mock=1"}>Restart the demo</a></li>
      </ul>
    </details>
    ${note.value ? html`<span class="pilot-note" role="status">${note.value}</span>` : null}
  </aside>`;
}
