import { test } from "node:test";
import assert from "node:assert/strict";

import {
  FINAL_SAVE_BYTES_PER_SECOND, FINAL_SAVE_MAX_SECONDS, FINAL_SAVE_PROGRESS_WINDOW_SECONDS, finalSaveMayContinue,
  finalSaveReserveSeconds,
} from "./reserve.ts";

/** A final save of `total` bytes at `rate` bytes/s, stalling for good once `stallAt` bytes are up; checked each
 * second by finalSaveMayContinue as control and the agent do.  Returns [completed, seconds it ran]. */
function simulate(total: number, rate: number, opts: { stallAt?: number; measured?: number } = {}): [boolean, number] {
  const reserve = finalSaveReserveSeconds(total, opts.measured);
  const up: number[] = [0]; // (bytes uploaded at the end of each second)
  const at = (i: number): number => up[i] ?? 0;
  for (let t = 1; ; t++) {
    const was = at(t - 1);
    const now = Math.min(total, opts.stallAt !== undefined && was >= opts.stallAt ? was : was + rate);
    up.push(now);
    if (now >= total) return [true, t];
    const moved = now - at(Math.max(0, t - FINAL_SAVE_PROGRESS_WINDOW_SECONDS));
    if (!finalSaveMayContinue(t, reserve, moved)) return [false, t];
  }
}


test("the reserve is 60 s plus the upload time at 10 MB/s, rounded up", () => {
  assert.equal(finalSaveReserveSeconds(0), 60);
  assert.equal(finalSaveReserveSeconds(0, 0.3), 60); // nothing dirty at a fractional rate: the floor's 1 B/s, 60 s (#170 item 10)
  assert.equal(finalSaveReserveSeconds(1), 61);
  assert.equal(finalSaveReserveSeconds(10_000_000), 61);
  assert.equal(finalSaveReserveSeconds(10_000_001), 62);
  assert.equal(finalSaveReserveSeconds(200_000_000), 80); // a LoRA checkpoint or two
  assert.equal(finalSaveReserveSeconds(10e9), 1060);
});

test("a 30 GB first save at the slowest measured rate fits the reserve", () => {
  // (first saves measured at 14 and 28 MB/s; the reserve must cover the slower one, or a stop at the deadline loses
  // a first save entirely)
  const bytes = 30e9;
  assert.ok(finalSaveReserveSeconds(bytes) < FINAL_SAVE_MAX_SECONDS);
  assert.ok(finalSaveReserveSeconds(bytes) >= 60 + bytes / 14_000_000);
});

test("a 3 GiB first save at 14 MB/s completes", () => {
  // (sec2's row: the slower measured region)
  assert.deepEqual(simulate(3 * 2 ** 30, 14_000_000)[0], true);
});

test("a save of any size the hour can hold completes at the floor rate", () => {
  for (const s of [1, 1e9, 10e9, 30e9, (FINAL_SAVE_MAX_SECONDS - 61) * FINAL_SAVE_BYTES_PER_SECOND]) {
    assert.equal(simulate(s, FINAL_SAVE_BYTES_PER_SECOND)[0], true, String(s));
  }
});

test("a save slower than the floor that keeps moving is extended past its reserve, up to the hour", () => {
  const [done, t] = simulate(10e9, 5_000_000); // (reserve 1060 s; it needs 2000 s)
  assert.deepEqual([done, t], [true, 2000]);
  assert.deepEqual(simulate(100e9, 14_000_000), [false, FINAL_SAVE_MAX_SECONDS]); // (the ceiling holds)
});

test("a stalled save is not extended: it ends at its reserve", () => {
  const reserve = finalSaveReserveSeconds(10e9);
  assert.deepEqual(simulate(10e9, 14_000_000, { stallAt: 5e9 }), [false, reserve]);
  assert.equal(finalSaveMayContinue(reserve, reserve, 999_999), false);
  assert.equal(finalSaveMayContinue(reserve, reserve, 1_000_000), true);
  assert.equal(finalSaveMayContinue(reserve - 1, reserve, 0), true);
  for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) assert.equal(finalSaveMayContinue(bad, reserve, 1e9), false);
  assert.equal(finalSaveMayContinue(reserve, reserve, Number.NaN), false);
});

test("the pod's own measured rate is used when it is below the floor, never above", () => {
  assert.equal(finalSaveReserveSeconds(10e9, 5_000_000), 60 + 2000);
  assert.equal(finalSaveReserveSeconds(10e9, 50_000_000), finalSaveReserveSeconds(10e9));
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5" as unknown as number]) {
    assert.equal(finalSaveReserveSeconds(10e9, bad), finalSaveReserveSeconds(10e9), String(bad));
  }
  assert.equal(finalSaveReserveSeconds(10e9, 1), FINAL_SAVE_MAX_SECONDS); // (still capped)
  // (Codex on #208 at 82e4775: a fractional rate just above a whole-second duration; float division rounded the
  // quotient down to 3001 exactly and gave 3061, one second short of the exact 3062)
  assert.equal(finalSaveReserveSeconds(50_000_000, 16_661.112962345884), 3062);
  assert.equal(finalSaveReserveSeconds(50_000_000, 0.5), FINAL_SAVE_MAX_SECONDS); // (below 1 B/s: 1 B/s, capped)
  assert.deepEqual(simulate(10e9, 5_000_000, { measured: 5_000_000 }), [true, 2000]);
});

test("the reserve is capped at an hour", () => {
  const atCap = (FINAL_SAVE_MAX_SECONDS - 60) * 10_000_000;
  assert.equal(finalSaveReserveSeconds(atCap), 3600);
  assert.equal(finalSaveReserveSeconds(atCap - 10_000_000), 3599);
  assert.equal(finalSaveReserveSeconds(atCap + 1), 3600);
  assert.equal(finalSaveReserveSeconds(1e18), 3600);
});

test("an untrusted figure that isn't a non-negative finite number gets the maximum", () => {
  for (const bad of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "5" as unknown as number, null as unknown as number]) {
    assert.equal(finalSaveReserveSeconds(bad), 3600, String(bad));
  }
});
