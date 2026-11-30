// aetResult.js — shows the AeT test result and keeps a short history of tests.
import { inDemo, ride, store, telemetry, workout } from "../state.js";
import { showModal } from "../ui/ui.js";
import { analyseAet } from "./aetFit.js";

const HISTORY_KEY = "aetResults";

export const isAetTest = () => workout.goal === "aet";

function line(label, x, ftp, topW) {
  if (x.inRange) {
    const hr = x.hr ? `, about ${x.hr} bpm` : "";
    return `${label}: ${x.watts} W (${x.pctFtp}% of FTP)${hr}`;
  }
  return x.above
    ? `${label}: not reached. a1 stayed above this up to ${topW} W.`
    : `${label}: below the tested range, so it can't be read from this test.`;
}

// Keeps one entry per ride and returns the one before it, for comparison.
function rememberAndGetPrevious(result) {
  const all = store.get(HISTORY_KEY, []);
  const at = ride.startedAt;
  const previous = all.filter((e) => e.at !== at).at(-1) ?? null;
  const entry = {
    at,
    date: new Date().toISOString().slice(0, 10),
    aet: result.aet.inRange ? result.aet.watts : null,
    ant: result.ant.inRange ? result.ant.watts : null,
    ftp: result.ftp,
  };
  store.set(HISTORY_KEY, [...all.filter((e) => e.at !== at), entry].slice(-20));
  return previous;
}

export function showAetResult() {
  const result = analyseAet(telemetry.fullRideLog, workout.ftp);
  if (!result || !result.fit) {
    const enough = result && result.used.length >= 3;
    showModal(
      "AeT analysis",
      enough
        ? "a1 did not fall as power rose, so no line can be fitted. This usually means noisy or artefact-filled RR data. Check the HR strap and repeat the test."
        : "Not enough settled blocks to analyse. Each block needs its last minute recorded with HR and a1, and at least 3 blocks need a1 at or below 1.0.",
    );
    return;
  }
  const { aet, ant, fit, used, blocks, range, ftp } = result;
  const parts = [
    line("AeT (a1 0.75)", aet, ftp, range.hi),
    line("AnT (a1 0.50)", ant, ftp, range.hi),
    `Fit R² ${fit.r2.toFixed(2)} from ${used.length} blocks (${range.lo}–${range.hi} W).`,
  ];

  const suspect = blocks.filter((b) => b.suspect);
  if (suspect.length)
    parts.push(
      "Left out (a1 rose against the trend, likely an RR artefact): " +
        suspect.map((b) => `${Math.round(b.power)} W`).join(", ") +
        ".",
    );
  if (fit.r2 < 0.8)
    parts.push("The fit is weak. Treat these numbers as rough.");

  // Gaps worth flagging
  const z2Top = Math.round(ftp * 0.75);
  if (aet.inRange && aet.pctFtp !== null && Math.abs(aet.pctFtp - 75) > 7)
    parts.push(
      `Your zone 2 ceiling is ${z2Top} W (75% of FTP). This AeT is ${Math.abs(aet.pctFtp - 75)} points ${aet.pctFtp > 75 ? "higher" : "lower"}.`,
    );
  if (
    ant.inRange &&
    ant.pctFtp !== null &&
    (ant.pctFtp < 80 || ant.pctFtp > 100)
  )
    parts.push(
      `AnT is ${ant.pctFtp}% of FTP, which is unusual. Check FTP or repeat the test.`,
    );

  const previous = rememberAndGetPrevious(result);
  if (previous && previous.aet && aet.inRange) {
    const d = aet.watts - previous.aet;
    parts.push(
      `Previous test (${previous.date}): AeT ${previous.aet} W, so ${d >= 0 ? "+" : ""}${d} W.`,
    );
  }
  parts.push(
    "Blocks:\n" +
      blocks
        .map(
          (b) =>
            `${Math.round(b.power)} W · ${Math.round(b.hr)} bpm · a1 ${b.a1.toFixed(2)}${b.suspect ? "  (left out)" : ""}`,
        )
        .join("\n"),
  );
  parts.push("Power is pedal power when pedals were connected.");
  showModal(
    inDemo() ? "AeT test result (demo data)" : "AeT test result",
    parts.join("\n\n"),
  );
}
