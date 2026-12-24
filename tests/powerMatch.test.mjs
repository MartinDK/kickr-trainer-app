import test from "node:test";
import assert from "node:assert/strict";
import {
  PowerMatch,
  activeSettings,
  getActiveErgOffset,
  powerMatch,
} from "../src/powerMatch.js";

function rideFixture(start = 0) {
  const pm = new PowerMatch();
  pm.enable(true);
  let time = start;
  function tick(command, pedal, extra = {}, dt = 1000) {
    const result = pm.sample({
      time,
      command,
      target: command,
      pedal,
      rawPedal: pedal,
      trainer: command,
      rawTrainer: command,
      cadence: 90,
      pedalAge: 100,
      trainerAge: 200,
      cadenceAge: 300,
      ...extra,
    });
    time += dt;
    return result;
  }
  function run(n, ...args) {
    return Array.from({ length: n }, () => tick(...args)).at(-1);
  }
  return { pm, tick, run };
}

test("two time windows establish a command point independently of target and trainer", () => {
  const { pm, run, tick } = rideFixture();
  const extra = { target: 195, trainer: 199, rawTrainer: 199 };
  assert.equal(run(27, 200, 190, extra).offset, null);
  assert.equal(tick(200, 190, extra).learned, true);
  assert.equal(run(14, 200, 190, extra).confidence, "none");
  const row = tick(200, 190, extra);
  assert.equal(row.learned, true);
  assert.equal(pm.profile.get(200).offset, 10);
  assert.equal(pm.profile.get(200).gap, 9);
  assert.equal(pm.profile.has(195), false);
  assert.equal(row.proposed, 197);
});

test("piecewise inverse, unsupported range, repeated intervals and small steps", () => {
  const { pm, run, tick } = rideFixture();
  run(60, 120, 114);
  run(90, 240, 216);
  assert.deepEqual(pm.estimate(165), { offset: 15, confidence: "high" });
  assert.deepEqual(pm.estimate(400), { offset: 0, confidence: "low" });
  assert.equal(tick(120, 114).proposed, 125);
  const old = run(70, 240, 216);
  assert.equal(old.proposed, 264);
  const up = tick(241, 217);
  assert.equal(up.proposed, 265);
  assert.ok(tick(240, 216).proposed < up.proposed);
  assert.equal(pm.points().length, 2);
  assert.equal(pm.profile.get(120).count, 3);
});

test("local drift adapts in either direction and earlier intervals survive", () => {
  const { pm, run } = rideFixture();
  run(60, 120, 118);
  run(43, 200, 190);
  run(15, 200, 186);
  const offset = pm.profile.get(200).offset;
  assert.ok(offset > 10 && offset < 12);
  run(75, 200, 194);
  assert.ok(pm.profile.get(200).offset < offset);
  assert.equal(pm.profile.get(120).offset, 2);
});

test("variable data has lower weight, older measurements yield to recent ones", () => {
  function learn(cv, time) {
    const { pm, run } = rideFixture();
    run(43, 200, 190);
    pm.learn({ command: 200, time }, { pedal: 186, trainer: 200, cv });
    return pm.profile.get(200).offset;
  }
  assert.equal(learn(0, 57000), 11);
  assert.ok(learn(0.04, 57000) < 11);
  assert.ok(learn(0, 1800000) > 11);
});

test("deadband, both signs, fractional steps and final integer limits", () => {
  for (const sign of [-1, 1]) {
    const { pm, run, tick } = rideFixture();
    const pedal = 103 - sign * 20;
    const first = run(43, 103, pedal);
    assert.equal(first.proposed, 103 + sign);
    assert.equal(pm.applied, 1.03 * sign);
    assert.equal(run(3, 103, pedal).proposed, first.proposed);
    assert.equal(tick(103, pedal).proposed, 103 + 2 * sign);
    const end = run(100, 103, pedal);
    assert.equal(end.saturated, true);
    assert.ok(Math.abs(end.offset - sign * 103 * 0.16) < 1e-10);
    assert.equal(end.proposed, 103 + 10 * sign);
    assert.ok(Math.abs(end.proposedPct) <= 10);
  }
  for (const pedal of [198, 200, 202]) {
    const { run } = rideFixture();
    assert.equal(run(100, 200, pedal).proposed, 200);
  }
});

test("continuous shallow ramps and partial windows never contribute", () => {
  const { pm, run, tick } = rideFixture();
  run(26, 150, 145);
  for (let i = 0; i < 120; i++) {
    const command = 150 + Math.floor(i / 40);
    assert.equal(tick(command, 145, { ramp: true }).reason, "ramp");
  }
  run(26, 152, 145);
  assert.equal(pm.profile.size, 0);
  run(2, 152, 145);
  assert.equal(pm.profile.size, 1);
  pm.reset();
  assert.equal(pm.points().length, 0);
  assert.equal(tick(152, 145).confidence, "none");
});

test("irregular observations use time coverage and discard pauses", () => {
  const { pm, run, tick } = rideFixture();
  run(50, 160, 150, {}, 500);
  assert.equal(pm.profile.size, 0);
  run(15, 160, 150, {}, 1300);
  assert.equal(pm.profile.get(160).count, 2);
  tick(160, 150, {}, 60000);
  assert.equal(tick(160, 150).reason, "sampling gap");
  assert.equal(run(15, 160, 150).learned, false);
  assert.equal(pm.profile.get(160).count, 2);
});

test("invalid telemetry freezes the proposal until a new stable window", () => {
  for (const extra of [
    { pedal: null },
    { pedal: NaN },
    { rawPedal: 0 },
    { trainer: 0 },
    { rawTrainer: Infinity },
    { cadence: 70 },
    { cadence: 0 },
    { cadenceAge: 3000 },
    { pedalAge: 4000 },
    { fault: "write failed" },
    { fault: "disconnected" },
    { fault: "workout paused" },
    { badPacket: true },
  ]) {
    const { pm, run, tick } = rideFixture();
    const before = run(46, 230, 210);
    const row = tick(230, 210, extra);
    assert.equal(row.valid, false, JSON.stringify(extra));
    assert.equal(row.proposed, before.proposed);
    assert.equal(run(16, 230, 210).proposed, before.proposed);
    assert.equal(pm.profile.get(230).count, 2);
    assert.ok(run(22, 230, 210).proposed > before.proposed);
  }
});

test("stopped trainer or pedal timestamps reject after two consecutive ticks", () => {
  for (const key of ["trainerAge", "pedalAge"]) {
    const { pm, run, tick } = rideFixture();
    run(45, 230, 210);
    tick(230, 210, { [key]: 0 });
    const first = tick(230, 210, { [key]: 1000 });
    assert.equal(first.valid, true, key);
    const second = tick(230, 210, { [key]: 2000 });
    assert.equal(second.valid, false, key);
    assert.equal(second.reason, "frozen timestamp", key);
    assert.equal(second.proposed, first.proposed);
    assert.equal(run(16, 230, 210).proposed, first.proposed);
    assert.equal(pm.profile.get(230).count, 2);
    assert.ok(run(22, 230, 210).proposed > first.proposed);
  }
});

test("5-minute ±10 ms trainer notification jitter keeps learning without frozen timestamp rejections", () => {
  const { pm, tick } = rideFixture(0);
  // Deterministic 1 Hz trainer notifications arriving with ±10 ms jitter
  // around each 1 s application tick, with no lost notifications.
  const notifications = Array.from(
    { length: 301 },
    (_, i) => i * 1000 + (i % 2 === 0 ? -10 : 10),
  );
  let lastSeen = -Infinity;
  let lastAge = null;
  let repeated = 0;
  let learned = 0;
  let frozenRejects = 0;
  for (let i = 0; i < 300; i++) {
    const now = i * 1000;
    for (const ts of notifications) {
      if (ts <= now) lastSeen = ts;
    }
    const trainerAge = now - lastSeen;
    if (lastAge !== null && trainerAge >= lastAge + 1000 - 0.5) repeated++;
    lastAge = trainerAge;
    const row = tick(230, 215, {
      trainer: 230,
      rawTrainer: 230,
      trainerAge,
      pedalAge: 100,
    });
    if (row.reason === "frozen timestamp") frozenRejects++;
    if (row.learned) learned++;
  }
  assert.ok(repeated > 0);
  assert.equal(frozenRejects, 0);
  assert.ok(learned >= 10, `expected multiple learning windows, got ${learned}`);
  assert.ok(pm.profile.get(230).count >= 2);
  assert.deepEqual(pm.estimate(230), { offset: 15, confidence: "low" });
});

test("2100–2107 pedal dropout cannot raise the proposal or enter the profile", () => {
  const event = [
    [211, 97],
    [205, 96],
    [193, 95],
    [124, 95],
    [134, 96],
    [147, 97],
    [216, 97],
    [213, 97],
  ];
  for (const smooth of [false, true]) {
    const { pm, run, tick } = rideFixture(2056000);
    const before = run(44, 230, 211, { cadence: 97 });
    const point = pm.profile.get(230);
    const recent = [211, 211, 211];
    for (const [rawPedal, cadence] of event) {
      recent.push(rawPedal);
      const pedal = smooth
        ? Math.round(recent.reduce((a, b) => a + b) / 4)
        : rawPedal;
      recent.shift();
      const sample = tick(230, pedal, { rawPedal, cadence });
      assert.equal(sample.proposed, before.proposed);
      assert.equal(sample.learned, false);
    }
    assert.equal(pm.profile.get(230), point);
  }
});

globalThis.document = {
  getElementById: (id) =>
    id === "terminalLog"
      ? null
      : {
          dataset: {},
          style: {},
          classList: { toggle() {} },
          setAttribute() {},
        },
  addEventListener() {},
};
const { devices, workout, telemetry, ride } = await import("../src/state.js");
const { applyWorkoutTarget, pauseWorkout, playWorkout, stopWorkout } =
  await import("../src/workout/workout.js");
const { renderPowerCorr, setPowerMatchState, syncPowerMatchControls } =
  await import("../src/ui/powerMatch.js");
const { generateDemoData, recordHistorySample } = await import(
  "../src/bluetooth.js"
);
const trainer = await import("../src/trainer.js");
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("workout writes are byte-identical with diagnostics on and off, including ramps", async () => {
  async function replay(enabled) {
    const writes = [];
    trainer.forgetTrainerWrites();
    powerMatch.reset();
    powerMatch.enable(enabled);
    Object.assign(devices.trainer, {
      state: "connected",
      demo: false,
      control: {
        properties: { write: true },
        async writeValueWithResponse(bytes) {
          writes.push([...bytes]);
        },
      },
    });
    devices.pedals.state = "connected";
    Object.assign(workout, {
      playing: true,
      lastSent: null,
      mode: "erg",
      unit: "watts",
      duration: 180,
      points: [
        [0, 200],
        [70, 200],
        [75, 205],
        [75, 140],
        [130, 140],
        [130, 200],
        [180, 200],
      ].map(([t, v]) => ({ t, v })),
    });
    telemetry.fullRideLog = [];
    for (let t = 0; t < 180; t++) {
      workout.elapsed = ride.seconds = t;
      applyWorkoutTarget();
      const now = 1000000 + t * 1000;
      for (const kind of ["trainer", "pedals"]) {
        telemetry.power[kind] = [
          { t: now, w: ride.target.value - (kind === "trainer" ? 0 : 12) },
        ];
        telemetry.cadence[kind] = { at: now, rpm: 92 };
      }
      recordHistorySample(now);
      await flush();
    }
    const rows = telemetry.fullRideLog;
    assert.equal(rows[0].ergCommand, null);
    assert.equal(rows[1].ergCommand, 200);
    assert.equal(rows[75].ergCommand, 204);
    if (enabled) {
      assert.ok(rows[65].matchCommand > 200);
      assert.equal(rows[70].matchRamp, true);
      assert.equal(rows[70].matchValid, false);
      assert.equal(rows[131].matchCommand, 208);
    } else assert.ok(rows.every((row) => row.matchState === "disabled"));
    return writes;
  }
  const baseline = await replay(false);
  assert.deepEqual(
    baseline,
    [200, 201, 202, 203, 204, 140, 200].map((w) => [0x42, w, 0]),
  );
  assert.deepEqual(await replay(true), baseline);
});

test("failed writes, rejections and reconnects never fabricate commands", async () => {
  const send = (watts) =>
    trainer.sendTrainerCommand(trainer.commands.erg(watts), "test");
  trainer.forgetTrainerWrites();
  devices.trainer.state = "connected";
  devices.trainer.control = {
    properties: { write: true },
    async writeValueWithResponse() {},
  };
  send(301.7);
  await flush();
  assert.equal(trainer.writeHistory.command, 302);
  devices.trainer.control.writeValueWithResponse = async () => {
    throw new Error("failed");
  };
  send(222);
  await flush();
  assert.equal(trainer.writeHistory.command, 302);
  assert.equal(trainer.writeHistory.fault, "write failed");
  devices.trainer.control.writeValueWithResponse = async () => {};
  send(210);
  trainer.noteRejection();
  await flush();
  assert.equal(trainer.writeHistory.fault, "trainer rejected command");
  send(240);
  trainer.forgetTrainerWrites();
  await flush();
  assert.equal(trainer.writeHistory.command, null);
  send(180);
  await flush();
  assert.equal(trainer.writeHistory.command, 180);
});

test("disable, non-ERG and reconnect discard partial windows but preserve the profile", () => {
  const { pm, run, tick } = rideFixture();
  run(56, 200, 190);
  const point = pm.profile.get(200);
  pm.enable(false);
  assert.equal(tick(200, 190).state, "disabled");
  pm.enable(true);
  assert.equal(tick(200, 190, { target: null }).reason, "no ERG target");
  assert.equal(tick(null, null, { target: 200 }).reason, "no ERG write");
  assert.equal(run(20, 200, 190).learned, false);
  pm.restart();
  assert.equal(run(26, 200, 190).learned, false);
  assert.equal(pm.profile.get(200), point);
  assert.equal(run(2, 200, 190).learned, true);
  assert.equal(pm.profile.get(200).count, 3);
});

test("reject high window variability and ambiguous inverse segments", () => {
  const { pm, run, tick } = rideFixture();
  for (let i = 0; i < 28; i++) {
    const row = tick(200, 190, { trainer: i % 2 ? 218 : 182 });
    if (i === 27) assert.equal(row.reason, "unstable window");
  }
  assert.equal(pm.profile.size, 0);
  run(60, 200, 198);
  run(60, 210, 190);
  assert.deepEqual(pm.estimate(195), { offset: 0, confidence: "low" });
});

test("raw coasting packet hidden by averaging suspends the logged sample", async () => {
  powerMatch.reset();
  powerMatch.enable(true);
  devices.trainer.state = devices.pedals.state = "connected";
  devices.trainer.control = {
    properties: { write: true },
    async writeValueWithResponse() {},
  };
  trainer.sendTrainerCommand(trainer.commands.erg(200), "test");
  await flush();
  ride.target = { kind: "erg", value: 200 };
  ride.targetSource = "manual";
  ride.seconds = 100;
  const now = 100000;
  telemetry.power.trainer = [{ t: now, w: 200 }];
  telemetry.power.pedals = Array.from({ length: 12 }, (_, i) => ({
    t: now - (11 - i) * 250,
    w: i === 3 ? 0 : 204,
  }));
  telemetry.cadence.pedals = { rpm: 92, at: now };
  recordHistorySample(now);
  const row = telemetry.fullRideLog.at(-1);
  assert.equal(row.pedals, 187);
  assert.equal(row.rawPedal, 204);
  assert.equal(row.matchBadPacket, true);
  assert.equal(row.matchReason, "power outlier");
  assert.equal(row.matchValid, false);
});

test("diagnostic panel separates measured watts, estimate and rounded proposal", async (t) => {
  const { renderPowerMatch } = await import("../src/ui/powerMatch.js");
  const element = () => ({
    children: [],
    append(...items) {
      this.children.push(...items);
    },
    replaceChildren(...items) {
      this.children = items;
    },
  });
  const panel = {
    diagnosticsPanel: { open: true },
    matchDetails: element(),
    matchReadings: element(),
    matchRows: element(),
  };
  t.mock.method(document, "getElementById", (id) => panel[id]);
  document.createElement = element;
  t.after(() => {
    delete document.createElement;
  });
  devices.trainer.state = devices.pedals.state = "connected";
  powerMatch.reset();
  powerMatch.enable(true);
  for (const time of [27000, 42000]) {
    powerMatch.learn(
      { command: 200, time },
      { pedal: 188, trainer: 199, cv: 0 },
    );
  }
  telemetry.fullRideLog = [
    {
      matchEnabled: true,
      matchState: "tracking",
      target: 200,
      ergCommand: 200,
      trainer: 199,
      pedals: 188,
      matchOffset: 12,
      matchCommand: 202,
      matchConfidence: "low",
    },
  ];
  renderPowerMatch();
  const byLabel = () =>
    Object.fromEntries(
      panel.matchReadings.children.map((tile) => [
        tile.children[0].textContent,
        tile.children[1].textContent,
      ]),
    );
  assert.deepEqual(byLabel(), {
    Mode: "Passive",
    State: "tracking",
    "Raw target": "200 W",
    "Sent ERG": "200 W",
    Trainer: "199 W",
    Pedals: "188 W",
    "Passive est.": "12.0 W",
    "Applied offset": "0 W (passive)",
    "Proposed ERG": "202 W",
    Confidence: "low",
    "Active gate": "passive",
    Reason: "—",
  });
  assert.deepEqual(
    panel.matchRows.children[0].children.map((cell) => cell.textContent),
    [200, "188.0", "12.0", "11.0", "Established (2)"],
  );

  powerMatch.setActive(true);
  telemetry.fullRideLog = [
    {
      matchEnabled: true,
      matchActive: true,
      matchState: "tracking",
      target: 200,
      matchRawTarget: 200,
      matchSentTarget: 212,
      ergCommand: 212,
      trainer: 212,
      pedals: 200,
      matchOffset: 12,
      matchAppliedOffset: 12,
      matchCommand: 212,
      matchConfidence: "high",
      matchActiveReason: "active",
    },
  ];
  renderPowerMatch();
  assert.deepEqual(byLabel(), {
    Mode: "Active",
    State: "tracking",
    "Raw target": "200 W",
    "Sent ERG": "212 W",
    Trainer: "212 W",
    Pedals: "200 W",
    "Passive est.": "12.0 W",
    "Applied offset": "+12 W",
    "Proposed ERG": "212 W",
    Confidence: "high",
    "Active gate": "active",
    Reason: "—",
  });

  powerMatch.enable(false);
  renderPowerMatch();
  assert.equal(panel.matchDetails.hidden, true);
});

test("demo mode learns from simulated ERG writes without Bluetooth writes and resets on mode switch", () => {
  const bluetoothWrites = [];
  trainer.forgetTrainerWrites();
  powerMatch.reset();
  powerMatch.enable(true);
  Object.assign(devices.trainer, {
    state: "connected",
    demo: true,
    control: {
      properties: { write: true },
      async writeValueWithResponse(bytes) {
        bluetoothWrites.push([...bytes]);
      },
      async writeValueWithoutResponse(bytes) {
        bluetoothWrites.push([...bytes]);
      },
    },
  });
  Object.assign(devices.pedals, {
    state: "connected",
    demo: true,
  });
  ride.target = { kind: "erg", value: 200 };
  ride.targetSource = "manual";
  telemetry.fullRideLog = [];

  // Observe the transition into demo mode before sending the demo ERG command.
  recordHistorySample(199000);

  assert.equal(
    trainer.sendTrainerCommand(trainer.commands.erg(200), "ERG 200 W"),
    true,
  );
  assert.equal(bluetoothWrites.length, 0);
  assert.equal(trainer.writeHistory.command, 200);
  assert.equal(trainer.writeHistory.fault, null);

  for (let t = 0; t < 60; t++) {
    ride.seconds = t;
    const now = 200000 + t * 1000;
    telemetry.power.trainer = [{ t: now, w: 200 }];
    telemetry.power.pedals = [{ t: now, w: 204 }]; // +2% demo pedal bias
    telemetry.cadence.pedals = { rpm: 90, at: now };
    recordHistorySample(now);
  }

  const demoRow = telemetry.fullRideLog.at(-1);
  assert.equal(demoRow.ergCommand, 200);
  assert.equal(demoRow.matchFault, null);
  assert.equal(demoRow.matchValid, true);
  assert.ok(demoRow.matchOffset < 0, `expected negative offset, got ${demoRow.matchOffset}`);
  assert.equal(powerMatch.points().length, 1);
  assert.equal(bluetoothWrites.length, 0);

  // Switch demo -> real: profile and writeHistory must reset automatically
  devices.trainer.demo = false;
  devices.pedals.demo = false;
  ride.seconds = 60;
  const switchNow = 260000;
  telemetry.power.trainer = [{ t: switchNow, w: 200 }];
  telemetry.power.pedals = [{ t: switchNow, w: 200 }];
  telemetry.cadence.pedals = { rpm: 90, at: switchNow };
  recordHistorySample(switchNow);

  const realRow = telemetry.fullRideLog.at(-1);
  assert.equal(powerMatch.points().length, 0);
  assert.equal(trainer.writeHistory.command, null);
  assert.equal(realRow.ergCommand, null);
  assert.equal(realRow.matchOffset, null);
  assert.equal(bluetoothWrites.length, 0);

  // Restore demo -> real clean state for subsequent tests if any
  devices.trainer.demo = false;
  devices.pedals.demo = false;
});

test("steady 150 W demo mode leaves transition, learns, and tracks past 60 s even when Date.now advances mid-tick", (t) => {
  const realDateNow = Date.now;
  const realRandom = Math.random;
  t.after(() => {
    Date.now = realDateNow;
    Math.random = realRandom;
    devices.trainer.demo = false;
    devices.pedals.demo = false;
    devices.hr.state = "idle";
    devices.hr.demo = false;
  });

  // Deterministic zero-noise demo readings (trainer = 150 W, pedals = 153 W).
  Math.random = () => 0.5;

  trainer.forgetTrainerWrites();
  powerMatch.reset();
  powerMatch.enable(true);
  Object.assign(devices.trainer, {
    state: "connected",
    demo: true,
    control: null,
  });
  Object.assign(devices.pedals, { state: "connected", demo: true });
  Object.assign(devices.hr, { state: "idle", demo: false });
  ride.target = { kind: "erg", value: 150 };
  ride.targetSource = "manual";
  telemetry.power.trainer = [];
  telemetry.power.pedals = [];
  telemetry.cadence.trainer = null;
  telemetry.cadence.pedals = null;
  telemetry.fullRideLog = [];

  // Observe transition into demo mode, then issue simulated 150 W ERG write.
  ride.seconds = 0;
  recordHistorySample(299000);
  powerMatch.reset();
  assert.equal(
    trainer.sendTrainerCommand(trainer.commands.erg(150), "ERG 150 W"),
    true,
  );
  telemetry.fullRideLog = [];

  for (let s = 0; s <= 65; s++) {
    ride.seconds = s;
    const tickNow = 300000 + s * 1000;
    // Simulate accelerated test-mode Date.now() ticking forward during generateDemoData().
    Date.now = () => tickNow + 5;
    generateDemoData(tickNow);
    recordHistorySample(tickNow);
  }

  const rows = telemetry.fullRideLog;
  // Initial 12 s hold is transition.
  assert.equal(rows[0].matchState, "suspended");
  assert.equal(rows[0].matchReason, "transition");
  // After 12 s hold, leaves transition and enters learning.
  assert.equal(rows[12].matchState, "learning");
  assert.equal(rows[12].matchReason, null);
  assert.equal(rows[12].pedalAge, 0);
  assert.equal(rows[12].trainerAge, 0);
  assert.equal(rows[12].cadenceAge, 0);
  // By t = 60 s, two 15 s windows have been learned -> tracking with negative offset (~-3 W).
  assert.equal(rows[60].matchState, "tracking");
  assert.equal(rows[60].matchReason, null);
  assert.equal(rows[60].ergCommand, 150);
  assert.equal(rows[60].pedals, 153);
  assert.ok(
    rows[60].matchOffset < 0,
    `expected negative offset at t=60s, got ${rows[60].matchOffset}`,
  );
  assert.equal(rows[65].matchState, "tracking");
});

// ============================================================
// Phase 2: Active ERG Compensation
// ============================================================

test("active ERG offset returns 0 W when off, passive, learning, suspended, stale, or low conf", () => {
  const { pm, run, tick } = rideFixture(0);

  // Off
  pm.enable(false);
  let res = pm.getActiveErgOffset(200, 1000);
  assert.equal(res.appliedOffset, 0);
  assert.equal(res.sentTarget, 200);
  assert.equal(res.reason, "off");

  // Passive (enabled = true, active = false)
  pm.enable(true);
  run(60, 200, 190);
  res = pm.getActiveErgOffset(200, 59000);
  assert.equal(res.appliedOffset, 0);
  assert.equal(res.sentTarget, 200);
  assert.equal(res.reason, "passive");

  // Learning (active = true, profile not yet established)
  const fresh = rideFixture(0);
  fresh.pm.setActive(true);
  fresh.run(20, 200, 190); // still in learning (< 2 windows)
  res = fresh.pm.getActiveErgOffset(200, 19000);
  assert.equal(res.appliedOffset, 0);
  assert.equal(res.sentTarget, 200);
  assert.equal(res.reason, "learning");

  // Suspended (transition on target change)
  pm.setActive(true);
  run(60, 200, 190);
  // Confirm tracking first
  assert.equal(pm.lastSample.state, "tracking");
  res = pm.getActiveErgOffset(200, 119000);
  assert.equal(res.appliedOffset, 1); // slews +1 W from 0
  // Target jump triggers transition -> fail safe to 0 W immediately
  const trans = tick(200, 190, { target: 250 });
  assert.equal(trans.state, "suspended");
  assert.equal(trans.reason, "transition");
  res = pm.getActiveErgOffset(250, 120000);
  assert.equal(res.appliedOffset, 0);
  assert.equal(res.sentTarget, 250);
  assert.equal(res.reason, "transition");

  // Stale (now > lastSampleAt + maxAge)
  const staleFixture = rideFixture(0);
  staleFixture.pm.setActive(true);
  staleFixture.run(60, 200, 190);
  const activeStep = staleFixture.pm.getActiveErgOffset(200, 59000);
  assert.equal(activeStep.appliedOffset, 1);
  // Advance wall clock by 5 s without new samples -> stale -> fail safe to 0 W
  const staleRes = staleFixture.pm.getActiveErgOffset(200, 64000);
  assert.equal(staleRes.appliedOffset, 0);
  assert.equal(staleRes.sentTarget, 200);
  assert.equal(staleRes.reason, "stale");
  assert.equal(staleFixture.pm.activeApplied, 0);

  // Low confidence (extrapolating far from learned target)
  const lowConf = rideFixture(0);
  lowConf.pm.setActive(true);
  lowConf.run(60, 150, 140);
  const farRes = lowConf.pm.getActiveErgOffset(240, 59000);
  assert.equal(farRes.appliedOffset, 0);
  assert.equal(farRes.sentTarget, 240);
  assert.equal(farRes.reason, "low conf");
});

test("active ERG offset applies positive (real-like) and negative (demo-like) offsets with integer rounding", () => {
  // Real-like: trainer 200 W, pedals 190 W -> +10 W offset -> sentTarget converges to 210 W
  const real = rideFixture(0);
  real.pm.setActive(true);
  real.run(60, 200, 190);
  let last;
  for (let s = 0; s < 15; s++) {
    last = real.pm.getActiveErgOffset(200, 59000 + s * 1000);
    real.pm.lastSampleAt = 59000 + s * 1000;
  }
  assert.equal(last.appliedOffset, 10);
  assert.equal(last.sentTarget, 210);
  assert.equal(Number.isInteger(last.sentTarget), true);
  assert.equal(last.reason, "active");

  // Demo-like: trainer 150 W, pedals 153 W -> -3 W offset -> sentTarget converges to 147 W
  const demoPm = rideFixture(0);
  demoPm.pm.setActive(true);
  demoPm.run(60, 150, 153);
  for (let s = 0; s < 5; s++) {
    last = demoPm.pm.getActiveErgOffset(150, 59000 + s * 1000);
    demoPm.pm.lastSampleAt = 59000 + s * 1000;
  }
  assert.equal(last.appliedOffset, -3);
  assert.equal(last.sentTarget, 147);
  assert.equal(Number.isInteger(last.sentTarget), true);

  // Fractional raw target and fractional offset round to safe integer watts
  const frac = rideFixture(0);
  frac.pm.setActive(true);
  frac.run(60, 150, 152.4); // offset = -2.4 W
  for (let s = 0; s < 5; s++) {
    last = frac.pm.getActiveErgOffset(150, 59000 + s * 1000);
    frac.pm.lastSampleAt = 59000 + s * 1000;
  }
  assert.equal(last.sentTarget, 148);
  assert.equal(last.appliedOffset, -2);
  assert.equal(Number.isInteger(last.sentTarget), true);
});

test("active ERG offset hard clamps at ±25 W, caps ±15% on low targets, and slew-rate limits jumps", () => {
  // Hard clamp +25 W at 200 W (raw offset +32 W > 25 W, 15% of 200 = 30 W)
  const high = rideFixture(0);
  high.pm.setActive(true);
  high.run(60, 200, 165); // offset capped internally at 32 W -> active hard clamp at 25 W

  // Verify slew-rate limit on sudden jump: max 1 W/s (and max 2 W per write on large dt)
  const step1 = high.pm.getActiveErgOffset(200, 59000);
  assert.equal(step1.appliedOffset, 1);
  assert.equal(step1.clamped, true);
  assert.equal(step1.reason, "clamped");

  high.pm.lastSampleAt = 60000;
  const step2 = high.pm.getActiveErgOffset(200, 60000);
  assert.equal(step2.appliedOffset, 2);

  // Even if 10s elapsed since last write, a single write is capped at maxSlewPerWrite (2 W)
  high.pm.lastSampleAt = 70000;
  const stepJump = high.pm.getActiveErgOffset(200, 70000);
  assert.equal(stepJump.appliedOffset, 2 + activeSettings.maxSlewPerWrite);

  // Converge fully to +25 W hard clamp
  let settled;
  for (let s = 1; s <= 30; s++) {
    const t = 70000 + s * 1000;
    high.pm.lastSampleAt = t;
    settled = high.pm.getActiveErgOffset(200, t);
  }
  assert.equal(settled.appliedOffset, 25);
  assert.equal(settled.sentTarget, 225);
  assert.equal(settled.clamped, true);
  assert.equal(settled.reason, "clamped");

  // Hard clamp -25 W at 200 W
  const neg = rideFixture(0);
  neg.pm.setActive(true);
  neg.run(60, 200, 235);
  for (let s = 0; s < 30; s++) {
    const t = 59000 + s * 1000;
    neg.pm.lastSampleAt = t;
    settled = neg.pm.getActiveErgOffset(200, t);
  }
  assert.equal(settled.appliedOffset, -25);
  assert.equal(settled.sentTarget, 175);
  assert.equal(settled.clamped, true);

  // Relative ±15% cap on low-power recovery interval (100 W -> max ±15 W)
  const low = rideFixture(0);
  low.pm.setActive(true);
  low.run(60, 100, 84); // 16 W offset > 15% of 100 W (15 W)
  for (let s = 0; s < 20; s++) {
    const t = 59000 + s * 1000;
    low.pm.lastSampleAt = t;
    settled = low.pm.getActiveErgOffset(100, t);
  }
  assert.equal(settled.appliedOffset, 15);
  assert.equal(settled.sentTarget, 115);
  assert.equal(settled.clamped, true);
});

test("active ERG compensation resets on demo <-> real mode switch", (t) => {
  const realDateNow = Date.now;
  const realRandom = Math.random;
  t.after(() => {
    Date.now = realDateNow;
    Math.random = realRandom;
    powerMatch.enable(false);
    devices.trainer.demo = false;
    devices.pedals.demo = false;
  });

  Math.random = () => 0.5;
  trainer.forgetTrainerWrites();
  powerMatch.reset();
  powerMatch.enable(true);
  powerMatch.setActive(true);
  Object.assign(devices.trainer, {
    state: "connected",
    demo: true,
    control: null,
  });
  Object.assign(devices.pedals, { state: "connected", demo: true });
  ride.target = { kind: "erg", value: 150 };
  ride.targetSource = "manual";
  telemetry.power.trainer = [];
  telemetry.power.pedals = [];
  telemetry.cadence.trainer = null;
  telemetry.cadence.pedals = null;
  telemetry.fullRideLog = [];

  ride.seconds = 0;
  recordHistorySample(400000);
  powerMatch.reset();
  powerMatch.setActive(true);
  trainer.sendTrainerCommand(trainer.commands.erg(150), "ERG 150 W", {
    now: 400000,
  });
  telemetry.fullRideLog = [];

  for (let s = 0; s <= 55; s++) {
    ride.seconds = s;
    const now = 401000 + s * 1000;
    Date.now = () => now;
    generateDemoData(now);
    recordHistorySample(now);
  }
  assert.equal(trainer.writeHistory.sentTarget, 147);
  assert.equal(powerMatch.activeApplied, -3);

  // Switch demo -> real: active slew/offset state, profile, and writeHistory must reset
  devices.trainer.demo = false;
  devices.pedals.demo = false;
  const switchNow = 457000;
  Date.now = () => switchNow;
  ride.seconds = 56;
  telemetry.power.trainer = [{ t: switchNow, w: 150 }];
  telemetry.power.pedals = [{ t: switchNow, w: 150 }];
  telemetry.cadence.pedals = { rpm: 90, at: switchNow };
  recordHistorySample(switchNow);

  assert.equal(powerMatch.points().length, 0);
  assert.equal(powerMatch.activeApplied, 0);
  assert.equal(powerMatch.activeLastAt, null);
  assert.equal(trainer.writeHistory.command, null);
  assert.equal(trainer.writeHistory.sentTarget, null);
  assert.equal(getActiveErgOffset(150, switchNow).appliedOffset, 0);
});

test("closed-loop demo convergence at 150 W smoothly converges sentTarget to 147 W and pedals to 150 W without oscillation", (t) => {
  const realDateNow = Date.now;
  const realRandom = Math.random;
  t.after(() => {
    Date.now = realDateNow;
    Math.random = realRandom;
    powerMatch.enable(false);
    devices.trainer.demo = false;
    devices.pedals.demo = false;
    devices.hr.state = "idle";
    devices.hr.demo = false;
  });

  Math.random = () => 0.5;
  const bluetoothWrites = [];
  trainer.forgetTrainerWrites();
  powerMatch.reset();
  powerMatch.enable(true);
  powerMatch.setActive(true);
  Object.assign(devices.trainer, {
    state: "connected",
    demo: true,
    control: {
      properties: { write: true },
      async writeValueWithResponse(bytes) {
        bluetoothWrites.push([...bytes]);
      },
      async writeValueWithoutResponse(bytes) {
        bluetoothWrites.push([...bytes]);
      },
    },
  });
  Object.assign(devices.pedals, { state: "connected", demo: true });
  Object.assign(devices.hr, { state: "idle", demo: false });
  ride.target = { kind: "erg", value: 150 };
  ride.targetSource = "manual";
  telemetry.power.trainer = [];
  telemetry.power.pedals = [];
  telemetry.cadence.trainer = null;
  telemetry.cadence.pedals = null;
  telemetry.fullRideLog = [];

  // Enter demo mode, then issue initial 150 W ERG command
  ride.seconds = 0;
  recordHistorySample(500000);
  powerMatch.reset();
  powerMatch.setActive(true);
  assert.equal(
    trainer.sendTrainerCommand(trainer.commands.erg(150), "ERG 150 W", {
      now: 500000,
    }),
    true,
  );
  telemetry.fullRideLog = [];

  const sentSeries = [];
  for (let s = 0; s <= 110; s++) {
    ride.seconds = s;
    const now = 501000 + s * 1000;
    Date.now = () => now;
    generateDemoData(now);
    recordHistorySample(now);
    sentSeries.push(trainer.writeHistory.sentTarget);
  }

  // Zero real BLE writes in demo mode
  assert.equal(bluetoothWrites.length, 0);

  // During initial transition + learning (t = 0..40), sentTarget stays 150 W
  assert.equal(sentSeries[0], 150);
  assert.equal(sentSeries[25], 150);

  // Smooth monotonic convergence from 150 -> 149 -> 148 -> 147 (no jumps > 1 W, no overshoot)
  for (let i = 1; i < sentSeries.length; i++) {
    const step = sentSeries[i] - sentSeries[i - 1];
    assert.ok(
      Math.abs(step) <= 1,
      `expected smooth <= 1 W step at t=${i}, got ${sentSeries[i - 1]} -> ${sentSeries[i]}`,
    );
    assert.ok(
      sentSeries[i] >= 147 && sentSeries[i] <= 150,
      `sentTarget out of [147, 150] at t=${i}: ${sentSeries[i]}`,
    );
  }

  // Settled steady-state from t = 60..110: sentTarget = 147 W, pedals = 150 W, rawTarget = 150 W, no oscillation
  const rows = telemetry.fullRideLog;
  for (let s = 60; s <= 110; s++) {
    assert.equal(rows[s].target, 150);
    assert.equal(rows[s].matchRawTarget, 150);
    assert.equal(rows[s].matchSentTarget, 147);
    assert.equal(rows[s].matchAppliedOffset, -3);
    assert.equal(rows[s].pedals, 150);
    assert.equal(rows[s].trainer, 147);
    assert.equal(rows[s].matchState, "tracking");
  }
  assert.equal(trainer.writeHistory.rawTarget, 150);
  assert.equal(trainer.writeHistory.sentTarget, 147);
  assert.equal(trainer.writeHistory.appliedOffset, -3);
  // Profile learns command=147 (pedal≈150, offset≈-3) without double-counting
  const p147 = powerMatch.profile.get(147);
  assert.ok(p147 && p147.count >= 2);
  assert.ok(Math.abs(p147.offset - -3) < 0.25);
  assert.equal(Math.round(rows[110].matchOffset), -3);
});

test("async real BLE activeAdjust write pending holds offset without resetting trackingTarget or activeApplied", async (t) => {
  const realDateNow = Date.now;
  t.after(() => {
    Date.now = realDateNow;
    powerMatch.enable(false);
    devices.trainer.demo = false;
    devices.pedals.demo = false;
    devices.trainer.state = "idle";
    devices.pedals.state = "idle";
    devices.trainer.control = null;
  });

  let releaseWrite = null;
  t.after(() => releaseWrite?.()); // never leave the shared write queue blocked
  const writes = [];
  trainer.forgetTrainerWrites();
  powerMatch.reset();
  powerMatch.enable(true);
  powerMatch.setActive(true);
  Object.assign(devices.trainer, {
    state: "connected",
    demo: false,
    control: {
      properties: { write: true },
      writeValueWithResponse(bytes) {
        writes.push([...bytes]);
        return new Promise((resolve) => {
          releaseWrite = resolve;
        });
      },
    },
  });
  Object.assign(devices.pedals, { state: "connected", demo: false });
  ride.target = { kind: "erg", value: 200 };
  ride.targetSource = "manual";
  telemetry.power.trainer = [];
  telemetry.power.pedals = [];
  telemetry.cadence.trainer = null;
  telemetry.cadence.pedals = null;
  telemetry.fullRideLog = [];

  // Initial manual ERG 200 W write completes immediately
  let now = 600000;
  Date.now = () => now;
  trainer.sendTrainerCommand(trainer.commands.erg(200), "ERG 200 W", { now });
  await flush();
  releaseWrite();
  releaseWrite = null;
  await flush();
  assert.equal(trainer.writeHistory.command, 200);
  assert.equal(trainer.writeHistory.pending, 0);

  // Establish command=200 -> pedal=190 (+10 W offset) over 45 s
  for (let s = 0; s < 45; s++) {
    ride.seconds = s;
    now = 601000 + s * 1000;
    Date.now = () => now;
    telemetry.power.trainer = [{ t: now, w: 200 }];
    telemetry.power.pedals = [{ t: now, w: 190 }];
    telemetry.cadence.pedals = { rpm: 90, at: now };
    recordHistorySample(now);
    await flush();
    if (releaseWrite) {
      const done = releaseWrite;
      releaseWrite = null;
      done();
      await flush();
    }
  }

  // Trigger an activeAdjust write and leave it pending across the next 1 Hz tick
  const prevWrites = writes.length;
  ride.seconds = 45;
  now = 646000;
  Date.now = () => now;
  const currentCmd = trainer.writeHistory.command;
  telemetry.power.trainer = [{ t: now, w: currentCmd }];
  telemetry.power.pedals = [{ t: now, w: currentCmd - 10 }];
  telemetry.cadence.pedals = { rpm: 90, at: now };
  recordHistorySample(now);
  await flush();

  assert.equal(writes.length, prevWrites + 1);
  assert.equal(trainer.writeHistory.pending, 1);
  assert.equal(trainer.writeHistory.pendingActiveAdjust, true);
  const appliedBeforePending = powerMatch.activeApplied;
  assert.ok(appliedBeforePending > 0);

  // Next tick arrives while BLE write is STILL pending: must hold, not reset
  ride.seconds = 46;
  now = 647000;
  Date.now = () => now;
  telemetry.power.trainer = [{ t: now, w: currentCmd }];
  telemetry.power.pedals = [{ t: now, w: currentCmd - 10 }];
  telemetry.cadence.pedals = { rpm: 90, at: now };
  recordHistorySample(now);

  const pendingRow = telemetry.fullRideLog.at(-1);
  assert.equal(powerMatch.trackingTarget, 200);
  assert.equal(powerMatch.activeApplied, appliedBeforePending);
  assert.equal(pendingRow.matchActiveReason, "hold (write pending)");
  assert.equal(pendingRow.matchAppliedOffset, Math.round(appliedBeforePending));
  assert.equal(writes.length, prevWrites + 1); // no duplicate or 0 W write-back

  // Resolve BLE write: next tick resumes tracking and slews forward cleanly
  releaseWrite();
  releaseWrite = null;
  await flush();
  assert.equal(trainer.writeHistory.pending, 0);
  assert.equal(trainer.writeHistory.pendingActiveAdjust, false);

  ride.seconds = 47;
  now = 648000;
  Date.now = () => now;
  const nextCmd = trainer.writeHistory.command;
  telemetry.power.trainer = [{ t: now, w: nextCmd }];
  telemetry.power.pedals = [{ t: now, w: nextCmd - 10 }];
  telemetry.cadence.pedals = { rpm: 90, at: now };
  recordHistorySample(now);

  const resumedRow = telemetry.fullRideLog.at(-1);
  assert.equal(resumedRow.matchState, "tracking");
  assert.equal(resumedRow.matchActiveReason, "active");
  assert.equal(powerMatch.activeApplied, appliedBeforePending + 1);
});

test("transient pedal excursion and unstable window hold activeApplied instead of dropping to 0 W", () => {
  const { pm, run, tick } = rideFixture(0);
  pm.setActive(true);
  run(60, 200, 190);

  // Converge active offset to +10 W (sentTarget = 210 W)
  let t = 59000;
  for (let i = 0; i < 10; i++) {
    t += 1000;
    pm.lastSampleAt = t;
    pm.getActiveErgOffset(200, t);
  }
  assert.equal(pm.activeApplied, 10);

  // Single-tick pedal excursion (> 7.5% from 5-sample median): suspends learning, holds +10 W
  const excSample = tick(200, 190, { rawPedal: 165 });
  assert.equal(excSample.state, "suspended");
  assert.equal(excSample.reason, "pedal excursion");
  let comp = pm.getActiveErgOffset(200, pm.lastSampleAt);
  assert.equal(comp.appliedOffset, 10);
  assert.equal(comp.sentTarget, 210);
  assert.equal(comp.reason, "hold (pedal excursion)");

  // During 3 s smoothing transition and 15 s window refill, stays held at +10 W (never 0 W)
  for (let s = 0; s < 18; s++) {
    tick(200, 190);
    comp = pm.getActiveErgOffset(200, pm.lastSampleAt);
    assert.equal(comp.appliedOffset, 10);
    assert.equal(comp.sentTarget, 210);
  }
  assert.equal(pm.lastSample.state, "tracking");
  assert.equal(comp.reason, "active");

  // Unstable window (cv > 5%) also holds +10 W instead of zeroing
  let unstableSeen = false;
  for (let i = 0; i < 20; i++) {
    const row = tick(200, 190, { trainer: i % 2 ? 218 : 182 });
    comp = pm.getActiveErgOffset(200, pm.lastSampleAt);
    assert.equal(comp.appliedOffset, 10);
    assert.equal(comp.sentTarget, 210);
    if (row.reason === "unstable window") {
      unstableSeen = true;
      assert.equal(comp.reason, "hold (unstable window)");
    }
  }
  assert.equal(unstableSeen, true);
});

test("tick gap > maxAge, write failure, and target change still hard-fail activeApplied to 0 W", () => {
  // 1. Write failure hard-fails to 0 W
  const wf = rideFixture(0);
  wf.pm.setActive(true);
  wf.run(60, 200, 190);
  for (let i = 0; i < 5; i++) {
    wf.pm.lastSampleAt = 59000 + i * 1000;
    wf.pm.getActiveErgOffset(200, wf.pm.lastSampleAt);
  }
  assert.equal(wf.pm.activeApplied, 5);
  wf.tick(200, 190, { fault: "write failed" });
  const failRes = wf.pm.getActiveErgOffset(200, wf.pm.lastSampleAt);
  assert.equal(failRes.appliedOffset, 0);
  assert.equal(failRes.sentTarget, 200);
  assert.equal(failRes.reason, "write failed");
  assert.equal(wf.pm.activeApplied, 0);

  // 2. Tick gap (now - lastSampleAt > maxAge) hard-fails to 0 W
  const stale = rideFixture(0);
  stale.pm.setActive(true);
  stale.run(60, 200, 190);
  for (let i = 0; i < 5; i++) {
    stale.pm.lastSampleAt = 59000 + i * 1000;
    stale.pm.getActiveErgOffset(200, stale.pm.lastSampleAt);
  }
  assert.equal(stale.pm.activeApplied, 5);
  const staleRes = stale.pm.getActiveErgOffset(200, stale.pm.lastSampleAt + 3000);
  assert.equal(staleRes.appliedOffset, 0);
  assert.equal(staleRes.sentTarget, 200);
  assert.equal(staleRes.reason, "stale");
  assert.equal(stale.pm.activeApplied, 0);

  // 3. Target change hard-fails to 0 W on transition
  const tc = rideFixture(0);
  tc.pm.setActive(true);
  tc.run(60, 200, 190);
  for (let i = 0; i < 5; i++) {
    tc.pm.lastSampleAt = 59000 + i * 1000;
    tc.pm.getActiveErgOffset(200, tc.pm.lastSampleAt);
  }
  assert.equal(tc.pm.activeApplied, 5);
  tc.tick(200, 190, { target: 250 });
  const tcRes = tc.pm.getActiveErgOffset(250, tc.pm.lastSampleAt);
  assert.equal(tcRes.appliedOffset, 0);
  assert.equal(tcRes.sentTarget, 250);
  assert.equal(tcRes.reason, "transition");
  assert.equal(tc.pm.activeApplied, 0);
});

test("1 W adjacent-command noise reversal and small target shift stay compensated while far extrapolation stays low conf", () => {
  // Adjacent 1 W commands with tiny pedal noise reversal (pedal(210) <= 200 <= pedal(209))
  const rev = rideFixture(0);
  rev.pm.setActive(true);
  rev.run(60, 200, 190);
  for (const time of [70000, 85000]) {
    rev.pm.learn({ command: 209, time }, { pedal: 200.5, trainer: 209, cv: 0 });
  }
  for (const time of [100000, 115000]) {
    rev.pm.learn({ command: 210, time }, { pedal: 199.8, trainer: 210, cv: 0 });
  }
  const revDetail = rev.pm.estimateDetail(200);
  assert.equal(revDetail.local, true);
  assert.ok(revDetail.offset > 8 && revDetail.offset < 11);
  const revActive = rev.pm.getActiveErgOffset(200, rev.pm.lastSampleAt);
  assert.equal(revActive.reason, "active");
  assert.equal(revActive.appliedOffset, 1);

  // Small target shift within smallChange (5%) stays locally compensated
  const small = rideFixture(0);
  small.pm.setActive(true);
  small.run(60, 200, 192); // +8 W offset at 200 W
  const smallDetail = small.pm.estimateDetail(205);
  assert.equal(smallDetail.local, true);
  assert.ok(smallDetail.offset > 0);
  const smallActive = small.pm.getActiveErgOffset(205, small.pm.lastSampleAt);
  assert.equal(smallActive.reason, "active");
  assert.equal(smallActive.appliedOffset, 1);

  // Far extrapolation remains gated as low conf
  const farDetail = small.pm.estimateDetail(260);
  assert.equal(farDetail.local, false);
  const farActive = small.pm.getActiveErgOffset(260, small.pm.lastSampleAt);
  assert.equal(farActive.reason, "low conf");
  assert.equal(farActive.appliedOffset, 0);
});

// Converge a fixture's active offset to +n W at 200 W (offset +10 W learned).
function convergedActive(n = 10) {
  const fx = rideFixture(0);
  fx.pm.setActive(true);
  fx.run(60, 200, 190);
  let t = 59000;
  for (let i = 0; i < n; i++) {
    t += 1000;
    fx.pm.lastSampleAt = t;
    fx.pm.getActiveErgOffset(200, t);
  }
  assert.equal(fx.pm.activeApplied, n);
  return fx;
}

test("stale or frozen sensor data on a live 1 Hz tick hard-fails to 0 W", () => {
  // Pedal packet older than maxAge while the tick keeps arriving.
  const stale = convergedActive();
  const row = stale.tick(200, 190, { pedalAge: 5000 });
  assert.equal(row.reason, "stale data");
  const staleRes = stale.pm.getActiveErgOffset(200, stale.pm.lastSampleAt);
  assert.equal(staleRes.reason, "stale");
  assert.equal(staleRes.appliedOffset, 0);
  assert.equal(staleRes.sentTarget, 200);
  assert.equal(stale.pm.activeApplied, 0);

  // Pedal timestamp frozen (age grows with the tick) for two ticks.
  const frozen = convergedActive();
  let frozenRow;
  for (const pedalAge of [100, 600, 1100]) {
    frozenRow = frozen.tick(200, 190, { pedalAge }, 500);
  }
  assert.equal(frozenRow.reason, "frozen timestamp");
  const frozenRes = frozen.pm.getActiveErgOffset(200, frozen.pm.lastSampleAt);
  assert.equal(frozenRes.reason, "stale");
  assert.equal(frozenRes.appliedOffset, 0);
  assert.equal(frozen.pm.activeApplied, 0);
});

test("soft hold longer than maxHoldMs hard-fails to 0 W", () => {
  const { pm, tick } = convergedActive();
  let start = null;
  let res;
  for (let i = 0; ; i++) {
    tick(200, 190, { badPacket: true });
    start ??= pm.lastSampleAt;
    res = pm.getActiveErgOffset(200, pm.lastSampleAt);
    if (pm.lastSampleAt - start > activeSettings.maxHoldMs) break;
    assert.equal(res.reason, "hold (power outlier)");
    assert.equal(res.appliedOffset, 10);
    assert.ok(i < 100);
  }
  assert.equal(res.reason, "power outlier");
  assert.equal(res.appliedOffset, 0);
  assert.equal(pm.activeApplied, 0);
  assert.equal(pm.holdSince, null);
  // Once zeroed, further transients do not resurrect a hold.
  tick(200, 190, { badPacket: true });
  assert.equal(pm.getActiveErgOffset(200, pm.lastSampleAt).appliedOffset, 0);
});

test("activeApplied === 0 during write pending never accumulates offset", () => {
  const { pm, run, tick } = rideFixture(0);
  run(60, 200, 190);
  pm.setActive(true);
  assert.equal(pm.activeApplied, 0);
  for (let i = 0; i < 5; i++) {
    const row = tick(200, 190, { fault: "write pending", activeAdjust: true });
    assert.equal(row.state, "tracking");
    assert.equal(row.reason, "write pending");
    assert.equal(row.offset, null);
    assert.equal(row.proposed, null);
    const res = pm.getActiveErgOffset(200, pm.lastSampleAt);
    assert.equal(res.reason, "write pending");
    assert.equal(res.appliedOffset, 0);
    assert.equal(pm.activeApplied, 0);
  }
  // Once the write settles, stepping resumes at the normal slew rate.
  const res = pm.getActiveErgOffset(200, pm.lastSampleAt);
  assert.equal(res.appliedOffset, 0);
  tick(200, 190);
  assert.equal(pm.getActiveErgOffset(200, pm.lastSampleAt).appliedOffset, 1);
});

test("minor reversal paired with a distant crossing never returns high confidence", () => {
  const learnTwice = (pm, command, pedal) => {
    for (const time of [70000, 85000])
      pm.learn({ command, time }, { pedal, trainer: command, cv: 0 });
  };
  // 209 -> 200.5 W, 210 -> 199.8 W (noise reversal), 230 -> 201 W (crossing ~213.3 W,
  // 3.3 W beyond the reversal; the old code returned it as "high").
  // (230 keeps its 29 W offset inside the internal 16% bound.)
  const far = new PowerMatch();
  learnTwice(far, 209, 200.5);
  learnTwice(far, 210, 199.8);
  learnTwice(far, 230, 201);
  assert.deepEqual(far.estimateDetail(200), {
    offset: 0,
    confidence: "low",
    local: false,
  });

  // Reversal with an adjacent crossing stays local but only at low confidence.
  const near = new PowerMatch();
  learnTwice(near, 208, 199.5);
  learnTwice(near, 209, 200.5);
  learnTwice(near, 210, 199.8);
  const nearDetail = near.estimateDetail(200);
  assert.equal(nearDetail.confidence, "low");
  assert.equal(nearDetail.local, true);
  assert.ok(nearDetail.offset > 8 && nearDetail.offset < 10);

  // Two minor reversals are ambiguous.
  const twice = new PowerMatch();
  learnTwice(twice, 208, 200.5);
  learnTwice(twice, 209, 199.8);
  learnTwice(twice, 210, 200.6);
  learnTwice(twice, 211, 199.9);
  assert.equal(twice.estimateDetail(200).local, false);

  // An exact hit on a reversal endpoint is not also counted as a crossing.
  const exact = new PowerMatch();
  learnTwice(exact, 209, 200);
  learnTwice(exact, 210, 199.5);
  const exactDetail = exact.estimateDetail(200);
  assert.equal(exactDetail.confidence, "low");
  assert.equal(exactDetail.local, true);
  assert.ok(Math.abs(exactDetail.offset - 9) < 1e-9);
});

test("local extrapolation band is symmetric around the measured output", () => {
  // Single point: command 200 -> pedal 192 (offset 8). Half-width = 8 + 5% * 200 = 18 W.
  const { pm, run } = rideFixture(0);
  run(60, 200, 192);
  for (const d of [1, 9, 18]) {
    assert.equal(pm.estimateDetail(192 + d).local, true, "+" + d);
    assert.equal(pm.estimateDetail(192 - d).local, true, "-" + d);
  }
  for (const d of [19, 30]) {
    assert.equal(pm.estimateDetail(192 + d).local, false, "+" + d);
    assert.equal(pm.estimateDetail(192 - d).local, false, "-" + d);
  }
});

// Real (non-demo) BLE trainer whose writes stay pending until released.
async function realActiveRide(t) {
  const realDateNow = Date.now;
  const ble = { writes: [], release: null, now: 700000, extra: [] };
  t.after(() => {
    // Never leave the module-level write queue blocked for later tests.
    ble.release?.();
    ble.extra.forEach((resolve) => resolve());
    Date.now = realDateNow;
    powerMatch.enable(false);
    devices.trainer.demo = false;
    devices.pedals.demo = false;
    devices.trainer.state = "idle";
    devices.pedals.state = "idle";
    devices.trainer.control = null;
  });
  Date.now = () => ble.now;
  trainer.forgetTrainerWrites();
  powerMatch.reset();
  powerMatch.enable(true);
  powerMatch.setActive(true);
  Object.assign(devices.trainer, {
    state: "connected",
    demo: false,
    control: {
      properties: { write: true },
      writeValueWithResponse(bytes) {
        ble.writes.push([...bytes]);
        return new Promise((resolve) => {
          ble.release = resolve;
        });
      },
    },
  });
  Object.assign(devices.pedals, { state: "connected", demo: false });
  ride.target = { kind: "erg", value: 200 };
  ride.targetSource = "manual";
  telemetry.cadence.trainer = null;
  telemetry.fullRideLog = [];
  const releaseAll = async () => {
    while (ble.release) {
      const done = ble.release;
      ble.release = null;
      done();
      await flush();
    }
  };
  ble.tick = async (seconds, { settle = true } = {}) => {
    ride.seconds = seconds;
    ble.now = 700000 + seconds * 1000;
    const cmd = trainer.writeHistory.command ?? 200;
    telemetry.power.trainer = [{ t: ble.now, w: cmd }];
    telemetry.power.pedals = [{ t: ble.now, w: cmd - 10 }];
    telemetry.cadence.pedals = { rpm: 90, at: ble.now };
    recordHistorySample(ble.now);
    await flush();
    if (settle) await releaseAll();
    return telemetry.fullRideLog.at(-1);
  };
  trainer.sendTrainerCommand(trainer.commands.erg(200), "ERG 200 W", {
    now: ble.now,
  });
  await flush();
  await releaseAll();
  // Learn +10 W and let active compensation start stepping.
  let s = 0;
  for (; s < 45; s++) await ble.tick(s);
  // Leave the next activeAdjust write in flight.
  const before = ble.writes.length;
  await ble.tick(s, { settle: false });
  assert.equal(ble.writes.length, before + 1);
  assert.equal(trainer.writeHistory.pending, 1);
  assert.equal(trainer.writeHistory.pendingActiveAdjust, true);
  assert.equal(trainer.writeHistory.pendingSince, ble.now);
  assert.ok(powerMatch.activeApplied > 0);
  ble.seconds = s;
  return ble;
}

test("hung BLE write hits write timeout and hard-fails to 0 W", async (t) => {
  const ble = await realActiveRide(t);
  const applied = powerMatch.activeApplied;
  const writes = ble.writes.length;
  // Within the timeout: held.
  for (const dt of [1, 2]) {
    const row = await ble.tick(ble.seconds + dt, { settle: false });
    assert.equal(row.matchFault, "write pending");
    assert.equal(row.matchActiveReason, "hold (write pending)");
    assert.equal(powerMatch.activeApplied, applied);
  }
  // Past WRITE_TIMEOUT_MS: hard fault, offset zeroed, no further writes queued.
  assert.ok(3000 > trainer.WRITE_TIMEOUT_MS);
  const row = await ble.tick(ble.seconds + 3, { settle: false });
  assert.equal(row.matchFault, "write timeout");
  assert.equal(row.matchActiveReason, "write timeout");
  assert.equal(row.matchAppliedOffset, 0);
  assert.equal(powerMatch.activeApplied, 0);
  assert.equal(ble.writes.length, writes);
  // Settling clears the pending bookkeeping.
  ble.release();
  await flush();
  assert.equal(trainer.writeHistory.pending, 0);
  assert.equal(trainer.writeHistory.pendingActive, 0);
  assert.equal(trainer.writeHistory.pendingSince, null);
  assert.equal(trainer.writeHistory.pendingActiveAdjust, false);
});

test("trainer rejection during a pending write is not masked by write pending", async (t) => {
  const ble = await realActiveRide(t);
  trainer.noteRejection();
  const row = await ble.tick(ble.seconds + 1, { settle: false });
  assert.equal(row.matchFault, "trainer rejected command");
  assert.equal(row.matchActiveReason, "trainer rejected command");
  assert.equal(row.matchAppliedOffset, 0);
  assert.equal(powerMatch.activeApplied, 0);
});

test("pending write counter: a user write queued behind a slew write clears pendingActiveAdjust", async (t) => {
  const ble = await realActiveRide(t);
  const releases = ble.extra;
  devices.trainer.control.writeValueWithResponse = () =>
    new Promise((resolve) => releases.push(resolve));
  trainer.sendTrainerCommand(trainer.commands.erg(200), "ERG 200 W", {
    now: ble.now,
    skipCompensation: true,
  });
  assert.equal(trainer.writeHistory.pending, 2);
  assert.equal(trainer.writeHistory.pendingActive, 1);
  assert.equal(trainer.writeHistory.pendingActiveAdjust, false);
  // Slew write settles first (queue order); the user write is still pending.
  ble.release();
  await flush();
  assert.equal(trainer.writeHistory.pending, 1);
  assert.equal(trainer.writeHistory.pendingActive, 0);
  assert.equal(trainer.writeHistory.pendingActiveAdjust, false);
  assert.notEqual(trainer.writeHistory.pendingSince, null);
  releases.forEach((resolve) => resolve());
  await flush();
  assert.equal(trainer.writeHistory.pending, 0);
  assert.equal(trainer.writeHistory.pendingSince, null);
});

test("workout start auto-enables PowerMatch and active ERG, while pause/resume respects manual toggle-off", (t) => {
  const prevGet = document.getElementById;
  const prevCreate = document.createElement;
  const makeNode = (tag) => ({
    tag,
    textContent: "",
    className: "",
    children: [],
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = [...nodes];
    },
  });
  const el = {
    powerMatchToggle: { checked: false },
    powerMatchActiveToggle: { checked: false, disabled: true },
    powerMatchSubtitle: { textContent: "" },
    powerCorrDisplay: { textContent: "" },
    powerCorrSub: { textContent: "" },
    matchDetails: { hidden: true },
    diagnosticsPanel: { open: true },
    matchReadings: makeNode("dl"),
    matchRows: makeNode("tbody"),
    workoutPlayBtn: { textContent: "Play Workout" },
    "btn-end-ride": { disabled: true },
    btnNextInterval: { textContent: "", disabled: false },
    audioCuesToggle: { checked: false },
    powerChart: null,
    terminalLog: null,
  };
  document.getElementById = (id) =>
    id in el
      ? el[id]
      : {
          dataset: {},
          style: {},
          classList: { toggle() {} },
          setAttribute() {},
        };
  document.createElement = makeNode;

  t.after(() => {
    document.getElementById = prevGet;
    if (prevCreate) document.createElement = prevCreate;
    else delete document.createElement;
    stopWorkout();
    powerMatch.enable(false);
    devices.trainer.state = "idle";
    devices.pedals.state = "idle";
    devices.trainer.demo = false;
    devices.pedals.demo = false;
    devices.trainer.control = null;
    telemetry.fullRideLog = [];
  });

  powerMatch.reset();
  powerMatch.enable(false);
  devices.trainer.state = "idle";
  devices.pedals.state = "idle";
  devices.trainer.demo = false;
  devices.pedals.demo = false;
  telemetry.fullRideLog = [];
  Object.assign(workout, {
    points: [
      { t: 0, v: 200 },
      { t: 300, v: 200 },
    ],
    unit: "watts",
    mode: "erg",
    duration: 300,
    elapsed: 0,
    playing: false,
    segment: -1,
    lastSent: "",
    lastCountdownSec: -1,
  });

  // Initial state before starting a workout: PowerMatch is off.
  syncPowerMatchControls();
  renderPowerCorr();
  assert.equal(powerMatch.enabled, false);
  assert.equal(powerMatch.active, false);
  assert.equal(el.powerMatchToggle.checked, false);
  assert.equal(el.powerMatchActiveToggle.disabled, true);
  assert.equal(el.powerMatchActiveToggle.checked, false);
  assert.equal(el.matchDetails.hidden, true);
  assert.equal(el.powerCorrDisplay.textContent, "--");
  assert.equal(el.powerCorrSub.textContent, "off");

  const diagReadings = () =>
    Object.fromEntries(
      el.matchReadings.children.map((tile) => [
        tile.children[0].textContent,
        tile.children[1].textContent,
      ]),
    );

  // Fresh start auto-enables both diagnostics and active ERG compensation.
  playWorkout();
  assert.equal(powerMatch.enabled, true);
  assert.equal(powerMatch.active, true);
  assert.equal(el.powerMatchToggle.checked, true);
  assert.equal(el.powerMatchActiveToggle.disabled, false);
  assert.equal(el.powerMatchActiveToggle.checked, true);
  assert.match(el.powerMatchSubtitle.textContent, /Active ERG compensation enabled/);
  assert.equal(el.matchDetails.hidden, false);
  assert.equal(diagReadings().Mode, "Active");
  assert.equal(el.powerCorrSub.textContent, "active · learning");

  // Manual active-only toggle-off mid-workout stays off across pause/resume
  // (even if paused at elapsed === 0 before the first tick).
  setPowerMatchState({ active: false });
  assert.equal(powerMatch.enabled, true);
  assert.equal(powerMatch.active, false);
  assert.equal(el.powerMatchToggle.checked, true);
  assert.equal(el.powerMatchActiveToggle.disabled, false);
  assert.equal(el.powerMatchActiveToggle.checked, false);
  assert.equal(diagReadings().Mode, "Passive");
  assert.equal(el.powerCorrSub.textContent, "passive · learning");

  pauseWorkout();
  playWorkout();
  assert.equal(powerMatch.enabled, true);
  assert.equal(powerMatch.active, false);
  assert.equal(el.powerMatchActiveToggle.checked, false);

  // Manual full toggle-off mid-workout stays off across pause/resume.
  workout.elapsed = 45;
  setPowerMatchState({ enabled: false });
  assert.equal(powerMatch.enabled, false);
  assert.equal(powerMatch.active, false);
  assert.equal(el.powerMatchToggle.checked, false);
  assert.equal(el.powerMatchActiveToggle.disabled, true);
  assert.equal(el.powerMatchActiveToggle.checked, false);
  assert.equal(el.matchDetails.hidden, true);
  assert.equal(el.powerCorrSub.textContent, "off");

  pauseWorkout();
  playWorkout();
  assert.equal(powerMatch.enabled, false);
  assert.equal(powerMatch.active, false);
  assert.equal(el.powerMatchToggle.checked, false);
  assert.equal(el.powerMatchActiveToggle.disabled, true);
  assert.equal(el.powerMatchActiveToggle.checked, false);
  assert.equal(el.matchDetails.hidden, true);
  assert.equal(el.powerCorrSub.textContent, "off");

  // Stopping/resetting and starting fresh re-enables PowerMatch and active ERG.
  stopWorkout();
  playWorkout();
  assert.equal(powerMatch.enabled, true);
  assert.equal(powerMatch.active, true);
  assert.equal(el.powerMatchToggle.checked, true);
  assert.equal(el.powerMatchActiveToggle.disabled, false);
  assert.equal(el.powerMatchActiveToggle.checked, true);
  assert.equal(el.matchDetails.hidden, false);
  assert.equal(diagReadings().Mode, "Active");
});
