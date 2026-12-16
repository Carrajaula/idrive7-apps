'use strict';

const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const { ReadOnlyDiag } = require('./kit/readonly-diag');
const { DidReader } = require('./kit/dids');
const Misfire = require('./misfire');
const Ignition = require('./ignition');
const Poll = require('./poll-plan');
const { hex, NRC } = require('./kit/diag');
const { split } = require('./kit/sgbd');

const W = 1600, H = 520, STALE_MS = 10000;
// A source the ECU refuses (NRC / out of range) is probed again after 30 s; a paused ECU gets another try after 5 s.
const RETRY_MS = 30000, ECU_RETRY_MS = 5000;
// Timeouts and a busy transport are transient: the last good value stays (dimmed once older than OLD_MS,
// gone after STALE_MS), and only TRANSIENT_LIMIT of them in a row count as a real failure of that source.
const TRANSIENT_LIMIT = 3, TRANSIENT_RETRY_MS = 250, OLD_MS = 2000;
// One 22 request carries up to 8 proven DME identifiers; a refusal of combined requests falls back to single reads.
const BATCH_MAX = 8, BATCH_OFF_MS = 60000;
// Lambda 16 (AFR 235) is the DME's overrun fuel-cut value, not a mixture reading.
const FUEL_CUT_LAMBDA = 15.9;
// DID 4AB0 (boost setpoint, 0.039 hPa per step) cannot report more than 2560 hPa absolute: a tuned target above
// that reads as the ceiling (about 1.56 bar boost), so it is shown as "at least".
const TARGET_CEILING_KPA = 255.9;
// The same MHD monitor reply (MG1.adx, little-endian words) also carries boost before the throttle
// (pvdr_w, 0.078125 hPa per bit, the quantity of DID 4205) at body 0x04 and the real boost setpoint
// (BMWtchsp_p_Req_uw, 0.125 hPa per bit, no 2560 hPa ceiling) at body 0x06, both absolute.
// The setpoint is only used once MHD's boost has matched DID 4205 (same quantity), which proves offsets and byte order.
const MHD_AGREE_KPA = 10;
const le16 = (r, at) => r[at] | (r[at + 1] << 8);
const definite = (why) => /^NRC|out of range|reply too short|measured ambient|not in combined reply|invalid|^disabled/.test(why || '');
const num = (v) => typeof v === 'number' && isFinite(v);

mgu.run({
    async start(ctx) {
        const { settings, ui, log } = ctx;
        const temperatureReads = {};
        // Keep the received CDS fields for screenshots; Car remains the existing decoded reader.
        ctx.signals.watch('de.bmw.infotainment.vehicle.CDS', '1', {
            statusEngineTemperature(v) {
                ['temperatureEngineOilDrive', 'temperatureEngineDrive'].forEach((field) => {
                    const raw = v && v[field];
                    temperatureReads[field] = { t: Date.now(), bytes: field + '=' + String(raw),
                        ok: num(raw) && raw >= 0 && raw < 255,
                        why: raw == null ? 'missing signal field' : 'invalid signal value' };
                });
            },
        }, log).catch((e) => log.warn('S58 temperature diagnostics: ' + e));
        const car = new Car(ctx, ['rpm', 'temps', 'speed', 'gear']);
        const link = await new ReadOnlyDiag(ctx.signals, log, { requestTimeoutMs: 1500 }).init();
        const cfg = ctx.spec.config, reader = new DidReader(link, { ecu: cfg.ecu });
        const live = {}, tried = {}, peaks = {}, diagnosticReads = {}, retryUnit = {}, attempts = {}, transient = {}, lens = {};
        let batchOffUntil = 0;
        let pollCursor = 0, debugLast = false; const due = {}, lastGood = {};
        const units = Array.from(new Set([cfg.ecu].concat(Object.keys(cfg.sources).reduce((a, k) =>
            a.concat(cfg.sources[k].map((c) => c.ecu == null ? cfg.ecu : c.ecu)), []))));
        const retrySeconds = (ecu) => Math.max(0, Math.ceil(((retryUnit[ecu] || Date.now() + ECU_RETRY_MS) - Date.now()) / 1000));
        let diagnosticPage = null, monitor = null;
        let source = null, misfireOpen = false, ignitionOpen = false;
        const ignitionRun = new Ignition.Run();
        const debuggerEnabled = () => settings.get('showDebugger') === true;
        const misfire = new Misfire.Debugger({ link, settings, log, dataDir: ctx.dataDir, telemetry: () => {
            const d = car.data(), v = values(), real = !demo() && !d.demo;
            const get = (n) => real && num(n) ? n : null;
            return { rpm: get(d.rpm), speed: get(d.speed), acceleratorPedal: null, throttlePosition: null,
                boost: get(v.boost), engineLoad: null, gear: get(d.gear), gearEstimated: real && d.gearGuessed === true, iat: get(v.iat), coolant: get(v.coolant), ethanolActive: get(v.ethanolActive) };
        } });
        const demo = () => settings.get('demo') === 'on';
        const fresh = (k) => live[k] && Date.now() - live[k].at < STALE_MS ? live[k].value : null;
        const old = (k) => !live[k] || Date.now() - live[k].at >= OLD_MS;
        const srcEcu = (c) => c.ecu == null ? cfg.ecu : c.ecu;

        /** Gauge-pressure rail candidates become absolute with the measured ambient pressure. */
        function adjust(k, c, value, record) {
            if (!num(value) || k !== 'rail' || c.pressureReference !== 'gauge') return value;
            const ambient = fresh('baro');
            if (num(ambient)) { value += ambient / 100; record.value = value; return value; }
            record.ok = false; record.why = 'measured ambient unavailable for absolute rail pressure';
            return null;
        }

        /** One read's outcome for key k (candidate i): keep, hold through a transient miss, or move on. */
        function settle(k, i, c, value, record) {
            const now = Date.now(), why = (record && record.why) || '';
            if (k !== 'ethanolActive') {
                diagnosticReads[k + ':' + i] = Object.assign({}, record);
                if (num(value) && !c.obd && srcEcu(c) === cfg.ecu && num(record.len)) lens[c.did] = record.len;
            }
            if (num(value)) {
                if (k !== 'ethanolActive') lastGood[k] = i;
                live[k] = { value, at: now }; attempts[k] = 0; transient[k] = 0; delete tried[k];
                due[k] = now + Poll.interval(k);
                return;
            }
            if (why.startsWith('not sent:')) { tried[k] = now + RETRY_MS; due[k] = 0; return; }   // the ECU's wake clears it
            if (!definite(why) && (transient[k] = (transient[k] || 0) + 1) < TRANSIENT_LIMIT) {
                due[k] = now + TRANSIENT_RETRY_MS;          // keep the last value; it ages out after STALE_MS
                return;
            }
            transient[k] = 0; due[k] = 0;
            delete live[k];
            if (k !== 'ethanolActive') reader.pick[k] = (i + 1) % cfg.sources[k].length;
            attempts[k] = (attempts[k] || 0) + 1;
            if (k === 'ethanolActive' || attempts[k] >= cfg.sources[k].length) { tried[k] = now + RETRY_MS; attempts[k] = 0; }
        }

        /** Working DME identifiers to read in one request: the fast gauges always, slow ones when due. */
        function batchPlan(now) {
            if (now < batchOffUntil || typeof link.readMany !== 'function' || link.silent(cfg.ecu)) return [];
            const keys = Object.keys(cfg.sources).sort((a, b) => (b === 'boostAbs') - (a === 'boostAbs') || Poll.interval(a) - Poll.interval(b));
            const out = [];
            for (const k of keys) {
                if (out.length >= BATCH_MAX) break;
                const i = reader.pick[k] || 0, c = cfg.sources[k][i];
                if (!c || c.obd || srcEcu(c) !== cfg.ecu || lens[c.did] == null || lastGood[k] !== i || !live[k]) continue;
                if (now < (tried[k] || 0) || (Poll.interval(k) > 200 && now < (due[k] || 0))) continue;
                out.push({ k, i, c });
            }
            return out.length >= 2 ? out : [];
        }

        async function readBatch(items) {
            const t = Date.now(), dids = items.map((x) => parseInt(x.c.did, 16));
            let uds, error = null;
            try { uds = await link.readMany(cfg.ecu, dids, 1500); } catch (e) { error = String(e.message || e); }
            if (uds === undefined && !error) return;                                   // cancelled before sending
            const transport = link.lastPhysical;
            const record = (why) => ({ t, ok: false, value: null, bytes: '', why, transport, combined: true });
            if (error || !uds) { items.forEach((x) => { const r = record(error || 'no reply'); reader.raws[reader.key(x.c)] = r; settle(x.k, x.i, x.c, null, r); }); return; }
            if (uds[0] === 0x7F) {
                batchOffUntil = Date.now() + BATCH_OFF_MS;
                log.info('S58: combined DME read refused (' + uds.map((b) => hex(b)).join(' ') + '); single reads for ' + BATCH_OFF_MS / 1000 + ' s');
                return;
            }
            const sizes = {};
            items.forEach((x, n) => { sizes[dids[n]] = lens[x.c.did]; });
            const parts = split(uds, sizes);
            if (!parts) {                    // lengths changed: learn them again from single reads
                items.forEach((x) => { delete lens[x.c.did]; });
                log.info('S58: combined DME reply did not match the learned lengths; relearning');
                return;
            }
            items.forEach((x, n) => {
                const part = parts[dids[n]], r = record('');
                reader.raws[reader.key(x.c)] = r;
                let value = null;
                if (!part) r.why = 'not in combined reply (unsupported)';
                else value = adjust(x.k, x.c, reader.decode(x.c, part, r), r);
                settle(x.k, x.i, x.c, value, r);
            });
        }

        async function readEthanol() {
            // MHD Tuning MG1.adx: 6C 88 + 36 bytes; body offset 0x0F is unsigned E%.
            let r;
            monitor = { t: Date.now(), ok: false, bytes: '', why: '' };
            if (link.silent(0x12)) { monitor.why = 'not sent: ECU paused after timeouts'; return null; }
            try {
                r = await link.physical(0x12, 0x2C, [0x88, 0x01], 1500,
                    (u) => (u[0] === 0x6C && u[1] === 0x88) || (u[0] === 0x7F && u[1] === 0x2C));
            } catch (e) { monitor.transport = link.lastPhysical; monitor.why = String(e.message || e); log.warn('MHD monitor: ' + e); return null; }
            monitor.transport = link.lastPhysical;
            if (!r) { monitor.why = 'no reply'; return null; }
            if (!Array.isArray(r) || !r.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
                monitor.bytes = JSON.stringify(r); monitor.why = 'invalid reply bytes'; return null;
            }
            monitor.bytes = r.map((b) => hex(b)).join(' ');
            if (r[0] === 0x7F) { monitor.why = 'NRC ' + hex(r[2]) + ' ' + (NRC[r[2]] || ''); return null; }
            if (r.length !== 38 || r[0] !== 0x6C || r[1] !== 0x88) {
                monitor.why = 'invalid header / length: ' + r.length + ' bytes (expected 38)'; return null;
            }
            readMhdBoost(r);
            if (r[0x11] > 100) { monitor.why = 'out of range: ' + r[0x11] + ' %'; return null; }
            monitor.ok = true;
            return r[0x11];
        }

        /** MHD's boost and boost setpoint from a valid 6C 88 reply (body starts at index 2). */
        let mhdTrusted = false;
        function readMhdBoost(r) {
            const now = Date.now(), boost = le16(r, 2 + 0x04) * 0.0078125, target = le16(r, 2 + 0x06) * 0.0125;
            monitor.decoded = 'MHD boost ' + boost.toFixed(1) + ' kPa abs, target ' + target.toFixed(1) + ' kPa abs';
            const dme = live.boostAbs;
            if (!mhdTrusted && dme && now - dme.at < 500 && Math.abs(dme.value - boost) <= MHD_AGREE_KPA) {
                mhdTrusted = true; log.info('S58: MHD monitor boost matches DID 4205; using its boost target');
            }
            monitor.decoded += mhdTrusted ? ' (verified against DID 4205)' : ' (not yet verified against DID 4205)';
            if (mhdTrusted && target >= 20 && target <= 800) live.mhdTarget = { value: target, at: now };
            else delete live.mhdTarget;
        }

        async function poll() {
            let pollMisfire = false;
            try {
                if (!demo() && link.available && ui.isVisible('MAIN')) {
                    // ReadOnlyDiag's pause is indefinite until wake(); retry each silent ECU at most once per 5 s.
                    units.forEach((ecu) => {
                        if (link.silent(ecu) && retryUnit[ecu] && Date.now() >= retryUnit[ecu]) {
                            link.wake(ecu); delete retryUnit[ecu];
                            Object.keys(tried).forEach((k) => {
                                if (k === 'ethanolActive' ? ecu === 0x12 : cfg.sources[k].some((c) => (c.ecu == null ? cfg.ecu : c.ecu) === ecu)) { delete tried[k]; delete attempts[k]; delete due[k]; delete transient[k]; if(k!=='ethanolActive')reader.pick[k]=lastGood[k]||0; }
                            });
                        }
                    });
                    if (settings.get('mhdMonitor') === false) { delete live.ethanolActive; delete live.mhdTarget; }
                    const debugDue = (debuggerEnabled() || ignitionOpen) &&
                        (misfire.jobs.length || (misfire.monitoring && Date.now() >= misfire.nextPoll));
                    pollMisfire = !!debugDue && !debugLast;
                    debugLast = pollMisfire;
                    // Proven DME identifiers in one request; everything else (probes, fallbacks, EGS, MHD) one at a time.
                    const batch = batchPlan(Date.now()), covered = batch.map((x) => x.k);
                    const keys = Object.keys(cfg.sources).concat(settings.get('mhdMonitor') === false ? [] : ['ethanolActive']).filter((k) =>
                        (k === 'ethanolActive' || cfg.sources[k].length) && Date.now() >= (tried[k] || 0) && covered.indexOf(k) < 0);
                    const planned = Poll.plan(keys, due, Date.now(), pollCursor, live);
                    if (!pollMisfire) pollCursor = planned.cursor;
                    if (batch.length) await readBatch(batch);
                    // A capture replaces one background read, alternating with normal gauges.
                    const work = pollMisfire ? (batch.length ? [] : planned.work.filter((k) => k === 'boostAbs')) : planned.work;
                    for (const k of work) {
                        if (demo() || !ui.isVisible('MAIN')) break;
                        if (k === 'ethanolActive') { const value = await readEthanol(); settle(k, 0, null, value, monitor); }
                        else {
                            const list = cfg.sources[k], i = reader.pick[k] || 0, c = list[i];
                            const raw = await reader.read(c), record = reader.raws[reader.key(c)];
                            settle(k, i, c, adjust(k, c, raw, record), record);
                        }
                        units.forEach((ecu) => { if (link.silent(ecu) && !retryUnit[ecu]) retryUnit[ecu] = Date.now() + ECU_RETRY_MS; });
                    }
                    units.forEach((ecu) => { if (link.silent(ecu) && !retryUnit[ecu]) retryUnit[ecu] = Date.now() + ECU_RETRY_MS; });
                }
                if (!demo() && ui.isVisible('MAIN') && (debuggerEnabled() || ignitionOpen)) {
                    if (pollMisfire) await misfire.step();
                    if (link.silent(cfg.ecu) && !retryUnit[cfg.ecu]) retryUnit[cfg.ecu] = Date.now() + ECU_RETRY_MS;
                } else if (misfire.monitoring || misfire.jobs.length) misfire.stop('Capture stopped: screen hidden or demo selected');
            } catch (e) { log.warn('S58 readings: ' + e); }
            setTimeout(poll, 25);
        }

        function values() {
            if (demo()) {
                // Illustrative data only, isolated from live samples and labelled DEMO.
                const wave = (period) => (1 + Math.sin(Date.now() / 1000 / period)) / 2;
                const load = wave(2);
                return { boost: 0.1 + load * 2.1, boostTarget: 2.1, wgdc: 58 + load * 36,
                    afr: (1 - load * 0.17) * 14.7, lpfp: 5 + wave(3) * 0.8, rail: 220 + load * 130,
                    knock: [0, -load * 3.4, 0, 0, -load * 3, 0].reduce((sum, v) => sum + Math.abs(v), 0) / 6, iat: 24 + wave(8) * 8, charge: 36 + load * 44,
                    oil: 92, coolant: 87, gearbox: 72, ethanolActive: 17 };
            }
            const abs = fresh('boostAbs'), baro = fresh('baro'), target = fresh('boostTarget'), lambda = fresh('lambda');
            const mhdTarget = settings.get('mhdMonitor') === false ? null : fresh('mhdTarget');
            const d = car.data();
            return { boost: num(abs) && num(baro) ? (abs - baro) / 100 : null,
                boostTarget: num(mhdTarget) && num(baro) ? (mhdTarget - baro) / 100 : num(target) && num(baro) ? (target - baro) / 100 : null,
                targetMhd: num(mhdTarget) && num(baro),
                targetCapped: !num(mhdTarget) && num(target) && target >= TARGET_CEILING_KPA && (reader.pick.boostTarget || 0) === 0,
                wgdc: fresh('wgdc'), afr: num(lambda) && lambda < FUEL_CUT_LAMBDA ? lambda * 14.7 : null,
                fuelCut: num(lambda) && lambda >= FUEL_CUT_LAMBDA,
                lpfp: fresh('lpfp'), rail: fresh('rail'), knock: num(fresh('knock')) ? Math.abs(fresh('knock')) : null,
                iat: fresh('iat'), charge: fresh('charge'), oil: d.demo ? null : d.oil,
                coolant: d.demo ? null : d.coolant, gearbox: fresh('gearbox'), ethanolActive: settings.get('mhdMonitor') === false ? null : fresh('ethanolActive') };
        }

        const clearPeaks = () => { Object.keys(peaks).forEach((k) => delete peaks[k]); };
        const text = (v, decimals) => num(v) ? v.toFixed(decimals) : '--';


        function drawDiagnostics(cv, t) {
            const rows = [];
            const labels = { boostAbs: 'BOOST absolute', baro: 'BOOST ambient', boostTarget: 'BOOST target',
                wgdc: 'WGDC', lambda: 'AFR / lambda', lpfp: 'LPFP', rail: 'RAIL ACTUAL', knock: 'KNK AVG',
                iat: 'IAT', charge: 'CHARGE AIR', gearbox: 'GEARBOX' };
            Object.keys(cfg.sources).forEach((k) => cfg.sources[k].forEach((c, i) => {
                const did = c.did && parseInt(c.did, 16);
                rows.push({ name: labels[k] + ' candidate ' + (i + 1), ecu: hex(c.ecu == null ? cfg.ecu : c.ecu),
                    tx: c.obd ? '01 ' + c.obd : '22 ' + hex(did >> 8) + ' ' + hex(did & 255), r: diagnosticReads[k + ':' + i] });
            }));
            rows.push({ name: 'ETHANOL ACTIVE', ecu: '12', tx: '2C 88 01', r: settings.get('mhdMonitor') === false ? { ok: false, bytes: '', why: 'disabled in Settings' } : monitor });
            const carData = car.data();
            ['oil', 'coolant'].forEach((k) => rows.push({ name: k.toUpperCase(), signal: true,
                tx: 'SOME/IP CDS.statusEngineTemperature.' + (k === 'oil' ? 'temperatureEngineOilDrive' : 'temperatureEngineDrive'),
                r: temperatureReads[k === 'oil' ? 'temperatureEngineOilDrive' : 'temperatureEngineDrive'],
                value: carData.demo ? null : carData[k] }));
            const count = Math.ceil(rows.length / 3);
            diagnosticPage = (diagnosticPage + count) % count;
            cv.text('S58 OVERVIEW / DIAGNOSTICS   ' + (diagnosticPage + 1) + ' / ' + count, 24, 64, 23, t.text, { font: 'bold' });
            const state = demo() ? 'DEMO: requests paused; no ECU replies shown' :
                'TASU: ' + (link.available ? 'available' : (link.error || 'unavailable')) + ' | sent ' + link.stats.sent + ' / timeout ' + link.stats.missed + ' / busy ' + (link.busy || 0)
                + (link.silent(cfg.ecu) ? ' | DME paused; retry in ' + retrySeconds(cfg.ecu) + ' s' : ' | Read-only')
                + (Date.now() < batchOffUntil ? ' | combined reads refused; single reads' : '');
            cv.text(state, 24, 94, 19, demo() || !link.available ? t.warn : t.dim);
            rows.slice(diagnosticPage * 3, diagnosticPage * 3 + 3).forEach((row, i) => {
                const y = 128 + i * 120, r = demo() ? null : row.r;
                const age = r && num(r.t) ? Math.max(0, (Date.now() - r.t) / 1000).toFixed(1) + ' s' : '--';
                let status = demo() ? 'DEMO: requests paused' : row.signal ? (!r ? 'no signal received' : !r.ok ? r.why : 'OK (SOME/IP notification; age since last change)') :
                    !r ? 'NOT READ' : !r.ok ? r.why : Date.now() - r.t >= STALE_MS ? 'STALE (older than 10 s)' : 'OK';
                if (!demo() && r && r.combined) status += ' | via combined 22 request';
                if (!demo() && r && r.decoded) status += ' | ' + r.decoded;
                if (!demo() && !row.signal && link.silent(parseInt(row.ecu, 16))) status += ' | ECU paused; retry in ' + retrySeconds(parseInt(row.ecu, 16)) + ' s';
                cv.fillRect(16, y - 23, 1568, 114, '#15171c');
                cv.text(row.name + (row.signal ? '' : ' | ECU 0x' + row.ecu) + ' | age ' + age, 28, y, 21, t.text, { font: 'bold' });
                cv.text((row.signal ? 'SOURCE ' : 'TX ') + row.tx, 28, y + 23, 18, t.dim);
                const raw = demo() ? '--' : row.signal ? (r ? r.bytes : '--') + '; decoded=' + text(row.value, 1) + ' C' : r && r.bytes || '--';
                cv.text('RX ' + raw.slice(0, 100), 28, y + 45, 18, t.text);
                if (raw.length > 100) cv.text('   ' + raw.slice(100), 28, y + 65, 18, t.text);
                else if (r && r.transport) {
                    const tr = r.transport;
                    const detail = tr.ms + ' ms | TASU verdict ' + tr.verdict + ' | pending ' + tr.pending
                        + (tr.events.length ? ' | observed: ' + tr.events.join(', ') : tr.unmatched ? ' | unmatched RX ' + tr.unmatched : '');
                    cv.text(detail.slice(0, 155), 28, y + 65, 18, tr.events.length ? t.warn : t.dim);
                }
                cv.text(status.slice(0, 155), 28, y + 86, 18, status.startsWith('OK') ? t.dim : t.warn);
            });
            if (debuggerEnabled()) G.button(cv, t, 1260, 52, 310, 38, 'Misfire Debugger', () => { misfireOpen = true; });
            G.button(cv, t, 24, 465, 300, 40, 'Previous diagnostics', () => { diagnosticPage--; });
            G.button(cv, t, 340, 465, 300, 40, 'Next diagnostics', () => { diagnosticPage++; });
            cv.text('TX = request / RX = reply; all fallback candidates included', 680, 491, 18, t.dim);
        }

        function render() {
            const isDemo = demo();
            if (source !== isDemo) { clearPeaks(); Object.keys(live).forEach((k) => delete live[k]); source = isDemo; ignitionRun.reset(); if (isDemo) { Object.keys(diagnosticReads).forEach((k) => delete diagnosticReads[k]); monitor = null; } }
            const d = values(), t = ctx.theme(), cv = ctx.canvas(W, H).clear('#08090b');
            G.frame(cv, t, ['Overview', 'Ignition & Knock', 'Diagnostics'].concat(debuggerEnabled() ? ['Misfire Debugger'] : []), misfireOpen ? 3 : ignitionOpen ? 1 : diagnosticPage !== null ? 2 : 0);
            if (ignitionOpen && misfire.exportOpen) { Misfire.draw(cv,t,misfire,()=>{misfire.exportOpen=false;ignitionOpen=false;diagnosticPage=0;}); return ui.image('MAIN_GFX',cv); }
            if (ignitionOpen) {
                const at=Math.floor(Date.now()/250)*250;
                const sample=isDemo?{at,verified:true,rpm:1200+(at/1000%7)*800,boost:d.boost,lambda:d.afr/14.7,corrections:[0,-.8,0,-1.5,0,-3],timing:[10,9.2,10,8.5,10,7]}:null;
                ignitionRun.add(sample);
                Ignition.draw(cv,t,{sample,run:ignitionRun,demo:isDemo,misfire,mean:d.knock,
                    refresh:()=>{if(!isDemo)misfire.refresh();},export:()=>{misfire.showExport();misfire.exportReturnLabel='Back to Ignition';},reset:()=>ignitionRun.reset()});
                return ui.image('MAIN_GFX',cv);
            }
            if (misfireOpen) { Misfire.draw(cv, t, misfire, () => { misfireOpen = false; diagnosticPage = 0; }); return ui.image('MAIN_GFX', cv); }
            if (diagnosticPage !== null) { drawDiagnostics(cv, t); return ui.image('MAIN_GFX', cv); }
            Object.keys(d).forEach((k) => {
                if (!num(d[k])) return;
                const p = peaks[k] || (peaks[k] = { min: d[k], max: d[k] });
                p.min = Math.min(p.min, d[k]); p.max = Math.max(p.max, d[k]);
            });
            cv.text(isDemo ? 'DEMO - SIMULATED DATA' : 'S58 ENGINE OVERVIEW', 24, 65, 21, isDemo ? t.warn : t.dim, { font: 'bold', spacing: 1 });
            const paused = !isDemo && link.silent(cfg.ecu);
            cv.text(paused ? 'DME paused - retry in ' + retrySeconds(cfg.ecu) + ' s' : isDemo ? 'PRESSURES IN BAR' : 'BOOST sample age ' + (live.boostAbs ? ((Date.now()-live.boostAbs.at)/1000).toFixed(1)+' s' : '--') + ' | bar', 1576, 65, 18, paused ? t.warn : t.dim, { align: 'right' });

            // a value held through a missed read is dimmed once older than OLD_MS
            const SRC = { boost: 'boostAbs', afr: 'lambda' }, color = (key) => !isDemo && old(SRC[key] || key) ? t.dim : '#ee293d';
            G.radial(cv, t, 190, 236, 172, { value: d.boost, min: 0, max: settings.get('boostMax'), decimals: 2,
                ticks: 12, tickDecimals: 1, label: 'Boost', unit: 'bar', hot: false, color: color('boost'), showPeak: false,
                smooth: 40,   // the arc settles in ~0.1 s instead of the kit's ~0.3 s, so it keeps up with boost
                peak: peaks.boost && peaks.boost.max });
            cv.text('MAX ' + text(peaks.boost && peaks.boost.max, 2) + (d.targetMhd ? '  /  MHD TARGET ' : '  /  TARGET ') + (d.targetCapped ? '>=' : '') + text(d.boostTarget, 2), 190, 438, 18, t.dim, { align: 'center' });

            const gauges = [
                ['wgdc', 'WGDC', '%', 100, 0], ['afr', 'AFR', '', 24, 2],
                ['lpfp', 'LPFP', 'bar', 8, 2], ['rail', 'RAIL ACTUAL', 'bar', 400, 0], ['knock', 'KNK AVG', '°', 6, 1],
            ];
            gauges.forEach(([key, label, unit, max, decimals], i) => {
                const x = 496 + i * 244;
                cv.text(label, x, 92, 23, t.text, { align: 'center', font: 'bold' });
                G.radial(cv, t, x, 236, 107, { value: d[key], min: 0, max, decimals, unit,
                    ticks: 10, tickLabels: false, hot: false, color: color(key), showPeak: false });
                const p = peaks[key];
                cv.text('MIN ' + text(p && p.min, decimals) + '  MAX ' + text(p && p.max, decimals), x, 386, 18, t.dim, { align: 'center' });
                const note = key === 'afr' ? (d.fuelCut ? 'FUEL CUT (overrun)' : 'gasoline scale') : key === 'knock' ? 'ECU mean retard' : key === 'rail' ? 'absolute pressure' : '';
                if (note) cv.text(note, x, 414, 18, t.dim, { align: 'center' });
            });

            const bottom = G.pageBottom(cv);
            cv.fillRect(0, 454, W, Math.max(66, bottom - 454), '#15171c');
            const strip = [['iat', 'IAT', '°C'], ['charge', 'CHARGE AIR', '°C'], ['oil', 'OIL', '°C'],
                ['coolant', 'COOLANT', '°C'], ['gearbox', 'GEARBOX', '°C'], ['ethanolActive', 'ETHANOL ACTIVE', '%']];
            strip.forEach(([key, label, unit], i) => {
                const x = 28 + i * 264;
                cv.text(label, x, 476, 17, t.dim, { font: 'bold' });
                cv.text(text(d[key], 0) + ' ' + unit, x, 509, 32, num(d[key]) && (isDemo || key === 'oil' || key === 'coolant' || !old(key)) ? t.text : t.dim, { font: 'bold' });
            });
            return ui.image('MAIN_GFX', cv);
        }

        ui.onClick('BTN_IGNITION', () => { misfireOpen=false; diagnosticPage=null; ignitionOpen=!ignitionOpen; return render(); });
        ui.onClick('BTN_REPORT', () => { misfireOpen=false; ignitionOpen=true; diagnosticPage=null; misfire.showExport(); misfire.exportReturnLabel='Back to Ignition'; return render(); });
        ui.onClick('BTN_DIAG', () => { ignitionOpen=false; misfireOpen = false; diagnosticPage = diagnosticPage === null ? 0 : null; return render(); });
        ui.onClick('BTN_DIAG_NEXT', () => { if (misfireOpen) { misfire.page++; return render(); } diagnosticPage = diagnosticPage === null ? 0 : diagnosticPage + 1; return render(); });
        ui.onClick('BTN_DIAG_PREV', () => { if (misfireOpen) { misfire.page--; return render(); } diagnosticPage = diagnosticPage === null ? 0 : diagnosticPage - 1; return render(); });
        ui.onClick('BTN_MISFIRE', () => { if(!debuggerEnabled())return render(); ignitionOpen=false; misfireOpen = !misfireOpen; if (!misfireOpen) diagnosticPage = 0; return render(); });
        ui.onClick('BTN_MF_ACTION', async () => {
            if(!debuggerEnabled())return render(); ignitionOpen=false;
            if (!misfireOpen) { misfireOpen = true; misfire.message = 'Choose Misfire action in Settings; press Run misfire action'; }
            else if (settings.get('misfireAction') === 'back') { misfireOpen = false; diagnosticPage = 0; }
            else { try { await misfire.action(settings.get('misfireAction') || 'refresh'); } catch (e) { misfire.message = String(e.message || e); } }
            return render();
        });
        ctx.onTab((i) => { misfireOpen = i === 3 && debuggerEnabled(); ignitionOpen = i === 1; diagnosticPage = i === 2 ? 0 : null; return render(); });
        const debuggerVisibility=()=>{
            ['BTN_MISFIRE','BTN_MF_ACTION'].forEach(id=>{
                if(ctx.display)ctx.display.hideButton(id,!debuggerEnabled(),true);
                else if(ui.visible)ui.visible(id,debuggerEnabled());
            });
        };
        debuggerVisibility();
        // Tabs and on-page buttons already do these; in the kit's slim bar their labels covered the bottom strip.
        if (ctx.display) ['BTN_DIAG', 'BTN_IGNITION', 'BTN_DIAG_PREV', 'BTN_DIAG_NEXT'].forEach((id) => ctx.display.hideButton(id, true));
        ui.onVisible((name, on) => { if (name === 'MAIN' && !on) misfire.stop('Capture stopped: app hidden'); });
        ui.onClick('BTN_RESET', () => { clearPeaks(); return render(); });
        settings.onChange((key) => { if(key==='showDebugger'){debuggerVisibility();if(!debuggerEnabled()){misfireOpen=false;misfire.stop('Debugger disabled in Settings');}} if (/^misfire/.test(key) && key !== 'misfireAction') misfire.stop('Debugger settings changed; refresh or start monitoring'); clearPeaks(); link.wake(); Object.keys(retryUnit).forEach((k) => delete retryUnit[k]); Object.keys(tried).forEach((k) => delete tried[k]); Object.keys(due).forEach(k=>delete due[k]); });
        ctx.loop('MAIN', 30, render);
        await render();
        poll();
    },
});
