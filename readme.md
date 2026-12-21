# ReadMe

#### version 3.7

## Ride CSV export

Select **Save CSV** in the End ride dialog. Each row corresponds to one recorded
sample, in recording order. Timing can vary between samples. The UTF-8 file
uses commas and CRLF line endings. Empty cells indicate unavailable or
inapplicable values. Zero and `false` are explicit values. Export preserves the
precision stored in the ride log.

| Column in file order | Meaning and units |
| --- | --- |
| `elapsed_seconds` | Ride clock, rounded to seconds |
| `formatted_time` | Same elapsed time as MM:SS or H:MM:SS |
| `timestamp_utc` | Computer wall clock when the sample was recorded, ISO 8601 UTC with milliseconds. Test speed only accelerates the ride clock |
| `pedal_power_w` | Pedal power, W, rounded three-second mean |
| `trainer_power_w` | Trainer power, W, rounded three-second mean |
| `target_power_w` | ERG target, W. Blank in other modes |
| `cadence_rpm` | Recorded crank cadence, revolutions per minute, pedals preferred |
| `heart_rate_bpm` | Recent heart rate, beats per minute |
| `dfa_a1` | Dimensionless DFA alpha 1 for the selected RR window. Blank during initialisation or when no finite result is available |
| `normalized_power_w` | Normalized power, W, rounded in the log. Blank until 30 power samples are available |
| `tss` | Cumulative Training Stress Score, points |
| `w_prime_bal_j` | Remaining W′ balance, joules |
| `segment` | One-based workout interval number |
| `segment_elapsed_s` | Rounded seconds since interval start |
| `segment_remaining_s` | Rounded seconds until interval end |
| `dfa_window_s` | Configured RR analysis window at sample time, seconds |
| `rr_count` | Accepted RR intervals in that window, including during initialisation |
| `rr_artifact_pct` | Reserved for RR artefact percentage. Blank because only rejection counts are available |
| `dfa_valid` | `true` when the existing calculation returned a finite value, otherwise `false`. This flag makes no independent assessment of signal quality |
| `temperature_c` | Reserved for temperature in °C. Blank because no temperature reading is collected |
| `erg_command_w` | Last successfully written ERG command, integer W. Recorded even when diagnostics are off. Blank before a write, after disconnect or after a non-ERG write |
| `power_match_enabled` | Diagnostics toggle, boolean |
| `power_match_state` | disabled, suspended, learning or tracking |
| `power_match_offset_w` | Estimated command for the target minus target, W, before proposal limits. Positive means increase command |
| `power_match_estimated_pct` | Offset divided by prescribed target × 100 |
| `power_match_proposed_pct` | Rounded proposal minus target, divided by target × 100 |
| `power_match_proposed_command_w` | Hypothetical integer command in W, never sent |
| `power_match_confidence` | none, low or high, referring to support for the inverse estimate |
| `power_match_saturated` | True when the estimated correction reaches or exceeds 10% and the proposal is at that integer boundary |
| `power_match_valid` | True when this row is eligible for a learning window. A later fault can discard that window |
| `power_match_reason` | Suspension reason or compensation limit, otherwise blank |
| `pedal_data_age_ms`, `trainer_data_age_ms`, `cadence_data_age_ms` | Time since each most recent packet or crank update, ms |
| `pedal_raw_w`, `trainer_raw_w` | Latest individual packet values in W, possibly stale. Check ages |
| `power_match_time_ms` | Unrounded ride clock in ms used for window timing |
| `power_match_learned` | True if a new window was added on this row |
| `power_match_ramp` | True for a sloping workout segment even when its rounded target stays unchanged |
| `power_match_revision` | Connection-local counter for command changes, failures and recovery. Detects changes between samples |
| `power_match_fault` | Input fault such as pending write, failed write, disconnection or pause |
| `power_match_bad_packet` | True if the three-second buffer contains zero, invalid power or a reading over 25% from the written command |
| `trainer_minus_pedal_w` | Reported trainer minus pedal power in W from the two smoothed columns, independent of command history |

Power readings for each source are averaged over packets received in the
preceding three seconds, including the current sample. Adjacent rows can share
packets. Power metrics use the rounded pedal mean when available and fall back
to the trainer mean. All three segment fields are blank during free riding
and pauses. The fallback filename uses the local ride start date, or the local
date of the first sample if the start time is missing.

## PowerMatch diagnostics

Open **Bluetooth log, Intervals.icu & diagnostics → Enable PowerMatch diagnostics**.
The toggle starts off. Ride normally in ERG with both power sources connected.
Proposed commands are estimates only. PowerMatch has no Bluetooth access and
never sends a command. Demo data is excluded. Disabling pauses collection
and clears the current window. Ride data reset also clears the profile.
Nothing is saved for the next ride.

### Reading the panel

- **Disabled** skips estimation. **Waiting** appears before the first sample.
- **Suspended** shows a transition, ramp, pause, unavailable ERG command or
  telemetry problem. Discard the partial window and hold adjustments. A change
  in prescription can still change the displayed proposal.
- **Learning** collects stable data. From a fresh start at 1 Hz, expect the
  first observation at about 27 s and an established point at about 42 s.
- **Tracking** displays a bounded proposal. Confidence is **none** without
  two windows at any one command, **high** at a supported output or between
  supported outputs with a unique rising inverse, and **low** outside support
  or for ambiguous inverses. These are coverage labels, not probabilities.
  The table counts accepted windows per command.

### How it learns

The observer samples the existing rounded three-second power means and cadence
on the ride tick. It indexes windows by the integer watts in completed Wahoo
writes. A write completion records transport success only. Pending commands,
failed writes and reported rejections block learning. A proposed value is
never a measurement or an input to the write queue.

After a 12 s transition hold, time-weighted 15 s windows are evaluated every
15 s. A changed target or command, including an intervening write revision,
starts a new hold. Ramps are excluded throughout. Raw packet checks catch
dropouts hidden by smoothing. Missing, stale or repeated packet timestamps,
coasting, sudden cadence loss, power excursions, long sampling gaps and
excessive variation discard the window. Allow at least three seconds to flush
unreliable data and a full stable window before resuming adjustments.
A constant watt reading with fresh packets and advancing crank data may be
legitimate, especially for a trainer reporting its set point. Replayed values
with fresh timestamps cannot always be distinguished from steady riding.

At each command the observation is command minus mean pedal W. Trainer minus
pedal W is tracked separately. The largest coefficient of variation of pedal
power, trainer power and cadence reduces the weight of noisy windows. Above
5% the window is rejected. The first two windows form a weighted mean.
Subsequent low-noise consecutive windows have a gain of 0.25. After longer
gaps the prior weight decays toward half its usual value with a ten-minute
time constant. Time changes only the weighting. Drift can go either way and
each workload updates independently.

Connect supported command and estimated pedal pairs with straight lines.
Invert the line at the prescribed pedal target to estimate command watts.
For example, 120 W producing 114 W and 240 W producing 216 W imply 180 W for
a 165 W target, a +15 W estimate. Outside support, retain the nearest offset
for up to one offset magnitude beyond the measured output, then taper it to
zero over 25% of that command. Ambiguous or falling segments give zero
correction. Sparse data, sensor bias and changing equipment conditions limit
accuracy. Proposed responses have not been measured at the pedals.

The internal offset is bounded at ±16%. New intervals can start with up to
4% learned correction. Target changes within 5% carry the previous correction
in watts to preserve direction. Every four seconds the proposal moves toward
the estimate by at most 1% of the target, retaining fractional watts. The
deadband is the larger of 2 W and 1% of target. At saturation the proposal
can finish moving to the boundary. Integer rounding is clamped inward to
±10% of the original target. Parameters are in `src/powerMatch.js`.
The ride CSV appends the diagnostics after `temperature_c`. Blank estimates
mean unavailable. For offline review use the unrounded ride clock, the two
smoothed power columns, cadence, command, raw values, ages and validation
flags. The CSV captures tick snapshots, not every Bluetooth notification.

## Beat-by-beat RR companion CSV

**End ride → Save CSV** requests two downloads when RR intervals are present.
For example, `Intervals_ride.csv` pairs with `Intervals_ride_rr.csv`. A ride with
no RR readings produces just the ride file. If the browser blocks the second
download, use **Bluetooth log, Intervals.icu & diagnostics → Save RR CSV only**.
This exports the current log, which may include more beats if recording continued.

The companion keeps one row per complete interval in notification order,
including rejected intervals. BPM-only notifications add no rows. The full log
lives in memory across pauses, disconnects, exports and the five-minute live
HRV buffer cleanup. **Reset ride data** clears it. Reloading the page loses it.

| Column in file order | Meaning |
| --- | --- |
| `timestamp_utc` | Host time on entry to the Bluetooth notification handler, ISO 8601 UTC with milliseconds. Shared by every interval in a packet. For demo data this is the generation time |
| `elapsed_ms` | Wall-clock milliseconds from first device connection or a connected ride reset to packet receipt. Blank for early notifications before a start is known. Includes disconnected time and is independent of test speed |
| `rr_raw_ms` | Original interval in ms. Bluetooth ticks × 1000 / 1024, with no rounding. Demo intervals retain their generated precision |
| `rr_corrected_ms` | Blank. The filter does not create replacement intervals |
| `artifact_flag` | Actual filter decision. `true` means rejected, `false` means accepted. This is not a clinical classification |
| `correction_flag` | `false` for all current rows because no correction was applied, including rejected rows |
| `packet_id` | One-based order of RR-bearing notifications or demo batches within the ride, even when receipt times coincide |
| `beat_offset_ms` | Estimated beat end relative to packet receipt, in ms. Zero for the last interval and negative for earlier beats |
| `ride_rows_before` | Number of ride CSV data rows already recorded when this interval arrived, excluding the header |
| `source` | `bluetooth` or `demo` |

### Timing and limitations

The sensor supplies durations with 1/1024-second resolution. It supplies no
absolute beat timestamps in these packets. To estimate a beat end, add
`beat_offset_ms` to the host receipt time. The last beat is anchored to receipt
and each earlier beat is placed by subtracting all subsequent raw intervals
in that packet. This preserves fractional milliseconds. Transport latency,
invalid intervals, system clock changes and accelerated demo playback can
distort estimates. No beats are interpolated across packets. Use file order
for analysis. Neither the offset nor the receipt UTC changes live HRV timing.

### Replaying DFA alpha 1 with both CSVs

For ride data row N (starting at 1), take companion rows with
`ride_rows_before < N` and `artifact_flag = false` in file order. Take the last
`rr_count` raw intervals from that selection (none for zero). This matches the
accepted input window even for tied timestamps, later notifications and
window changes. Use the ride CSV's `dfa_valid` to skip unavailable results.
The live calculation uses packet times on the app clock, never the estimated
beat ends. The companion by itself cannot determine sample boundaries,
configured window length or initialisation status.

For numerical comparison, follow `dfaAlpha1` in `src/hrv.js`. The live gate
requires at least 90% of the configured window to have elapsed since the
oldest retained accepted beat and at least 64 accepted intervals in the
window. The calculation uses smoothness-priors detrending (λ = 500), a
cumulative demeaned profile, overlapping linear fits at sizes 4–16 with stride
one, and the log-log slope of positive RMS fluctuations (at least three sizes).
Rejected intervals stay in the file only and are excluded from the DFA input.

Run the regression tests with Node.js 20.11 or later.

```sh
node --experimental-default-type=module --test tests/*.test.mjs
```

## TODO :

1. Interval drift table name isn't changing when running a test. e.g Interval drift - should change to FTP Ramp Test
1. Screen Wake Lock API: Added automatic screen wake lock acquisition upon starting workout playback, with a visibility listener to re-acquire the lock if returning to the tab.
1. Drift-Free High-Precision Timer Loop: Replaced standard setInterval ticking with a requestAnimationFrame loop synced against performance.now().
1. 1Hz CSV & Data Logging Protection: Updated recordSample() to prevent duplicate logs per second and align telemetry samples to actual elapsed workout seconds.
1. Show a ride summary when clicking send to **intervals.icu**
1. Rider profile - training history (Maybe scraped from intervals api).
1. Popup when sending to intervals.icu with the option to just send workout portion of the ride.

## Fixed

1. Fix telemetry chart - Only shows 5minutes of graph when a training ride is loaded.
2. Check why DFA 1 isn't uploading to **intervals.icu**
3. Add keyboard shortcuts

## Completed

✅ Add a workout builder page.

### Claude Handoff

Not quite. That summary lists what's left, but a new session also needs how the code is organised and the decisions we made. Paste the handoff below at the start tomorrow. It replaces your old one, so you can drop that. Then add `hrv.js`, which is the first thing the next step needs.

---

**Project: Training Hub**
Web Bluetooth training app for a 2016 KICKR, Polar H10 and Assioma pedals. The user is Martin, he rides with a tablet, and his FTP is 236 W.

**Files:** `index.html`, the Workout Builder (`workout-builder.html`/`.js`/`.css`, exports .mrc/.erg) and, in `src/`: `main.js`, `workout.js`, `state.js`, `bluetooth.js`, `trainer.js`, `metrics.js`, `charts.js`, `audio.js`, `hrv.js` (not yet seen), `drift.js` (new), `ui/ui.js`, `ui/cockpit.js`, `styles.css`, `cockpit.css`.

**Conventions:** all code is ES modules, so nothing is a console global. To inspect state use `const { telemetry } = await import("./src/state.js")`. Elements are found by ID and state classes (`is-hidden`, `mode-tab-button--active`). Settings go through `store.get/set`, which prefixes keys with `trainingHub.` (FTP is `trainingHub.ftp`).

**Done**

- **Cockpit:** the workout card is the Workout tab and opens on load, NP and total time are in the cockpit strip, there's a next-interval button, and the interval tile reads "Interval N of M". The duplicate `updateInterval` and the debug logging are gone, and the Crr buttons are fixed.
- **Builder:** a template picker (endurance, threshold, VO2, FTP ramp, AeT test), with interval numbers on the chart and time markers underneath. FTP ramp: 12-minute warm-up from 120 W to a 140 W first step, then +20 W/min in 1-minute steps, capped at 170% of FTP. AeT test: 10-minute warm-up, 8 blocks of 5 minutes from 60% to 95% of FTP, then a 5-minute cool-down. Starting values are in one `GEN` object.
- **Ride log:** each `telemetry.fullRideLog` row has `segment` (1-based, matching the tile), `segElapsed` and `segRemaining`. They're `null` when the workout is paused or not playing.
- **Drift table (`drift.js`):** columns are intervals, rows are power, HR start, HR end and Δ HR. Intervals qualify if they are 25 s or longer and steady (target spread of 3 W or less). Measuring windows scale with interval length. Rest intervals (target below 0.8 of the previous interval's) are tagged `rest`, and their Δ HR is the fall in HR. A live column redraws every 5 s from `recordHistorySample` in `bluetooth.js`, and `workout.js` redraws it at each interval change, on completion and on stop. `main.js` redraws at load and on ride reset.
- **Test mode:** a button beside "Try demo data" sets `trainingHub.testMode`, and demo data auto-starts on load. A 30-second `drift_test.mrc` is the quick check (three 30 s steps).

**To do, in order**

1. **Smoothed DFA a1 chip.** Use a 2-minute mean of a1, enter "too hard" below 0.72 and leave above 0.78, a 60-90 s dwell, and no verdict during warm-up. Wording like "a1 is 0.62, ease off about 10 W". Bands depend on the session goal, so the goal must be carried in the workout: the Builder writes `Name [goal]` in `DESCRIPTION`, and `parseWorkoutFile` must read it into `workout.goal`. It doesn't yet. Check `hrv.js` first for the a1 window length and artefact handling.
2. **FTP ramp support in the player.** Flag the failure point and record the best 1-minute power. FTP is about 75% of that, shown as a suggestion and never written automatically.
3. **AeT analysis.** Use settled a1 only (more than 2 minutes after each power change), averaged over about 60 s, fitted against power. a1 ≈ 0.75 gives AeT and a1 ≈ 0.50 gives AnT. Report "AeT = X W (Y% of current FTP)" and flag big gaps. It depends on item 1.
4. **Live Δ HR chip** beside the interval tile. It reuses `computeDrift`.
5. **Tablet landscape redesign.** A status bar, a metrics row, a full-width chart and a bottom thumb bar (pause, next interval, ±watts). Setup and mode controls move to a slide-over, and HRV, diagnostics and uploads go in a Review tab. `charts.js` hardcodes colours, so a flat theme through CSS variables would need it to read them.

**Loose ends**

- **Unseen code:** the Intervals.icu upload (check it still works with the new row fields) and `hrv.js`.
- **NP at the start of a ride:** it read about 139 W while riding about 98 W in the first seconds. Probably a rolling-window start-up effect.
- **Drift table:** the 0.8 rest ratio is a guess and needs real-ride tuning. An optional "cold start" flag on interval 1 when there was no warm-up.
- **Housekeeping:** `localStorage.removeItem("trainingHub.driftTest")` once, since the old key is unused.
- **Testing schedule:** ride the FTP ramp first, then the AeT test 48 hours later, and repeat every 6-8 weeks.

---

For tomorrow:

- **Project files:** the project copy of the Builder was older than your running copy. Re-upload `workout-builder.*` if you want it to be the source of truth. `drift.js` isn't in the project at all.
- **First step:** upload or paste `hrv.js` with the handoff, and the a1 chip can start straight away.

## Future Improvements

- File name to update when I generate a preset workout in workout builder.
- Remove power dropouts for pedal power during ride from the chart
- workout cadence targets during ride and workout builder
- Average power (maybe)
- Add Intervals feature to workout builder
- Markers in the CSV file showing when a workout starts and ends - and targets
- drift chart show power difference(Delta) between the pedals and the kicker.
- Auto save CSV file with notification
