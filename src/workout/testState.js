// testState.js — which test (if any) is loaded, and where the rider is in it.
// The badges, the interval tile label and (later) the drift table all read from here.
import { workout } from "../state.js";

export const TESTS = {
  aet: { name: "AeT step test", short: "AeT", unit: "Block" },
  ftpRamp: { name: "FTP ramp", short: "FTP", unit: "Step" },
};

/** Info for the loaded workout's test, or null when it is not a test. */
export const testInfo = (goal = workout.goal) => TESTS[goal] ?? null;

/**
 * Where the rider is in a loaded test. `pos` is intervalPosition() from
 * workout.js ({ index, total }); it is passed in so this file needs no import
 * from workout.js. Both tests are built the same way: warm-up (first
 * interval), test intervals, cool-down (last interval).
 *
 * Returns null when the loaded workout is not a test. Otherwise:
 *   { info, phase, n, count, paused, label }
 *   phase: "ready" | "warmup" | "test" | "cooldown" | "done"
 *   n, count: position within the test intervals (phase "test" only)
 */
export function testStatus(pos) {
  const info = testInfo();
  if (!info || !workout.points.length) return null;

  const done = workout.elapsed >= workout.duration;
  const ready = !workout.playing && workout.elapsed === 0;
  const count = Math.max(0, pos.total - 2);
  let phase;
  let n = 0;
  if (done) phase = "done";
  else if (ready) phase = "ready";
  else if (pos.index <= 1) phase = "warmup";
  else if (pos.index >= pos.total) phase = "cooldown";
  else {
    phase = "test";
    n = pos.index - 1;
  }

  const paused = !workout.playing && !ready && !done;
  const labels = {
    ready: `${info.short} test · ready`,
    warmup: `${info.short} · Warm-up`,
    test: `${info.short} · ${info.unit} ${n} of ${count}`,
    cooldown: `Cool-down · ${info.short} test done`,
    done: `${info.short} test complete`,
  };
  return {
    info,
    phase,
    n,
    count,
    paused,
    label: labels[phase] + (paused ? " (paused)" : ""),
  };
}
