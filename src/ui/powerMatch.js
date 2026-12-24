import { $, devices, ride, telemetry } from "../state.js";
import { powerMatch, settings } from "../powerMatch.js";
import {
  commands,
  sendTrainerCommand,
  targetSummary,
  writeHistory,
} from "../trainer.js";

const watts = (value) => (value == null ? "—" : value + " W");
const signedWatts = (value) => {
  if (value == null || !Number.isFinite(value)) return "—";
  const rounded = Math.round(value);
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  return (normalized > 0 ? "+" : "") + normalized + " W";
};
function element(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

export function renderPowerMatch() {
  const details = $("matchDetails");
  if (details) details.hidden = !powerMatch.enabled;
  if (!powerMatch.enabled || !$("diagnosticsPanel")?.open) return;
  const disconnected = [devices.pedals, devices.trainer].some(
    (d) => d.state !== "connected",
  );
  const isDemo = Boolean(devices.trainer.demo || devices.pedals.demo);
  const sample = telemetry.fullRideLog.at(-1);
  const row = sample?.matchEnabled && !disconnected ? sample : {};
  const rawState = disconnected ? "suspended" : row.matchState ?? "waiting";
  const modeLabel = powerMatch.active ? "Active" : "Passive";
  const rawTarget = row.matchRawTarget ?? row.target;
  const sentTarget = row.matchSentTarget ?? row.ergCommand;
  const activeGate = !powerMatch.active
    ? "passive"
    : disconnected
      ? "disconnected"
      : row.matchActiveReason ?? powerMatch.activeReason ?? "active";
  const readings = {
    Mode: isDemo ? "demo · " + modeLabel : modeLabel,
    State: isDemo ? "demo · " + rawState : rawState,
    "Raw target": watts(rawTarget),
    "Sent ERG": watts(sentTarget),
    Trainer: watts(row.trainer),
    Pedals: watts(row.pedals),
    "Passive est.": watts(row.matchOffset?.toFixed(1)),
    "Applied offset": powerMatch.active
      ? signedWatts(row.matchAppliedOffset)
      : "0 W (passive)",
    "Proposed ERG": watts(row.matchCommand),
    Confidence: row.matchConfidence ?? "—",
    "Active gate": activeGate,
    Reason: disconnected ? "disconnected" : row.matchReason ?? "—",
  };
  $("matchReadings").replaceChildren(
    ...Object.entries(readings).map(([label, value]) => {
      const tile = document.createElement("div");
      const title = element("dt", label);
      title.className = "bluetooth-profile-label";
      tile.append(title, element("dd", value));
      return tile;
    }),
  );
  const rows = powerMatch.points().map(({ command, pedal, gap, count }) => {
    const tr = document.createElement("tr");
    const confidence = count >= settings.support ? "Established" : "Learning";
    for (const value of [
      command,
      pedal.toFixed(1),
      (command - pedal).toFixed(1),
      gap.toFixed(1),
      confidence + " (" + count + ")",
    ])
      tr.append(element("td", value));
    return tr;
  });
  if (!rows.length) {
    const empty = element("td", "Waiting for a stable ERG window");
    empty.colSpan = 5;
    rows.push(document.createElement("tr"));
    rows[0].append(empty);
  }
  $("matchRows").replaceChildren(...rows);
}

export function renderPowerCorr() {
  const valueEl = $("powerCorrDisplay");
  const subEl = $("powerCorrSub");
  if (!valueEl || !subEl) return;

  if (!powerMatch.enabled) {
    valueEl.textContent = "--";
    subEl.textContent = "off";
    return;
  }

  const isDemo = Boolean(devices.trainer.demo || devices.pedals.demo);
  const tagDemo = (label) =>
    isDemo ? (label ? "demo · " + label : "demo") : label || "\u00a0";
  const formatSigned = (value) => {
    const rounded = Math.round(value);
    const normalized = Object.is(rounded, -0) ? 0 : rounded;
    return normalized > 0 ? "+" + normalized : String(normalized);
  };

  const sample = telemetry.fullRideLog.at(-1);
  if (powerMatch.active) {
    if (!sample?.matchEnabled) {
      valueEl.textContent = "--";
      subEl.textContent = tagDemo("active · learning");
      return;
    }
    const applied = sample.matchAppliedOffset ?? 0;
    valueEl.textContent = Number.isFinite(applied)
      ? formatSigned(applied)
      : "0";
    const gate = sample.matchActiveReason;
    const sent = sample.matchSentTarget;
    if (gate === "active") {
      subEl.textContent = tagDemo(
        sent != null ? "active · " + sent + " W" : "active",
      );
    } else if (gate === "clamped") {
      subEl.textContent = tagDemo(
        sent != null ? "active · " + sent + " W · clamped" : "active · clamped",
      );
    } else {
      subEl.textContent = tagDemo("active · " + (gate || "gated"));
    }
    return;
  }

  if (!sample?.matchEnabled) {
    valueEl.textContent = "--";
    subEl.textContent = tagDemo("passive · learning");
    return;
  }

  const offset = sample.matchOffset;
  if (offset == null || !Number.isFinite(offset)) {
    valueEl.textContent = "--";
    subEl.textContent = tagDemo(
      sample.matchState === "learning" ? "passive · learning" : "passive",
    );
    return;
  }

  valueEl.textContent = formatSigned(offset);

  if (sample.matchSaturated) {
    subEl.textContent = tagDemo("passive · sat");
  } else if (sample.matchConfidence === "low") {
    subEl.textContent = tagDemo("passive · low conf");
  } else if (sample.matchState === "learning") {
    subEl.textContent = tagDemo("passive · learning");
  } else {
    subEl.textContent = tagDemo("passive");
  }
}

function restoreRawErgTarget() {
  if (
    devices.trainer.state === "connected" &&
    ride.target.kind === "erg" &&
    writeHistory.command != null &&
    writeHistory.command !== Math.round(ride.target.value)
  ) {
    sendTrainerCommand(commands.erg(ride.target.value), targetSummary(), {
      skipCompensation: true,
    });
  }
}

export function syncPowerMatchControls() {
  const toggle = $("powerMatchToggle");
  if (toggle) toggle.checked = powerMatch.enabled;
  const activeToggle = $("powerMatchActiveToggle");
  if (activeToggle) {
    activeToggle.disabled = !powerMatch.enabled;
    activeToggle.checked = powerMatch.active;
  }
  const subtitle = $("powerMatchSubtitle");
  if (subtitle) {
    subtitle.textContent = powerMatch.active
      ? "Active ERG compensation enabled. Trainer 0x42 ERG commands are adjusted within safety limits."
      : "Passive diagnostics only. Enable Active ERG compensation to adjust trainer ERG commands.";
  }
}

export function setPowerMatchState({ enabled, active } = {}) {
  const wasActive = powerMatch.active;
  const nextEnabled =
    enabled !== undefined ? Boolean(enabled) : powerMatch.enabled;
  const nextActive = nextEnabled
    ? active !== undefined
      ? Boolean(active)
      : powerMatch.active
    : false;

  if (nextEnabled !== powerMatch.enabled) {
    powerMatch.enable(nextEnabled);
  }
  if (nextActive !== powerMatch.active) {
    powerMatch.setActive(nextActive);
  }
  if (
    (wasActive || enabled === false || active === false) &&
    !powerMatch.active
  ) {
    restoreRawErgTarget();
  }

  syncPowerMatchControls();
  renderPowerMatch();
  renderPowerCorr();
}
