// Passive observer. Inputs are snapshots, outputs are estimates only.
// Times in ms, powers in W, rates and limits expressed as fractions.
export const settings = Object.freeze({
  window: 15000,
  learnEvery: 15000,
  adjustEvery: 4000,
  hold: 12000,
  step: 0.01,
  deadbandW: 2,
  deadband: 0.01,
  entry: 0.04,
  limit: 0.1,
  internal: 0.16,
  rate: 0.25,
  support: 2,
  // Entry classification, recency and extrapolation beyond observed outputs.
  smallChange: 0.05,
  decay: 600000,
  extrapolation: 0.25,
  // Sensor age and tick gaps in ms. Cadence bounds and drops in rpm.
  maxAge: 2000,
  maxGap: 2500,
  smoothing: 3000,
  cadenceDrop: 12,
  minRpm: 40,
  maxRpm: 180,
  // Power deviations relative to command, window CV relative to mean.
  maxExcursion: 0.075,
  maxSpread: 0.15,
  maxDeviation: 0.25,
  maxCv: 0.05,
});
export const activeSettings = Object.freeze({
  maxOffsetW: 25,
  maxOffsetPct: 0.15,
  maxSlewWPerSec: 1,
  maxSlewPerWrite: 2,
  minTargetW: 0,
  maxTargetW: 2000,
});
const p = settings;
const bound = (x, limit) => Math.max(-limit, Math.min(limit, x));
const positive = (x) => Number.isFinite(x) && x > 0;
const supported = (point) => point.count >= p.support;
const TRANSIENT_HOLD_REASONS = new Set([
  "write pending",
  "pedal excursion",
  "pedal jump",
  "unstable window",
  "cadence drop",
  "power outlier",
  "transition",
  "learning",
  "stale",
]);

// Integrate by time, not packet count. Clip the first span at the window edge.
function summarize(samples) {
  const start = samples.at(-1).time - p.window;
  const mean = (key) => {
    let sum = 0,
      square = 0;
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1],
        b = samples[i];
      const dt = b.time - Math.max(start, a.time);
      if (dt <= 0) continue;
      const y = b[key],
        x = y + ((a[key] - y) * dt) / (b.time - a.time);
      sum += ((x + y) * dt) / 2;
      square += ((x * x + y * y) * dt) / 2;
    }
    const value = sum / p.window;
    return {
      value,
      cv: Math.sqrt(Math.max(0, square / p.window - value ** 2)) / value,
    };
  };
  const pedal = mean("pedal"),
    trainer = mean("trainer");
  const cv = Math.max(pedal.cv, trainer.cv, mean("cadence").cv);
  return { pedal: pedal.value, trainer: trainer.value, cv };
}

export class PowerMatch {
  constructor() {
    this.enabled = false;
    this.active = false;
    this.reset();
  }

  reset() {
    this.profile = new Map();
    this.restart();
  }

  resetActive() {
    this.activeApplied = 0;
    this.activeLastAt = null;
    this.activeTarget = null;
    this.activeReason = this.active
      ? "learning"
      : this.enabled
        ? "passive"
        : "off";
    this.trackingTarget = null;
  }

  restart() {
    this.previous = null;
    this.samples = [];
    this.entryPending = false;
    this.applied = 0;
    this.nextStep = Infinity;
    this.holdUntil = 0;
    this.nextLearn = 0;
    this.frozen = { pedalAge: 0, trainerAge: 0 };
    this.lastSample = null;
    this.lastSampleAt = null;
    this.resetActive();
  }

  enable(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) this.active = false;
    this.restart();
  }

  setActive(active) {
    this.active = Boolean(active);
    this.resetActive();
  }

  points() {
    return [...this.profile.values()].sort((a, b) => a.command - b.command);
  }

  learn({ command, time }, { pedal, trainer, cv }) {
    const old = this.profile.get(command);
    const quality = 1 / (1 + (cv / p.maxCv) ** 2);
    // Let stale evidence yield to new measurements, retaining at least
    // half its usual weight. No time term is added to the observed error.
    const retention = old
      ? 0.5 +
        0.5 * Math.exp(-Math.max(0, time - old.time - p.learnEvery) / p.decay)
      : 0;
    const prior = !old
      ? 0
      : supported(old)
        ? (1 - p.rate) / p.rate
        : old.quality;
    const gain = quality / (quality + prior * retention);
    const blend = (key, value) =>
      old ? old[key] + gain * (value - old[key]) : value;
    this.profile.set(command, {
      command,
      time,
      quality,
      count: (old?.count ?? 0) + 1,
      pedal: blend("pedal", pedal),
      gap: blend("gap", trainer - pedal),
      offset: bound(blend("offset", command - pedal), p.internal * command),
    });
  }

  estimateDetail(target) {
    const points = this.points().filter(supported);
    const result = (offset, confidence, local) => ({
      offset: bound(offset, target * p.internal),
      confidence,
      local,
    });
    if (!points.length)
      return { offset: null, confidence: "none", local: false };
    // Invert only rising segments of the command -> pedal polyline.
    // Multiple crossings or a large reversal make a unique inverse unreliable,
    // while minor ±1–2 W noise reversals between adjacent commands fall back locally.
    const outputs = points.map((q) => q.command - q.offset);
    const crossings = [];
    const noiseTol = Math.max(p.deadbandW, target * p.deadband);
    let minorReversalOffset = null;
    for (let i = 0; i < points.length; i++) {
      const x = outputs[i],
        y = outputs[i + 1];
      if (target === x) crossings.push(points[i].command);
      if (x < target && target < y)
        crossings.push(
          points[i].command +
            ((target - x) / (y - x)) *
              (points[i + 1].command - points[i].command),
        );
      if (y <= target && target <= x) {
        const closeCommands =
          points[i + 1].command - points[i].command <=
          activeSettings.maxSlewPerWrite;
        if (closeCommands && x - y <= noiseTol) {
          minorReversalOffset = (points[i].offset + points[i + 1].offset) / 2;
        } else {
          return result(0, "low", false);
        }
      }
    }
    if (crossings.length === 1)
      return result(crossings[0] - target, "high", true);
    if (crossings.length) {
      const minC = Math.min(...crossings);
      const maxC = Math.max(...crossings);
      if (maxC - minC <= activeSettings.maxSlewPerWrite) {
        const avgC = crossings.reduce((a, b) => a + b, 0) / crossings.length;
        return result(avgC - target, "low", true);
      }
      return result(0, "low", false);
    }
    if (minorReversalOffset != null)
      return result(minorReversalOffset, "low", true);

    // Outside measured output support, fade the nearest offset to zero.
    const nearest = points.reduce((a, b) =>
      Math.abs(b.command - b.offset - target) <
      Math.abs(a.command - a.offset - target)
        ? b
        : a,
    );
    const distance = Math.max(
      0,
      Math.abs(nearest.command - nearest.offset - target) -
        Math.abs(nearest.offset),
    );
    const fade = Math.max(
      0,
      1 - distance / (nearest.command * p.extrapolation),
    );
    return result(
      nearest.offset * fade,
      "low",
      distance <= nearest.command * p.smallChange,
    );
  }

  estimate(target) {
    const { offset, confidence } = this.estimateDetail(target);
    return { offset, confidence };
  }

  invalid(s) {
    if (s.fault) return s.fault;
    if (!positive(s.command)) return "no ERG write";
    if (![s.pedal, s.trainer, s.rawPedal, s.rawTrainer].every(positive))
      return "missing or zero power";
    if (
      ![s.pedalAge, s.trainerAge, s.cadenceAge].every(
        (age) => Number.isFinite(age) && age >= 0 && age <= p.maxAge,
      )
    )
      return "stale data";
    if (!(s.cadence >= p.minRpm && s.cadence <= p.maxRpm)) return "cadence";
    const last = this.previous;
    if (last) {
      const dt = s.time - last.time;
      if (!(dt > 0 && dt <= p.maxGap)) return "sampling gap";
      let frozen = false;
      for (const key of ["pedalAge", "trainerAge"]) {
        if (last[key] != null && s[key] >= last[key] + dt - 0.5)
          this.frozen[key]++;
        else this.frozen[key] = 0;
        if (this.frozen[key] >= 2) frozen = true;
      }
      if (frozen) return "frozen timestamp";
      if (last.cadence - s.cadence >= p.cadenceDrop) return "cadence drop";
    }
    if (
      s.badPacket ||
      [s.pedal, s.trainer, s.rawPedal, s.rawTrainer].some(
        (w) => Math.abs(w - s.command) > p.maxDeviation * s.command,
      )
    )
      return "power outlier";
    if (
      this.samples.length >= 5 &&
      last?.command === s.command &&
      last.target === s.target
    ) {
      const recent = this.samples
        .slice(-5)
        .map((row) => row.pedal)
        .sort((a, b) => a - b);
      if (
        Math.max(
          Math.abs(s.rawPedal - recent[2]),
          Math.abs(s.pedal - recent[2]),
        ) >
        p.maxExcursion * s.command
      )
        return "pedal excursion";
    }
    if (
      last &&
      last.command === s.command &&
      Math.abs(s.rawPedal - last.rawPedal) > p.maxSpread * s.command
    )
      return "pedal jump";
    return null;
  }

  sample(s) {
    const { time, target, command } = s;
    const sampleAt = s.now ?? time;
    const base = { enabled: this.enabled, valid: false, saturated: false };
    if (!this.enabled) {
      const out = { ...base, state: "disabled" };
      this.lastSample = out;
      this.lastSampleAt = sampleAt;
      return out;
    }
    if (!positive(target)) {
      this.restart();
      const out = { ...base, state: "suspended", reason: "no ERG target" };
      this.lastSample = out;
      this.lastSampleAt = sampleAt;
      return out;
    }
    const last = this.previous;
    const changed = last?.target !== target;
    const problem = this.invalid(s);
    this.previous = s;
    const isPendingActiveAdjust =
      this.active &&
      problem === "write pending" &&
      Boolean(s.activeAdjust) &&
      !changed &&
      !s.ramp &&
      last != null;
    if (isPendingActiveAdjust) {
      const out = {
        ...(this.lastSample ?? { ...base, state: "learning" }),
        enabled: this.enabled,
        state:
          this.trackingTarget === target
            ? "tracking"
            : (this.lastSample?.state ?? "learning"),
        reason: "write pending",
        valid: false,
        learned: false,
      };
      this.lastSample = out;
      this.lastSampleAt = sampleAt;
      return out;
    }
    const isActiveStep =
      this.active &&
      Boolean(s.activeAdjust) &&
      !changed &&
      !s.ramp &&
      !problem &&
      last?.command != null &&
      Math.abs(command - last.command) <= activeSettings.maxSlewPerWrite;
    if (
      changed ||
      last?.command !== command ||
      last?.revision !== s.revision ||
      s.ramp
    ) {
      if (!isActiveStep) {
        this.holdUntil = time + p.hold;
        this.trackingTarget = null;
      }
      this.samples = [];
    }
    if (changed) {
      const small =
        last && Math.abs(target - last.target) <= last.target * p.smallChange;
      // Carry watts across small changes so the proposal follows their direction.
      this.applied = small ? bound(this.applied, target * p.limit) : 0;
      this.entryPending = !small && !s.ramp;
    }
    if (this.entryPending && !problem && !s.ramp) {
      const { offset } = this.estimate(target);
      if (Math.abs(offset) > Math.max(p.deadbandW, target * p.deadband))
        this.applied = bound(offset, p.entry * target);
      this.entryPending = false;
    } else if (problem !== "write pending") {
      this.entryPending = false;
    }

    let reason =
      problem ||
      (s.ramp ? "ramp" : time < this.holdUntil ? "transition" : null);
    let learned = false;
    if (!reason) {
      this.samples.push(s);
      while (this.samples[1]?.time <= time - p.window) this.samples.shift();
      if (time - this.samples[0].time >= p.window) {
        const stats = summarize(this.samples);
        if (stats.cv > p.maxCv) reason = "unstable window";
        else if (time >= this.nextLearn) {
          this.learn(s, stats);
          learned = true;
          this.nextLearn = time + p.learnEvery;
        }
      }
    }
    if (reason) {
      this.samples = [];
      this.nextStep = Infinity;
      this.trackingTarget = null;
      if (problem)
        this.holdUntil = Math.max(this.holdUntil, time + p.smoothing);
    }
    const ready =
      this.samples.length && time - this.samples[0].time >= p.window;
    const { offset, confidence } = this.estimate(target);
    const cap = target * p.limit;
    if (ready && offset != null) {
      if (this.nextStep === Infinity) this.nextStep = time;
      if (time >= this.nextStep) {
        const error = offset - this.applied;
        if (
          Math.abs(error) > Math.max(p.deadbandW, target * p.deadband) ||
          Math.abs(offset) >= cap
        )
          this.applied = bound(
            this.applied + bound(error, p.step * target),
            cap,
          );
        this.nextStep = time + p.adjustEvery;
      }
    }
    const lower = Math.ceil(target - cap),
      upper = Math.floor(target + cap);
    const proposed = Math.max(
      lower,
      Math.min(upper, Math.round(target + this.applied)),
    );
    const saturated =
      offset != null &&
      Math.abs(offset) >= cap &&
      proposed === (offset > 0 ? upper : lower);
    const tracking =
      !reason &&
      offset != null &&
      (ready || (this.active && this.trackingTarget === target));
    if (tracking) this.trackingTarget = target;
    const out = {
      ...base,
      state: reason ? "suspended" : tracking ? "tracking" : "learning",
      reason: reason || (saturated ? "10% limit" : null),
      valid: !reason,
      learned,
      offset,
      confidence,
      saturated,
      proposed,
      estimatedPct: offset == null ? null : (offset * 100) / target,
      proposedPct: ((proposed - target) * 100) / target,
    };
    this.lastSample = out;
    this.lastSampleAt = sampleAt;
    return out;
  }

  getActiveErgOffset(rawTarget, now = this.lastSampleAt) {
    const clampTarget = (w) =>
      Math.max(
        activeSettings.minTargetW,
        Math.min(activeSettings.maxTargetW, Math.round(w)),
      );
    const baseTarget = Number.isFinite(rawTarget)
      ? clampTarget(rawTarget)
      : null;
    const failSafe = (reason) => {
      this.activeApplied = 0;
      this.activeLastAt = null;
      this.activeTarget = null;
      this.activeReason = reason;
      return {
        rawTarget: baseTarget,
        appliedOffset: 0,
        sentTarget: baseTarget,
        clamped: false,
        reason,
      };
    };
    const holdActive = (reason) => {
      if (now != null) this.activeLastAt = now;
      const sentTarget = clampTarget(rawTarget + this.activeApplied);
      const appliedOffset = sentTarget - baseTarget;
      const holdReason = "hold (" + reason + ")";
      this.activeReason = holdReason;
      return {
        rawTarget: baseTarget,
        appliedOffset,
        sentTarget,
        clamped: false,
        reason: holdReason,
      };
    };

    if (!this.enabled) return failSafe("off");
    if (!this.active) return failSafe("passive");
    if (!positive(rawTarget)) return failSafe("no target");

    const sample = this.lastSample;
    if (!sample) return failSafe("learning");

    if (
      now != null &&
      this.lastSampleAt != null &&
      now - this.lastSampleAt > p.maxAge
    ) {
      return failSafe("stale");
    }

    const canSoftHold =
      this.activeApplied !== 0 && this.activeTarget === baseTarget;

    if (sample.reason === "write pending" && canSoftHold) {
      return holdActive("write pending");
    }

    if (sample.state !== "tracking") {
      let reason = sample.reason || sample.state;
      if (reason === "stale data" || reason === "frozen timestamp")
        reason = "stale";
      if (canSoftHold && TRANSIENT_HOLD_REASONS.has(reason)) {
        return holdActive(reason);
      }
      return failSafe(reason);
    }

    const { offset, confidence, local } = this.estimateDetail(rawTarget);
    if (
      offset == null ||
      confidence === "none" ||
      (confidence === "low" && !local)
    ) {
      return failSafe("low conf");
    }

    const cap = Math.min(
      activeSettings.maxOffsetW,
      rawTarget * activeSettings.maxOffsetPct,
    );
    const clamped = Math.abs(offset) > cap;
    const desired = bound(offset, cap);

    const dtSec =
      this.activeLastAt == null || now == null
        ? 1
        : Math.max(0, (now - this.activeLastAt) / 1000);
    const maxStep = Math.min(
      activeSettings.maxSlewPerWrite,
      dtSec * activeSettings.maxSlewWPerSec,
    );
    const delta = bound(desired - this.activeApplied, maxStep);
    this.activeApplied = bound(this.activeApplied + delta, cap);
    this.activeTarget = baseTarget;
    if (now != null) this.activeLastAt = now;

    const sentTarget = clampTarget(rawTarget + this.activeApplied);
    const appliedOffset = sentTarget - baseTarget;
    const reason = clamped ? "clamped" : "active";
    this.activeReason = reason;

    return {
      rawTarget: baseTarget,
      appliedOffset,
      sentTarget,
      clamped,
      reason,
    };
  }
}

export const powerMatch = new PowerMatch();

export function getActiveErgOffset(rawTarget, now) {
  return powerMatch.getActiveErgOffset(rawTarget, now);
}
