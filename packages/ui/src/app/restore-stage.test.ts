// G13r on the project page: a machine whose home is restoring isn't ready, and says so.

import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Window } from "happy-dom";
import { RESTORE_SECONDS } from "../mock/backend.ts";
import { installDom, mountApp, settle, unmountAll } from "./domkit.ts";
import { controllable, FakeTimers } from "./testkit.ts";

let win: Window;
before(() => {
  win = installDom();
});
afterEach(() => unmountAll());
after(async () => {
  await win.happyDOM.close();
});

test("restoring: the card shows the percent and offers Stop only; once the home is back, the terminal and Jupyter", async () => {
  const t = await controllable(undefined, {}, { restoreSeconds: RESTORE_SECONDS });
  await t.store.openProject(t.demo.projectId);
  await t.store.start("L4");
  t.demo.backend.advance(90_000 + (RESTORE_SECONDS * 1000) / 4);
  let page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  assert.match(page.text(), /1× L4 Restoring your files .*Restoring your files… 25%/);
  assert.doesNotMatch(page.text(), /Saving workspace/);
  // (a real progress bar with the percent, not just text: Codex backlog on #304)
  const bar = page.q<HTMLProgressElement>("li.machine progress");
  assert.ok(bar);
  assert.equal(bar.getAttribute("value"), "25");
  assert.equal(bar.getAttribute("max"), "100");
  assert.equal(page.button("Open terminal"), null);
  assert.equal(page.button("Open Jupyter"), null);
  assert.equal(page.button("Save now"), null);
  assert.notEqual(page.button("Stop"), null);
  page.unmount();

  t.demo.backend.advance(RESTORE_SECONDS * 1000);
  page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  assert.doesNotMatch(page.text(), /Restoring/);
  assert.notEqual(page.button("Open terminal"), null);
  assert.notEqual(page.button("Open Jupyter"), null);
  assert.notEqual(page.button("Save now"), null);
  page.unmount();
});

test("a failed restore: the card says the files couldn't be restored and the machine isn't ready", async () => {
  const t = await controllable(undefined, {}, { restoreSeconds: RESTORE_SECONDS });
  await t.store.openProject(t.demo.projectId);
  assert.equal(await t.store.start("L4"), true);
  const id = t.store.machines.value[0]?.id;
  assert.ok(id);
  t.demo.backend.advance(90_000 + 1000);
  t.demo.backend.failRestore(id);
  const page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  assert.match(page.text(), /Not ready .*Your files couldn't be restored, so this machine isn't ready\./);
  assert.equal(page.button("Open terminal"), null);
  assert.equal(page.button("Open Jupyter"), null);
  assert.equal(page.button("Save now"), null);
  assert.notEqual(page.button("Stop"), null);
  page.unmount();
});

test("Start again after a failed restore: the new start shows its own stage, not the old failure (cx3 on #304)", async () => {
  const t = await controllable(undefined, {}, { restoreSeconds: RESTORE_SECONDS });
  await t.store.openProject(t.demo.projectId);
  assert.equal(await t.store.start("L4"), true);
  const id = t.store.machines.value[0]?.id;
  assert.ok(id);
  t.demo.backend.advance(90_000 + 5_000);
  t.demo.backend.failRestore(id);
  await t.store.stop(id);
  t.demo.backend.advance(21_000);
  await t.store.restart(id);
  const page = mountApp(win, t.store, `/p/${t.demo.projectId}`, new FakeTimers());
  await settle();
  assert.match(page.text(), /Starting: finding a GPU/);
  assert.doesNotMatch(page.text(), /couldn't be restored/);
  assert.doesNotMatch(page.text(), /Not ready/);
  page.unmount();
});
