// Pure logic, no DOM. Feed one a1 sample every ~5 s; read the verdict when the chip redraws.
export const SMOOTH_MS = 60000;
export const MIN_SPAN_MS = 45000; // history needed before any verdict
export const STALE_MS = 30000; // no valid a1 for this long -> blank
export const DWELL_MS = 75000; // candidate state must hold this long

export const BANDS = { endurance: { enter: 0.72, leave: 0.78, target: 0.75 } };
const W_PER_A1 = 1 / 0.006;
const MAX_EASE_W = 20;

let samples = [];
let state = "ok";
let candidate = null;

export function resetDfaZone() {
  samples = [];
  state = "ok";
  candidate = null;
}

export function pushDfaSample(now, a1) {
  if (a1 === null || !Number.isFinite(a1)) return;
  samples.push({ t: now, a1 });
  samples = samples.filter((s) => s.t >= now - SMOOTH_MS);
}

export function smoothedA1(now) {
  const r = samples.filter((s) => s.t >= now - SMOOTH_MS);
  if (!r.length || now - r[r.length - 1].t > STALE_MS) return null;
  if (r[r.length - 1].t - r[0].t < MIN_SPAN_MS) return null;
  return r.reduce((s, x) => s + x.a1, 0) / r.length;
}

// Returns { a1, state: "none" | "ok" | "hard", text }
export function dfaVerdict(now, goal, inWarmup) {
  const bands = BANDS[goal];
  const a1 = smoothedA1(now);
  if (a1 === null || !bands || inWarmup) {
    candidate = null;
    return { a1, state: "none", text: "" };
  }
  const wanted =
    state === "ok"
      ? a1 < bands.enter
        ? "hard"
        : "ok"
      : a1 > bands.leave
        ? "ok"
        : "hard";
  if (wanted === state) candidate = null;
  else if (!candidate || candidate.state !== wanted)
    candidate = { state: wanted, since: now };
  else if (now - candidate.since >= DWELL_MS) {
    state = wanted;
    candidate = null;
  }

  if (state === "hard") {
    const ease = Math.min(
      MAX_EASE_W,
      Math.max(5, Math.round(((bands.target - a1) * W_PER_A1) / 5) * 5),
    );
    return {
      a1,
      state,
      text: `a1 is ${a1.toFixed(2)}, ease off about ${ease} W`,
    };
  }
  return { a1, state, text: `a1 ${a1.toFixed(2)}` };
}
