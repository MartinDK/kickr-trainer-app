import { $, devices, telemetry } from "../state.js";
import { powerMatch, settings } from "../powerMatch.js";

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
  $("matchDetails").hidden = !powerMatch.enabled;
  if (!powerMatch.enabled || !$("diagnosticsPanel").open) return;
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
