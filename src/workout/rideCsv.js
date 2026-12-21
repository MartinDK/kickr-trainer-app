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
  ["erg_command_w", "ergCommand"],
  ["power_match_enabled", "matchEnabled"],
  ["power_match_state", "matchState"],
  ["power_match_offset_w", "matchOffset"],
  ["power_match_estimated_pct", "matchEstimated"],
  ["power_match_proposed_pct", "matchProposed"],
  ["power_match_proposed_command_w", "matchCommand"],
  ["power_match_confidence", "matchConfidence"],
  ["power_match_saturated", "matchSaturated"],
  ["power_match_valid", "matchValid"],
  ["power_match_reason", "matchReason"],
  ["pedal_data_age_ms", "pedalAge"],
  ["trainer_data_age_ms", "trainerAge"],
  ["cadence_data_age_ms", "cadenceAge"],
  ["pedal_raw_w", "rawPedal"],
  ["trainer_raw_w", "rawTrainer"],
  ["power_match_time_ms", "matchTime"],
  ["power_match_learned", "matchLearned"],
  ["power_match_ramp", "matchRamp"],
  ["power_match_revision", "matchRevision"],
  ["power_match_fault", "matchFault"],
  ["power_match_bad_packet", "matchBadPacket"],
  ["trainer_minus_pedal_w", "trainerPedalGap"],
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
