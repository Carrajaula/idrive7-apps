'use strict';

// node kit/tools/test_s58_overview.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const ROOT = path.resolve(__dirname, '../..');
const SPEC = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/carrajaula_s58/app.json'), 'utf8'));
const { check, ReadOnlyDiag } = require(path.join(ROOT, 'kit/runtime/readonly-diag'));
const { Recorder } = require(path.join(ROOT, 'kit/runtime/record'));
const realGauges = require(path.join(ROOT, 'kit/runtime/gauges'));
const themes = require(path.join(ROOT, 'kit/runtime/themes'));
const num = (x) => typeof x === 'number' && isFinite(x);
const originalNow = Date.now, originalTimeout = global.setTimeout, originalLoad = Module._load;
let now = 100000, app, frame, timer, reset, lastCanvas, tab, changed;
const visibility = {};
const reads = [], gauges = [], texts = [], modes = { demo: 'off', boostMax: 3 };
let batchRefused = false, batches = 0, busyOnce = 0;
let visible = true, fail = false, missingAmbient = false, transportDown = false, activeLink, slowMissing = false, replyMs = 0;
const boostReplies = [];
const clicks = {};
const raw = { '4205': 38400, '4201': 25600, '4AB0': 51200, '4AAB': 49152,
    '5889': 4096, '58F3': 5500, '58EF': 60000, '554C': 248, '580F': 96, '59D4': 13610, '6000': 112 };
let monitorReply = [0x6C, 0x88].concat(new Array(36).fill(0));
monitorReply[0x11] = 17;
class Link {
    constructor(signals, log, opts) { this.requestTimeoutMs=opts&&opts.requestTimeoutMs; this.available = true; this.misses = {}; this.silentAfter = 5; this.stats = { sent: 0, missed: 0 }; activeLink = this; }
    async init() { return this; }
    wake(ecu) { ReadOnlyDiag.prototype.wake.call(this, ecu); }
    silent(ecu) { return ReadOnlyDiag.prototype.silent.call(this, ecu); }
    async physical(ecu, sid, data) {
        now += replyMs;
        check(ecu, sid, data, false); // the real read-only trust-boundary validation
        if (this.silent(ecu)) return null;
        this.stats.sent++;
        if (transportDown && ecu === 0x12) { this.misses[ecu] = (this.misses[ecu] || 0) + 1; this.stats.missed++; reads.push('DME timeout'); now += 1200; return null; }
        this.misses[ecu] = 0;
        if (sid === 0x2C) { if (monitorReply instanceof Error) throw monitorReply; reads.push('MHD 2C 88 01'); return fail ? [0x7F, 0x2C, 0x31] : monitorReply; }
        const did = sid === 0x22 ? Buffer.from(data).toString('hex').toUpperCase() : 'OBD ' + data[0];
        reads.push(did); if(did==='4205')boostReplies.push(now);
        if (fail || (missingAmbient && (did === '4201' || did === 'F433' || did === 'OBD 51'))) return [0x7F, sid, 0x31];
        if (slowMissing && raw[did] === undefined) now += 1500;
        if (raw[did] === undefined) return [0x7F, sid, 0x31];
        const candidate = Object.values(SPEC.config.sources).reduce((a, b) => a.concat(b), []).find((c) => sid===0x22 ? c.did===did : c.obd&&parseInt(c.obd,16)===data[0]);
        const bytes = candidate.bytes === 1 ? [raw[did]] : [raw[did] >> 8, raw[did] & 255];
        return [sid+0x40].concat(data, bytes);
    }
    // 22 with several identifiers: 62 <DID> <data> ... for the supported ones (as a DME answers), NRC 31 when none is
    async readMany(ecu, dids) {
        now += replyMs;
        const data = []; dids.forEach((d) => data.push(d >> 8, d & 255));
        check(ecu, 0x22, data, false);
        if (this.silent(ecu)) return null;
        this.stats.sent++;
        if (transportDown && ecu === 0x12) { this.misses[ecu] = (this.misses[ecu] || 0) + 1; this.stats.missed++; reads.push('DME timeout'); now += 1200; return null; }
        this.misses[ecu] = 0;
        const names = dids.map((d) => d.toString(16).toUpperCase().padStart(4, '0'));
        reads.push('BATCH ' + names.join(',')); batches++;
        if (names.includes('4205')) boostReplies.push(now);
        if (busyOnce > 0) { busyOnce--; throw new Error('transport refused: APP_REQUEST_TEMPORARILY_NOT_ACCEPTED'); }
        if (batchRefused || fail) return [0x7F, 0x22, batchRefused ? 0x13 : 0x31];
        const out = [0x62];
        names.forEach((did) => {
            if (raw[did] === undefined || (missingAmbient && did === '4201')) return;
            const c = Object.values(SPEC.config.sources).reduce((a, b) => a.concat(b), []).find((x) => x.did === did);
            out.push(parseInt(did.slice(0, 2), 16), parseInt(did.slice(2), 16));
            out.push.apply(out, c.bytes === 1 ? [raw[did]] : [raw[did] >> 8, raw[did] & 255]);
        });
        return out.length > 1 ? out : [0x7F, 0x22, 0x31];
    }
}
class FakeCar { data() { return { demo: false, rpm: 800, speed: 0, gear: 0, oil: 94, coolant: 87 }; } }
const stubs = {
    './kit/mgu': { run(a) { app = a; } }, './kit/car': FakeCar,
    './kit/readonly-diag': { ReadOnlyDiag: Link },
    './kit/gauges': Object.assign({}, realGauges, { radial(cv, t, x, y, r, g) { gauges.push(g); realGauges.radial(cv, t, x, y, r, g); }, pageBottom() { return 520; } }),
};
Module._load = function (req, parent, isMain) {
    if (stubs[req]) return stubs[req];
    if (req.startsWith('./kit/')) return originalLoad.call(this, path.join(ROOT, 'kit/runtime', req.slice(6)), parent, isMain);
    return originalLoad.call(this, req, parent, isMain);
};
Date.now = () => now;
global.setTimeout = (fn, ms) => { timer = async () => { now += ms || 0; return fn(); }; return 0; };
const tick = async () => { for (let i = 0; i < 48; i++) await timer(); };
const draw = async () => { gauges.length = texts.length = 0; await frame(); return gauges.map((g) => g.value); };

(async () => {
    try {
        require(path.join(ROOT, 'apps/carrajaula_s58/main'));
        await app.start({ spec: SPEC, settings: { get: (k) => modes[k], onChange(fn) { changed=fn; } },
            signals: { watch(iface, instance, fields) { fields.statusEngineTemperature({ temperatureEngineOilDrive: 142, temperatureEngineDrive: 135 }); return Promise.resolve({}); } }, log: { info() {}, warn() {} }, theme: () => themes.theme('m_red'),
            canvas(w, h) { const cv = lastCanvas = new Recorder(w, h); cv.own = true; const text = cv.text.bind(cv); cv.text = (s, ...a) => { texts.push(s); return text(s, ...a); }; return cv; },
            ui: { visible(k,v) {visibility[k]=v;}, onVisible() {}, isVisible: (name) => name === 'MAIN' && visible, image() {}, onClick(k, f) { clicks[k] = f; if (k === 'BTN_RESET') reset = f; } },
            onTab(fn) { tab=fn; },
            loop(n, fps, fn) { frame = fn; },
        });
        await new Promise(setImmediate); await tick();
        assert.strictEqual(typeof clicks.BTN_DIAG, 'function', 'diagnostics is inside S58 Overview');
        const diagnostics = async () => {
            await clicks.BTN_DIAG();
            const pages = [];
            for (let i = 0; i < 20; i++) { await draw(); pages.push(texts.join('\n')); await clicks.BTN_DIAG_NEXT(); }
            await clicks.BTN_DIAG();
            return pages.join('\n');
        };
        let diag = await diagnostics();
        assert(diag.includes('TX 22 55 4C') && diag.includes('62 55 4C F8'), 'exact knock request and raw reply');
        assert(diag.includes('TX 2C 88 01') && diag.includes('6C 88'), 'exact MHD request and complete raw reply');
        assert(diag.includes('NOT READ') && diag.includes('SOME/IP'), 'untried candidates and non-UDS data identified');
        assert(diag.includes('temperatureEngineOilDrive=142') && diag.includes('temperatureEngineDrive=135'), 'raw SOME/IP temperature fields visible');
        let v = await draw();
        assert.strictEqual(v[0], 2, 'boost uses measured ambient: (300 - 100) / 100');
        assert(Math.abs(v[1] - 75) < 1e-6, 'WGDC decoding stays in percent');
        assert.strictEqual(v[2], 14.7, 'lambda 1 -> gasoline-equivalent AFR 14.7');
        assert.strictEqual(v[3], 5.5, 'LPFP kPa -> bar');
        assert.strictEqual(v[4], 300, 'rail MPa -> bar');
        assert.strictEqual(v[5], 3, 'signed ECU knock mean: -8 * 0.375 -> 3 degrees retard');
        assert(texts.includes('KNK AVG') && !texts.includes('RAIL TARGET') && !texts.includes('HPFP 2'), 'knock mean replaces target pressure');
        assert(!SPEC.config.sources.railTarget && !reads.includes('5837') && !reads.includes('56C1'), 'rail target is neither configured nor polled');
        raw['554C'] = 0; await tick();
        assert.strictEqual((await draw())[5], 0, 'zero retard is a valid reading');
        raw['554C'] = 8; await tick();
        assert.strictEqual((await draw())[5], 3, 'mean retard displayed as a magnitude');
        delete raw['554C']; await tick();
        assert.strictEqual((await draw())[5], null, 'missing knock mean never becomes zero or ignition timing');
        raw['554C'] = 248; now += 31000; await tick(); await draw();
        assert(texts.includes('17 %') && reads.includes('MHD 2C 88 01'), 'active ethanol comes from custom monitor');
        assert(!SPEC.config.sources.ethanolActive, 'no generic ethanol DID candidates');
        assert(!reads.includes('550D'), 'no generic ethanol request');
        assert(texts.includes('24 °C') && texts.includes('94 °C'), 'IAT and existing car oil reader');
        const originalReply = monitorReply.slice();
        const ethanolText = () => texts[texts.indexOf('ETHANOL ACTIVE') + 1];
        for (const percent of [0, 100]) {
            monitorReply = originalReply.slice(); monitorReply[0x11] = percent;
            now += 31000; await tick(); await draw();
            assert.strictEqual(ethanolText(), percent + ' %', 'valid percentage boundary');
        }
        const invalid = [new Error('transport disconnected'), null, [], [0x7F, 0x2C, 0x31], originalReply.slice(0, 37), originalReply.concat(0)];
        for (const [index, value] of [[0, 0x62], [1, 0x89], [17, 101], [17, 255], [17, -1], [17, 1.5], [17, NaN], [18, undefined]]) {
            const r = originalReply.slice(); r[index] = value; invalid.push(r);
        }
        for (const reply of invalid) {
            monitorReply = reply; now += 31000; await tick(); await draw();
            assert.strictEqual(ethanolText(), '-- %', 'invalid/negative monitor reply never becomes ethanol');
        }
        diag = await diagnostics();
        assert(diag.includes('invalid reply bytes'), 'invalid ethanol reply reason visible');
        monitorReply = [0x7F, 0x2C, 0x31]; now += 31000; await tick();
        diag = await diagnostics();
        assert(diag.includes('7F 2C 31') && diag.includes('NRC 31'), 'ECU refusal visible');
        monitorReply = null; now += 31000; await tick();
        diag = await diagnostics(); assert(diag.includes('no reply'), 'timeout visible');
        monitorReply = originalReply; now += 31000; await tick(); await draw();
        activeLink.lastPhysical = { ms: 1300, verdict: 'NO_ERROR', pending: 0, events: ['TASU reject 22'], unmatched: '' };
        await tick(); diag = await diagnostics();
        assert(diag.includes('1300 ms | TASU verdict NO_ERROR') && diag.includes('observed: TASU reject 22'), 'transport observations reach the screenshot page');
        activeLink.lastPhysical = null;
        assert(Object.values(SPEC.config.sources).every((list) => list.every((c) => c.timeoutMs === 1500)), 'native reads use Live Data reply window');
        // A temporary loss must not leave the DME muted for the rest of the drive.
        transportDown = true; now += 31000; await tick();
        assert(activeLink.silent(0x12), 'five genuine timeouts pause the DME');
        diag = await diagnostics();
        assert(diag.includes('not sent: ECU paused') && diag.includes('retry'), 'paused reads differ from no reply');
        const timeouts = reads.filter((x) => x === 'DME timeout').length;
        await tick();
        assert.strictEqual(reads.filter((x) => x === 'DME timeout').length, timeouts, 'no immediate retry storm');
        await draw(); assert(texts.includes('72 °C'), 'gearbox continues updating while DME is paused');
        now += 31000; await tick();
        assert.strictEqual(reads.filter((x) => x === 'DME timeout').length, timeouts + 5, 'persistent outage gets a bounded retry after 30 s');
        await tick();
        assert.strictEqual(reads.filter((x) => x === 'DME timeout').length, timeouts + 5, 'retry pauses again if DME remains silent');
        transportDown = false; now += 31000; await tick();
        v = await draw();
        assert.strictEqual(v[0], 2, 'boost recovers without changing settings or restarting');
        assert.strictEqual(v[4], 300, 'rail recovers after DME resumes');
        assert.strictEqual(v[5], 3, 'knock recovers after DME resumes');
        assert(!activeLink.silent(0x12));
        assert(texts.includes('17 %'), 'MHD monitor recovers too');
        modes.mhdMonitor = false;
        const monitorCount = reads.filter((x) => x === 'MHD 2C 88 01').length;
        now += 31000; await tick();
        assert.strictEqual(reads.filter((x) => x === 'MHD 2C 88 01').length, monitorCount, 'monitor isolation sends no service 2C');
        assert.strictEqual((await draw())[4], 300, 'standard UDS keeps refreshing with monitor disabled');
        assert.strictEqual(ethanolText(), '-- %', 'disabled monitor never leaves an old ethanol value');
        diag = await diagnostics(); assert(diag.includes('disabled in Settings'), 'disabled monitor is explained');
        modes.mhdMonitor = true; now += 31000; await tick(); await draw();
        assert(texts.includes('17 %'), 'monitor can be enabled again');
        assert.equal(activeLink.requestTimeoutMs,1500,'S58 enables a bounded diagnostic link');
        const railKeys=['58EF','5658','F423','F459','OBD 35'], savedRail={};
        railKeys.forEach(k=>{if(raw[k]!==undefined)savedRail[k]=raw[k];});
        const savedBaro=raw['4201'];raw['4201']=23040; // measured 0.9 bar, not a fixed 1-bar offset
        for(const [key,word] of [['58EF',60000],['5658',15000],['F423',2991],['F459',3000],['OBD 35',2991]]){
            railKeys.forEach(k=>delete raw[k]);raw[key]=word;now+=31000;await tick();
            assert(Math.abs((await draw())[4]-300)<1e-6,key+' must display the same absolute 300 bar');
        }
        missingAmbient=true;now+=31000;await tick();assert.equal((await draw())[4],null,'gauge rail fallback requires measured ambient');
        missingAmbient=false;railKeys.forEach(k=>delete raw[k]);Object.assign(raw,savedRail);raw['4201']=savedBaro;now+=31000;await tick();
        const saved = Object.assign({}, raw);
        for (const did of ['4AAB', '5889', '58F3', '580F', '59D4']) delete raw[did];
        slowMissing = true; now += 31000; await tick(); // Let the per-read scheduler refill metadata after the artificial 31 s gap.
        for (let i = 0; i < 15; i++) {
            await timer();
            const liveGauges = await draw();
            assert.strictEqual(liveGauges[0], 2, 'fallback probes must not starve working boost');
            assert.strictEqual(liveGauges[4], 300, 'fallback probes must not starve working rail');
        }
        slowMissing = false; Object.assign(raw, saved); now += 31000; await tick();
        // The new tab is available without exposing or starting the debugger.
        assert.equal(visibility.BTN_MISFIRE,false);
        await clicks.BTN_MISFIRE(); await draw();assert(!texts.includes('S58 OVERVIEW / DIAGNOSTICS / MISFIRE DEBUGGER'));
        await tab(1);await draw();assert(texts.includes('IGNITION & KNOCK MONITOR'));
        assert(texts.some(s=>s.includes('not verified for ROM')));assert(!texts.includes('-3.0°'),'live tab must not invent cylinder corrections');
        await tab(0);
        // Under healthy reads boost is polled between other requests, without a 500 ms sweep pause.
        const beforePriority=reads.length;await tick();const priority=reads.slice(beforePriority);
        const boostRead=(x)=>x==='4205'||(x.startsWith('BATCH ')&&x.includes('4205'));
        assert(priority.filter(boostRead).length>=20);
        let sinceBoost=0;for(const k of priority){if(boostRead(k))sinceBoost=0;else {sinceBoost++;assert(sinceBoost<=1,'at most one request between boost reads');}}
        assert(priority.some(x=>x.startsWith('BATCH ')&&x.includes('4205')&&x.includes('5889')&&x.includes('58EF')),'working DME values share one combined request');
        assert(priority.filter(x=>x.startsWith('BATCH ')).every(x=>x.split(',').length<=8),'at most 8 identifiers per request');
        // A busy transport once: values are held, not blanked, and the source is not abandoned.
        busyOnce=1;await timer();v=await draw();
        assert.strictEqual(v[0],2,'one busy answer keeps boost');assert.strictEqual(v[2],14.7,'one busy answer keeps AFR');
        await tick();assert(reads.slice(-5).some(boostRead),'the same sources keep being read');
        // The 4AB0 setpoint saturates at 2560 hPa absolute: shown as a lower bound, not as the real target.
        raw['4AB0']=65535;now+=2100;await tick();await draw();
        assert(texts.some(x=>/TARGET >=1\.56/.test(x)),'saturated target is shown as at least 1.56 bar');
        raw['4AB0']=51200;now+=2100;await tick();await draw();
        assert(texts.some(x=>/TARGET 1\.00$/.test(x)),'normal target shown plainly');
        // MHD's own boost setpoint (MG1.adx body 0x06, LE, 0.125 hPa) replaces the capped DID once MHD's boost
        // (body 0x04, LE, 0.078125 hPa) has matched DID 4205; byte-swapped words never verify.
        const savedMonitor=monitorReply;
        monitorReply=savedMonitor.slice();monitorReply[6]=0x96;monitorReply[7]=0x00;monitorReply[8]=0x5C;monitorReply[9]=0xD0;
        now+=2100;await tick();await draw();
        assert(!texts.some(x=>/MHD TARGET/.test(x)),'unverified monitor words are not used');
        monitorReply=savedMonitor.slice();monitorReply[6]=0x00;monitorReply[7]=0x96;monitorReply[8]=0xD0;monitorReply[9]=0x5C;
        raw['4AB0']=65535;now+=2100;await tick();await draw();
        assert(texts.some(x=>/MHD TARGET 1\.97$/.test(x)),'MHD setpoint shown without the 1.56 bar ceiling');
        let dg=await diagnostics();assert(dg.includes('verified against DID 4205'),'diagnostics explains the verification');
        modes.mhdMonitor=false;changed('mhdMonitor');await tick();await draw();
        assert(texts.some(x=>/ TARGET >=1\.56/.test(x)),'monitor off: back to the capped DID, shown as a lower bound');
        modes.mhdMonitor=true;changed('mhdMonitor');monitorReply=savedMonitor;raw['4AB0']=51200;now+=31000;await tick();
        // Overrun fuel cut (lambda at its 16 ceiling) is not an AFR of 235 and never becomes a peak.
        await reset();raw['5889']=65535;await tick();v=await draw();
        assert.strictEqual(v[2],null,'fuel cut is no AFR');assert(texts.includes('FUEL CUT (overrun)'),'fuel cut is labelled');
        assert(!texts.some(x=>/MAX 23\d/.test(x)),'fuel cut never becomes the AFR peak');
        raw['5889']=4096;await tick();assert.strictEqual((await draw())[2],14.7,'AFR returns after fuel cut');
        // A DME that refuses combined requests still gets every value through single reads.
        batchRefused=true;await tick();const singles=reads.length;await tick();
        assert(!reads.slice(singles).some(x=>x.startsWith('BATCH ')),'refused combined reads stop for a while');
        v=await draw();assert.strictEqual(v[0],2);assert.strictEqual(v[2],14.7);assert.strictEqual(v[4],300);
        batchRefused=false;now+=61000;await tick();
        assert(reads.slice(-10).some(x=>x.startsWith('BATCH ')),'combined reads resume later');
        replyMs=178;const timingStart=boostReplies.length;await tick();replyMs=0;
        const times=boostReplies.slice(timingStart);assert(times.length>20);
        assert(times.slice(1).every((t,i)=>t-times[i]<=500),'healthy 178 ms replies must keep boost refresh within 500 ms in the simulated transport');
        modes.showDebugger=true;changed('showDebugger');assert.equal(visibility.BTN_MISFIRE,true);
        // The debugger is idle until explicitly refreshed, then shares polling with the gauges.
        assert(!reads.includes('OBD 162') && !reads.includes('F6A2'));
        await clicks.BTN_MISFIRE(); await draw();
        const refresh=lastCanvas.targets.find(t=>t.key==='mf-Refresh / Retry'); assert(refresh);
        const captureStart=reads.length;
        await refresh.run(); await tick();
        let betweenBoost=0;
        for(const read of reads.slice(captureStart)){
            if(boostRead(read))betweenBoost=0;
            else assert(++betweenBoost<=1,'misfire capture must replace, not follow, a background read');
        }
        assert(reads.includes('OBD 162') && reads.includes('F6A2'), 'Mode 06 detection and fallback use existing transport');
        await clicks.BTN_MISFIRE(); await clicks.BTN_DIAG();
        assert.strictEqual((await draw())[0],2,'debugger probing does not stop regular boost polling');
        modes.showDebugger=false;changed('showDebugger');assert.equal(visibility.BTN_MISFIRE,false);
        visible = false;
        let count = reads.length; await tick();
        assert.strictEqual(reads.length, count, 'hidden screen does not poll');
        visible = true; missingAmbient = true; await tick();
        assert.strictEqual((await draw())[0], null, 'missing ambient never becomes a fabricated boost');
        missingAmbient = false; now += 31000; await tick();
        v = await draw(); assert.strictEqual(v[0], 2);
        now += 10001;
        assert((await draw()).every((x) => x === null), 'stale diagnostic readings expire');
        assert.strictEqual(ethanolText(), '-- %', 'ethanol also expires');
        diag = await diagnostics(); assert(diag.includes('STALE'), 'stale readings marked with age');
        await tick(); await draw();
        modes.demo = 'on'; await draw(); count = reads.length; await tick();
        assert.strictEqual(reads.length, count, 'demo sends no reads');
        assert(texts.includes('DEMO - SIMULATED DATA'), 'demo is labelled');
        assert(num(gauges[5].value) && gauges[5].value <= 1.1, 'demo averages six corrections, not their maximum');
        assert(texts.includes('17 %'), 'illustrative Active ethanol is labelled by demo banner');
        diag = await diagnostics(); assert(diag.includes('DEMO: requests paused') && !diag.includes('62 55 4C F8'), 'demo cannot present live replies');
        modes.demo = 'off';
        assert((await draw()).every((x) => x === null), 'demo/live transition drops old readings');
        fail = true; await tick();
        assert((await draw()).every((x) => x === null), 'failed reads never show zero');
        await reset();
        console.log('S58 checks passed: units, ECU knock mean, MHD ethanol boundaries/rejections, stale/error handling, fair fallback probing, bounded ECU recovery and demo isolation.');
    } finally {
        Date.now = originalNow; global.setTimeout = originalTimeout; Module._load = originalLoad;
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
