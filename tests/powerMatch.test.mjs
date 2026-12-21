import test from "node:test";
import assert from "node:assert/strict";
import { PowerMatch, powerMatch } from "../src/powerMatch.js";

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
const { applyWorkoutTarget } = await import("../src/workout/workout.js");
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
  assert.deepEqual(
    panel.matchReadings.children.map((tile) => tile.children[1].textContent),
    [
      "tracking",
      "200 W",
      "200 W",
      "199 W",
      "188 W",
      "12.0 W",
      "202 W",
      "low",
      "—",
    ],
  );
  assert.deepEqual(
    panel.matchRows.children[0].children.map((cell) => cell.textContent),
    [200, "188.0", "12.0", "11.0", "Established (2)"],
  );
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
