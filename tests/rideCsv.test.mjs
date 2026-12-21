import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import test from "node:test";
import { localRideDate, serializeRideCsv } from "../src/workout/rideCsv.js";

// The browser modules bind controls on import. No Bluetooth or UI is needed.
globalThis.document = { getElementById: (id) => id === "terminalLog" ? null : {}, addEventListener() {} };
const { devices, ride, telemetry, workout } = await import("../src/state.js");
const { recordHistorySample, recordHeartRate } = await import("../src/bluetooth.js");
const { dfaAlpha1 } = await import("../src/hrv.js");

const header = "elapsed_seconds,formatted_time,timestamp_utc,pedal_power_w,trainer_power_w,target_power_w,cadence_rpm,heart_rate_bpm,dfa_a1,normalized_power_w,tss,w_prime_bal_j,segment,segment_elapsed_s,segment_remaining_s,dfa_window_s,rr_count,rr_artifact_pct,dfa_valid,temperature_c,erg_command_w,power_match_enabled,power_match_state,power_match_offset_w,power_match_estimated_pct,power_match_proposed_pct,power_match_proposed_command_w,power_match_confidence,power_match_saturated,power_match_valid,power_match_reason,pedal_data_age_ms,trainer_data_age_ms,cadence_data_age_ms,pedal_raw_w,trainer_raw_w,power_match_time_ms,power_match_learned,power_match_ramp,power_match_revision,power_match_fault,power_match_bad_packet,trainer_minus_pedal_w";

test("exact schema, alignment and precision of all recorded fields", () => {
  const sample = {
    elapsedSeconds: 185, formattedTime: "03:05", timestampUtc: "2026-12-20T20:03:05.123Z",
    pedals: 210, trainer: 205, target: 200, cadence: 88, hr: 145,
    dfaA1: 0.823456789, np: 201, tss: 4.123456, wPrimeBal: 18000.125,
    segment: 2, segElapsed: 5, segRemaining: 175, dfaWindow: 120,
    rrCount: 287, dfaValid: true,
    ergCommand: 198, matchEnabled: true, matchState: "tracking", matchOffset: -8.2,
    matchEstimated: -4.1, matchProposed: -2, matchCommand: 196, matchConfidence: "high",
    matchSaturated: false, matchValid: true, matchReason: null, pedalAge: 50, trainerAge: 30,
    cadenceAge: 600, rawPedal: 211, rawTrainer: 204, matchTime: 185001.5,
    matchLearned: true, matchRamp: false, matchRevision: 2, matchFault: null,
    matchBadPacket: false, trainerPedalGap: -5,
  };
  const expected = "185,03:05,2026-12-20T20:03:05.123Z,210,205,200,88,145,0.823456789,201,4.123456,18000.125,2,5,175,120,287,,true,,198,true,tracking,-8.2,-4.1,-2,196,high,false,true,,50,30,600,211,204,185001.5,true,false,2,,false,-5";
  assert.equal(serializeRideCsv([sample]), header + "\r\n" + expected + "\r\n");
});

test("missing, non-finite and zero readings retain their positions", () => {
  const csv = serializeRideCsv([{}, {
    elapsedSeconds: 0, pedals: 0, trainer: null, target: 0, cadence: 0,
    hr: undefined, dfaA1: NaN, np: Infinity, tss: 0, wPrimeBal: 0,
    rrCount: 0, dfaValid: false,
  }]);
  const lines = csv.trimEnd().split("\r\n");
  for (const line of lines) assert.equal(line.split(",").length, 43);
  assert.equal(lines[1], ",".repeat(42));
  assert.equal(lines[2], "0,,,0,,0,0,,,,0,0,,,,,0,,false," + ",".repeat(23));
});

test("commas, quotes and embedded line breaks remain in one text field", () => {
  const csv = serializeRideCsv([{ formattedTime: 'one,"two"\r\nthree' }]);
  assert.equal(csv, header + '\r\n,"one,""two""\r\nthree"' + ",".repeat(41) + "\r\n");
});

test("local ride date respects local midnight", () => {
  assert.equal(localRideDate(new Date(2026, 0, 2, 0, 1).getTime()), "2026-01-02");
  assert.equal(localRideDate(new Date(2026, 0, 2, 23, 59).toISOString()), "2026-01-02");
});

test("recording captures segment boundaries, pause, free ride and DFA initialisation", () => {
  telemetry.fullRideLog = [];
  devices.hr.state = "connected";
  ride.targetSource = "workout";
  workout.playing = true;
  workout.points = [
    { t: 0, v: 100 }, { t: 30, v: 100 }, { t: 30, v: 150 }, { t: 90, v: 150 },
  ];
  telemetry.hrvWindow = 120;
  recordHeartRate(100, [600, 601, 2100]);
  const before = Date.now();
  for (const second of [29, 30, 31, 32]) {
    workout.elapsed = second;
    ride.seconds = second + 2;
    if (second === 31) workout.playing = false;
    if (second === 32) ride.targetSource = "manual";
    recordHistorySample(Date.now());
  }
  const after = Date.now();
  telemetry.hrvWindow = 60;
  const rows = serializeRideCsv(telemetry.fullRideLog).trimEnd().split("\r\n")
    .slice(1).map((line) => line.split(","));
  assert.deepEqual(rows.map((row) => row.slice(12, 15)), [
    ["1", "29", "1"], ["2", "0", "60"], ["", "", ""], ["", "", ""],
  ]);
  for (const row of rows) {
    assert.equal(row.length, 43);
    const time = Date.parse(row[2]);
    assert.ok(time >= before && time <= after && row[2].endsWith("Z"));
    assert.deepEqual(row.slice(3, 5), ["", ""]);
    assert.equal(row[8], "");
    assert.deepEqual(row.slice(15, 20), ["120", "2", "", "false", ""]);
  }
});

test("mature DFA samples use only accepted intervals inside the recorded window", () => {
  telemetry.fullRideLog = [];
  devices.hr.state = "connected";
  ride.seconds = 121;
  const now = Date.now();
  telemetry.hrvWindow = 60;
  const intervals = Array.from({ length: 100 }, (_, i) => 600 + Math.sin(i) * 10);
  telemetry.beats = [
    { t: now - 60001, rr: 900 },
    ...intervals.map((rr, i) => ({ t: now - 60000 + i * 600, rr })),
  ];
  recordHistorySample(now);
  const sample = telemetry.fullRideLog.at(-1);
  assert.equal(sample.dfaValid, true);
  assert.equal(sample.dfaA1, dfaAlpha1(intervals));
  assert.equal(sample.rrCount, 100);
  assert.equal(sample.dfaWindow, 60);
});

test("download uses the serialized log and local start date across midnight", async () => {
  const { saveWorkoutCsv } = await import("../src/workout/workout.js");
  telemetry.rrLog = [];
  workout.name = "";
  ride.startedAt = new Date(2026, 0, 2, 23, 59).getTime();
  telemetry.fullRideLog = [{
    elapsedSeconds: 120,
    timestampUtc: new Date(2026, 0, 3, 0, 1).toISOString(),
  }];
  let blob;
  const link = {
    click() { blob = resolveObjectURL(this.href); },
    remove() {},
  };
  document.createElement = () => link;
  document.body = { appendChild() {} };
  saveWorkoutCsv();
  assert.equal(link.download, "training_hub_ride_2026-01-02.csv");
  assert.equal(await blob.text(), serializeRideCsv(telemetry.fullRideLog));

  ride.startedAt = null;
  saveWorkoutCsv();
  assert.equal(link.download, "training_hub_ride_2026-01-03.csv");
});
