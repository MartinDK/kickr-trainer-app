// workout.js — .mrc/.erg file parsing, playback engine, audio cues, and CSV export
import {
  localRideDate,
  serializeRideCsv,
  serializeRrCsv,
} from "./rideCsv.js";
import { showAetResult } from "./aetResult.js";
import { resetDfaZone } from "../dfaZone.js";
import { renderDriftTable } from "../drift.js";
import {
  $,
  clamp,
  control,
  formatTime,
  ride,
  telemetry,
  workout,
  activeWorkoutMessage,
  inDemo,
} from "../state.js";
import { commands, sendTrainerCommand, setTarget } from "../trainer.js";
import { log, showModal } from "../ui/ui.js";
import { currentFtp } from "../metrics.js";
import {
  playCountdownBeep,
  playIntervalChangeChime,
  playWorkoutCompleteChime,
} from "../audio.js";
import { drawPowerChart } from "../charts.js";
import { setPowerMatchState } from "../ui/powerMatch.js";

const DEFAULT_MESSAGE_SECONDS = 10; // used when a line has no duration

/**
 * Parses one [COURSE TEXT] line: offset (seconds), message, duration (seconds).
 * Accepts tab-separated or space-separated fields. Returns null if unusable.
 */
function parseCourseTextLine(line) {
  const m = line.match(
    /^(\d+(?:\.\d+)?)[\t ]+(.*?)(?:[\t ]+(\d+(?:\.\d+)?))?$/,
  );
  if (!m) return null;
  const t = Number(m[1]);
  const text = m[2].trim();
  const duration = m[3] === undefined ? DEFAULT_MESSAGE_SECONDS : Number(m[3]);
  if (!text || !(duration > 0)) return null;
  return { t, text, duration };
}

export function parseWorkoutFile(text, fileName) {
  const points = [];
  const messages = [];
  let unit = null;
  let goal = "";
  let section = null; // "data", "text", or null (header or unknown)
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith("[")) {
      if (upper.startsWith("[COURSE DATA]")) section = "data";
      else if (upper.startsWith("[COURSE TEXT]")) section = "text";
      else section = null;
      continue;
    }
    if (section === "data") {
      const [minutes, value] = line.split(/[\s,;]+/).map(Number);
      if (
        Number.isFinite(minutes) &&
        Number.isFinite(value) &&
        minutes >= 0 &&
        value >= 0
      )
        points.push({ t: minutes * 60, v: value });
    } else if (section === "text") {
      const message = parseCourseTextLine(line);
      if (message) messages.push(message);
    } else if (/^DESCRIPTION\s*=/i.test(line)) {
      const g = line.match(/\[([A-Za-z0-9]+)\]\s*$/);
      goal = g ? g[1] : "";
    } else if (/^MINUTES\s+PERCENT/.test(upper)) {
      unit = "percent";
    } else if (/^MINUTES\s+WATTS/.test(upper)) {
      unit = "watts";
    }
  }
  points.sort((a, b) => a.t - b.t);
  messages.sort((a, b) => a.t - b.t);
  const duration = points.length ? points[points.length - 1].t : 0;
  if (points.length < 2 || duration <= 0) {
    throw new Error(
      'No usable [COURSE DATA] block was found. Each data line needs minutes and a target value, for example "5.00 80".',
    );
  }
  return {
    points,
    messages,
    duration,
    goal,
    unit: unit || (/\.erg$/i.test(fileName) ? "watts" : "percent"),
  };
}
export function workoutValueAt(time) {
  const points = workout.points;
  for (let i = 1; i < points.length; i++) {
    if (time < points[i].t) {
      const from = points[i - 1];
      const to = points[i];
      const ratio = clamp((time - from.t) / (to.t - from.t), 0, 1);
      return {
        value: from.v + (to.v - from.v) * ratio,
        segment: i,
        segmentStart: from.t, // <- add
        segmentEnd: to.t,
        nextValue: i + 1 < points.length ? points[i + 1].v : to.v,
      };
    }
  }
  const last = points[points.length - 1];
  return {
    value: last.v,
    segment: points.length,
    segmentStart: last.t, // <- add
    segmentEnd: workout.duration,
    nextValue: last.v,
  };
}

export function workoutTargetAt(time) {
  const ftp = currentFtp();
  const { value, segment, segmentEnd, nextValue } = workoutValueAt(time);
  const percent = workout.unit === "percent" ? value : (value / ftp) * 100;
  const watts = workout.unit === "percent" ? (value / 100) * ftp : value;
  return {
    segment,
    segmentEnd,
    percent,
    watts: Math.round(watts),
    resistance: clamp(Math.round(percent), 0, 100),
    isNextStepUp: nextValue >= value,
  };
}

export function applyWorkoutTarget() {
  if (!workout.points.length) return;
  const target = workoutTargetAt(workout.elapsed);
  const isErg = workout.mode === "erg";
  const value = isErg ? target.watts : target.resistance;
  setTarget(isErg ? "erg" : "resistance", value, "workout");
  const key = workout.mode + ":" + value;
  if (key === workout.lastSent) return;
  workout.lastSent = key;
  if (isErg)
    sendTrainerCommand(commands.erg(value), "Workout ERG " + value + " W");
  else
    sendTrainerCommand(
      commands.resistance(value),
      "Workout resistance " + value + " %",
    );
}

export function renderWorkout() {
  drawPowerChart(currentFtp());
  updateSkipButton();
}

function updateSkipButton() {
  const btn = $("btnNextInterval");
  if (!btn) return;
  btn.textContent = ftpTestRunning() ? "End FTP test ›" : "Next interval ›";
  btn.disabled =
    !workout.points.length ||
    workoutValueAt(workout.elapsed).segmentEnd >= workout.duration;
}

export function setWorkoutMode(mode, silent) {
  workout.mode = mode;
  workout.lastSent = "";
  $("btnModeErg").classList.toggle("toggle-button--active", mode === "erg");
  $("btnModeRes").classList.toggle("toggle-button--active", mode === "res");
  $("btnModeErg").setAttribute("aria-pressed", String(mode === "erg"));
  $("btnModeRes").setAttribute("aria-pressed", String(mode === "res"));
  $("workoutModeDisplay").textContent =
    mode === "erg" ? "(% FTP)" : "(0% - 100%)";
  if (!silent)
    log("Workout mode: " + $("workoutModeDisplay").textContent, "info");
  if (workout.playing) applyWorkoutTarget();
  renderWorkout();
}

export function playWorkout() {
  if (!workout.points.length) return;
  const isFreshStart =
    workout.segment === -1 || workout.elapsed >= workout.duration;
  if (workout.elapsed >= workout.duration) workout.elapsed = 0;
  if (isFreshStart) setPowerMatchState({ enabled: true, active: true });
  clearTimeout(control.sendTimer);
  workout.playing = true;
  workout.lastSent = "";
  workout.lastCountdownSec = -1;
  workout.segment = workoutValueAt(workout.elapsed).segment;
  ride.intervalSeconds = 0;
  $("workoutPlayBtn").textContent = "Pause Workout";
  $("btn-end-ride").disabled = false;
  playIntervalChangeChime(true);
  log(
    "Workout running from " +
      formatTime(workout.elapsed) +
      " (" +
      (workout.mode === "erg" ? "ERG" : "resistance") +
      " mode).",
    "success",
  );
  applyWorkoutTarget();
  renderWorkout();
}

export function pauseWorkout(reason) {
  workout.playing = false;
  $("workoutPlayBtn").textContent = "Resume Workout";
  log(
    reason || "Workout paused at " + formatTime(workout.elapsed) + ".",
    "warning",
  );
}

export function intervalPosition(time = workout.elapsed) {
  const pts = workout.points;
  let index = 0;
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].t > pts[i - 1].t) {
      total++;
      if (time >= pts[i - 1].t && time < pts[i].t) index = total;
    }
  }
  return { index, total };
}

// True while an FTP ramp is playing past its warm-up and before the cool-down.
export function ftpTestRunning() {
  return (
    workout.goal === "ftpRamp" &&
    workout.points.length > 0 &&
    intervalPosition().index >= 2 &&
    workoutValueAt(workout.elapsed).segmentEnd < workout.duration
  );
}

// Start time of the last interval (the cool-down).
function lastSegmentStart() {
  const pts = workout.points;
  for (let i = pts.length - 1; i > 0; i--)
    if (pts[i].t > pts[i - 1].t) return pts[i - 1].t;
  return null;
}

export function endFtpTest() {
  const start = lastSegmentStart();
  if (start === null || workout.elapsed >= start) return;
  if (workout.playing) {
    advanceWorkout(start - workout.elapsed + 1e-6);
  } else {
    workout.elapsed = start + 1e-6;
    workout.segment = workoutValueAt(workout.elapsed).segment;
    workout.lastCountdownSec = -1;
    ride.intervalSeconds = 0;
    renderWorkout();
  }
  log("FTP test ended: jumped to the cool-down.", "info");
}

export function skipToNextInterval() {
  if (!workout.points.length) return;
  const { segmentEnd } = workoutValueAt(workout.elapsed);
  if (segmentEnd >= workout.duration) return; // already in the last interval

  if (workout.playing) {
    // Reuse the normal tick: chime, lap reset, trainer target and chart all update.
    // The 1e-6 keeps float rounding from leaving us just inside the old segment.
    advanceWorkout(segmentEnd - workout.elapsed + 1e-6);
  } else {
    workout.elapsed = segmentEnd + 1e-6;
    workout.segment = workoutValueAt(workout.elapsed).segment;
    workout.lastCountdownSec = -1;
    ride.intervalSeconds = 0;
    renderWorkout(); // target is re-sent when you press Resume
  }
  log("Skipped to " + formatTime(segmentEnd) + ".", "info");
}

export function stopWorkout() {
  resetDfaZone();
  lastMessage = null;
  workout.playing = false;
  workout.elapsed = 0;
  workout.segment = -1;
  workout.lastCountdownSec = -1;
  $("workoutPlayBtn").textContent = "Play Workout";
  renderWorkout();
}

let lastMessage = null; // message that most recently triggered the chime

let messageAudioCtx = null;
function playMessageChime() {
  try {
    messageAudioCtx ??= new (
      window.AudioContext || window.webkitAudioContext
    )();
    const ctx = messageAudioCtx;
    if (ctx.state === "suspended") ctx.resume();
    const now = ctx.currentTime;
    // Two soft rising notes, distinct from the interval chime
    [880, 1318.5].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const start = now + i * 0.14;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.25, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.35);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.4);
    });
  } catch {
    /* audio unavailable: the on-screen message still shows */
  }
}

export function advanceWorkout(elapsedSeconds) {
  if (!workout.playing) return;
  const prevInfo = workoutValueAt(workout.elapsed);
  workout.elapsed = Math.min(
    workout.duration,
    workout.elapsed + elapsedSeconds,
  );
  const currInfo = workoutValueAt(workout.elapsed);

  // 3-2-1 countdown audio cue before segment boundary
  const secondsRemaining = Math.ceil(currInfo.segmentEnd - workout.elapsed);
  if (
    secondsRemaining >= 1 &&
    secondsRemaining <= 3 &&
    secondsRemaining !== workout.lastCountdownSec &&
    workout.elapsed < workout.duration
  ) {
    workout.lastCountdownSec = secondsRemaining;
    playCountdownBeep();
  }

  // Chime when a new on-screen message starts
  const message = activeWorkoutMessage(workout.elapsed);
  if (message && message !== lastMessage) playMessageChime();
  lastMessage = message;

  if (currInfo.segment !== workout.segment) {
    workout.segment = currInfo.segment;
    workout.lastCountdownSec = -1;
    ride.intervalSeconds = 0;
    if (workout.elapsed < workout.duration) {
      playIntervalChangeChime(currInfo.value >= prevInfo.value);
    }
  }

  applyWorkoutTarget();
  if (workout.elapsed >= workout.duration) {
    workout.playing = false;
    $("workoutPlayBtn").textContent = "Play Workout";
    playWorkoutCompleteChime();
    log("Workout complete. The trainer stays on the last target.", "success");
    if (workout.goal === "aet") showAetResult();
  }
  renderWorkout();
}

export async function loadWorkoutFile(file) {
  try {
    lastMessage = null;
    const parsed = parseWorkoutFile(await file.text(), file.name);
    resetDfaZone();
    Object.assign(workout, parsed, {
      name: file.name,
      elapsed: 0,
      playing: false,
      segment: -1,
      lastSent: "",
      lastCountdownSec: -1,
      messages: parsed.messages ?? [],
    });
    $("workoutTitleDisplay").textContent =
      file.name +
      " · " +
      formatTime(parsed.duration) +
      " · " +
      (parsed.unit === "percent" ? "% FTP" : "watts");
    const playButton = $("workoutPlayBtn");

    playButton.disabled = false;
    $("btn-reset-workout").disabled = false;
    updateSkipButton();

    playButton.textContent = "Play Workout";
    playButton.classList.replace("button--ghost", "button--primary");
    $("workoutFileLabel").classList.replace("button--primary", "button--ghost");
    log(
      "Loaded workout " +
        file.name +
        ": " +
        parsed.points.length +
        " points, " +
        formatTime(parsed.duration) +
        ", values in " +
        (parsed.unit === "percent" ? "% FTP" : "watts") +
        ".",
      "success",
    );
  } catch (err) {
    log("Could not read " + file.name + ": " + err.message, "error");
    showModal("Could not read workout", err.message);
  }
}

function rideCsvBaseName() {
  return (
    (inDemo() ? "demo_" : "") +
    (workout.name
      ? workout.name.replace(/\.[^.]+$/, "") + "_ride"
      : "training_hub_ride_" +
          localRideDate(ride.startedAt ?? telemetry.fullRideLog[0].timestampUtc))
  );
}

function downloadCsv(filename, csv) {
  const blob = new Blob([csv], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// A separate click also works if the browser blocks a second automatic download.
export function saveRrCsv() {
  if (!telemetry.rrLog.length || !telemetry.fullRideLog.length) {
    showModal("No RR data yet", "Record a ride sample and RR intervals first.");
    return;
  }
  downloadCsv(rideCsvBaseName() + "_rr.csv", serializeRrCsv(telemetry.rrLog));
}

export function saveWorkoutCsv() {
  if (!telemetry.fullRideLog.length) {
    showModal(
      "Nothing to save yet",
      "Connect a device or start demo data to record ride telemetry before saving CSV.",
    );
    return;
  }
  const baseName = rideCsvBaseName();
  downloadCsv(baseName + ".csv", serializeRideCsv(telemetry.fullRideLog));
  if (telemetry.rrLog.length) {
    const rrCsv = serializeRrCsv(telemetry.rrLog);
    setTimeout(() => downloadCsv(baseName + "_rr.csv", rrCsv), 400);
  }
  log(
    "Ride telemetry exported as CSV (" +
      telemetry.fullRideLog.length +
      " rows).",
    "success",
  );
}
