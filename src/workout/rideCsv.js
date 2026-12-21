// Each entry pairs the public CSV heading with its ride-log property.
const columns = [
  ["elapsed_seconds", "elapsedSeconds"],
  ["formatted_time", "formattedTime"],
  ["timestamp_utc", "timestampUtc"],
  ["pedal_power_w", "pedals"],
  ["trainer_power_w", "trainer"],
  ["target_power_w", "target"],
  ["cadence_rpm", "cadence"],
  ["heart_rate_bpm", "hr"],
  ["dfa_a1", "dfaA1"],
  ["normalized_power_w", "np"],
  ["tss", "tss"],
  ["w_prime_bal_j", "wPrimeBal"],
  ["segment", "segment"],
  ["segment_elapsed_s", "segElapsed"],
  ["segment_remaining_s", "segRemaining"],
  ["dfa_window_s", "dfaWindow"],
  ["rr_count", "rrCount"],
  ["rr_artifact_pct", "rrArtifactPct"],
  ["dfa_valid", "dfaValid"],
  ["temperature_c", "temperatureC"],
];

function csvField(value) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value)))
    return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function serializeRideCsv(samples) {
  const header = columns.map(([name]) => name).join(",");
  const rows = samples.map((sample) =>
    columns.map(([, key]) => csvField(sample[key])).join(","),
  );
  return [header, ...rows].join("\r\n") + "\r\n";
}

export function localRideDate(start) {
  const date = new Date(start);
  const pad = (n) => String(n).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-");
}
