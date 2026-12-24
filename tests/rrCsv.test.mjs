import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import test, { beforeEach } from "node:test";
import { serializeRideCsv, serializeRrCsv } from "../src/workout/rideCsv.js";

const downloads = [];
globalThis.document = {
  getElementById: (id) => id === "terminalLog" ? null : { classList: { add() {} } },
  addEventListener() {},
  body: { appendChild() {} },
  createElement: () => ({
    click() {
      downloads.push({
        name: this.download,
        href: this.href,
        blob: resolveObjectURL(this.href),
      });
    },
    remove() {},
  }),
};
const { devices, ride, telemetry, workout } = await import("../src/state.js");
const { handleHeartRatePacket, recordHeartRate, recordHistorySample, resetRrData } =
  await import("../src/bluetooth.js");
const { saveWorkoutCsv, saveRrCsv } = await import("../src/workout/workout.js");
const { dfaAlpha1, renderHrv } = await import("../src/hrv.js");
const start = Date.parse("2026-12-20T20:00:00.000Z");
const header = "timestamp_utc,elapsed_ms,rr_raw_ms,rr_corrected_ms,artifact_flag,correction_flag,packet_id,beat_offset_ms,ride_rows_before,source";

beforeEach(() => {
  downloads.length = 0;
  devices.hr.state = "connected";
  telemetry.fullRideLog = [];
  resetRrData();
  telemetry.rrStartedAt = start;
  workout.name = "Intervals.mrc";
});

// Use a wide BPM and optional energy field before the little-endian RR ticks.
function packet(...ticks) {
  const data = new DataView(new ArrayBuffer(5 + ticks.length * 2));
  data.setUint8(0, 0x19);
  data.setUint16(1, 100, true);
  data.setUint16(3, 42, true);
  ticks.forEach((rr, i) => data.setUint16(5 + 2 * i, rr, true));
  return data;
}

test("batch preserves wire order, fractional RR, receipt UTC and relative beat ends", () => {
  handleHeartRatePacket(packet(640, 641, 642), start + 2345);
  assert.equal(serializeRrCsv(telemetry.rrLog), [
    header,
    "2026-12-20T20:00:02.345Z,2345,625,,false,false,1,-1252.9296875,0,bluetooth",
    "2026-12-20T20:00:02.345Z,2345,625.9765625,,false,false,1,-626.953125,0,bluetooth",
    "2026-12-20T20:00:02.345Z,2345,626.953125,,false,false,1,0,0,bluetooth",
    "",
  ].join("\r\n"));
  assert.equal(new Set(telemetry.beats.map((beat) => beat.t)).size, 1);
  handleHeartRatePacket(packet(640), start + 2345);
  assert.equal(telemetry.rrLog.at(-1).packetId, 2);
  assert.equal(telemetry.rrLog.at(-1).beatOffset, 0);
});

test("missing intervals and incomplete packets produce no invented readings", () => {
  for (const bytes of [[0, 100], [1, 100], [16, 90, 3], [16, 90]]) {
    handleHeartRatePacket(new DataView(Uint8Array.from(bytes).buffer));
  }
  assert.equal(telemetry.rrLog.length, 0);
  telemetry.fullRideLog.push({ elapsedSeconds: 1 });
  saveWorkoutCsv();
  assert.deepEqual(downloads.map((d) => d.name), ["Intervals_ride.csv"]);
});

test("rejections preserve zero, jumps and the existing streak rule without corrections", () => {
  handleHeartRatePacket(packet(640, 0, 1000, 1000, 1000, 1000, 1000, 65535));
  const rows = telemetry.rrLog;
  assert.deepEqual(rows.map((r) => r.rejected),
    [false, true, true, true, true, true, false, true]);
  assert.deepEqual(telemetry.beats.map((b) => b.rr), [625, 976.5625]);
  assert.equal(telemetry.beats[1].afterGap, true);
  assert.equal(telemetry.rejected.length, 6);
  assert.equal(rows[1].rr, 0);
  assert.equal(rows.at(-1).rr, 65535 * 1000 / 1024);
  for (const row of rows) {
    assert.equal(row.corrected, null);
    assert.equal(row.correctionApplied, false);
  }
  assert.match(serializeRrCsv(rows), /,0,,true,false,/);
});

test("reset clears full history and filter state, restarting packet IDs and timing", () => {
  handleHeartRatePacket(packet(600, 200));
  const before = new Date().getTime();
  resetRrData();
  assert.ok(telemetry.rrStartedAt >= before && telemetry.rrStartedAt <= new Date().getTime());
  assert.equal(telemetry.rrLog.length, 0);
  assert.equal(telemetry.beats.length, 0);
  assert.equal(telemetry.rejected.length, 0);
  assert.equal(telemetry.rejectStreak, 0);
  handleHeartRatePacket(packet(1100), telemetry.rrStartedAt);
  assert.equal(telemetry.rrLog[0].elapsedMs, 0);
  assert.equal(telemetry.rrLog[0].packetId, 1);
  assert.equal(telemetry.rrLog[0].rejected, false);
  assert.equal(telemetry.beats[0].afterGap, false);
  devices.hr.state = "idle";
  resetRrData();
  assert.equal(telemetry.rrStartedAt, null);
  devices.hr.state = "connecting";
  handleHeartRatePacket(packet(600));
  assert.equal(telemetry.rrLog[0].elapsedMs, null);
});

test("paired files stagger downloads, defer URL revoke, and RR-only retry leaves ride CSV unchanged", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  telemetry.fullRideLog.push({ elapsedSeconds: 1 });
  recordHeartRate(100, [600.25], start, "demo");
  saveWorkoutCsv();
  assert.deepEqual(downloads.map((d) => d.name), ["Intervals_ride.csv"]);
  assert.ok(resolveObjectURL(downloads[0].href));

  t.mock.timers.tick(399);
  assert.equal(downloads.length, 1);

  t.mock.timers.tick(1);
  assert.deepEqual(downloads.map((d) => d.name),
    ["Intervals_ride.csv", "Intervals_ride_rr.csv"]);
  assert.ok(resolveObjectURL(downloads[0].href));
  assert.ok(resolveObjectURL(downloads[1].href));

  t.mock.timers.tick(600);
  assert.equal(resolveObjectURL(downloads[0].href), undefined);
  assert.ok(resolveObjectURL(downloads[1].href));

  t.mock.timers.tick(400);
  assert.equal(resolveObjectURL(downloads[1].href), undefined);

  saveRrCsv();
  assert.deepEqual(downloads.map((d) => d.name),
    ["Intervals_ride.csv", "Intervals_ride_rr.csv", "Intervals_ride_rr.csv"]);
  assert.ok(resolveObjectURL(downloads[2].href));
  t.mock.timers.tick(1000);
  assert.equal(resolveObjectURL(downloads[2].href), undefined);

  assert.equal(await downloads[0].blob.text(), serializeRideCsv(telemetry.fullRideLog));
  const csv = await downloads[1].blob.text();
  assert.match(csv, /,600.25,,false,false,1,0,1,demo/);
  assert.equal(await downloads[2].blob.text(), csv);
});

test("the two CSVs reproduce DFA input despite shared times, rejects and later arrivals", (t) => {
  let now = start;
  t.mock.method(Date, "now", () => now);
  telemetry.hrvWindow = 60;
  for (let i = 0; i < 70; i++) {
    now = start + i * 1000;
    handleHeartRatePacket(packet(510 + i % 7, 150, 515 - i % 5), now);
    if (i === 58 || i === 69) {
      ride.seconds = i;
      recordHistorySample(now);
      handleHeartRatePacket(packet(525), now);
    }
  }
  const parse = (csv) => csv.trimEnd().split("\r\n").slice(1).map((line) => line.split(","));
  const beats = parse(serializeRrCsv(telemetry.rrLog));
  const samples = parse(serializeRideCsv(telemetry.fullRideLog));
  assert.equal(samples.length, 2);
  for (const [index, row] of samples.entries()) {
    assert.equal(row[18], "true");
    const accepted = beats.filter((b) => Number(b[8]) <= index && b[4] === "false");
    const input = accepted.slice(-Number(row[16])).map((b) => Number(b[2]));
    assert.equal(dfaAlpha1(input), Number(row[8]));
  }
});

test("live HRV expiry and a reconnect preserve the full ride's RR rows", (t) => {
  t.mock.method(Date, "now", () => start);
  handleHeartRatePacket(packet(640, 0), start);
  renderHrv(start + 301000);
  assert.equal(telemetry.beats.length, 0);
  assert.equal(telemetry.rejected.length, 0);
  assert.deepEqual(telemetry.rrLog.map((r) => r.rr), [625, 0]);
  devices.hr.state = "idle";
  handleHeartRatePacket(packet(641), start + 301001);
  assert.equal(telemetry.rrLog.length, 2);
  devices.hr.state = "connected";
  handleHeartRatePacket(packet(642), start + 302000);
  assert.equal(telemetry.rrLog.at(-1).packetId, 2);
  assert.equal(telemetry.rrLog.at(-1).elapsedMs, 302000);
});
