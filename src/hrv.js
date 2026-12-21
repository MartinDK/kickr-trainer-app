// hrv.js — HRV time-domain metrics and DFA alpha-1 calculation
import { $, average, telemetry } from "./state.js";
import { updateDfa } from "./ui/cockpit.js";

// Smoothness-priors detrending (Tarvainen et al.), the method Kubios uses.
// Removes the slow RR trend from a ramp so it doesn't leak into DFA a1.
// Solves (I + λ² D₂ᵀD₂) t = x with a banded LDLᵀ factorisation, then returns x - t.
function detrend(x, lambda = 500) {
  const n = x.length;
  if (n < 5) return Array.from(x);
  const l2 = lambda * lambda;
  const d = new Float64Array(n); // main diagonal
  const e = new Float64Array(n); // first off-diagonal
  const f = new Float64Array(n); // second off-diagonal
  for (let i = 0; i < n; i++) {
    d[i] =
      1 + l2 * (i === 0 || i === n - 1 ? 1 : i === 1 || i === n - 2 ? 5 : 6);
    if (i < n - 1) e[i] = l2 * (i === 0 || i === n - 2 ? -2 : -4);
    if (i < n - 2) f[i] = l2;
  }
  const D = new Float64Array(n);
  const L1 = new Float64Array(n);
  const L2 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let di = d[i];
    if (i >= 1) di -= L1[i - 1] ** 2 * D[i - 1];
    if (i >= 2) di -= L2[i - 2] ** 2 * D[i - 2];
    D[i] = di;
    if (i + 1 < n) {
      let v = e[i];
      if (i >= 1) v -= L2[i - 1] * D[i - 1] * L1[i - 1];
      L1[i] = v / di;
    }
    if (i + 2 < n) L2[i] = f[i] / di;
  }
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    y[i] = x[i];
    if (i >= 1) y[i] -= L1[i - 1] * y[i - 1];
    if (i >= 2) y[i] -= L2[i - 2] * y[i - 2];
  }
  const trend = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    trend[i] = y[i] / D[i];
    if (i + 1 < n) trend[i] -= L1[i] * trend[i + 1];
    if (i + 2 < n) trend[i] -= L2[i] * trend[i + 2];
  }
  return Array.from(x, (v, i) => v - trend[i]);
}

export function dfaAlpha1(rawIntervals) {
  const count = rawIntervals.length;
  if (count < 64) return null;
  const intervals = detrend(rawIntervals);
  const mean = average(intervals);
  const profile = new Array(count);
  let running = 0;
  for (let i = 0; i < count; i++) {
    running += intervals[i] - mean;
    profile[i] = running;
  }
  const logSizes = [];
  const logFluctuations = [];
  for (let size = 4; size <= 16; size++) {
    // Overlapping boxes (stride 1): the result no longer jumps when the
    // window slides by a beat and the box boundaries would otherwise shift.
    const sumX = (size * (size - 1)) / 2;
    const sumXX = ((size - 1) * size * (2 * size - 1)) / 6;
    let squaredResiduals = 0;
    let boxes = 0;
    for (let start = 0; start + size <= count; start++) {
      let sumY = 0;
      let sumXY = 0;
      for (let k = 0; k < size; k++) {
        const y = profile[start + k];
        sumY += y;
        sumXY += k * y;
      }
      const slope = (size * sumXY - sumX * sumY) / (size * sumXX - sumX * sumX);
      const intercept = (sumY - slope * sumX) / size;
      for (let k = 0; k < size; k++) {
        const residual = profile[start + k] - (intercept + slope * k);
        squaredResiduals += residual * residual;
      }
      boxes++;
    }
    const fluctuation = Math.sqrt(squaredResiduals / (boxes * size));
    if (fluctuation > 0) {
      logSizes.push(Math.log(size));
      logFluctuations.push(Math.log(fluctuation));
    }
  }
  if (logSizes.length < 3) return null;
  const meanX = average(logSizes);
  const meanY = average(logFluctuations);
  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < logSizes.length; i++) {
    numerator += (logSizes[i] - meanX) * (logFluctuations[i] - meanY);
    denominator += (logSizes[i] - meanX) ** 2;
  }
  return numerator / denominator;
}

// DFA a1 is only trustworthy once the window holds (nearly) a full window of beats
const windowFull = (now) => {
  const first = telemetry.beats[0];
  return !!first && now - first.t >= telemetry.hrvWindow * 1000 * 0.9;
};

export function currentDfaSample(now = Date.now()) {
  const cutoff = now - telemetry.hrvWindow * 1000;
  const intervals = telemetry.beats
    .filter((beat) => beat.t >= cutoff)
    .map((beat) => beat.rr);
  const alpha = windowFull(now) ? dfaAlpha1(intervals) : null;
  const dfaValid = Number.isFinite(alpha);
  return {
    dfaA1: dfaValid ? alpha : null,
    dfaValid,
    dfaWindow: telemetry.hrvWindow,
    rrCount: intervals.length,
  };
}

export function currentDfaAlpha1(now = Date.now()) {
  return currentDfaSample(now).dfaA1;
}

export function renderHrv(now) {
  const horizon = now - 300000;
  telemetry.beats = telemetry.beats.filter((beat) => beat.t >= horizon);
  telemetry.rejected = telemetry.rejected.filter((t) => t >= horizon);
  const cutoff = now - telemetry.hrvWindow * 1000;
  const beats = telemetry.beats.filter((beat) => beat.t >= cutoff);
  const intervals = beats.map((beat) => beat.rr);

  let meanRr = null;
  let sdnn = null;
  let rmssd = null;
  if (intervals.length >= 2) {
    meanRr = average(intervals);
    sdnn = Math.sqrt(
      intervals.reduce((sum, rr) => sum + (rr - meanRr) ** 2, 0) /
        (intervals.length - 1),
    );

    const squaredDifferences = [];
    for (let i = 1; i < beats.length; i++) {
      if (!beats[i].afterGap)
        squaredDifferences.push((beats[i].rr - beats[i - 1].rr) ** 2);
    }
    if (squaredDifferences.length)
      rmssd = Math.sqrt(average(squaredDifferences));
  }

  const alpha1 = windowFull(now) ? dfaAlpha1(intervals) : null;

  $("rrCountDisplay").textContent = beats.length;
  $("rejectedDisplay").textContent = telemetry.rejected.filter(
    (t) => t >= cutoff,
  ).length;
  $("meanRrDisplay").textContent = meanRr === null ? "--" : Math.round(meanRr);
  $("sdnnDisplay").textContent = sdnn === null ? "--" : sdnn.toFixed(1);
  $("rmssdDisplay").textContent = rmssd === null ? "--" : rmssd.toFixed(1);
  $("lnRmssdDisplay").textContent =
    rmssd > 0 ? Math.log(rmssd).toFixed(2) : "--";
  updateDfa(alpha1);
}
