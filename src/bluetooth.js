// bluetooth.js — Web Bluetooth connections, packet parsing, and demo data generator
import { getActiveErgOffset, powerMatch, settings } from "./powerMatch.js";
import { renderDriftTable } from "./drift.js";
import { pushDfaSample, dfaVerdict } from "./dfaZone.js";
import { testStatus } from "./workout/testState.js";
import {
  $,
  CHARACTERISTIC,
  HISTORY_SECONDS,
  SERVICE,
  WAHOO_CONTROL_UUID,
  average,
  clamp,
  demo,
  devices,
  formatTime,
  ride,
  runtime,
  telemetry,
  toHex,
  workout,
} from "./state.js";
import { countPacket, log, shouldLogPackets, showModal } from "./ui/ui.js";
import {
  updateInterval,
  updateTargetDeviation,
  updateDfaVerdict,
  updateTestBadges,
} from "./ui/cockpit.js";
import {
  commands,
  forgetTrainerWrites,
  noteRejection,
  writeHistory,
  sendActiveTarget,
  sendTrainerCommand,
  setSendStatus,
  targetSummary,
  writeControlBytes,
  writeTimedOut,
} from "./trainer.js";
import {
  applyWorkoutTarget,
  intervalPosition,
  workoutValueAt,
} from "./workout/workout.js";
import { currentDfaSample, renderHrv } from "./hrv.js";
import { drawPowerChart } from "./charts.js";
import { renderPowerMetrics, updatePowerMetrics } from "./metrics.js";

export async function keepScreenAwake() {
  if (
    !("wakeLock" in navigator) ||
    runtime.wakeLock ||
    document.visibilityState !== "visible"
  )
    return;
  if (!Object.values(devices).some((d) => d.state === "connected")) return;
  try {
    runtime.wakeLock = await navigator.wakeLock.request("screen");
    runtime.wakeLock.addEventListener("release", () => {
      runtime.wakeLock = null;
    });
  } catch (err) {
    /* wake lock is optional */
  }
}

export function renderDevice(kind) {
  const d = devices[kind];
  const button = $("btn-" + kind);
  if (!button) return;
  button.classList.toggle("device-button--connected", d.state === "connected");
  button.classList.toggle(
    "device-button--connecting",
    d.state === "connecting",
  );
  $("dot-" + kind).className =
    "status-dot" + (d.state === "idle" ? "" : " status-dot--" + d.state);
  $("btnText-" + kind).textContent =
    d.state === "idle"
      ? "Connect"
      : d.state === "connecting"
        ? "Connecting…"
        : "";
  $("name-" + kind).textContent = d.state === "connected" ? d.name : "";
  button.setAttribute(
    "aria-label",
    d.state === "connected"
      ? d.role + ": connected to " + d.name + ". Activate to disconnect."
      : d.state === "connecting"
        ? d.role + ": connecting"
        : "Connect " + d.role,
  );
  if (d.battery && d.state !== "connected") {
    const badge = $(d.battery);
    badge.textContent = "--";
    badge.classList.remove("battery-badge--known");
  }
  if (kind === "trainer")
    $("deviceNameLabel").textContent =
      d.state === "connected" ? d.name : "None";

  const all = Object.values(devices);
  const anyConnected = all.some((x) => x.state === "connected");
  if (anyConnected) telemetry.rrStartedAt ??= new Date().getTime();
  if (anyConnected && !ride.startedAt) ride.startedAt = Date.now();

  $("setupHint").classList.toggle("is-hidden", anyConnected);
  $("demoBadge").classList.toggle(
    "is-hidden",
    !all.some((x) => x.state === "connected" && x.demo),
  );
  $("modeTabList").classList.toggle(
    "mode-tab-list--trainer-connected",
    devices.trainer.state === "connected",
  );
  if (anyConnected) keepScreenAwake();
  else if (runtime.wakeLock) runtime.wakeLock.release().catch(() => {});
}

export function resetDevice(kind) {
  const d = devices[kind];
  if (d.device) d.device.ongattserverdisconnected = null;
  Object.assign(d, {
    state: "idle",
    demo: false,
    device: null,
    control: null,
    name: "",
    closing: false,
  });
  if (kind === "hr") {
    telemetry.heartRate = null;
    telemetry.lastGoodRr = null;
    telemetry.gapPending = true;
    $("liveRrDisplay").textContent = "--";
  } else {
    powerMatch.restart();
    if (kind === "trainer") forgetTrainerWrites();
    telemetry.power[kind] = [];
    telemetry.crank[kind] = null;
    telemetry.cadence[kind] = null;
  }
  renderDevice(kind);
  if (kind === "trainer") {
    setSendStatus(
      "Trainer not connected. " +
        targetSummary() +
        " will be sent when it connects.",
      "idle",
    );
  }
  renderLive();
}

export async function connectDevice(kind) {
  const d = devices[kind];
  if (d.state === "connecting") return;
  if (d.state === "connected") {
    showModal(
      "Disconnect " + d.role + "?",
      d.name + " will stop sending data to this dashboard.",
      {
        label: "Disconnect",
        dismissLabel: "Keep connected",
        run: () => disconnectDevice(kind),
      },
    );
    return;
  }
  if (!navigator.bluetooth) {
    offerDemo(
      "This browser does not support Web Bluetooth. Use Chrome, Edge or Opera on desktop or Android to pair real devices.",
    );
    return;
  }

  d.state = "connecting";
  renderDevice(kind);
  log("Scanning for " + d.role + "...", "info");
  try {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [d.service] }],
      optionalServices: [SERVICE.battery],
    });
    d.device = device;
    d.name = device.name || d.role;
    device.ongattserverdisconnected = () => handleDisconnected(kind);
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(d.service);

    if (kind === "hr") {
      const measurement = await service.getCharacteristic(
        CHARACTERISTIC.heartRateMeasurement,
      );
      measurement.oncharacteristicvaluechanged = (event) =>
        handleHeartRatePacket(event.target.value);
      await measurement.startNotifications();
    } else {
      const measurement = await service.getCharacteristic(
        CHARACTERISTIC.powerMeasurement,
      );
      measurement.oncharacteristicvaluechanged = (event) =>
        handlePowerPacket(kind, event.target.value);
      await measurement.startNotifications();
    }
    if (kind === "trainer") await setupTrainerControl(service);
    if (d.battery) await readBattery(kind, server);

    d.state = "connected";
    d.demo = false;
    syncMatchMode();
    renderDevice(kind);
    log("Connected: " + d.name, "success");
    if (kind === "trainer") onTrainerReady();
    renderLive();
  } catch (err) {
    const device = d.device;
    if (device) {
      device.ongattserverdisconnected = null;
      if (device.gatt && device.gatt.connected) device.gatt.disconnect();
    }
    resetDevice(kind);
    if (err.name === "NotFoundError") {
      log(d.role + ": no device selected (" + err.message + ")", "warning");
    } else if (err.name === "SecurityError" || err.name === "NotAllowedError") {
      offerDemo(
        "Bluetooth access is blocked on this page (" + err.message + ").",
      );
    } else {
      log(d.role + " connection failed: " + err.message, "error");
      showModal("Connection failed", d.role + ": " + err.message);
    }
  }
}

async function setupTrainerControl(service) {
  const trainer = devices.trainer;
  try {
    trainer.control = await service.getCharacteristic(WAHOO_CONTROL_UUID);
    try {
      trainer.control.oncharacteristicvaluechanged = (event) =>
        handleControlResponse(event.target.value);
      await trainer.control.startNotifications();
    } catch (err) {
      /* responses are optional */
    }
    await writeControlBytes([0x20, 0xee, 0xfc]);
    countPacket();
    log("Unlock sequence sent [0x20, 0xEE, 0xFC]", "success");
    await new Promise((r) => setTimeout(r, 500));
  } catch (err) {
    trainer.control = null;
    log(
      "Wahoo control characteristic unavailable (" +
        err.message +
        "). Power is read only.",
      "warning",
    );
  }
}

async function readBattery(kind, server) {
  try {
    const service = await server.getPrimaryService(SERVICE.battery);
    const level = await (
      await service.getCharacteristic(CHARACTERISTIC.batteryLevel)
    ).readValue();
    const badge = $(devices[kind].battery);
    badge.textContent = level.getUint8(0) + "%";
    badge.classList.add("battery-badge--known");
  } catch (err) {
    log(devices[kind].role + ": battery level not available.", "system");
  }
}

export function disconnectDevice(kind) {
  const d = devices[kind];
  if (d.state !== "connected") return;
  d.closing = true;
  if (d.device && d.device.gatt.connected) d.device.gatt.disconnect();
  else handleDisconnected(kind);
}

function handleDisconnected(kind) {
  const d = devices[kind];
  if (d.state !== "connected") return;
  const name = d.name;
  const requested = d.closing;
  resetDevice(kind);
  log(
    requested
      ? d.role + " disconnected (" + name + ")."
      : d.role +
          " connection lost (" +
          name +
          "). Tap " +
          d.role +
          " to reconnect.",
    requested ? "warning" : "error",
  );
}

function connectDemoDevice(kind) {
  const d = devices[kind];
  Object.assign(d, {
    state: "connected",
    demo: true,
    device: null,
    control: null,
    name: d.demoName,
  });
  syncMatchMode();
  renderDevice(kind);
  log("Demo " + d.role + " connected. Its values are simulated.", "warning");
  if (kind === "trainer") onTrainerReady();
}

export function startDemo() {
  Object.keys(devices).forEach((kind) => {
    if (devices[kind].state === "idle") connectDemoDevice(kind);
  });
  renderLive();
}

function offerDemo(reason) {
  log(reason, "warning");
  showModal(
    "Bluetooth unavailable",
    reason + " You can explore the dashboard with simulated data instead.",
    { label: "Use demo data", run: startDemo },
  );
}

function onTrainerReady() {
  workout.lastSent = "";
  if (workout.playing) applyWorkoutTarget();
  else sendActiveTarget();
}

function handleControlResponse(view) {
  countPacket();
  const rejected = view.byteLength >= 3 && view.getUint8(2) === 0x40;
  log(
    "RX control response [" +
      toHex(view) +
      "]" +
      (rejected ? " rejected by trainer" : ""),
    rejected ? "warning" : "data",
  );
  if (rejected) {
    noteRejection();
    setSendStatus(
      "Trainer rejected command 0x" +
        view.getUint8(1).toString(16) +
        ". See the Bluetooth log.",
      "warn",
    );
  }
}

function handlePowerPacket(kind, view) {
  countPacket();
  if (view.byteLength < 4) return;
  const flags = view.getUint16(0, true);
  const watts = view.getInt16(2, true);
  let offset = 4;
  if (flags & 0x01) offset += 1;
  if (flags & 0x04) offset += 2;
  if (flags & 0x10) offset += 6;
  let rpm;
  if (flags & 0x20 && view.byteLength >= offset + 4) {
    const revolutions = view.getUint16(offset, true);
    const eventTime = view.getUint16(offset + 2, true);
    const previous = telemetry.crank[kind];
    if (previous) {
      const revolutionDelta = (revolutions - previous.revolutions) & 0xffff;
      const timeDelta = (eventTime - previous.eventTime) & 0xffff;
      if (revolutionDelta > 0 && timeDelta > 0)
        rpm = (revolutionDelta * 60 * 1024) / timeDelta;
    }
    telemetry.crank[kind] = { revolutions, eventTime };
  }
  if (shouldLogPackets()) {
    log(
      "RX " +
        devices[kind].role +
        " power " +
        watts +
        " W" +
        (rpm !== undefined ? ", " + Math.round(rpm) + " rpm" : "") +
        " [" +
        toHex(view) +
        "]",
      "data",
    );
  }
  recordPower(kind, watts, rpm);
}

export function recordPower(kind, watts, rpm, now = Date.now()) {
  const samples = telemetry.power[kind];
  samples.push({ t: now, w: watts });
  while (samples.length && now - samples[0].t > 3000) samples.shift();
  if (rpm !== undefined && rpm < 250)
    telemetry.cadence[kind] = { rpm, at: now };
}

export function handleHeartRatePacket(view, receivedAt = new Date().getTime()) {
  countPacket();
  if (view.byteLength < 2) return;
  const flags = view.getUint8(0);
  const wide = flags & 0x01;
  if (wide && view.byteLength < 3) return;
  const bpm = wide ? view.getUint16(1, true) : view.getUint8(1);
  let offset = wide ? 3 : 2;
  if (flags & 0x08) offset += 2;
  const intervals = [];
  if (flags & 0x10) {
    for (; offset + 1 < view.byteLength; offset += 2)
      intervals.push((view.getUint16(offset, true) * 1000) / 1024);
  }
  if (shouldLogPackets()) {
    log(
      "RX HR " +
        bpm +
        " bpm" +
        (intervals.length
          ? ", RR " + intervals.map((rr) => Math.round(rr)).join("/") + " ms"
          : "") +
        " [" +
        toHex(view) +
        "]",
      "data",
    );
  }
  recordHeartRate(bpm, intervals, receivedAt, "bluetooth");
}

export function resetRrData() {
  telemetry.rrLog = [];
  const connected = Object.values(devices).some((d) => d.state === "connected");
  telemetry.rrStartedAt = connected ? new Date().getTime() : null;
  telemetry.beats = [];
  telemetry.rejected = [];
  telemetry.lastGoodRr = null;
  telemetry.gapPending = false;
  telemetry.rejectStreak = 0;
}

export function recordHeartRate(
  bpm,
  intervals,
  receivedAt = new Date().getTime(),
  source = "bluetooth",
) {
  const now = Date.now();
  telemetry.heartRate = { bpm, at: now };
  if (!intervals.length) return;

  // Notifications can arrive during setup, before the battery read finishes.
  const recording =
    devices.hr.state === "connected" || devices.hr.state === "connecting";
  const timestampUtc = new Date(receivedAt).toISOString();
  const elapsedMs =
    telemetry.rrStartedAt === null ? null : receivedAt - telemetry.rrStartedAt;
  const log = telemetry.rrLog;
  const packetId = (log.at(-1)?.packetId ?? 0) + 1;
  const first = log.length;
  for (const rr of intervals) {
    const reference = telemetry.lastGoodRr;
    const outOfRange = rr < 300 || rr > 2000;
    const jump =
      reference !== null && Math.abs(rr - reference) / reference > 0.2;
    const rejected = outOfRange || (jump && telemetry.rejectStreak < 5);
    if (recording) {
      log.push({
        timestampUtc,
        elapsedMs,
        // The filter drops rejected intervals and never substitutes a value.
        corrected: null,
        correctionApplied: false,
        packetId,
        source,
        rr,
        rejected,
        rideRowsBefore: telemetry.fullRideLog.length,
      });
    }
    if (rejected) {
      telemetry.rejected.push(now);
      telemetry.rejectStreak++;
      telemetry.gapPending = true;
    } else {
      telemetry.beats.push({
        t: now,
        rr,
        afterGap: telemetry.gapPending,
      });
      telemetry.lastGoodRr = rr;
      telemetry.gapPending = false;
      telemetry.rejectStreak = 0;
      $("liveRrDisplay").textContent = Math.round(rr);
    }
  }

  // Estimate relative beat ends within this packet only. Never feed these
  // offsets back into the receipt-time windows used by live HRV.
  let offset = 0;
  for (let i = log.length - 1; i >= first; i--) {
    log[i].beatOffset = offset;
    offset -= log[i].rr;
  }
}

export function averagePower(kind, now) {
  if (devices[kind].state !== "connected") return null;
  const recent = telemetry.power[kind].filter(
    (sample) => now - sample.t <= 3000,
  );
  return recent.length ? average(recent.map((sample) => sample.w)) : null;
}

function currentCadence(now) {
  for (const kind of ["pedals", "trainer"]) {
    const cadence = telemetry.cadence[kind];
    if (devices[kind].state === "connected" && cadence) {
      return {
        rpm: now - cadence.at < 3000 ? Math.round(cadence.rpm) : 0,
        source: kind === "pedals" ? "pedals" : "Kickr",
      };
    }
  }
  return null;
}

function renderPowerReadout(kind, watts) {
  const prefix = kind === "trainer" ? "trainerPower" : "pedalPower";
  const d = devices[kind];
  $(prefix + "Display").textContent = watts === null ? "--" : Math.round(watts);
  $(prefix + "Sub").textContent =
    d.state !== "connected"
      ? "not connected"
      : watts === null
        ? "waiting for data"
        : d.demo
          ? "demo data"
          : "live";
}

export function renderLive(now = Date.now()) {
  const trainerWatts = averagePower("trainer", now);
  const pedalWatts = averagePower("pedals", now);
  renderPowerReadout("trainer", trainerWatts);
  renderPowerReadout("pedals", pedalWatts);

  const targetWatts = ride.target.kind === "erg" ? ride.target.value : null;
  updateTargetDeviation(pedalWatts, targetWatts);

  if (trainerWatts !== null && pedalWatts !== null) {
    const delta = pedalWatts - trainerWatts;
    const sign = delta > 0 ? "+" : "";
    $("deltaDisplay").textContent = sign + Math.round(delta);
    $("deltaSub").textContent =
      trainerWatts > 0
        ? sign + ((delta / trainerWatts) * 100).toFixed(1) + " % vs Kickr"
        : "\u00a0";
  } else {
    $("deltaDisplay").textContent = "--";
    $("deltaSub").textContent = "\u00a0";
  }

  const cadence = currentCadence(now);
  $("liveCadenceDisplay").textContent = cadence ? cadence.rpm : "--";

  const heartRate = telemetry.heartRate;
  const heartRateText =
    devices.hr.state === "connected" && heartRate && now - heartRate.at < 5000
      ? heartRate.bpm
      : "--";
  $("topHrDisplay").textContent = heartRateText;
  $("liveHrDisplay").textContent = heartRateText;

  $("totalTimeDisplay").textContent = formatTime(ride.seconds);
  const remaining = workout.points.length
    ? Math.max(0, workout.duration - workout.elapsed)
    : null;
  $("workoutRemainingDisplay").textContent =
    remaining === null ? "--" : formatTime(Math.ceil(remaining));
  $("workoutRemainingSub").textContent =
    remaining === null ? "no workout" : `${formatTime(workout.duration)}`;
  if (remaining) {
    $("workoutRemainingSubNote").textContent = "of ";
    $("workoutRemainingSub").classList.add("metric-value");
  }

  let intervalElapsed = ride.intervalSeconds;
  let intervalTotal = null; // null = lap timer (free ride / manual control)

  let intervalLabelText = null; // null = default label in updateInterval

  if (ride.targetSource === "workout") {
    const info = workoutValueAt(workout.elapsed);
    const total = info.segmentEnd - info.segmentStart;
    if (total > 0) {
      intervalElapsed = workout.elapsed - info.segmentStart;
      intervalTotal = total;
      const pos = intervalPosition();
      intervalLabelText = `Interval ${pos.index} of ${pos.total}`;
    }
  }

  const status = testStatus(intervalPosition());
  if (status) intervalLabelText = status.label;

  updateInterval(intervalElapsed, intervalTotal, intervalLabelText);
  updateTestBadges();
  renderPowerMetrics();
  renderHrv(now);
  drawPowerChart();
}

let lastMatchDemo = null;

function syncMatchMode() {
  const isDemo = Boolean(devices.trainer.demo || devices.pedals.demo);
  if (lastMatchDemo !== null && lastMatchDemo !== isDemo) {
    powerMatch.reset();
    powerMatch.resetActive();
    forgetTrainerWrites();
  }
  lastMatchDemo = isDemo;
}

function matchSample(now, target, trainer, pedals, cadence, info) {
  syncMatchMode();

  const pedal = telemetry.power.pedals.at(-1);
  const kickr = telemetry.power.trainer.at(-1);
  const crank = telemetry.cadence.pedals ?? telemetry.cadence.trainer;
  const { command, pending, revision } = writeHistory;
  const ramp =
    !!info &&
    info.segment < workout.points.length &&
    workout.points[info.segment - 1].v !== workout.points[info.segment].v;
  let fault = writeHistory.fault;
  // A hung write is a hard fault; a normal pending write must not mask one.
  if (writeTimedOut(now)) fault = "write timeout";
  else if (pending && !fault) fault = "write pending";
  if (ride.targetSource === "workout" && !workout.playing)
    fault = "workout paused";
  if (
    devices.trainer.state !== "connected" ||
    devices.pedals.state !== "connected"
  )
    fault = "disconnected";

  // Check every packet contributing to the existing smoothed measurements.
  const badPacket =
    command != null &&
    [telemetry.power.pedals, telemetry.power.trainer].some((stream) =>
      stream.some(
        ({ t, w }) =>
          now - t <= settings.smoothing &&
          (!(w > 0) || Math.abs(w - command) > settings.maxDeviation * command),
      ),
    );
  const input = {
    time: ride.seconds * 1000,
    now,
    target,
    command,
    revision,
    fault,
    ramp,
    activeAdjust: pending
      ? writeHistory.pendingActiveAdjust
      : writeHistory.activeAdjust,
    pedal: pedals,
    trainer,
    cadence,
    badPacket,
    rawPedal: pedal?.w,
    rawTrainer: kickr?.w,
    pedalAge: pedal ? now - pedal.t : null,
    trainerAge: kickr ? now - kickr.t : null,
    cadenceAge: crank ? now - crank.at : null,
  };
  const result = powerMatch.sample(input);
  let activeComp = null;
  if (
    powerMatch.enabled &&
    powerMatch.active &&
    ride.target.kind === "erg" &&
    target != null
  ) {
    activeComp = getActiveErgOffset(target, now);
    writeHistory.rawTarget = activeComp.rawTarget;
    writeHistory.activeReason = activeComp.reason;
    if (
      devices.trainer.state === "connected" &&
      !writeHistory.pending &&
      activeComp.sentTarget != null &&
      activeComp.sentTarget !== writeHistory.command
    ) {
      sendTrainerCommand(
        commands.erg(target),
        "PowerMatch ERG " + target + " W",
        { activeAdjust: true, compensation: activeComp, now },
      );
    } else if (activeComp.sentTarget === writeHistory.command) {
      writeHistory.sentTarget = activeComp.sentTarget;
      writeHistory.appliedOffset = activeComp.appliedOffset;
    }
  }
  return {
    ergCommand: command,
    matchEnabled: result.enabled,
    matchActive: powerMatch.active,
    matchState: result.state,
    matchOffset: result.offset,
    matchEstimated: result.estimatedPct,
    matchProposed: result.proposedPct,
    matchCommand: result.proposed,
    matchConfidence: result.confidence,
    matchSaturated: result.saturated,
    matchValid: result.valid,
    matchReason: result.reason,
    matchRawTarget: activeComp?.rawTarget ?? writeHistory.rawTarget ?? target,
    matchSentTarget:
      activeComp?.sentTarget ?? writeHistory.sentTarget ?? command,
    matchAppliedOffset:
      activeComp?.appliedOffset ??
      (powerMatch.active ? writeHistory.appliedOffset : 0),
    matchActiveReason:
      activeComp?.reason ?? (powerMatch.enabled ? "passive" : "off"),
    pedalAge: input.pedalAge,
    trainerAge: input.trainerAge,
    cadenceAge: input.cadenceAge,
    rawPedal: input.rawPedal,
    rawTrainer: input.rawTrainer,
    matchTime: input.time,
    matchLearned: result.learned,
    matchRamp: ramp,
    matchRevision: revision,
    matchFault: fault,
    matchBadPacket: badPacket,
    trainerPedalGap:
      trainer == null || pedals == null ? null : trainer - pedals,
  };
}

export function recordHistorySample(now, elapsedSeconds = 1) {
  if (
    devices.trainer.state !== "connected" &&
    devices.pedals.state !== "connected" &&
    devices.hr.state !== "connected"
  )
    return;
  const rounded = (value) => (value === null ? null : Math.round(value));

  let currentHr = null;
  if (telemetry.heartRate && now - telemetry.heartRate.at < 5000) {
    currentHr = telemetry.heartRate.bpm;
  }

  const trainer = rounded(averagePower("trainer", now));
  const pedals = rounded(averagePower("pedals", now));
  const target = ride.target.kind === "erg" ? ride.target.value : null;
  const hr = rounded(currentHr);
  const cadenceObj = currentCadence(now);
  const primaryPower = pedals !== null ? pedals : trainer;

  // Update NP, TSS, and W' Balance
  updatePowerMetrics(primaryPower, elapsedSeconds);

  const dfa = currentDfaSample(now);

  telemetry.history.push({ trainer, pedals, target, hr, dfaA1: dfa.dfaA1 });

  if (telemetry.history.length > HISTORY_SECONDS) telemetry.history.shift();

  // Only tag rows while a workout is actually playing, so paused time is ignored
  const wInfo =
    ride.targetSource === "workout" && workout.playing
      ? workoutValueAt(workout.elapsed)
      : null;
  const pos = wInfo ? intervalPosition() : null;
  const inInterval = pos !== null && pos.index > 0;

  // Use the wall clock even when test mode accelerates Date.now().
  telemetry.fullRideLog.push({
    timestampUtc: new Date().toISOString(),
    elapsedSeconds: Math.round(ride.seconds),
    formattedTime: formatTime(ride.seconds),
    pedals,
    trainer,
    target,
    np:
      telemetry.normalizedPower !== null
        ? Math.round(telemetry.normalizedPower)
        : null,
    tss: telemetry.tss,
    wPrimeBal: telemetry.wPrimeBalance,
    hr,
    cadence: cadenceObj ? cadenceObj.rpm : null,
    ...dfa,
    ...matchSample(now, target, trainer, pedals, cadenceObj?.rpm, wInfo),
    segment: inInterval ? pos.index : null,
    segElapsed: inInterval
      ? Math.round(workout.elapsed - wInfo.segmentStart)
      : null,
    segRemaining: inInterval
      ? Math.round(wInfo.segmentEnd - workout.elapsed)
      : null,
  });
  if (Math.round(ride.seconds) % 5 === 0) {
    renderDriftTable(); // live drift, every 5 s
    const inWarmup = pos !== null && pos.index === 1;
    if (!inWarmup) pushDfaSample(now, dfa.dfaA1);
    updateDfaVerdict(
      dfaVerdict(now, workout.playing ? workout.goal : "", inWarmup),
    );
  }
}

function demoRiderPower() {
  const { kind, value } = ride.target;
  if (kind === "erg") {
    if (devices.trainer.demo && Number.isFinite(writeHistory.sentTarget)) {
      return writeHistory.sentTarget;
    }
    return value;
  }
  if (kind === "resistance") return 60 + value * 3.2;
  if (kind === "level") return 90 + value * 28;
  return clamp(170 + value * 18, 40, 450);
}

// Demo rider model, from a real AeT ride: pedal watts -> DFA a1.
const DEMO_A1_BY_POWER = [
  [100, 1.3],
  [140, 1.26],
  [148.5, 1.23],
  [160.8, 0.91],
  [169.8, 0.77],
  [181.5, 0.75],
  [192.9, 0.62],
  [213, 0.49],
  [260, 0.42],
];
// AR(1) coefficient that produces a given a1 on 4-16 beat boxes (measured by simulation).
const DEMO_PHI_BY_A1 = [
  [0.37, -0.4],
  [0.47, -0.2],
  [0.58, 0],
  [0.71, 0.2],
  [0.85, 0.4],
  [1.03, 0.6],
  [1.23, 0.8],
  [1.3, 0.85],
];
const DEMO_RR_SD = 10; // ms, spread of the beat-to-beat noise

function lookup(table, x) {
  if (x <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++) {
    if (x <= table[i][0]) {
      const [x0, y0] = table[i - 1];
      const [x1, y1] = table[i];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return table[table.length - 1][1];
}

function gaussian() {
  let u = 0;
  while (u === 0) u = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}

export function generateDemoData(now) {
  const isDemo = (kind) =>
    devices[kind].state === "connected" && devices[kind].demo;
  const riderPower = demoRiderPower();
  if (isDemo("trainer")) {
    countPacket();
    recordPower(
      "trainer",
      Math.max(0, Math.round(riderPower + (Math.random() - 0.5) * 12)),
      undefined,
      now,
    );
  }
  if (isDemo("hr")) {
    countPacket();
    const pedalW = riderPower * 1.02; // matches the demo pedal reading
    const settledHeartRate = clamp(40 + pedalW * 0.54, 55, 185);
    const phi = lookup(DEMO_PHI_BY_A1, lookup(DEMO_A1_BY_POWER, pedalW));
    demo.heartRate +=
      (settledHeartRate - demo.heartRate) * 0.03 + (Math.random() - 0.5) * 0.4;
    demo.beatClock += 1000;
    const intervals = [];
    while (demo.beatClock >= demo.nextRr) {
      demo.beatClock -= demo.nextRr;
      intervals.push(demo.nextRr);
      demo.rrDrift =
        phi * demo.rrDrift + DEMO_RR_SD * Math.sqrt(1 - phi * phi) * gaussian();
      demo.nextRr = 60000 / demo.heartRate + demo.rrDrift;
    }
    recordHeartRate(
      Math.round(demo.heartRate),
      intervals,
      new Date().getTime(),
      "demo",
    );
  }
  if (isDemo("pedals")) {
    countPacket();
    const cadence = 88 + Math.sin(now / 15000) * 4 + (Math.random() - 0.5) * 2;
    recordPower(
      "pedals",
      Math.max(0, Math.round(riderPower * 1.02 + (Math.random() - 0.5) * 16)),
      cadence,
      now,
    );
  }
  if (
    shouldLogPackets() &&
    (isDemo("trainer") || isDemo("pedals") || isDemo("hr"))
  ) {
    log(
      "Demo packets generated (target " + Math.round(riderPower) + " W).",
      "data",
    );
  }
}
