// Each entry pairs the public CSV heading with its ride-log property.
const rideColumns = [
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

const rrColumns = [
  ["timestamp_utc", "timestampUtc"],
  ["elapsed_ms", "elapsedMs"],
  ["rr_raw_ms", "rr"],
  ["rr_corrected_ms", "corrected"],
  ["artifact_flag", "rejected"],
  ["correction_flag", "correctionApplied"],
  ["packet_id", "packetId"],
  ["beat_offset_ms", "beatOffset"],
  ["ride_rows_before", "rideRowsBefore"],
  ["source", "source"],
];

function csvField(value) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value)))
    return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function serializeCsv(columns, samples) {
  const header = columns.map(([name]) => name).join(",");
  const rows = samples.map((sample) =>
    columns.map(([, key]) => csvField(sample[key])).join(","),
  );
  return [header, ...rows].join("\r\n") + "\r\n";
}

export function serializeRideCsv(samples) {
  return serializeCsv(rideColumns, samples);
}

export function serializeRrCsv(intervals) {
  return serializeCsv(rrColumns, intervals);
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
