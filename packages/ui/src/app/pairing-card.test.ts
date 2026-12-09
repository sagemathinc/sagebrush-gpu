// Dec 12 path: the GPU card shows the host's pairing code until the member approves it in Sagebrush, then opens it there.

import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Window } from "happy-dom";
import { PAIR_SECONDS } from "../mock/backend.ts";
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
  assert.equal(isChanging(m), true, "the card polls fast while the code waits");
  let page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  const text = page.text();
  assert.match(text, /Add this machine to Sagebrush: open Sagebrush's hosts page and type this code\./);
  assert.ok(text.includes(m.pairing.code));
  assert.ok(text.includes(m.pairing.hostFingerprint));
  assert.match(text, /Expires in 10 min\./);
  const approve = page.q<HTMLAnchorElement>("div.pairing a");
  assert.ok(approve);
  assert.equal(approve.getAttribute("href"), "https://sagebrush.invalid/agents/fleet/#hosts");
  assert.equal(approve.getAttribute("target"), "_blank");
  assert.equal(approve.getAttribute("rel"), "noopener noreferrer");
  // (compared as a boolean: a failing assert would print the whole happy-dom element graph)
  assert.equal(page.q("a.button") == null, true, "no Open in Sagebrush before it's paired");
  page.unmount();

  t.demo.backend.advance(PAIR_SECONDS * 1000);
  await t.store.refresh();
  page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  assert.doesNotMatch(page.text(), /type this code/);
  const open = page.q<HTMLAnchorElement>("li.machine a.button");
  assert.ok(open);
  assert.equal(open.textContent, "Open in Sagebrush");
  assert.equal(open.getAttribute("href"), "https://sagebrush.invalid/agents/fleet/#hosts");
  assert.equal(open.getAttribute("rel"), "noopener noreferrer");
  assert.equal(isChanging(t.store.machines.value[0]!), false);
  page.unmount();
});
