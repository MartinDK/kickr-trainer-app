import { $, devices, telemetry } from "../state.js";
import { powerMatch, settings } from "../powerMatch.js";

const watts = (value) => (value == null ? "—" : value + " W");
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
  const readings = {
    State: isDemo ? "demo · " + rawState : rawState,
    Target: watts(row.target),
    "Actual ERG": watts(row.ergCommand),
    Trainer: watts(row.trainer),
    Pedals: watts(row.pedals),
    Estimate: watts(row.matchOffset?.toFixed(1)),
    "Proposed ERG": watts(row.matchCommand),
    Confidence: row.matchConfidence ?? "—",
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
