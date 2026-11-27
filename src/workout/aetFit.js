// aetFit.js — AeT / AnT estimate from an AeT step-test ride log.
// Pure logic with no imports, so it can be tested outside the browser.
//
// Method: each steady block of the test gives one point, taken from its last
// minute (settled: at least 2 minutes after the power change). Mean a1 is then
// fitted against mean power. AeT is where the line crosses a1 = 0.75, AnT where
// it crosses a1 = 0.50.

export const AET_CFG = {
  minSettle: 120, // s into the block before the window may start
  window: 60, // s: the window is the last minute of the block
  minLength: 240, // s: shorter intervals are not test blocks
  maxSpread: 3, // W: target may vary this much and still be a steady block
  unfinishedGap: 10, // s: a block that ended further than this from its end is skipped
  minA1Samples: 40, // valid a1 readings needed in the window
  fitMaxA1: 1.0, // blocks above this are on the flat easy end and are not fitted
  suspectJump: 0.15, // a1 rising by more than this versus the last good block = suspect
  minPoints: 3, // blocks needed to fit
  margin: 5, // W: how far outside the tested range a crossing may fall
  aetA1: 0.75,
  antA1: 0.5,
};

const mean = (xs) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;

function regress(xs, ys) {
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  xs.forEach((x, i) => {
    sxy += (x - mx) * (ys[i] - my);
    sxx += (x - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  });
  if (sxx === 0) return null;
  const m = sxy / sxx;
  return { m, c: my - m * mx, r2: syy === 0 ? 1 : (sxy * sxy) / (sxx * syy) };
}

/** One settled point per steady, finished block, in workout order. */
export function aetBlocks(log, cfg = AET_CFG) {
  const bySeg = new Map();
  for (const r of log) {
    if (r.segment === null || r.segment === undefined) continue;
    if (!bySeg.has(r.segment)) bySeg.set(r.segment, []);
    bySeg.get(r.segment).push(r);
  }
  const out = [];
  for (const [segment, rows] of bySeg) {
    const length = rows[0].segElapsed + rows[0].segRemaining;
    if (length < cfg.minLength) continue;
    const targets = rows.map((r) => r.target).filter((t) => t !== null);
    if (!targets.length) continue;
    if (Math.max(...targets) - Math.min(...targets) > cfg.maxSpread) continue;
    if (Math.min(...rows.map((r) => r.segRemaining)) > cfg.unfinishedGap)
      continue;
    const win = rows.filter(
      (r) => r.segRemaining <= cfg.window && r.segElapsed >= cfg.minSettle,
    );
    const a1s = win.map((r) => r.dfaA1).filter(Number.isFinite);
    if (a1s.length < cfg.minA1Samples) continue;
    const power = win
      .map((r) => r.pedals ?? r.trainer)
      .filter((p) => p !== null && p !== undefined);
    if (!power.length) continue;
    const hr = win.map((r) => r.hr).filter(Number.isFinite);
    out.push({
      segment,
      target: mean(targets),
      power: mean(power),
      hr: mean(hr),
      a1: mean(a1s),
      suspect: false,
    });
  }
  return out.sort((a, b) => a.segment - b.segment);
}

/** Full analysis. Returns null if there are not enough usable blocks. */
export function analyseAet(log, ftp, cfg = AET_CFG) {
  const blocks = aetBlocks(log, cfg);

  // Physiology says a1 falls as power rises. A block that jumps back up
  // (often an RR artefact) is flagged and left out of the fit.
  let lastGood = null;
  for (const b of blocks) {
    if (
      lastGood &&
      lastGood.a1 <= cfg.fitMaxA1 &&
      b.a1 - lastGood.a1 > cfg.suspectJump
    )
      b.suspect = true;
    else lastGood = b;
  }

  const used = blocks.filter((b) => !b.suspect && b.a1 <= cfg.fitMaxA1);
  if (used.length < cfg.minPoints) return { blocks, used, fit: null, ftp };

  const fit = regress(
    used.map((b) => b.power),
    used.map((b) => b.a1),
  );
  if (!fit || fit.m >= 0) return { blocks, used, fit: null, ftp };

  const withHr = used.filter((b) => Number.isFinite(b.hr));
  const hrFit =
    withHr.length >= cfg.minPoints
      ? regress(
          withHr.map((b) => b.power),
          withHr.map((b) => b.hr),
        )
      : null;

  const lo = Math.min(...used.map((b) => b.power));
  const hi = Math.max(...used.map((b) => b.power));
  const cross = (a1) => {
    const watts = (a1 - fit.c) / fit.m;
    return {
      watts: Math.round(watts),
      hr: hrFit ? Math.round(hrFit.c + hrFit.m * watts) : null,
      pctFtp: ftp > 0 ? Math.round((watts / ftp) * 100) : null,
      inRange: watts >= lo - cfg.margin && watts <= hi + cfg.margin,
      above: watts > hi + cfg.margin,
    };
  };

  return {
    blocks,
    used,
    fit,
    range: { lo: Math.round(lo), hi: Math.round(hi) },
    aet: cross(cfg.aetA1),
    ant: cross(cfg.antA1),
    ftp,
  };
}
