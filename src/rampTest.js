import { telemetry, workout } from "./state.js";

export const isFtpTest = () => workout.goal === "ftpRamp";

// Best 60 consecutive seconds of power, from the ride log. Needs a full window with no gaps.
export function bestMinute() {
  const log = telemetry.fullRideLog;
  const watts = log.map((r) => r.pedals ?? r.trainer);
  let best = null;
  let sum = 0;
  let missing = 0;
  for (let i = 0; i < log.length; i++) {
    if (watts[i] === null) missing++;
    else sum += watts[i];
    if (i >= 60) {
      if (watts[i - 60] === null) missing--;
      else sum -= watts[i - 60];
    }
    if (i < 59 || missing > 0) continue;
    if (log[i].elapsedSeconds - log[i - 59].elapsedSeconds > 61) continue; // gap in the log
    const mean = sum / 60;
    if (!best || mean > best.watts)
      best = { watts: Math.round(mean), segment: log[i].segment };
  }
  return best;
}

export function rampSummary() {
  const b = bestMinute();
  return b && { ...b, ftp: Math.round(b.watts * 0.75) };
}
