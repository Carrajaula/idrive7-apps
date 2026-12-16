# S58 Overview

Read-only dashboard for the 2021 G80 M3 S58, styled after the supplied bTres reference.
Boost, low-side and rail fuel pressures are in bar; WGDC is in percent.
AFR is decoded lambda multiplied by 14.7 (gasoline-equivalent display scale,
including when the actual fuel contains ethanol). No bank averaging is performed.

## Sources and limits

The `app.json` source candidates reuse M Vitals and Live Data mappings. The native
DIDs come from Live Data's DME8FF_R catalog: they remain candidates until verified
on the S58. ReadOnlyDiag permits reads only and serializes/paces requests.
No map switching, actuator commands, memory writes, or ECU changes are made.

- Boost: absolute charge pressure minus a measured ambient pressure. No fixed
  ambient-pressure fallback. Target uses the same measured ambient pressure.
  Target DID 4AB0 (0.039 hPa per step) tops out at 2560 hPa absolute, about
  1.56 bar boost: a higher tuned target shows as `TARGET >=1.56`.
  With the MHD monitor on, the same `2C 88 01` reply also carries MHD's boost
  (body 0x04) and the real boost setpoint (body 0x06, `BMWtchsp_p_Req_uw`, 0.125 hPa
  per bit, little-endian, absolute). The setpoint is shown as `MHD TARGET` only after
  MHD's boost has matched DID 4205 once, which proves the offsets and byte order;
  until then, or with the monitor off, the DID target is used. The monitor is polled
  every 500 ms; no new request type is sent.
  Manifold pressure (F487) is no boost fallback: it reads after the throttle and,
  in an MHD log of this car, stops at 1.56 bar while boost reaches 2.0-2.3 bar.
- WGDC: DID 4AAB, actuator duty cycle. It is not EWG position in mm or percent.
- AFR: DIDs 5889 / 5640, then OBD 34 (bank 1 sensor 1). These are candidates for
  one lambda reading, not proof of two bank measurements. Lambda at its 16 ceiling
  (AFR 235) is the DME's overrun fuel cut: the gauge shows `--` with FUEL CUT and
  those samples never become MIN / MAX peaks.
- LPFP: DIDs 58F3 / 5463, from the existing low-pressure sensor mappings. The
  manifold-relative OBD rail-pressure candidate is deliberately not used as LPFP.
- RAIL ACTUAL: DIDs 5658 / 58EF, then M Vitals' standard rail-pressure candidates.
  58EF at 0.005 bar per step cannot exceed 327.7 bar, below the 350-363 bar an MHD
  log of this car shows at full load, so it is only a fallback.
  All candidates display **absolute bar**. Gauge-pressure F423 / OBD 23 add the
  measured ambient pressure; without it those fallbacks are unavailable. F459
  already returns absolute pressure and has no fixed 1-bar subtraction.
  This is one generic reported rail pressure, not a verified identification of
  pump 1. It does not measure pump duty, flow or mechanical health.
- KNK AVG: DID 554C, the existing Live Data ECU-computed mean of cylinder-specific
  ignition retard due to knock control. Signed byte * 0.375 degrees, displayed
  as a positive retard magnitude. This replaces RAIL TARGET; no requested rail
  pressure is polled. It is not a misfire count, absolute ignition angle,
  knock-sensor voltage, or a locally computed mean of six live MHD channels.
  Those six channels do not yet have verified mappings here. The DME8FF_R
  candidate still needs validation on the S58, as do the other native candidates.
  Source: [diagnostic catalog](https://emdzej.github.io/ediabasx-docs-sgbd/sgbd/dme8ff_r/).
- IAT / charge air: DIDs 580F / 59D4; IAT also has M Vitals' OBD candidates. The
  charge-cooler temperature F477 is no IAT fallback. Charge air in an MHD log runs
  far hotter than IAT (29-122 C against 7-13 C), so a high CHARGE AIR is normal.
- Oil / coolant: the shared Car SOME/IP temperature reader. An invalid or missing
  temperature field clears that channel until a valid signal arrives; unchanged
  valid temperatures are retained because notifications may be change-only.
- Gearbox: M Vitals' EGS 6000 / DA12 candidates, ECU 0x18.
- Ethanol Active: the exact MHD request `2C 88 01`, to physical DME 0x12 only.
  The reply must be `6C 88` plus exactly 36 data bytes. Body offset 0x0F
  (full reply index 0x11) is an unsigned percentage, accepted only in 0..100.
  Invalid replies, refusals and timeouts remain unavailable. No generic or CAN
  ethanol substitution. The transport permits no other 2C command or target.
  Source: [MHD Tuning MG1.adx](https://github.com/dmacpro91/BMW-XDFs/blob/master/Real%20time%20tuning/MG1.adx).
  Format is documented; support on this ROM through TASU still needs a car test.

Working DME identifiers (up to 8) are read together in one 22 request, so they come
from the same moment and refresh as often as boost. Identifier lengths are learned
from single reads first; a DME that refuses combined requests gets single reads for
60 s, then another try. Probes, fallbacks, the gearbox and the MHD monitor stay single.

A timeout or a busy transport (retried twice within the 1.5 s deadline) is transient:
the last value stays, dimmed once older than 2 s, and expires after 10 seconds.
Only three transient misses in a row, a refusal (NRC), a short reply or an
out-of-range value move a reading to its next candidate. A reading whose every
candidate was refused is retried after 30 seconds. Polling pauses
when the screen is hidden or demo mode is selected. Peaks reset between demo and
live modes and never reset anything in the ECU. Ring scales are display ranges,
not tuning limits or diagnostic alarm thresholds.

## Local use

```sh
python3 kit/tools/build.py carrajaula_s58 --preview-only
node kit/tools/emu.js carrajaula_s58
node kit/tools/test_s58_overview.js
```

Open http://localhost:8077 and set Demo data to Always for illustrative moving
gauges, including the arithmetic mean of six simulated retard magnitudes
and Active ethanol of 17%. The default is Never; absent ECU readings stay `--`. No private log, VIN or ECU binary is bundled.

A flash binary can help identify ROM-specific definitions when matching symbols
or logging definitions exist. By itself it does not establish runtime RAM
addresses or whether the documented MHD monitor is reachable through TASU.

## Screenshot diagnostics

Inside S58 Overview choose **Diagnostics / Overview**, then **Previous diagnostics**
or **Next diagnostics**. Three source candidates fit on each page. Each shows its
ECU address, exact UDS request, complete raw reply, age and result (OK, NOT READ,
no reply, NRC, malformed reply, out of range, or STALE). All fallback candidates
are listed; NOT READ does not mean unsupported. Boost absolute/ambient/target and
lambda (AFR = lambda * 14.7) are separate entries. Oil/coolant show received raw
CDS temperature fields instead of inventing a UDS request; their age is time since
the last signal change. Navigation does not issue additional diagnostic requests.
Demo pauses requests and hides live replies. Send screenshots of relevant pages,
including the page number, TX, RX and result. The screen has no VIN or ECU binary.

After five unanswered requests the shared link pauses that ECU. S58 Overview
wakes a paused ECU for another attempt after 5 seconds, independently of other
units, while visible and outside demo mode. It sends no session, security-access
or tester-present commands. Diagnostics distinguishes `not sent: ECU paused`
from a transmitted request that timed out, and shows request/timeout/busy counters
and the retry countdown. This fixes an indefinite local pause, not an ECU or
gateway restriction while driving. If the initial interruption persists, transport
logs are still needed to distinguish its cause.

## Polling and transport diagnostics (0.1.5)

Working readings refresh before one fallback candidate per round, rather than
waiting behind a sweep of unsupported identifiers. A candidate that works stays
selected; failed candidates rotate and back off after a complete failed cycle.
Native UDS, OBD and MHD reads wait 1500 ms, matching Live Data's normal read window
(the previous S58 window was 1200 ms). See the 0.3.1 section below for the overall deadline now applied to pending replies.

For short replies and timeouts, the spare diagnostic line shows elapsed ms, the
TASU method verdict, pending-response count, observed TASU errors/rejects, or the
last unmatched UDS reply. The same observations accompany timed-out reads in the
app log. `NO_ERROR` means the TASU method accepted the request, not that the ECU
answered. Events are broadcast to every client: `observed` is deliberately not
attributed to this request, and never causes a matching ECU reply to be discarded.
Session changes, tester-present and security access remain blocked. Neither this
poller nor the shared transport contains a speed-triggered diagnostic cutoff.

Synthetic checks reproduce fallback starvation and hidden transport observations;
they do not establish why an S58 ECU/gateway stops responding when moving. Compare
one diagnostic app at a time and capture a failing page with its transport details
before concluding that an ECU, gateway, request timing or mapping caused it.

For a controlled comparison with M Vitals / Live Data, turn **MHD ethanol monitor**
off in Settings. The default remains on. Off sends no `2C 88 01` request, clears
the live ethanol reading and labels its diagnostic row `disabled in Settings`;
standard UDS/OBD readings continue. This isolates a request the other dashboards
do not send, without claiming that the custom monitor caused a dropout.

## Misfire Debugger (0.2.0)

Open **Diagnostics -> Misfire Debugger**, or its top tab. Capture is off by default.
It reuses the existing read-only link and request queue; it creates no second DME
connection and never changes an ECU diagnostic session. Normal gauges refresh
between individual debugger requests. Mode 06 has an exact allowlist: physical
DME 0x12, only A0 and A2..A7. Other non-reading commands remain blocked.

### Capture and inspect

1. Park, select **Demo data -> Never**, and wait for a valid zero-speed signal.
   Manual requests, raw inspection, baseline reset and export require a stationary
   vehicle. No misfire responses are synthesized in demo mode.
2. In Settings choose **Misfire request mode**: Auto, Mode 06 or UDS F6. Auto first
   probes `06 A2`, then `22 F6 A2` if needed. A missing TID does not make Auto
   pretend the protocol is unsupported: parsing and meaning are separate.
3. **Refresh / Retry** captures A0 and each cylinder A2..A7. **Start monitoring**
   repeats these scans; **Stop monitoring** cancels queued work. An already-sent
   request can finish within its deadline; its late response is retained as
   cancelled and cannot update the live tiles. Leaving the app stops monitoring.
4. The reply timeout is configurable (1 or 1.5 s, default 1.5), including a hard cap
   for response-pending waits. Scans wait a configurable 5..120 s after completion
   (default 10 s). Only one debugger request is in flight. Regular telemetry and
   the debugger are serialized by the same queue.
5. Open **Inspector**, or select a cylinder tile. **Next MID** includes A0 and all
   six cylinder identifiers. **Read selected MID** explicitly retries that MID.
   **Next TID** selects among tests actually returned; it never silently replaces
   the default 0C. Previous/Next paginate the entire response and all test records.
   Settings' manual protocol selection lets both formats be inspected separately.

Every request records UTC request/reply timestamps, timeout, duration, target,
protocol, full raw bytes, all decoded test fields, NRC/error, transport observations
and a telemetry snapshot at reply receipt. Incorrect MIDs, duplicate/missing TIDs,
incomplete records, trailing bytes and unknown unit identifiers stay visible.
A timeout is not classified as an unsupported monitor without an explicit NRC.
Shared TASU observations are not attributed to this request as ECU negative replies.

### Units and interpretation evidence

Checked source: [SAE J1979-DA OCT2011](https://www.e90post.com/forums/attachment.php?attachmentid=1509324&d=1476497126),
tables C2, D1 and E1-E4/E36 (printed pages 104, 106, 109 and 116).
A2..A7 identify cylinders 1..6. TID 0C describes calculated, rounded results for
last/current driving cycles; 0B describes a previous-cycle EWMA. Both specify
UASID 24: unsigned counts at one count per bit. UASID 01 is a raw number, not a
misfire-count unit. The decoder also supports the documented raw-value scales
02/03/04; other UASIDs remain unknown rather than receiving an invented scale.
These are historical standard definitions, not proof of the S58 ROM's behavior.
No standard PDF or BMW diagnostic definition is bundled.

The UDS F6 parser implements M Vitals' candidate eight-byte-record layout, explicitly
unverified on this S58. Mode 06 uses nine-byte records including MID. Successful
parsing never sets `interpretationVerified` true. There are no real S58 Mode 06/F6
captures in the repository and no confirmed misfire count is displayed. Scaling
and raw values are separate; unknown UASIDs have no scaled value. The full unsigned
16-bit range is retained, including FFFF; no undocumented sentinel is assumed.

M Vitals selects 0C or silently the first test, reads unscaled 16-bit values and
subtracts its local reset baseline; it does not independently count combustion
events. It discards that baseline after a decrease. This debugger instead records
the decrease as a possible reset, cycle transition or change in semantics, exposes
all tests, and does not turn a decrease into a negative misfire delta.

A **Raw monitor sum** is shown only for six compatible selected tests from one
scan, with matching mode, TID and UASID. Samples are sequential, not simultaneous.
It is never labeled Total misfires. Local baseline resets issue no DME requests;
raw deltas require comparable samples and are not asserted to be cumulative event
counts. A decrease invalidates the baseline until it is explicitly reset again.

### Telemetry and conditions

RPM, speed and gear use the existing Car/SOME-IP readers. Speed/gear subscriptions
add no DME diagnostic requests. An estimated gear is flagged `gearEstimated`.
Boost, IAT, coolant and active ethanol reuse existing S58 readings. Pedal, throttle
and engine-load fields stay null because this app has no verified sources for them.
Snapshots are taken at reply receipt; they are not ECU-synchronized measurements.
Condition labels are conservative heuristics, not diagnosis: idle requires a valid
near-zero speed and 400..1200 rpm; acceleration/deceleration use successive speed
changes beyond +/-2 km/h/s; steady cruising requires >10 km/h and <0.5 km/h/s.
Unknown/stale timing (>30 s), missing speed/RPM, and other cases remain unknown.
High load requires an actual load reading >=80%; unavailable load is not guessed.

### Export and retention

**Export JSON / CSV** writes both files into the app's existing data directory:
`misfire-export-<UTC timestamp>.json` and `.csv`. JSON includes every request, all
tests, original raw responses, local-baseline events and transport observations.
CSV has one row per returned test (or one row for a failed request), with raw
responses, values/limits, status, protocol and serialized snapshots/transport data.
The inspector shows the full output paths after export; use the head unit's normal
file-transfer access to retrieve them. This exports files locally, not to a cloud
service or directly to a USB stick.

Full request records also stream asynchronously to `misfire-<session UTC>.jsonl`
in the same data directory, independently of the existing rotating app log.
At 5000 captured requests monitoring stops instead of discarding evidence. Export
and restart the app for a fresh capture. Export/file-write failures are shown on
screen; captured records remain in memory. Do not rely on a rotating app log as
the only copy of a long drive's raw data.

### S58 validation still required

The reported values 5/8/13/9/9/5 are an observation from M Vitals, not a raw capture.
No conclusion that their sum 49 represents 49 physical misfire events is justified
without the exact returned MID/TID/UASID, frame layout and cycle behavior. Capture
the initial A2 probe, the A0 bitmap and A2..A7 in both supported modes, then compare
selected 0C records and a controlled local baseline across operating conditions.
Use one active diagnostic client for this comparison. A missing fault code or a
clean ignition-retard log does not validate or invalidate this parser's result.

Synthetic checks (not BMW capture fixtures):

```sh
node kit/tools/test_s58_misfire.js
node kit/tools/test_s58_overview.js
node kit/tools/test_live_data.js
```

Without touch routing / with the software renderer, the same actions are available
through **Settings -> Misfire action**, then **Run misfire action** in the native
button bar. This includes start/stop, refresh, baseline, export, inspector, MID/TID
selection and inspector pagination; it uses the same stationary checks and queue.

Each fresh debugger scan clears the link's local DME-pause flag once, as Live
Data's Read all does. This lets a known monitor be retried after unrelated
telemetry misses; it sends no wakeup/session/reset command to the ECU. Requests
remain serialized, bounded by the selected deadline, and separated by the scan
interval. A scan that again loses replies still hits the normal five-miss pause.


### Copying misfire reports without SSH (0.2.1)

While stationary, open **Misfire Debugger → Export / USB**. Insert a USB stick
into the car, press **Refresh USB**, select the intended drive using **Next USB
drive** if necessary, then press **Copy JSON to USB**. Wait for the success
message and for drive activity to finish before removing the stick.

On your computer, open the **S58-Overview** folder on the stick and attach the
`misfire-export-<timestamp>.json` file. The JSON includes the complete captured
request/response records and telemetry, just like the local export. Existing
reports are never overwritten. **Save locally only** still writes JSON and CSV
inside the head unit; it does not copy anything to USB.

For the native controls, choose **Open export / USB**, **Refresh USB drives**,
**Next USB drive**, or **Copy JSON to selected USB** in Settings → Misfire action,
then press **Run misfire action**.

Only volumes currently mounted under `/media/<label>` or
`/run/media/<user>/<label>` are offered. Detection, read-only and permission
errors appear on screen; no successful USB copy is claimed on failure. This
has synthetic filesystem and emulator coverage, but write permissions and USB
mounting still need verification on the actual head unit. No SSH or network
connection is involved. QR transfer is not part of this version.


### Ignition & Knock tab (0.3.0)

The normal tabs are **Overview**, **Ignition & Knock**, and **Diagnostics**.
**Settings → Show misfire debugger** is off by default and reveals the advanced
Misfire Debugger tab, its native actions and settings when enabled. Disabling
it stops its active scan. The Ignition tab still offers a stationary manual raw
monitor update and the USB report export page.

The six cylinder correction bars and ignition timing fields deliberately show
`--` in live mode: exact cylinder mappings have not been verified for S58 ROM
00005C64146E06. Mean retard DID 554C remains a candidate and is not expanded into
six invented readings. Raw Mode 06 values stay labelled unverified; there is no
confirmed misfire total. Demo mode shows the supplied example corrections,
illustrative timing values and a simulated RPM/boost heatmap.

Run statistics only accept complete, explicitly verified six-cylinder samples;
they track the worst correction and the latest correction's RPM, boost and lambda.
The heatmap and RPM-band frequency represent the percentage of valid samples with
any negative correction, not counts of distinct knock events. Empty bins remain
empty. Repeated sample timestamps do not inflate statistics. Reset run and a
change between demo/live clear the run statistics. They have no live data until
the individual cylinder mappings are validated.

Boost is now read between other diagnostic requests, with at most one other
reading per pass and 25 ms between passes instead of a whole sweep plus 500 ms.
Ageing working readings take priority over unsupported probes; slower temperature,
ambient, target and ethanol values refresh on a 2 s cadence. Last working
identifiers are restored after an ECU timeout pause. The Overview shows the
boost sample age. Reads remain serialized and subject to the existing timeouts,
backoff and read-only restrictions. A slow individual ECU reply or an explicitly
requested raw monitor scan can still delay polling; car responsiveness must be
validated on the head unit. Synthetic 178 ms reply tests keep healthy boost reads
within 500 ms; this is not a measured vehicle guarantee.

## Retrieval corrections (0.3.1)

S58 opts into a 1500 ms maximum for each physical diagnostic request: the TASU
method call, pending-response wait and overall reply deadline are bounded, with
no transport-busy retries within that request. Other apps retain their existing
link policy. This bounds blocking; it does not guarantee a sub-second refresh
when the ECU is slow, or establish the cause of a driving-related dropout.

A queued misfire capture takes the background slot on alternating rounds, with
boost read first. It cannot add a third diagnostic request after boost and a
normal gauge read. The debugger reports the actual capped timeout, including
when an older saved setting requests a longer wait. Failed reads keep their raw
transport evidence and remain unavailable; the existing ECU recovery applies.

Run `node kit/tools/test_s58_retrieval.js` and
`node kit/tools/test_s58_overview.js` for the deadline, pending response, queue
scheduling, rail-reference, invalid-temperature and recovery regressions.
