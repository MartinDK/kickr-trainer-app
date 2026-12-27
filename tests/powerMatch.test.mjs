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

  // Low confidence (extrapolating far from learned target after settling on 240 W)
  const lowConf = rideFixture(0);
  lowConf.pm.setActive(true);
  lowConf.run(60, 150, 140);
  lowConf.run(28, 240, 230); // 12 s transition + 15 s window (count=1, still extrapolating from 150 W)
  const farRes = lowConf.pm.getActiveErgOffset(240, lowConf.pm.lastSampleAt);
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
  for (let s = 0; s < 35; s++) {
    const t = 59000 + s * 1000;
    real.pm.lastSampleAt = t;
    last = real.pm.getActiveErgOffset(200, t);
  }
  assert.equal(last.appliedOffset, 10);
  assert.equal(last.sentTarget, 210);
  assert.equal(Number.isInteger(last.sentTarget), true);
  assert.equal(last.reason, "active");

  // Demo-like: trainer 150 W, pedals 153 W -> -3 W offset -> sentTarget converges to 147 W
  const demoPm = rideFixture(0);
  demoPm.pm.setActive(true);
  demoPm.run(60, 150, 153);
  for (let s = 0; s < 10; s++) {
    const t = 59000 + s * 1000;
    demoPm.pm.lastSampleAt = t;
    last = demoPm.pm.getActiveErgOffset(150, t);
  }
  assert.equal(last.appliedOffset, -3);
  assert.equal(last.sentTarget, 147);
  assert.equal(Number.isInteger(last.sentTarget), true);

  // Fractional raw target and fractional offset round to safe integer watts
  const frac = rideFixture(0);
  frac.pm.setActive(true);
  frac.run(60, 150, 152.4); // offset = -2.4 W
  for (let s = 0; s < 10; s++) {
    const t = 59000 + s * 1000;
    frac.pm.lastSampleAt = t;
    last = frac.pm.getActiveErgOffset(150, t);
  }
  assert.equal(last.sentTarget, 148);
  assert.equal(last.appliedOffset, -2);
  assert.equal(Number.isInteger(last.sentTarget), true);
});

test("active ERG offset hard clamps at ±25 W, caps ±15% on low targets, and slew-rate limits jumps", () => {
  // Hard clamp +25 W at 200 W (raw offset +32 W > 25 W, 15% of 200 = 30 W)
  const high = rideFixture(0);
  high.pm.setActive(true);
  high.run(100, 200, 165); // offset capped internally at 32 W, applied saturated at passive 10% (20 W)

  // Verify pacing and slew-rate limit: 1 W per minStepIntervalMs (3 s), max 2 W per write on large dt
  const step1 = high.pm.getActiveErgOffset(200, 99000);
  assert.equal(step1.appliedOffset, 1);
  assert.equal(step1.clamped, true);
  assert.equal(step1.reason, "clamped");

  // 1 s later (< minStepIntervalMs): holds +1 W while trainer settles
  high.pm.lastSampleAt = 100000;
  assert.equal(high.pm.getActiveErgOffset(200, 100000).appliedOffset, 1);

  // 3 s after step1: advances by +1 W
  high.pm.lastSampleAt = 102000;
  const step2 = high.pm.getActiveErgOffset(200, 102000);
  assert.equal(step2.appliedOffset, 2);

  // Even if 10 s elapsed since last write, a single write is capped at maxSlewPerWrite (2 W)
  high.pm.lastSampleAt = 112000;
  const stepJump = high.pm.getActiveErgOffset(200, 112000);
  assert.equal(stepJump.appliedOffset, 2 + activeSettings.maxSlewPerWrite);

  // Converge fully to +25 W hard clamp
  let settled;
  for (let s = 1; s <= 75; s++) {
    const t = 112000 + s * 1000;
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
  neg.run(100, 200, 235);
  for (let s = 0; s < 80; s++) {
    const t = 99000 + s * 1000;
    neg.pm.lastSampleAt = t;
    settled = neg.pm.getActiveErgOffset(200, t);
  }
  assert.equal(settled.appliedOffset, -25);
  assert.equal(settled.sentTarget, 175);
  assert.equal(settled.clamped, true);

  // Relative ±15% cap on low-power recovery interval (100 W -> max ±15 W)
  const low = rideFixture(0);
  low.pm.setActive(true);
  low.run(100, 100, 84); // 16 W offset > 15% of 100 W (15 W)
  for (let s = 0; s < 50; s++) {
    const t = 99000 + s * 1000;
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
  let pendingSecond = 45;
  for (; pendingSecond < 52; pendingSecond++) {
    ride.seconds = pendingSecond;
    now = 601000 + pendingSecond * 1000;
    Date.now = () => now;
    const currentCmd = trainer.writeHistory.command;
    telemetry.power.trainer = [{ t: now, w: currentCmd }];
    telemetry.power.pedals = [{ t: now, w: currentCmd - 10 }];
    telemetry.cadence.pedals = { rpm: 90, at: now };
    recordHistorySample(now);
    await flush();
    if (writes.length > prevWrites) break;
  }

  assert.equal(writes.length, prevWrites + 1);
  assert.equal(trainer.writeHistory.pending, 1);
  assert.equal(trainer.writeHistory.pendingActiveAdjust, true);
  const appliedBeforePending = powerMatch.activeApplied;
  assert.ok(appliedBeforePending > 0);

  // Next tick arrives while BLE write is STILL pending: must hold, not reset
  ride.seconds = pendingSecond + 1;
  now = 601000 + ride.seconds * 1000;
  Date.now = () => now;
  const currentCmd = trainer.writeHistory.command;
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

  // Resolve BLE write: resumes tracking and slews forward once settle interval elapses
  releaseWrite();
  releaseWrite = null;
  await flush();
  assert.equal(trainer.writeHistory.pending, 0);
  assert.equal(trainer.writeHistory.pendingActiveAdjust, false);

  for (let s = pendingSecond + 2; s <= pendingSecond + 4; s++) {
    ride.seconds = s;
    now = 601000 + s * 1000;
    Date.now = () => now;
    const nextCmd = trainer.writeHistory.command;
    telemetry.power.trainer = [{ t: now, w: nextCmd }];
    telemetry.power.pedals = [{ t: now, w: nextCmd - 10 }];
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

  const resumedRow = telemetry.fullRideLog.at(-1);
  assert.equal(resumedRow.matchState, "tracking");
  assert.equal(resumedRow.matchActiveReason, "active");
  assert.equal(powerMatch.activeApplied, appliedBeforePending + 1);
});

test("transient pedal excursion and unstable window hold activeApplied instead of dropping to 0 W", () => {
  const { pm, run, tick } = rideFixture(0);
  pm.setActive(true);
  run(60, 200, 190);

  // Converge active offset to +10 W (sentTarget = 210 W) at 1 W per minStepIntervalMs
  let t = 59000;
  for (let i = 0; i < 30; i++) {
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
  for (let i = 0; i < 15; i++) {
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
  for (let i = 0; i < 15; i++) {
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
  for (let i = 0; i < 15; i++) {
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

  // Small target shift within smallChange (5%) stays locally compensated after transition
  const small = rideFixture(0);
  small.pm.setActive(true);
  small.run(60, 200, 192); // +8 W offset at 200 W
  const smallDetail = small.pm.estimateDetail(205);
  assert.equal(smallDetail.local, true);
  assert.ok(smallDetail.offset > 0);
  small.run(28, 205, 197); // settle on 205 W (count=1, still extrapolating from 200 W)
  const smallActive = small.pm.getActiveErgOffset(205, small.pm.lastSampleAt);
  assert.equal(smallActive.reason, "active");
  assert.equal(smallActive.appliedOffset, 1);

  // Far extrapolation remains gated as low conf after settling on 260 W
  const far = rideFixture(0);
  far.pm.setActive(true);
  far.run(60, 200, 192);
  const farDetail = far.pm.estimateDetail(260);
  assert.equal(farDetail.local, false);
  far.run(28, 260, 252);
  const farActive = far.pm.getActiveErgOffset(260, far.pm.lastSampleAt);
  assert.equal(farActive.reason, "low conf");
  assert.equal(farActive.appliedOffset, 0);
});

// Converge a fixture's active offset to +n W at 200 W (offset +10 W learned).
function convergedActive(n = 10) {
  const fx = rideFixture(0);
  fx.pm.setActive(true);
  fx.run(60, 200, 190);
  for (let i = 0; i < n * 3; i++) {
    fx.tick(200, 190);
    fx.pm.getActiveErgOffset(200, fx.pm.lastSampleAt);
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

test("soft hold longer than maxHoldMs decays smoothly to 0 W while preserving learned profile", () => {
  const { pm, tick } = convergedActive();
  const profileBefore = pm.profile.get(200);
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
  // Past maxHoldMs: decays smoothly toward 0 W (no cliff drop straight to 0)
  assert.equal(res.reason, "decay (power outlier)");
  assert.ok(res.appliedOffset > 0 && res.appliedOffset < 10);
  let prev = res.appliedOffset;
  for (let i = 0; i < 40 && res.appliedOffset > 0; i++) {
    tick(200, 190, { badPacket: true });
    res = pm.getActiveErgOffset(200, pm.lastSampleAt);
    assert.ok(
      prev - res.appliedOffset >= 0 && prev - res.appliedOffset <= activeSettings.maxSlewPerWrite,
      `expected smooth decay step, got ${prev} -> ${res.appliedOffset}`,
    );
    prev = res.appliedOffset;
  }
  assert.equal(res.reason, "power outlier");
  assert.equal(res.appliedOffset, 0);
  assert.equal(pm.activeApplied, 0);
  assert.equal(pm.holdSince, null);
  assert.equal(pm.profile.get(200), profileBefore);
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

test("repeated pedal excursions during steady 142 W riding hold 153 W across transition and refill without resetting to 142 W", () => {
  const { pm, run, tick } = rideFixture(0);
  pm.setActive(true);

  // Establish high-confidence profile bracketing target 142 W:
  // command 142 -> pedal 132, command 153 -> pedal 142 (+11 W offset).
  run(45, 142, 132, { target: 142 });
  run(45, 153, 142, { target: 142 });
  assert.deepEqual(pm.estimateDetail(142), {
    offset: 11,
    confidence: "high",
    local: true,
  });

  // Converge active offset to +11 W (sentTarget = 153 W) while tracking.
  for (let i = 0; i < 35; i++) {
    const row = tick(153, 142, { target: 142 });
    assert.equal(row.state, "tracking");
    pm.getActiveErgOffset(142, pm.lastSampleAt);
  }
  assert.equal(pm.activeApplied, 11);
  const countBefore = pm.profile.get(153).count;

  // 27:36: first pedal excursion (rawPedal 129 vs median 142 -> > 7.5% of 153 W).
  const exc1 = tick(153, 137, { target: 142, rawPedal: 129 });
  assert.equal(exc1.state, "suspended");
  assert.equal(exc1.reason, "pedal excursion");
  let comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
  assert.equal(comp.sentTarget, 153);
  assert.equal(comp.appliedOffset, 11);
  assert.equal(comp.reason, "hold (pedal excursion)");

  // 27:37–27:38: 2 s smoothing transition holds 153 W.
  for (let s = 0; s < 2; s++) {
    const row = tick(153, 137, { target: 142, rawPedal: 138 });
    assert.equal(row.state, "suspended");
    assert.equal(row.reason, "transition");
    comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    assert.equal(comp.sentTarget, 153);
    assert.equal(comp.appliedOffset, 11);
    assert.equal(comp.reason, "hold (transition)");
  }

  // 27:39–27:53: 15 s of valid steady riding (window refilling, not yet ready).
  // Active tracking resumes immediately (clearing holdSince) while estimator
  // updates remain frozen until a full 15 s clean window completes.
  for (let s = 0; s < 15; s++) {
    const row = tick(153, 142, { target: 142, rawPedal: 142 });
    assert.equal(row.state, "tracking");
    assert.equal(row.learned, false);
    comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    assert.equal(comp.sentTarget, 153);
    assert.equal(comp.appliedOffset, 11);
    assert.equal(comp.reason, "active");
    assert.equal(pm.holdSince, null);
  }
  assert.equal(pm.profile.get(153).count, countBefore);

  // 27:54: second pedal excursion (rawPedal 130 vs median 142) right before the
  // 15 s window completes. Previously, holdSince was still anchored at 27:36
  // and crossed maxHoldMs (20 s) at 27:56, hard-resetting erg_command_w to 142 W.
  const exc2 = tick(153, 138, { target: 142, rawPedal: 130 });
  assert.equal(exc2.state, "suspended");
  assert.equal(exc2.reason, "pedal excursion");
  comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
  assert.equal(comp.sentTarget, 153);
  assert.equal(comp.appliedOffset, 11);
  assert.equal(comp.reason, "hold (pedal excursion)");

  // 27:55–27:56: 2 s smoothing transition continues holding 153 W (never 142 W).
  for (let s = 0; s < 2; s++) {
    const row = tick(153, 137, { target: 142, rawPedal: 138 });
    assert.equal(row.state, "suspended");
    assert.equal(row.reason, "transition");
    comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    assert.equal(comp.sentTarget, 153);
    assert.equal(comp.appliedOffset, 11);
    assert.equal(comp.reason, "hold (transition)");
  }

  // 27:57–28:17: steady riding resumes tracking at 153 W with no drop to 142 W
  // and no 1 W/s ramp-up; estimator resumes learning once 15 s window refills.
  let learnedAfter = false;
  for (let s = 0; s < 21; s++) {
    const row = tick(153, 142, { target: 142, rawPedal: 142 });
    assert.equal(row.state, "tracking");
    if (row.learned) learnedAfter = true;
    comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    assert.equal(comp.sentTarget, 153);
    assert.equal(comp.appliedOffset, 11);
    assert.equal(comp.reason, "active");
  }
  assert.equal(learnedAfter, true);
  assert.ok(pm.profile.get(153).count > countBefore);

  // Genuine signal/session fault (zero power) still falls back to raw target 142 W.
  const zeroRow = tick(153, 94, { target: 142, rawPedal: 0 });
  assert.equal(zeroRow.state, "suspended");
  assert.equal(zeroRow.reason, "missing or zero power");
  const zeroComp = pm.getActiveErgOffset(142, pm.lastSampleAt);
  assert.equal(zeroComp.sentTarget, 142);
  assert.equal(zeroComp.appliedOffset, 0);
  assert.equal(pm.activeApplied, 0);
  assert.equal(pm.trackingTarget, null);
});

test("low-confidence active pacing stays bounded around proposed_command_w and paces steps by minStepIntervalMs", () => {
  const { pm, run, tick } = rideFixture(0);
  pm.setActive(true);
  // Learn single point at 142 W -> pedal 133 W (~+9 W offset, confidence = low).
  // At the first tracking tick, proposed_command_w is 143 W (+1.42 W applied).
  const firstTrack = run(43, 142, 133, { target: 142 });
  assert.equal(firstTrack.state, "tracking");
  assert.equal(firstTrack.confidence, "low");
  assert.equal(firstTrack.proposed, 143);

  // Over the next 9 s (10:19-10:28 scenario), active offset must NOT race +1 W/s
  // to 151 W; it must pace at <= 1 W per minStepIntervalMs (3 s) and stay near proposed.
  const sent = [];
  for (let s = 0; s < 9; s++) {
    const comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    sent.push(comp.sentTarget);
    tick(comp.sentTarget, 133 + comp.appliedOffset, {
      target: 142,
      activeAdjust: true,
    });
  }
  assert.equal(sent[0], 143);
  assert.equal(sent[1], 143); // held during 3 s settle interval
  assert.equal(sent[2], 143);
  assert.equal(sent[3], 144); // next +1 W after 3 s
  assert.ok(
    sent.at(-1) <= 145,
    `expected paced ramp <= 145 W after 9 s, got ${sent.at(-1)} (${sent.join(",")})`,
  );
});

test("symmetric closed-loop pedal trim steps down on overshoot (below proposed) and up on undershoot, holding inside deadband", () => {
  const { pm, run, tick } = rideFixture(0);
  pm.setActive(true);
  // Establish profile: 142 -> 133 (+9 W offset, low conf), then slew smoothly to 151 W.
  run(60, 142, 133, { target: 142 });
  let cmd = 142;
  for (let i = 0; i < 30; i++) {
    tick(cmd, cmd - 9, { target: 142, activeAdjust: true });
    const comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    cmd = comp.sentTarget;
  }
  assert.equal(cmd, 151);
  assert.equal(pm.activeApplied, 9);

  // Overshoot (10:31-10:38 scenario): erg = 151 W, pedal = 152 W (> 142 + 2 W deadband).
  // Must trim downward by -1 W every minStepIntervalMs (3 s), even below proposed (151 W).
  const downSteps = [];
  for (let s = 0; s < 10; s++) {
    tick(cmd, 152, { target: 142, activeAdjust: true });
    const comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    downSteps.push(comp.sentTarget);
    cmd = comp.sentTarget;
  }
  assert.ok(
    downSteps.at(-1) <= 148,
    `expected symmetric downward trims below 151 W, got ${downSteps.join(",")}`,
  );
  // Verify no step exceeded 1 W and steps were spaced by >= 3 s
  for (let i = 1; i < downSteps.length; i++) {
    assert.ok(downSteps[i] <= downSteps[i - 1]);
    assert.ok(downSteps[i - 1] - downSteps[i] <= 1);
  }

  // Inside deadband (pedal = 143 W vs target 142 W, |err| = 1 <= 2 W): holds steady.
  const heldCmd = cmd;
  for (let s = 0; s < 6; s++) {
    tick(cmd, 143, { target: 142, activeAdjust: true });
    const comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    assert.equal(comp.sentTarget, heldCmd);
  }

  // Symmetric upward trim: pedal = 136 W (< 142 - 2 W deadband) trims +1 W every 3 s.
  const upSteps = [];
  for (let s = 0; s < 7; s++) {
    tick(cmd, 136, { target: 142, activeAdjust: true });
    const comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    upSteps.push(comp.sentTarget);
    cmd = comp.sentTarget;
  }
  assert.ok(
    upSteps.at(-1) >= heldCmd + 2,
    `expected symmetric upward trims from ${heldCmd} W, got ${upSteps.join(",")}`,
  );
});

test("workout target changes and ramp starts immediately send raw watts without carrying or soft-holding prior offset", async (t) => {
  const realDateNow = Date.now;
  t.after(() => {
    Date.now = realDateNow;
    powerMatch.enable(false);
    devices.trainer.demo = false;
    devices.pedals.demo = false;
    devices.trainer.state = "idle";
    devices.pedals.state = "idle";
    devices.trainer.control = null;
    workout.playing = false;
  });

  async function runScenario(points, baseNow) {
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
        async writeValueWithResponse(bytes) {
          writes.push(bytes[1] | (bytes[2] << 8));
        },
      },
    });
    Object.assign(devices.pedals, { state: "connected", demo: false });
    Object.assign(workout, {
      playing: true,
      lastSent: "",
      mode: "erg",
      unit: "watts",
      duration: 200,
      points,
    });
    telemetry.cadence.trainer = null;
    telemetry.fullRideLog = [];

    for (let s = 0; s <= 105; s++) {
      workout.elapsed = ride.seconds = s;
      const now = baseNow + s * 1000;
      Date.now = () => now;
      applyWorkoutTarget();
      const cmd = trainer.writeHistory.command ?? ride.target.value;
      telemetry.power.trainer = [{ t: now, w: cmd }];
      telemetry.power.pedals = [{ t: now, w: cmd - 11 }];
      telemetry.cadence.pedals = { rpm: 90, at: now };
      recordHistorySample(now);
      await flush();
    }
    return { writes, rows: telemetry.fullRideLog };
  }

  // Step change 142 -> 129 W (129 W is inside local extrapolation band of 142 -> 131)
  const step = await runScenario(
    [
      { t: 0, v: 142 },
      { t: 100, v: 142 },
      { t: 100, v: 129 },
      { t: 200, v: 129 },
    ],
    800000,
  );
  assert.equal(step.rows[99].matchSentTarget, 153);
  assert.equal(step.rows[99].matchAppliedOffset, 11);
  // At t=100, applyWorkoutTarget runs before recordHistorySample: must send raw 129 W
  assert.equal(step.writes.at(-1), 129);
  assert.ok(!step.writes.includes(140), `unexpected carried offset write: ${step.writes}`);
  for (let s = 100; s <= 105; s++) {
    assert.equal(step.rows[s].matchSentTarget, 129);
    assert.equal(step.rows[s].matchAppliedOffset, 0);
    assert.ok(!step.rows[s].matchActiveReason.startsWith("hold"));
  }

  // Cooldown ramp start 142 -> 129..99 W
  const ramp = await runScenario(
    [
      { t: 0, v: 142 },
      { t: 100, v: 142 },
      { t: 100, v: 129 },
      { t: 200, v: 99 },
    ],
    1200000,
  );
  assert.equal(ramp.rows[99].matchSentTarget, 153);
  assert.ok(!ramp.writes.includes(140), `unexpected offset write on ramp start: ${ramp.writes}`);
  assert.equal(ramp.rows[100].matchSentTarget, 129);
  assert.equal(ramp.rows[100].matchAppliedOffset, 0);
  assert.equal(ramp.rows[101].matchSentTarget, 129);
  assert.equal(ramp.rows[101].matchActiveReason, "ramp");
});

test("learn() preserves activeTrim on count === 1 and absorbs only partial EMA feedforward shifts", () => {
  const { pm, run, tick } = rideFixture(0);
  pm.setActive(true);
  // Establish 142 -> 133 (+9 W offset), then slew to 151 W.
  run(45, 142, 133, { target: 142 });
  let cmd = 142;
  for (let i = 0; i < 30; i++) {
    tick(cmd, cmd - 9, { target: 142, activeAdjust: true });
    cmd = pm.getActiveErgOffset(142, pm.lastSampleAt).sentTarget;
  }
  assert.equal(cmd, 151);

  // Plant bias shifts to +5 W (so at 151 W, pedals read 146 W). Trim steps down to 149 W
  // (pedal = 144 W, inside ±2 W deadband).
  for (let i = 0; i < 6; i++) {
    tick(cmd, cmd - 5, { target: 142, activeAdjust: true });
    cmd = pm.getActiveErgOffset(142, pm.lastSampleAt).sentTarget;
  }
  assert.equal(cmd, 149);
  assert.equal(pm.activeTrim, -2);

  // Ride steady at 149 W until first learn() fires (count === 1, still unsupported).
  // activeTrim must NOT be zeroed and cmd must NOT snap back to 151 W.
  let firstLearned = false;
  for (let i = 0; i < 20; i++) {
    const row = tick(cmd, cmd - 5, { target: 142, activeAdjust: true });
    const comp = pm.getActiveErgOffset(142, pm.lastSampleAt);
    assert.equal(comp.sentTarget, 149, `unexpected snap-back at i=${i}: ${comp.sentTarget}`);
    if (row.learned) {
      firstLearned = true;
      assert.equal(pm.profile.get(149).count, 1);
      assert.equal(pm.activeTrim, -2);
      break;
    }
  }
  assert.equal(firstLearned, true);

  // Simulate a partial EMA shift on a supported point (feedforward moves 9 -> 8, delta -1):
  // activeTrim shrinks from -2 to -1 so desired remains 7 (149 W) with zero bump.
  pm.profile.get(142).offset = 8;
  const partialComp = pm.getActiveErgOffset(142, pm.lastSampleAt);
  assert.equal(partialComp.sentTarget, 149);
  assert.equal(pm.activeTrim, -1);

  // Once 149 W reaches count === 2 and feedforward absorbs the remaining error,
  // activeTrim smoothly reaches 0 without overshooting.
  pm.learn({ command: 149, time: pm.lastSampleAt + 15000 }, { pedal: 144, trainer: 149, cv: 0 });
  assert.equal(pm.profile.get(149).count, 2);
  const absorbedComp = pm.getActiveErgOffset(142, pm.lastSampleAt);
  assert.equal(pm.activeTrim, 0);
  assert.ok(absorbedComp.sentTarget <= 149);
});

test("low-confidence propEnvelope blocks same-sign activeTrim windup while allowing opposing downward trim", () => {
  const { pm, run, tick } = rideFixture(0);
  pm.setActive(true);
  // Learn 100 -> 88 (+12 W offset, low conf). Passive 1%/4 s (0.25 W/s) is slower than 1 W/3 s.
  run(42, 100, 88, { target: 100 });

  let cmd = 100;
  for (let i = 0; i < 36; i++) {
    const row = tick(cmd, cmd - 12, { target: 100, activeAdjust: true });
    const comp = pm.getActiveErgOffset(100, pm.lastSampleAt);
    if (row.confidence === "low" && pm.applied < 10 - 1e-9) {
      assert.equal(pm.activeTrim, 0, `activeTrim should not push past propEnvelope at i=${i}`);
      assert.ok(
        pm.activeApplied <= Math.abs(pm.applied) + 2 + 1e-9,
        `activeApplied ${pm.activeApplied} outran propEnvelope at i=${i}`,
      );
    }
    cmd = comp.sentTarget;
  }

  // Once pedals hit 100 W (zero error) and passive applied saturates at 10 W (releasing
  // propEnvelope to full +12 W), sentTarget must converge to 112 W with zero double-count overshoot.
  for (let i = 0; i < 20; i++) {
    tick(cmd, 100, { target: 100, activeAdjust: true });
    cmd = pm.getActiveErgOffset(100, pm.lastSampleAt).sentTarget;
  }
  assert.equal(cmd, 112);
  assert.equal(pm.activeTrim, 0);

  // Opposing downward trim on overshoot still works while envelopeCapped is true.
  const opp = rideFixture(0);
  opp.pm.setActive(true);
  opp.run(42, 100, 88, { target: 100 });
  let oppCmd = 100;
  for (let i = 0; i < 9; i++) {
    opp.tick(oppCmd, oppCmd - 12, { target: 100, activeAdjust: true });
    oppCmd = opp.pm.getActiveErgOffset(100, opp.pm.lastSampleAt).sentTarget;
  }
  assert.ok(oppCmd >= 103);
  assert.ok(opp.pm.applied < 10 - 1e-9);
  // Sudden pedal overshoot (106 W > 100 + 2 W deadband) while still envelopeCapped: must trim down.
  const beforeOvershoot = oppCmd;
  for (let i = 0; i < 4; i++) {
    opp.tick(oppCmd, 106, { target: 100, activeAdjust: true });
    oppCmd = opp.pm.getActiveErgOffset(100, opp.pm.lastSampleAt).sentTarget;
  }
  assert.ok(oppCmd < beforeOvershoot, `expected opposing downward trim from ${beforeOvershoot}, got ${oppCmd}`);
  assert.ok(opp.pm.activeTrim < 0);
});

test("hard sensor faults preempt write pending, and holdActive(write pending) never decays activeApplied", () => {
  // 1. Hard sensor/session faults during write pending fail safe immediately to 0 W.
  const hardCases = [
    ["missing or zero power", { rawPedal: 0 }, "missing or zero power"],
    ["stale data", { pedalAge: 5000 }, "stale"],
    ["cadence", { cadence: 0 }, "cadence"],
    ["sampling gap", {}, "sampling gap", 5000],
  ];
  for (const [label, extra, expectedActiveReason, dt = 1000] of hardCases) {
    const fx = convergedActive(6);
    if (dt !== 1000) {
      // Advance next tick's gap beyond maxGap while fault is write pending.
      fx.tick(200, 190, {}, dt);
    }
    const row = fx.tick(200, 190, {
      fault: "write pending",
      activeAdjust: true,
      ...extra,
    });
    assert.equal(row.reason, label);
    const comp = fx.pm.getActiveErgOffset(200, fx.pm.lastSampleAt);
    assert.equal(comp.appliedOffset, 0, label);
    assert.equal(comp.sentTarget, 200, label);
    assert.equal(comp.reason, expectedActiveReason, label);
    assert.equal(fx.pm.activeApplied, 0, label);
  }

  // Frozen timestamp across a write pending tick is not masked either.
  const frozen = convergedActive(6);
  frozen.tick(200, 190, { pedalAge: 100 }, 500);
  frozen.tick(200, 190, { pedalAge: 600, fault: "write pending", activeAdjust: true }, 500);
  const frozenRow = frozen.tick(
    200,
    190,
    { pedalAge: 1100, fault: "write pending", activeAdjust: true },
    500,
  );
  assert.equal(frozenRow.reason, "frozen timestamp");
  const frozenComp = frozen.pm.getActiveErgOffset(200, frozen.pm.lastSampleAt);
  assert.equal(frozenComp.appliedOffset, 0);
  assert.equal(frozenComp.reason, "stale");

  // 2. Past maxHoldMs, a pending BLE write must hold without stepping/decaying activeApplied.
  const holdFx = convergedActive(10);
  const lastStepBefore = holdFx.pm.activeLastStepAt;
  for (let i = 0; i < 21; i++) {
    holdFx.tick(200, 190, { badPacket: true });
    holdFx.pm.getActiveErgOffset(200, holdFx.pm.lastSampleAt);
  }
  assert.equal(holdFx.pm.activeApplied, 10);
  assert.ok(holdFx.pm.lastSampleAt - holdFx.pm.holdSince >= activeSettings.maxHoldMs);

  // Next tick crosses maxHoldMs while a BLE write is in flight: must hold at 10 W, no decay.
  holdFx.tick(200, 190, { fault: "write pending", activeAdjust: true });
  const pendingComp = holdFx.pm.getActiveErgOffset(200, holdFx.pm.lastSampleAt);
  assert.equal(pendingComp.reason, "hold (write pending)");
  assert.equal(pendingComp.appliedOffset, 10);
  assert.equal(holdFx.pm.activeApplied, 10);
  assert.equal(holdFx.pm.activeLastStepAt, lastStepBefore);
});

test("forgetTrainerWrites resets the BLE write chain after a hung write so reconnects are not deadlocked", async (t) => {
  t.after(() => {
    trainer.forgetTrainerWrites();
    devices.trainer.state = "idle";
    devices.trainer.demo = false;
    devices.trainer.control = null;
  });

  trainer.forgetTrainerWrites();
  powerMatch.enable(false);

  // Connection A: writeValueWithResponse hangs forever (never resolves or rejects).
  let settleHungWrite = null;
  Object.assign(devices.trainer, {
    state: "connected",
    demo: false,
    control: {
      properties: { write: true },
      writeValueWithResponse() {
        return new Promise((resolve) => {
          settleHungWrite = resolve;
        });
      },
    },
  });
  trainer.sendTrainerCommand(trainer.commands.erg(200), "ERG 200 W");
  await flush();
  assert.equal(trainer.writeHistory.pending, 1);
  assert.equal(trainer.writeHistory.command, null);

  // Disconnect & reconnect: forgetTrainerWrites resets writeChain so Connection B writes succeed.
  trainer.forgetTrainerWrites();
  const reconnectedWrites = [];
  devices.trainer.control = {
    properties: { write: true },
    async writeValueWithResponse(bytes) {
      reconnectedWrites.push([...bytes]);
    },
  };
  trainer.sendTrainerCommand(trainer.commands.erg(180), "ERG 180 W");
  await flush();
  assert.deepEqual(reconnectedWrites, [[0x42, 180, 0]]);
  assert.equal(trainer.writeHistory.command, 180);
  assert.equal(trainer.writeHistory.pending, 0);

  // Even if Connection A's old hung promise settles later, Connection B's state stays intact.
  settleHungWrite();
  await flush();
  assert.equal(trainer.writeHistory.command, 180);
  assert.equal(trainer.writeHistory.pending, 0);
});
