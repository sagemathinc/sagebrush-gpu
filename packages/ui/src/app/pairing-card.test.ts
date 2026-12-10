// Dec 12 path: the GPU card shows the host's pairing code until the member approves it in Sagebrush, then opens it there.

import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Window } from "happy-dom";
import { PAIR_CODE_SECONDS, PAIR_SECONDS } from "../mock/backend.ts";
import { PAIRING_EXPIRED_TEXT } from "../view.ts";
import { installDom, mountApp, settle, unmountAll } from "./domkit.ts";
import { controllable, FakeTimers } from "./testkit.ts";
import { isChanging } from "./store.ts";

let win: Window;
before(() => {
  win = installDom();
});
afterEach(() => unmountAll());
after(async () => {
  await win.happyDOM.close();
});

test("pairing: the card shows the code, its expiry and the fingerprint, and links to Sagebrush's hosts page; then Open in Sagebrush", async () => {
  const t = await controllable(undefined, {}, { pairSeconds: PAIR_SECONDS });
  await t.store.openProject(t.demo.projectId);
  assert.equal(await t.store.start("L4"), true);
  t.demo.backend.advance(90_000);
  await t.store.refresh();
  const m = t.store.machines.value[0]!;
  assert.ok(m.pairing && !m.paired);
  const fp = m.pairing.hostFingerprint;
  assert.equal(isChanging(m), true, "the card polls fast while the code waits");
  let page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  const text = page.text();
  assert.match(text, /Add this machine to Sagebrush: paste this code in Sagebrush Keys, under Pair a machine\./);
  assert.ok(text.includes(m.pairing.code));
  assert.ok(text.includes(m.pairing.hostFingerprint));
  assert.match(text, /Expires in 10 min\./);
  const approve = page.q<HTMLAnchorElement>("div.pairing a.button");
  assert.ok(approve);
  assert.equal(approve.textContent, "Copy code and open Sagebrush Keys");
  assert.equal(approve.getAttribute("href"), "https://keys.invalid/fleet/", "the keys page, with no code in the URL");
  assert.equal(approve.getAttribute("href")!.includes(m.pairing.code), false);
  assert.equal(approve.getAttribute("target"), "_blank");
  assert.equal(approve.getAttribute("rel"), "noopener noreferrer");
  // (one click copies the code and opens Keys, where the person pastes it; "Copy code" copies only. The test keeps
  //  the link from navigating, and records what reaches the clipboard)
  const copied: string[] = [];
  const clipboard = { writeText: async (t: string) => { copied.push(t); } };
  // (the card reads the global navigator: Node's own here, under happy-dom's window)
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: clipboard });
  page.root.addEventListener("click", (e: { preventDefault(): void }) => e.preventDefault(), true);
  approve.click();
  await settle();
  const copyButton = page.button("Copy code") ?? page.button("Copied");
  assert.ok(copyButton);
  assert.equal(copyButton.textContent, "Copied", "said once copied");
  copyButton.click();
  await settle();
  assert.deepEqual(copied, [m.pairing.code, m.pairing.code]);
  // (Codex r1 on #885: a browser that refuses the copy says so, and how to go on)
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw Object.assign(new Error("denied"), { name: "NotAllowedError" }); } } });
  approve.click();
  await settle();
  assert.match(page.text(), /This browser didn't copy it: select the code above and copy it, or type it in Sagebrush Keys\./);
  assert.ok(page.button("Copy code"), "not Copied");
  Reflect.deleteProperty(globalThis.navigator, "clipboard");
  // (compared as a boolean: a failing assert would print the whole happy-dom element graph)
  assert.equal(page.q(".actions a.button") == null, true, "no Open notebook before it's paired");
  page.unmount();

  t.demo.backend.advance(PAIR_SECONDS * 1000);
  await t.store.refresh();
  page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  assert.doesNotMatch(page.text(), /type this code/);
  // (the simulation's card: Open notebook and Terminal, each straight to this machine's host in Sagebrush)
  const links = page.qa<HTMLAnchorElement>("li.machine .actions a.button");
  assert.deepEqual(links.map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")]), [
    ["Open notebook", `https://sagebrush.invalid/?host=${fp}`, "_blank", "noopener noreferrer"],
    ["Terminal", `https://sagebrush.invalid/agents/fleet/#terminal/${fp}`, "_blank", "noopener noreferrer"],
  ]);
  assert.doesNotMatch(page.text(), /Open in Sagebrush/);
  assert.equal(isChanging(t.store.machines.value[0]!), false);
  page.unmount();
});

test("pairing (Codex r1 on #856): the countdown moves without a poll, and a code served no more is shown expired, without asking to type it", async () => {
  const t = await controllable(undefined, {}, { pairSeconds: PAIR_CODE_SECONDS + 60 });
  await t.store.openProject(t.demo.projectId);
  assert.equal(await t.store.start("L4"), true);
  t.demo.backend.advance(90_000);
  await t.store.refresh();
  const m = t.store.machines.value[0]!;
  const left = Math.ceil((Date.parse(m.pairing!.expiresAt) - t.demo.backend.now()) / 1000);
  const page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  assert.match(page.text(), /Expires in 10 min\./);
  // (the clock moves to 30 s before the expiry with no poll at all: the card's own second tick shows it)
  t.demo.backend.advance((left - 30) * 1000);
  await new Promise((r) => setTimeout(r, 1100));
  await settle();
  assert.match(page.text(), /Expires in 30 s\./);
  // (past the expiry, control serves no code: the card keeps the one it had, expired)
  t.demo.backend.advance(31_000);
  await t.store.refresh();
  await settle();
  const after = t.store.machines.value[0]!;
  assert.deepEqual([after.pairing, after.paired], [null, false]);
  const text = page.text();
  assert.match(text, /its pairing code has expired/);
  assert.ok(text.includes(PAIRING_EXPIRED_TEXT));
  assert.doesNotMatch(text, /type this code/);
  assert.equal(page.q("p.pairing-code") == null, true, "the code itself isn't offered to type");
  assert.equal(isChanging(after), false, "no fast poll for a code that's gone");
  page.unmount();
});

test("#946: the machines list always shows a plain link to Sagebrush Keys, the page where a machine is paired", async () => {
  const t = await controllable();
  await t.store.openProject(t.demo.projectId);
  const page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  // (no machine yet: the link is there before any code is)
  const link = page.q<HTMLAnchorElement>("p.keys-link a");
  assert.ok(link);
  assert.deepEqual([link.textContent, link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel")],
    ["Sagebrush Keys: your fleet and devices", "https://keys.invalid/fleet/", "_blank", "noopener noreferrer"]);
  assert.match(page.text(), /To add a machine, open Sagebrush Keys and type its code under Pair a machine\./);
  // (Codex r1 on #947: right under the "Your machines" heading)
  const heading = [...page.root.querySelectorAll("h2")].find((h) => (h.textContent ?? "").startsWith("Your machines"));
  assert.ok(heading);
  assert.equal(heading.nextElementSibling?.classList.contains("keys-link"), true, "the line right after the heading");
  page.unmount();
  // (and it stays once the list has machines, not only while it's empty)
  assert.equal(await t.store.start("L4"), true);
  t.demo.backend.advance(90_000);
  await t.store.refresh();
  const page2 = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  assert.equal(page2.qa("li.machine").length, 1);
  assert.equal(page2.q<HTMLAnchorElement>("p.keys-link a")?.getAttribute("href"), "https://keys.invalid/fleet/");
  page2.unmount();
});
