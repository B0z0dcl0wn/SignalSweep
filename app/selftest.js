// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

// ponytail: the smallest thing that makes `node` able to run app.js's own
// self-check. app.js is a classic browser script; stub just enough of the DOM
// for its top-level lines, then call the check it exposes on window.
//   node app/selftest.js   -> exit 0 if category routing + pin crypto are sane
const noop = () => {};
const store = new Map();
global.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k)
};
global.document = {
    addEventListener: noop,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ setAttribute: noop, style: {}, click: noop, classList: { add: noop, remove: noop } }),
    body: { appendChild: noop, removeChild: noop }
};
global.window = global;

await import('./public/app.js');

// ---------------------------------------------------------------------------
// Host-side C++ tests for the attack-detector window math (firmware/test).
// Same script CI runs. Skipped only if no C++ compiler is reachable (a bare
// checkout), with a loud note -- never silently. On Windows there is
// typically no g++ on the native PATH even inside Git Bash, so run.sh is
// invoked through WSL there; everywhere else (CI, macOS, Linux) plain bash
// finds g++ directly.
import { spawnSync } from 'node:child_process';
{
    const cxx = process.platform === 'win32'
        ? spawnSync('wsl', ['bash', 'firmware/test/run.sh'], { encoding: 'utf8' })
        : spawnSync('bash', ['firmware/test/run.sh'], { encoding: 'utf8' });
    if (cxx.error && cxx.error.code === 'ENOENT') {
        console.log('[signalsweep self-test] WARNING: ' +
            (process.platform === 'win32' ? 'wsl' : 'bash/g++') +
            ' not found, skipped firmware/test/run.sh');
    } else if (cxx.status !== 0) {
        console.log('FAIL: firmware/test/run.sh:\n' + (cxx.stdout || '') + (cxx.stderr || ''));
        process.exit(1);
    } else {
        console.log('[signalsweep self-test] attack_detectors + axon_checks + tracker_checks + led_brightness + capture_summary host tests: ok');
    }
}

// ---------------------------------------------------------------------------
// Markup/selector drift check.
//
// The band tabs were dead for a release because the delegated click listener
// still matched '#lens-row .lens-tab' after the markup was rebuilt as
// '#bands .band'. Nothing threw, nothing logged, the tabs just did nothing.
// Any selector app.js anchors to an id has to exist in index.html.
import { readFileSync } from 'node:fs';
const appSrc = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
const htmlSrc = readFileSync(new URL('./index.html', import.meta.url), 'utf8');

const htmlIds = new Set([...htmlSrc.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
const missing = [];

// getElementById targets, minus ids the app creates at runtime.
const RUNTIME_IDS = new Set([]);
for (const m of appSrc.matchAll(/getElementById\('([^']+)'\)/g)) {
    const id = m[1];
    if (id.includes("' +")) continue;               // built dynamically
    if (RUNTIME_IDS.has(id) || htmlIds.has(id)) continue;
    missing.push('getElementById(' + id + ')');
}
// Any id-anchored selector passed to closest()/querySelector().
for (const m of appSrc.matchAll(/(?:closest|querySelector(?:All)?)\('(#[^']+)'\)/g)) {
    const id = m[1].slice(1).split(/[\s.\[>]/)[0];
    if (!htmlIds.has(id)) missing.push(m[1]);
}

if (missing.length) {
    console.log('[signalsweep self-test] selectors with no matching markup:', missing);
    console.log('FAIL: selector/markup drift');
    process.exit(1);
}
console.log('[signalsweep self-test] selectors resolve against index.html: ok');

// Leaflet's default L.marker icon is a PNG found by sniffing leaflet.css, which
// Vite breaks: a buyer saw broken-image placeholders for every saved pin.
{
    const body = appSrc.match(/function renderMapPins\(\) \{[\s\S]*?\n        \}/)[0];
    if (/L\.marker\(/.test(body)) {
        console.log('FAIL: renderMapPins uses L.marker( (default icon 404s under Vite)');
        process.exit(1);
    }
    console.log('[signalsweep self-test] map pins are circle markers: ok');
}

// The beep mask is a bitmask shared with the firmware: app.js's BEEP_BITS must
// agree with the AlertCategory enum order in hardware_manager.h, or unticking
// "Tracker" mutes body cams instead. Nothing at runtime would tell you.
const fwEnum = readFileSync(new URL('../firmware/src/hardware_manager.h', import.meta.url), 'utf8')
    .match(/enum AlertCategory \{([^}]*)\}/)[1]
    .split(/\r?\n/).map(l => (l.match(/\bALERT_([A-Z]+)/) || [])[1]).filter(k => k && k !== 'COUNT');
const appBits = [...appSrc.match(/const BEEP_BITS = \{([^}]*)\}/)[1]
    .matchAll(/(\w+):\s*(\d+)/g)].map(m => [m[1], Number(m[2])]);
const bitDrift = [];
appBits.forEach(([key, bit], i) => {
    if (fwEnum[i] !== key.toUpperCase()) bitDrift.push(key + ' vs ALERT_' + fwEnum[i]);
    if (bit !== (1 << i)) bitDrift.push(key + '=' + bit + ' expected ' + (1 << i));
    if (!htmlIds.has('beep-' + key)) bitDrift.push('no #beep-' + key + ' control');
});
// And those controls must not be checkboxes. A checkbox owns its own checked
// state and flips the instant it is tapped, before the BLE write is attempted
// and regardless of whether it succeeds -- so a rejected or dropped write left
// the box showing a mask the device never received, silently, for the rest of
// the session. The sound rows are buttons painted only from the device's own
// report; this is the regression that change turns on, so it is asserted.
for (const m of htmlSrc.matchAll(/<input [^>]*>/g)) {
    if (/id="beep-/.test(m[0]) && /type="checkbox"/.test(m[0]))
        bitDrift.push('#' + (m[0].match(/id="([^"]+)"/) || [])[1] + ' is a checkbox again');
}
if (appBits.length !== fwEnum.length) bitDrift.push('count ' + appBits.length + ' vs ' + fwEnum.length);
if (bitDrift.length) {
    console.log('FAIL: beep mask drift:', bitDrift);
    process.exit(1);
}
console.log('[signalsweep self-test] beep mask bits match firmware AlertCategory: ok');

// The Cameras tab is strictly ALPR + mass surveillance, and the firmware and the
// app each keep a keyword list that routes a category there. If the two drift,
// a vendor the app files under Cameras beeps GENERIC, which that tab's preset
// mutes -- a silent camera on the camera tab.
const kw = src => new Set([...src.matchAll(/indexOf\(["'](\w+)["']\)/g)].map(m => m[1]));
const fwAlpr = kw((readFileSync(new URL('../firmware/src/hardware_manager.cpp', import.meta.url), 'utf8')
    .match(/if \(c\.indexOf\("flock"\)[\s\S]*?return ALERT_ALPR;/) || [''])[0]);
const appAlpr = kw((appSrc.match(/if \(c\.indexOf\('flock'\)[\s\S]*?key: 'alpr'/) || [''])[0]);
if (!fwAlpr.has('soundthinking') || [...fwAlpr].sort().join() !== [...appAlpr].sort().join()) {
    console.log('FAIL: ALPR keyword drift: firmware', [...fwAlpr], 'app', [...appAlpr]);
    process.exit(1);
}
console.log('[signalsweep self-test] ALPR / mass-surveillance keywords match firmware: ok');

// Every field the firmware reports in CMD:CFG has to be read by the app, or it
// is state the device owns and the phone silently guesses at. `buzzer` was
// exactly that: reported by neither side, so the app shipped a hardcoded
// "Buzzer: ON" against boards that were muted.
const cfgKeys = [...readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8')
    .match(/String getBleConfigJson\(\) \{[\s\S]*?\n\}/)[0]
    .matchAll(/doc\["(\w+)"\]\s*=/g)].map(m => m[1]);
// Deliberately unread: `cfg` is the discriminator itself.
const cfgIgnored = new Set(['cfg']);
const cfgUnread = cfgKeys.filter(k => !cfgIgnored.has(k) &&
    !appSrc.includes('cfg.' + k) && !appSrc.includes('data.' + k));
if (cfgKeys.length < 5 || cfgUnread.length) {
    console.log('FAIL: CMD:CFG fields the app never reads:', cfgUnread,
                '(parsed', cfgKeys.length, 'keys)');
    process.exit(1);
}
console.log('[signalsweep self-test] app reads every CMD:CFG field: ok');

// Board updates: signed, behind the PIN gate, and saved only from loop().
{
    const rd = f => readFileSync(new URL('../firmware/src/' + f, import.meta.url), 'utf8').replace(/\r/g, '');
    const ota = rd('ota_update.cpp'), ble = rd('ble_serial.cpp'), main = rd('main.cpp'), f = [];
    if (!/if \(linkTrusted && otaOnBle\(\)\) \{ otaFeed\(/.test(ble)) f.push('onWrite feeds the updater without checking linkTrusted');
    const tick = ota.slice(ota.indexOf('void otaTick()'));
    for (const c of ['esp_ota_write(', 'esp_ota_begin(', 'esp_ota_set_boot_partition('])
        if (ota.split(c).length !== 2 || !tick.includes(c)) f.push(c + ') must appear once, in or below otaTick()');
    if (!(tick.indexOf('sigOk(') > 0 && tick.indexOf('sigOk(') < tick.indexOf('esp_ota_begin('))) f.push('the spare slot is erased before the signature is checked');
    if (!(tick.indexOf('memcmp(') > 0 && tick.indexOf('memcmp(') < tick.indexOf('esp_ota_set_boot_partition('))) f.push('boots a file whose hash was not checked');
    if (!/if \(otaOnCable\(\)\) return;[\s\S]*while \(Serial\.available\(\)\)/.test(main)) f.push('loop() reads update bytes as commands');
    if (!/otaLastMs > OTA_REPEAT_MS/.test(tick)) f.push('a lost confirmation deadlocks a cable update');
    if (!/bool verifyRollbackLater\(\) \{ return true; \}/.test(ota)) f.push('new versions are accepted without a trial');
    if (!/ESP_OTA_IMG_PENDING_VERIFY[\s\S]*esp_timer_start_once/.test(ota)) f.push('a hung new version never rolls back (S3 has no loop watchdog)');
    // Any byte used to restart the clock, so a reopened app's CMD:HOST kept a cut-off board deaf.
    if (!/millis\(\) - otaBlockMs > OTA_QUIET_MS/.test(tick) || /otaBlockMs/.test(ota.slice(ota.indexOf('void otaFeed('), ota.indexOf('void otaRequest(')) + ota.slice(ota.indexOf('static size_t otaRead('), ota.indexOf('void otaTick()')))) f.push('stray bytes keep a stopped update alive');
    if (f.length) { console.log('FAIL: board update:', f.join('; ')); process.exit(1); }
    console.log('[signalsweep self-test] board updates are signed, gated and on trial: ok');
}

// Update board: the app's half, against a pretend board that keeps the rules.
{
    const { verNum, boardUpdateState, sendBoardUpdate, onOta, setUpd, updText, OTA_WHY } = global.__updT(), C = global.__capT(), f = [];
    for (const [label, want] of [['v0.14.1', 1401000], ['v0.14.1 alpha 31-g92b75e3', 1401031], ['v0.14.1 alpha 31-g92b75e3-dirty', 1401031],
        ['v0.14.1 alpha dirty', 1401000], ['v0.15.0', 1500000], ['v1.2.3', 10203000], ['alpha abc', 0], ['', 0], ['v0.14.1 alpha 1200-gabc', 1401999]])
        if (verNum(label) !== want) f.push(`verNum(${label}) = ${verNum(label)}, fw_version.py says ${want}`);
    const info = { ver: 'v0.15.0', num: 1500000 };
    for (const [fw, ota, i, want] of [['v0.14.1', true, info, 'offer'], ['v0.14.1', false, info, 'website'], ['', false, info, 'website'], ['v0.15.0', true, info, 'none'],
        ['v0.16.0', true, info, 'none'], ['v0.14.1', true, null, 'none'], [null, false, info, 'none']])
        if (boardUpdateState(fw, ota, i) !== want) f.push(`board ${fw} ota=${ota} bundled=${!!i}: ${boardUpdateState(fw, ota, i)}, not ${want}`);
    const why = [...new Set([...readFileSync(new URL('../firmware/src/ota_update.cpp', import.meta.url), 'utf8').matchAll(/(?:why = |otaFail\(|: )"(\w+)"/g)].map(m => m[1]))];
    for (const w of [...why, 'bad', 'chip', 'old', 'size', 'sig', 'lost']) if (!OTA_WHY[w]) f.push('no wording for "' + w + '"');

    const file = new Uint8Array(152 + 50000).map((_, i) => (i * 7 + (i >> 8)) & 255);
    const run = async ({ dropAt = 0, cancelAt = 0, sayNo = '', sumBad = false, twice = false, busy = false } = {}) => {
        let got = 0, sent = 0, most = 0, starts = 0, others = 0, over = false; const body = [];
        const say = m => setTimeout(() => onOta(m), 0);
        const send = C.setSend(o => { if (o.ota) { starts++; say(sayNo ? { ota: 'no', why: sayNo } : { ota: 'ready' }); } else others++; });
        const realFetch = global.fetch;
        global.fetch = async () => ({ ok: true, arrayBuffer: async () => file.buffer.slice(0) });
        setUpd({ chip: 'c5', info, fw: 'v0.14.1', busy, write: async part => {
            if (over) return;
            sent += part.length; body.push(...part); most = Math.max(most, sent - got);
            if (cancelAt && sent >= cancelAt) { cancelAt = 0; over = true; global.__updT().cancelBoardUpdate(); say({ ota: 'fail', why: 'stopped' }); return; }
            if (dropAt && sent >= dropAt) { over = true; setTimeout(() => onOta({ ota: 'fail', why: 'lost' }), 0); return; }
            const upTo = sent === 50000 ? sent : Math.floor(sent / 4096) * 4096;
            if (upTo > got) setTimeout(() => onOta({ ota: 'got', n: got }), 1);   // the board repeats itself
            if (upTo > got) setTimeout(() => { got = upTo; onOta({ ota: 'got', n: got }); if (got === 50000) onOta(sumBad ? { ota: 'fail', why: 'sum' } : { ota: 'done' }); }, 8);
        } });
        const runs = [sendBoardUpdate()]; if (twice) runs.push(sendBoardUpdate());
        if (!busy && await global.sendCommandNowT({ raw: 'CMD:HOST' }) !== false) others++;
        await Promise.all(runs);
        global.fetch = realFetch; C.setSend(send);
        return { starts, most, others, same: body.length === 50000 && body.every((b, i) => b === file[152 + i]), text: updText() };
    };
    let r = await run({ twice: true });
    if (r.starts !== 1) f.push('two taps started ' + r.starts + ' updates');
    if (!r.same) f.push('the file did not arrive intact');
    if (r.most > 8192) f.push('left ' + r.most + ' bytes unconfirmed, the board holds 8192');
    if (r.others) f.push('sent ' + r.others + ' other messages into the file');
    if (!/restarting/i.test(r.text)) f.push('after done it says: ' + r.text);
    for (const [name, o, want] of [['lost', { dropAt: 20000 }, /still on v0\.14\.1/], ['cancel', { cancelAt: 20000 }, /still on v0\.14\.1/], ['refused', { sayNo: 'sig' }, /not signed/i],
        ['damaged', { sumBad: true }, /still on v0\.14\.1/], ['capture running', { busy: true }, /recording|capture/i]]) {
        r = await run(o);
        if (!want.test(r.text)) f.push(name + ' says: ' + r.text);
        if (o.busy && r.starts) f.push('started during a capture');
    }
    // It can start, look fine, and still roll back: judged each time it returns.
    setUpd({ chip: 'c5', info, fw: 'v0.14.1' });
    const { judge } = global.__updT(), named = devName => judge(devName[0], devName[1]);
    await run({});
    for (const [name, back, want] of [['new version up', ['v0.15.0', 'SignalSweep'], /^Both on v0\.15\.0/], ['rolled back later', ['v0.14.1', 'SignalSweep'], /went back to v0\.14\.1/]])
        if (!want.test(named(back))) f.push(name + ' says: ' + named(back));
    global.__updT().dismissFwBar();
    if (named(['v0.14.1', 'SignalSweep'])) f.push('the result comes back after OK, on every settings reply');
    await run({ sayNo: 'sig' });
    if (!named(['v0.14.1', 'SignalSweep'])) f.push('a failure is wiped by its own board reconnecting');
    if (named(['v0.15.0', 'Other'])) f.push('one board\'s result shows on another board');
    // Over the phone's cable the restart is an unplug: the app must reopen it.
    {
        const { setLink } = global.__lockT(), usb = global.UsbSerial, seen = [];
        setLink(null, false); C.setConn('USB');
        global.UsbSerial = { listDevices: async () => { seen.push(1); return { devices: seen.length < 2 ? [] : [{ vendorId: 0x303A, hasPermission: false, deviceId: 7 }] }; },
            requestPermission: async () => { seen.push('ask'); }, hasPermission: async () => ({ granted: false }) };
        await run({});
        C.setConn(null);
        await new Promise(r => setTimeout(r, 3500));
        if (!seen.includes('ask')) f.push('after a cable update the app never reopens the cable');
        if (seen.filter(x => x === 'ask').length > 1) f.push('asks for the cable over and over');
        if (!/Connect to your board/.test(updText())) f.push('a refused cable leaves it saying: ' + updText());
        global.UsbSerial = usb; setLink(null, false);
    }
    // Android's USB library holds 4096 unsent bytes unless told otherwise and
    // THROWS on more: a real cable update died at 82 KB (OnePlus, 2026-12-31).
    {
        const { setLink, reopenUsbQuietly } = global.__lockT(), usb = global.UsbSerial, realFetch = global.fetch;
        let room = 4096, queued = 0, got = 0, sent = 0, pokes = true;
        setLink(null, false);
        global.UsbSerial = { listDevices: async () => ({ devices: [{ vendorId: 0x303A, hasPermission: true, deviceId: 7 }] }),
            open: async () => ({ portId: 'p' }), setParameters: async () => {}, addListener: async () => ({ remove: async () => {} }),
            stopReading: async () => {}, close: async () => {}, startReading: async o => { room = o.writeBufferSize || 4096; pokes = !o.readTimeout; },
            write: async ({ data }) => {
                const n = Buffer.from(data, 'base64').length;
                if (queued + n > room) throw new Error('IO_ERROR');
                queued += n;
                setTimeout(() => {
                    queued -= n; if (n < 128) return;   // CMD:HOST, sent before the update
                    sent += n;
                    const upTo = sent === 50000 ? sent : Math.floor(sent / 4096) * 4096;
                    if (upTo > got) { got = upTo; onOta({ ota: 'got', n: got }); }
                    if (got === 50000) onOta({ ota: 'done' });
                }, 8);
            } };
        const realGet = global.document.getElementById;
        global.document.getElementById = id => id === 'connModal' ? { classList: { remove() {} } } : null;
        await reopenUsbQuietly();
        global.document.getElementById = realGet;
        const send = C.setSend(o => { if (o.ota) setTimeout(() => onOta({ ota: 'ready' }), 0); });
        global.fetch = async () => ({ ok: true, arrayBuffer: async () => file.buffer.slice(0) });
        setUpd({ chip: 'c5', info, fw: 'v0.14.1', write: null });
        await sendBoardUpdate();
        if (sent !== 50000 || !/restarting/i.test(updText())) f.push('the phone\'s USB queue overflows at ' + sent + ' bytes: ' + updText());
        // The chip keeps its USB link through a restart, so nothing ever drops:
        // the app has to ask, and not believe the version from before the restart.
        let asked = 0; global.__lockT().gotCfg(); C.setSend(o => { if (o.raw === 'CMD:CFG') asked++; });
        await new Promise(r => setTimeout(r, 1500));
        if (!asked) f.push('the cable stays up through the restart and the app never asks for the new version');
        global.__updT().cfg({ ble_name: 'SignalSweep', fw: 'v0.14.1', ota: true, chip: 'c5', uptime: 300 });
        if (!/restarting/i.test(updText())) f.push('believes the version from before the restart: ' + updText());
        global.__updT().cfg({ ble_name: 'SignalSweep', fw: 'v0.15.0', ota: true, chip: 'c5', uptime: 1 });
        // On trial for 30 s: unplugged in that time, the board goes back (user, 2026-12-31).
        if (!/Keep it powered/.test(updText())) f.push('says it is done while the board can still go back: ' + updText());
        asked = 0; global.__updT().cfg({ ble_name: 'SignalSweep', fw: 'v0.15.0', ota: true, chip: 'c5', uptime: 31 });
        await new Promise(r => setTimeout(r, 1300));
        if (!asked) f.push('never looks again when the trial is over');
        global.__updT().cfg({ ble_name: 'SignalSweep', fw: 'v0.15.0', ota: true, chip: 'c5', uptime: 32 });
        if (!/^Both on v0\.15\.0/.test(updText())) f.push('after the trial it says: ' + updText());
        // With no read time limit the library sends GET_STATUS on every empty packet,
        // and the ESP32 writes that request's checksum over the data coming in.
        if (pokes) f.push('the cable is read with no time limit: bytes 8-9 of a packet get overwritten on the board');
        setUpd({ chip: 'c5', info, fw: 'v0.14.1' }); global.__updT().dismissFwBar();
        global.fetch = realFetch; C.setSend(send); setLink(null, false); global.UsbSerial = usb;
    }
    if (f.length) { console.log('FAIL: Update board:', f.join('; ')); process.exit(1); }
    console.log('[signalsweep self-test] Update board: ok');
}

// PIN pairing: one flag, linkTrusted, stands between a stranger and the board.
// Every way in and out over BLE has to test it, and nothing but a finished PIN
// pairing (or having no PIN) may set it.
{
    const pinFail = [];
    const src = readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8').replace(/\r/g, '');
    const mainFw = readFileSync(new URL('../firmware/src/main.cpp', import.meta.url), 'utf8');
    const body = re => (src.match(re) || [''])[0];
    const onWrite = body(/std::string rxValue = [\s\S]*?\n    \}\n/);
    // Windows proves the PIN before NimBLE 2.x reports the connection, and
    // onConnect used to wipe that: a paired PC was told the board is locked.
    if (!/const bool secured = connInfo\.isEncrypted\(\) && connInfo\.isAuthenticated\(\);/.test(src) || !/if \(!pinOn \|\| secured\) trustLink\(\);/.test(src))
        pinFail.push('onConnect forgets a link that was already secured');
    if (!/if \(deviceConnected && !linkTrusted\) trustLink\(\);/.test(src)) pinFail.push('trust granted before the connection is reported');
    const gate = onWrite.indexOf('if (!linkTrusted)');
    if (gate < 0 || gate > onWrite.indexOf('processIncomingCommand(') || gate > onWrite.indexOf('bleLongPending = true'))
        pinFail.push('onWrite routes a command before checking linkTrusted');
    if (!/^void sendBleSerial\([^)]*\) \{\n    if \(!linkTrusted\) return;/m.test(src))
        pinFail.push('sendBleSerial() sends to an untrusted link');
    if ((src.replace(/^static void bleSendRaw\(.*$/gm, '').match(/\bbleSendRaw\(/g) || []).length !== 2)
        pinFail.push('bleSendRaw() is used by something other than sendBleSerial() and the locked frame');
    const trust = body(/static void trustLink\(\) \{[\s\S]*?\n\}/);
    if (!/linkTrusted = true/.test(trust) || (src.match(/linkTrusted = true/g) || []).length !== 1)
        pinFail.push('linkTrusted is set outside trustLink()');
    const auth = body(/static void linkSecured\([\s\S]*?\n\}/);
    if (!/if \(encrypted && authenticated\)/.test(auth)) pinFail.push('an encrypted link without the PIN is trusted');
    // Two ways in, no third: no PIN, or a link both encrypted and PIN-proved.
    if ((src.match(/trustLink\(\);/g) || []).length !== 2 || (src.match(/\bsecured =/g) || []).length !== 2 || !/const bool secured = false;/.test(src) ||
        !/deviceConnected = true;[^}]*\n        if \(!pinOn \|\| secured\) trustLink\(\);/.test(src)) pinFail.push('onConnect trusts a link with a PIN set');
    const adv = body(/void openAdvertisingWindow\(\) \{[\s\S]*?\n\}/);
    if (!adv || /pairOpen/.test(adv) || /pairOpen|CMD:PAIR/.test(mainFw))
        pinFail.push('the BOOT button or boot can open the pairing window');
    if (!/rawCommand\.indexOf\("\\"pin\\""\) < 0/.test(src)) pinFail.push('the router logs the PIN');
    const cfgBody = body(/String getBleConfigJson\(\) \{[\s\S]*?\n\}/);
    if (/pinCode|getString\("pin"/.test(cfgBody) || !/doc\["pin"\] = pinOn;/.test(cfgBody))
        pinFail.push('CMD:CFG must report whether a PIN is set, never the PIN');
    const tick = body(/static void pairTick\(\) \{[\s\S]*?\n\}/);
    if (!tick.includes('startSecurity(') || src.split('startSecurity(').length !== 2)
        pinFail.push('startSecurity() belongs in pairTick() only');
    // NimBLE 2.x refuses deleteBond() while scanning or advertising, which is always.
    if (/deleteBond\(|deleteAllBonds\(/.test(src) || (tick.match(/erasePhone\(/g) || []).length !== 2)
        pinFail.push('pairings must be erased with erasePhone(), in pairTick()');
    if (!/if \(forgetReq\) \{[\s\S]*?linkTrusted = false;[\s\S]*?drop = true;/.test(tick))
        pinFail.push('forgetting all phones leaves the connected one in control');
    // Both NimBLE versions fail to drop the oldest phone themselves, so a 4th was never saved.
    if (!/BLE_STORE_EVENT_OVERFLOW[\s\S]*?return erasePhone\(NimBLEDevice::getBondedAddress\(0\)\);/.test(src) || !src.includes('ble_hs_cfg.store_status_cb = onBondStore;'))
        pinFail.push('a fourth phone must replace the oldest');
    const mm = readFileSync(new URL('../firmware/src/mode_manager.cpp', import.meta.url), 'utf8').replace(/\r/g, '');
    if (!/if \(pinAsked\) \{ pairDone\(pairWin\); bleScanExpectStop\(\); \}/.test(auth) || !/if \(bleScanExpect > 0\)[\s\S]*?else \{\n\s*bleScanRestarts\+\+;/.test(mm))
        pinFail.push('a pairing counts as a scan failure');
    if (!/void bleSerialTick\(\) \{\n    pairTick\(\);/.test(src)) pinFail.push('bleSerialTick() must run pairTick() first');
    if (!/pinReq\[0\] && !pinOn\) \{[\s\S]*?applyPairSecurity\(true\);[\s\S]*?if \(!pinReqViaBle && deviceConnected\) \{ linkTrusted = false; drop = true; \}[\s\S]*?sendConfigReply\(\)/.test(tick))
        pinFail.push('a PIN set by cable must drop whoever is on Bluetooth, and bonding must be on before the reply');
    if ((src.match(/ReqViaBle = nimbleHostTask && xTaskGetCurrentTaskHandle\(\) == nimbleHostTask;/g) || []).length !== 2)
        pinFail.push('cable or Bluetooth must be told by the running task; cmdViaBle can be raced');
    if (!/if \(!pairReqViaBle && deviceConnected\) \{ linkTrusted = false; drop = true; \}/.test(tick))
        pinFail.push('CMD:PAIR by cable must free the one Bluetooth slot');
    if (!/if \(!deviceConnected\) startNusAdvertising\(\);/.test(body(/void openAdvertisingWindow\(\) \{[\s\S]*?\n\}/)))
        pinFail.push('a second BOOT tap can let a second phone in beside the first');
    // NimBLE 1.4 (S3) re-advertises by itself after a disconnect unless told not to.
    if (!src.includes('pServer->advertiseOnDisconnect(false);')) pinFail.push('going receive-only over Bluetooth makes the S3 advertise again');
    if (pinFail.length) { console.log('FAIL: PIN pairing:', pinFail); process.exit(1); }
    console.log('[signalsweep self-test] PIN pairing gates every BLE path: ok');
}

// Versions: the app compares its own version to the board's "fw", so both
// sides must build the string by the same rule from the same tree.
{
    const { appVersion } = await import('./vite.config.js');
    let pyBin = 'python', py = spawnSync(pyBin, ['firmware/fw_version.py'], { encoding: 'utf8' });
    if (py.error) py = spawnSync(pyBin = 'python3', ['firmware/fw_version.py'], { encoding: 'utf8' });
    const fw = (py.stdout || '').trim(), app = appVersion();
    if (py.status !== 0 || fw !== app) {
        console.log('FAIL: firmware/fw_version.py says', JSON.stringify(fw), 'but vite.config.js says', JSON.stringify(app), py.stderr || '');
        process.exit(1);
    }
    const ini = readFileSync(new URL('../firmware/platformio.ini', import.meta.url), 'utf8');
    const num = spawnSync(pyBin, ['firmware/fw_version.py', '--test'], { encoding: 'utf8' });
    if (num.status !== 0) { console.log('FAIL: fw_version.py --test', num.stderr); process.exit(1); }
    if ((ini.match(/^extra_scripts = pre:fw_version\.py/gm) || []).length < 2) {
        console.log('FAIL: platformio.ini must run fw_version.py in [common] AND [env:c5] (c5 does not extend common)');
        process.exit(1);
    }
    // Opsec: the update check is the app's only network request of its own,
    // only on a tap, to a fixed URL carrying nothing about the board.
    const fetches = appSrc.match(/\bfetch\(/g) || [];
    const body = appSrc.slice(appSrc.indexOf('async function checkForUpdate('), appSrc.indexOf('async function checkForUpdate(') + 1200);
    const calls = appSrc.match(/checkForUpdate\b/g) || [];
    // The other fetch is loadVendors() reading the bundled oui.txt/bt-company.txt.
    const local = [...appSrc.matchAll(/\btext\('([^']*)'\)/g)].map(m => m[1]);
    if (fetches.length !== 4 || !/fetch\(u\)/.test(appSrc) || !/fetch\('fw\/info\.json'\)/.test(appSrc) || !/fetch\('fw\/' \+ boardChip \+ '\.ssu'\)/.test(appSrc) || local.join() !== 'oui.txt,bt-company.txt' ||
        !/fetch\(RELEASES_API,/.test(body) || calls.length !== 2 || !/__appUpdT = \(\) => \(\{ checkForUpdate,/.test(appSrc) ||
        !/RELEASES_API = 'https:\/\/api\.github\.com\/repos\/B0z0dcl0wn\/SignalSweep\/releases\/latest';/.test(appSrc)) {
        console.log('FAIL: app.js fetches only the bundled vendor lists, the bundled fw/ files and fetch(RELEASES_API) inside checkForUpdate(), ' +
                    'called from nowhere in app.js but the selftest hook (only the Settings button)');
        process.exit(1);
    }
    // ...and nothing outside app.js calls it either (it lands on window).
    const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
    const mainJs = readFileSync(new URL('./src/main.js', import.meta.url), 'utf8');
    if ((html.match(/checkForUpdate/g) || []).length !== 1 || !/<p [^>]*id="ver-check"[^>]*><button [^>]*onclick="checkForUpdate\(\)"/.test(html) ||
        /checkForUpdate|fetch\(/.test(mainJs)) {
        console.log('FAIL: checkForUpdate() may only be called by the #ver-check button in index.html; main.js must not call it or fetch');
        process.exit(1);
    }
}
console.log('[signalsweep self-test] app/firmware version format + update-check opsec: ok');

// A lost scan response must not hide an advert the radio already heard: NimBLE
// holds it 10 s and restarts that on every advert (C5), or to the round's end (S3).
{
    const w = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
    const m = readFileSync(new URL('../firmware/src/mode_manager.cpp', import.meta.url), 'utf8');
    const ms = +(w.match(/setActiveScan\(true\);\s*#if CONFIG_IDF_TARGET_ESP32C5[^#]*pScan->setScanResponseTimeout\((\d+)\);/) || [])[1];
    const round = +(m.match(/#define BLE_SCAN_ROUND_S (\d+)/) || [])[1];
    if (!(ms > 0 && ms <= 100) || round !== 1) {
        console.log('FAIL: a lost scan response hides a device: C5 setScanResponseTimeout must be 1-100 ms (0 = for ever), S3 BLE_SCAN_ROUND_S must be 1; got ' + ms + ', ' + round);
        process.exit(1);
    }
    // 1 s rounds drift past the 1 Hz safety net, which then sees two gaps in a row.
    if (!/onScanRoundEnd\(NimBLEScanResults\) \{\s*bleScanRoundMs = millis\(\);/.test(m) || !/void bleScanTick\(\) \{[\s\S]{0,500}?millis\(\) - bleScanRoundMs < 2500/.test(m)) {
        console.log('FAIL: bleScanTick() would restart a healthy S3 scan between two rounds (use-after-free risk)');
        process.exit(1);
    }
    console.log('[signalsweep self-test] BLE scan-response wait: ok');
}

// The update popup: what's new, Update or Skip, download inside the app.
{
    const f = [], els = {}, realGet = global.document.getElementById, realNew = global.document.createElement, realFetch = global.fetch, U = global.Updater;
    const el = () => { const c = new Set(); return { textContent: '', hidden: false, kids: [], replaceChildren(...k) { this.kids = k; },
        classList: { add: x => c.add(x), remove: x => c.delete(x), contains: x => c.has(x) } }; };
    global.document.getElementById = id => (els[id] = els[id] || el());
    global.document.createElement = () => el();
    const { checkForUpdate, startAppUpdate, setApp, busyWith } = global.__appUpdT();
    const DL = 'https://github.com/B0z0dcl0wn/SignalSweep/releases/download/v0.15.0/';
    let rel = { tag_name: 'v0.15.0', body: '# v0.15.0\n\n- **One** tap\r\n- <img src=x onerror=1>\nprose\n\n**Full Changelog**: x', assets: [{ browser_download_url: DL + 'a.bin' }, { browser_download_url: DL + 'S.apk' }] };
    global.fetch = async () => ({ ok: true, json: async () => rel });
    const open = () => els['update-modal'].classList.contains('active'), lines = () => els['update-notes'].kids.map(k => k.textContent);
    let log = [], say = null, fail = false, during = () => {};
    global.Updater = { addListener: async (n, cb) => { say = cb; return { remove: async () => log.push('unlisten') }; },
        download: async o => { log.push(o.url); say({ pct: 40 }); during(); say({ pct: 41 }); if (fail || log.includes('cancel')) throw new Error('stopped'); },
        cancel: async () => { log.push('cancel'); }, install: async () => { log.push('install'); } };
    setApp('v0.15.0'); await checkForUpdate();
    if (els['update-modal'] && open()) f.push('pops up when there is nothing newer');
    setApp('v0.14.1'); await checkForUpdate();
    if (!open()) f.push('no popup for a newer version');
    else {
        if (!/v0\.15\.0/.test(els['update-title'].textContent)) f.push('the popup does not name the version');
        if (lines().join('|') !== 'One tap|<img src=x onerror=1>') f.push('what\'s new shows: ' + lines().join('|'));
        if (log.length) f.push('downloads before Update is tapped');
        busyWith(true); await startAppUpdate();
        if (log.length || !/recording or capture/i.test(els['update-msg'].textContent)) f.push('installing would kill a running recording');
        busyWith(false);
        during = () => { if (!/40%/.test(els['update-msg'].textContent) || !els['update-go'].hidden) f.push('no progress shown, or Update can be tapped twice'); };
        await startAppUpdate();
        if (log.join() !== DL + 'S.apk,install,unlisten') f.push('Update did: ' + log.join());
        log = []; during = () => {}; await startAppUpdate();
        if (log.join() !== 'install') f.push('a dismissed Install box means downloading again: ' + log.join());
        await checkForUpdate(); log = []; fail = true; await startAppUpdate();
        if (log.includes('install') || !/try again/i.test(els['update-msg'].textContent) || els['update-go'].hidden) f.push('a failed download: ' + log.join() + ' ' + els['update-msg'].textContent);
        fail = false; log = []; during = () => els['update-modal'].classList.remove('active'); await startAppUpdate();
        if (!log.includes('cancel') || log.includes('install')) f.push('closing the popup does not stop the download: ' + log.join());
        rel = { tag_name: 'v0.16.0', body: '**Full Changelog**: x', assets: [] }; await checkForUpdate();
        if (lines().length !== 1 || !lines()[0]) f.push('a release without notes shows an empty list');
    }
    global.fetch = realFetch; global.Updater = U; global.document.getElementById = realGet; global.document.createElement = realNew;
    const java = readFileSync(new URL('./android/app/src/main/java/com/signalsweep/app/Updater.java', import.meta.url), 'utf8');
    if ((java.match(/openConnection/g) || []).length !== 1 || !/FROM = "https:\/\/github\.com\/B0z0dcl0wn\/SignalSweep\/releases\/download\/"/.test(java) || !/startsWith\(FROM\)/.test(java)) f.push('Updater.java may fetch only this repo\'s releases');
    if (!/"User-Agent", "SignalSweep"/.test(java)) f.push('the download tells GitHub the phone model');
    if ((appSrc.match(/Updater\.download/g) || []).length !== 1 || (appSrc.match(/\bstartAppUpdate\b/g) || []).length !== 2) f.push('only the Update button may start the download');
    if (f.length) { console.log('FAIL: app update popup:', f.join('; ')); process.exit(1); }
    console.log('[signalsweep self-test] app update popup: ok');
}

// `crash` is built with crashReportToJson(doc["crash"].to<JsonObject>()), not
// a plain `doc["crash"] =`, so the generic CMD:CFG-unread scan above never
// sees it -- assert both sides explicitly instead. (CRLF working copy: no
// literal \n in these regexes.)
{
    const bsrc = readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8');
    const fail = [];
    if (!/crashReportToJson\(doc\["crash"\]\.to<JsonObject>\(\)\)/.test(bsrc)) fail.push('firmware does not build cfg.crash');
    if (!/cfg\.crash/.test(appSrc)) fail.push('app never reads cfg.crash');
    if (fail.length) { console.log('FAIL:', fail.join('; ')); process.exit(1); }
    console.log('[signalsweep self-test] app reads cfg.crash: ok');
}

// Host time push: the app must send {"time"} paired with each CMD:CFG attempt
// (USB opens reset the board, so a lone push can land mid-boot and vanish),
// the firmware must parse it, and both sides must agree on the anchors key.
{
    const bsrc = readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8');
    const fail = [];
    if (!/doc\["time"\]\.is<uint32_t>\(\)/.test(bsrc)) fail.push('firmware does not parse {"time"}');
    const rc = (appSrc.match(/function requestConfig\(\) \{[\s\S]*?\n        \}/) || [''])[0];
    if (!/time:\s*Math\.floor\(Date\.now\(\)\s*\/\s*1000\)/.test(rc)) fail.push('requestConfig does not push time');
    if (!/o\["epochs"\]/.test(bsrc)) fail.push('logrd header has no epochs');
    if (!/o\.epochs/.test(appSrc)) fail.push('app ignores logrd epochs');
    if (fail.length) { console.log('FAIL:', fail.join('; ')); process.exit(1); }
    console.log('[signalsweep self-test] host time push + log anchors wired both sides: ok');
}

// SD card: commands exist on both sides, and the router only sets flags --
// card I/O on the NimBLE host task is the stack-canary reboot again.
{
    const bsrc = readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8');
    const fail = [];
    for (const c of ['CMD:SD:LS', 'CMD:SD:GET:', 'CMD:SD:RM:']) {
        if (!bsrc.includes('"' + c)) fail.push('firmware lacks ' + c);
    }
    const router = (bsrc.match(/void processIncomingCommand\(const String& rawCommand\) \{[\s\S]*?\n\}/) || [''])[0];
    if (/\bsd(List|Read|Remove|Probe|Append|Stream\w*)\s*\(/.test(router)) fail.push('processIncomingCommand touches the card');
    if (/\bstartCapture\s*\(/.test(router)) fail.push('processIncomingCommand starts a capture on the host task');
    for (const c of ['CMD:SD:LS', 'CMD:SD:GET:', 'CMD:SD:RM:'])
        if (!appSrc.includes("'" + c)) fail.push('app never sends ' + c);
    if (!/data-sd-dl/.test(appSrc) || /onclick="sdDownload\('/.test(appSrc + htmlSrc))
        fail.push('card file names must ride data- attributes, never an onclick string');
    if (!/signalsweep-capture-' \+/.test(appSrc.slice(appSrc.indexOf('function sdSaveDownload')))) fail.push('card captures must save under the Survey list name pattern');
    // RM answers on its own key; the app must show the failure.
    if (!/\\"sdrm\\"/.test(bsrc) || !/data\.sdrm/.test(appSrc)) fail.push('RM failures must ride {"sdrm"} and the app must handle it');
    // A capture file that is never synced is 0 bytes after a power cut.
    const msrc = readFileSync(new URL('../firmware/src/mode_capture.cpp', import.meta.url), 'utf8');
    if (!/sdStreamSync\(/.test(msrc)) fail.push('the capture drain loop never syncs the card stream');
    // Naming by boot number appended new boots to old files once NVS reset the counter.
    const lsrc = readFileSync(new URL('../firmware/src/sd_log.cpp', import.meta.url), 'utf8');
    if (!/sdNextName\("LOG", "CSV", logName\)/.test(lsrc) || /LOG%05u/.test(lsrc)) fail.push('the card log is named by boot number again (boots append to old files)');
    // A download page is trusted only if its decoded bytes add up to `next`.
    if (!/pageBytes !== o\.next - st\.pageOff/.test(appSrc)) fail.push('SD download no longer checks each page for holes');
    if (fail.length) { console.log('FAIL:', fail.join('; ')); process.exit(1); }
    console.log('[signalsweep self-test] SD commands wired, router stays off the card: ok');
}

// Survey capture must be able to ask the board to write straight to the card.
{
    const fail = [];
    if (!/'CMD:CAP:START:' \+ capReqSecs \+ \(capToSd \? ':SD' : ''\)/.test(appSrc)) fail.push('Survey never asks the board to capture to the card');
    if (fail.length) { console.log('FAIL:', fail.join('; ')); process.exit(1); }
    console.log('[signalsweep self-test] Survey card-capture wired: ok');
}

// C5 port: the bench-measured radio settings must stay behind the C5 guard, and
// the S3 path must keep its own values (the S3 build is byte-identical by contract).
{
    const wsrc = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
    const c5 = [...wsrc.matchAll(/#if CONFIG_IDF_TARGET_ESP32C5\r?\n([\s\S]*?)(?=#else|#endif)/g)].map(m => m[1]).join('\n');
    const fail = [];
    let hop = '';
    try { hop = readFileSync(new URL('../firmware/src/c5_radio.h', import.meta.url), 'utf8'); }
    catch (e) { fail.push('firmware/src/c5_radio.h is missing'); }
    if (!/rx_state\s*!=\s*0/.test(c5)) fail.push('C5 promiscuous callback does not drop rx_state != 0');
    if (!/setInterval\(50\)/.test(c5) || !/setWindow\(25\)/.test(c5)) fail.push('C5 BLE scan is not 50/25');
    if (!/c5BuildHop\(/.test(c5)) fail.push('C5 hopper does not use c5BuildHop()');
    if (!/parked\s*<=\s*177\b/.test(c5)) fail.push('C5 hunt parking cannot reach 5 GHz channels');
    if (!/pdMS_TO_TICKS\(C5_HOP_DWELL_MS\)/.test(c5)) fail.push('C5 hopper does not use C5_HOP_DWELL_MS');
    if (!/esp_wifi_set_country_code\(SWEEP_COUNTRY/.test(c5)) fail.push('C5 does not set the country code (5 GHz gate)');
    if (!/esp_wifi_set_band_mode\(WIFI_BAND_MODE_AUTO\)/.test(c5)) fail.push('C5 does not enable dual-band mode');
    if (!/pScan->setWindow\(50\)/.test(wsrc)) fail.push('S3 BLE window 50/100 changed');
    if (hop && !/\{\s*36,\s*40,\s*44,\s*48,\s*149,\s*153,\s*157,\s*161,\s*165\s*\}/.test(hop))
        fail.push('c5_radio.h 5 GHz list is not the measured non-DFS set');
    if (hop && !/C5_HOP_DWELL_MS\s*=\s*120\s*;/.test(hop)) fail.push('C5 dwell is not the measured 120 ms');
    if (fail.length) { console.log('FAIL: C5 radio settings:', fail); process.exit(1); }
}
console.log('[signalsweep self-test] C5 radio settings guarded: ok');

// Band select: the enum order is the wire contract, the device is the authority
// (push + persisted), and the controls are buttons painted from device frames.
{
    const fail = [];
    const radioH = readFileSync(new URL('../firmware/src/c5_radio.h', import.meta.url), 'utf8');
    if (!/BAND_BOTH\s*=\s*0,\s*BAND_24\s*=\s*1,\s*BAND_5\s*=\s*2/.test(radioH)) fail.push('SweepBand order changed');
    const wsrc = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
    if (!/doc\["band"\]\s*=\s*getBand\(\)/.test(wsrc)) fail.push('the 1 Hz push does not carry band');
    if (!/prefs\.putUChar\("band"/.test(wsrc) || !/prefs\.getUChar\("band"/.test(wsrc)) fail.push('band is not persisted in sweep-st');
    const bsrc = readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8');
    if (!/doc\["band"\]\.is<int>\(\)/.test(bsrc)) fail.push('no {"band":N} command');
    ['0', '1', '2'].forEach(i => { if (!htmlSrc.includes('data-band="' + i + '"')) fail.push('no band button ' + i); });
    if (/<input[^>]*data-band=/.test(htmlSrc)) fail.push('a band control is an <input>');
    if (!appSrc.includes("closest('#band-modes .radio-tab')")) fail.push('band buttons are not wired in the click listener');
    if (!/typeof data\.band === 'number'/.test(appSrc)) fail.push('syncDeviceState ignores the pushed band');
    if (!/setBandUi\(cfg\.band\)/.test(appSrc)) fail.push('applyConfigToSettings ignores cfg.band');
    if (!/setBandUi\(null\)/.test(appSrc)) fail.push('band is not cleared on disconnect');
    if (fail.length) { console.log('FAIL: band select:', fail); process.exit(1); }
}
console.log('[signalsweep self-test] band select contract: ok');

// Themes are an index shared with the firmware: app.js's THEMES order must be
// hardware_manager.h's ThemeId order, or picking "Glacier" lights Party. Like the
// beep mask, nothing at runtime would say so. The theme also has to ride the
// push (the device is the authority) and its chips must not be inputs.
const themeFail = [];
const fwThemes = ((readFileSync(new URL('../firmware/src/hardware_manager.h', import.meta.url), 'utf8')
    .match(/enum ThemeId[^{]*\{([^}]*)\}/) || [])[1] || '')
    .match(/THEME_([A-Z]+)/g) || [];
const appThemes = ((appSrc.match(/const THEMES = \[([^\]]*)\]/) || [])[1] || '').match(/'(\w+)'/g) || [];
if (fwThemes.length !== 5) themeFail.push('firmware ThemeId has ' + fwThemes.length + ' entries');
fwThemes.forEach((t, i) => {
    if (("'" + t.slice(6).toLowerCase() + "'") !== appThemes[i]) themeFail.push(t + ' vs ' + appThemes[i]);
    if (!htmlSrc.includes('data-theme="' + i + '"')) themeFail.push('no chip for theme ' + i);
});
if (!/doc\["theme"\]\s*=\s*getTheme\(\)/.test(readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8')))
    themeFail.push('the 1 Hz push does not carry theme');
if (/<input[^>]*data-theme=/.test(htmlSrc)) themeFail.push('a theme control is an <input>');
// The theme is applied to the finished frame, like the LED mode, so no draw
// routine may know about it -- otherwise the next animation someone adds
// silently ignores themes. And it must run before the LED-mode block, which
// has to see the recoloured frame.
const hwSrc = readFileSync(new URL('../firmware/src/hardware_manager.cpp', import.meta.url), 'utf8');
for (const f of ['drawAnimation', 'drawHuntMeter']) {
    const body = (hwSrc.match(new RegExp('static void ' + f + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}')) || [''])[0];
    if (!body) themeFail.push('cannot find ' + f);
    if (/themeId|THEMES/.test(body)) themeFail.push(f + ' knows about themes');
}
const hwTask = hwSrc.slice(hwSrc.indexOf('static void HardwareManagerTask'));
const iApply = hwTask.indexOf('applyTheme(now)'), iLedOff = hwTask.indexOf('if (ledMode == LED_OFF)');
if (iApply < 0 || iApply > iLedOff) themeFail.push('applyTheme must run on the finished frame, before the LED mode');
// Pitch lives in buzzerTone(), the single door every sound goes through, so
// jingles, the hunt clicker and the siren all follow the theme and no rhythm
// can change. And a new theme must preview itself on the board.
if (!/static inline void buzzerTone\([^)]*\) \{[\s\S]{0,400}?THEMES\[/.test(hwSrc))
    themeFail.push('buzzerTone does not apply the theme pitch');
if (!/void setTheme\([\s\S]{0,1200}?ANIM_BOOT/.test(hwSrc))
    themeFail.push('setTheme does not preview the theme');
// LED One is Classic-only: applyTheme must bail before touching the frame,
// and Party's grey idle fill must not run under One either, or the "One
// keeps Classic colours" rule is only half enforced.
const applyThemeBody = (hwSrc.match(/static void applyTheme\([^)]*\) \{[\s\S]*?\n\}/) || [''])[0];
if (!/LED_ONE/.test(applyThemeBody)) themeFail.push('applyTheme does not return early for LED_ONE');
if (!/static inline void buzzerTone\([^)]*\) \{[\s\S]{0,400}?THEME_CLASSIC/.test(hwSrc))
    themeFail.push('buzzerTone does not skip Classic');
if (!/themeId == THEME_PARTY && ledMode != LED_ONE/.test(hwSrc))
    themeFail.push('Party idle fill is not gated off LED One');
// Flash frames (factory-reset red, siren strobe) are warnings, not ID
// animations -- applyTheme must not recolour them.
if (!/if \(!flashActive\) applyTheme\(now\)/.test(hwSrc))
    themeFail.push('flash frames are recoloured by applyTheme');
if (themeFail.length) { console.log('FAIL: themes:', themeFail); process.exit(1); }
console.log('[signalsweep self-test] theme ids match firmware ThemeId: ok');

// Buzzer volume is LEDC duty. Arduino tone() queues each note to a task that
// writes a fixed 50 % duty, so any tone()/noTone() left in the file either
// ignores the volume or races it. ledcWriteTone() also writes 50 % itself, so
// the volume duty must be written AFTER it.
const volFail = [];
if (/\b(no)?[tT]one\(/.test(hwSrc.replace(/\/\/.*$/gm, '').replace(/buzzerTone\(|ledcWriteTone\(/g, '')))
    volFail.push('tone()/noTone() is back in hardware_manager.cpp');
const volDuty = ((hwSrc.match(/static const uint16_t VOL_DUTY\[\] = \{([^}]*)\}/) || [])[1] || '').split(',').filter(s => s.trim());
if (volDuty.length !== 3) volFail.push('VOL_DUTY must have 3 levels, has ' + volDuty.length);
if (!/static inline void buzzerTone\([^)]*\) \{[\s\S]{0,500}?ledcWriteTone\([\s\S]{0,120}?ledcWrite\(BUZZ_LEDC, VOL_DUTY\[/.test(hwSrc))
    volFail.push('buzzerTone does not write the volume duty after ledcWriteTone');
const volBtns = (htmlSrc.match(/data-vol="\d"/g) || []).length;
if (volBtns !== volDuty.length) volFail.push('#vol-modes has ' + volBtns + ' buttons, VOL_DUTY has ' + volDuty.length);
if (!/setVolUi\(cfg\.vol\)/.test(appSrc) || !/setVolUi\(data\.vol\)/.test(appSrc)) volFail.push('app does not adopt vol from CMD:CFG and the push');
if (volFail.length) { console.log('FAIL: volume:', volFail); process.exit(1); }
console.log('[signalsweep self-test] buzzer volume is LEDC duty, 3 levels: ok');

// Brightness is its own setting, indexed by the {"bri"} wire value. The table,
// the app's buttons and the adoption from both frames move together, like the
// volume above.
const briFail = [];
const briLevels = ((hwSrc.match(/static const uint8_t BRI_LEVEL\[\] = \{([^}]*)\}/) || [])[1] || '').split(',').filter(s => s.trim());
if (briLevels.length !== 3) briFail.push('BRI_LEVEL must have 3 levels, has ' + briLevels.length);
const briBtns = (htmlSrc.match(/data-bri="\d"/g) || []).length;
if (briBtns !== briLevels.length) briFail.push('#bri-modes has ' + briBtns + ' buttons, BRI_LEVEL has ' + briLevels.length);
if (!/setBriUi\(cfg\.bri\)/.test(appSrc) || !/setBriUi\(data\.bri\)/.test(appSrc)) briFail.push('app does not adopt bri from CMD:CFG and the push');
// The Bar button sends LED_BAR_KEEP, and the legacy Dim / Full buttons stay
// for firmware that reports no brightness.
const ledHdr = readFileSync(new URL('../firmware/src/led_brightness.h', import.meta.url), 'utf8');
const barKeep = (ledHdr.match(/LED_BAR_KEEP = (\d+)/) || [])[1];
if (!barKeep || !htmlSrc.includes('data-led="' + barKeep + '"')) briFail.push('no Bar button with data-led = LED_BAR_KEEP (' + barKeep + ')');
for (const v of ['2', '3']) if (!htmlSrc.includes('data-led="' + v + '"')) briFail.push('legacy data-led="' + v + '" button missing');
// The Brightness description lives inside #bri-row, so it hides with the row
// on firmware that reports no `bri`.
const briRowTag = htmlSrc.match(/<div[^>]*\sid="bri-row"[^>]*>/);
const briRowAt = briRowTag ? briRowTag.index : -1;
const briNoteRel = briRowAt < 0 ? -1 : htmlSrc.slice(briRowAt).search(/\sid="bri-note"/);
const briNoteAt = briNoteRel < 0 ? -1 : briRowAt + briNoteRel;
// #bri-row must start hidden: that keeps the row and its description out of
// view before the first device frame and on firmware without `bri`.
if (briRowTag && !/\shidden(\s|>|=)/.test(briRowTag[0])) briFail.push('#bri-row does not start hidden');
if (briRowAt < 0 || briNoteAt < 0) briFail.push('#bri-row or #bri-note missing');
else {
    let depth = 0, end = -1;
    const tagRe = /<\/?div\b[^>]*>/g;
    tagRe.lastIndex = briRowAt;
    for (let m; (m = tagRe.exec(htmlSrc));) {
        depth += m[0].startsWith('</') ? -1 : 1;
        if (depth === 0) { end = m.index; break; }
    }
    if (end < 0 || briNoteAt < briRowAt || briNoteAt > end) briFail.push('#bri-note is not inside the #bri-row element');
}
// Night Ops' note names Low or Dim by whether `bri` is reported, and `bri`
// can land after theme and led, so setBriUi must repaint the theme note.
const setBriUiMatch = appSrc.match(/function setBriUi\([^)]*\) \{([\s\S]*?)\n        function setBri\(/);
if (!setBriUiMatch) briFail.push('setBriUi not found');
else if (!/paintThemeNote\(\)/.test(setBriUiMatch[1])) briFail.push('setBriUi does not repaint the theme note');
// The Lights description ships in index.html and is repainted by ledNote() on
// the first frame; the two Bar texts must be the same string.
{
    const shipped = ((htmlSrc.match(/<p [^>]*id="led-note"[^>]*>([^<]*)<\/p>/) || [])[1] || '').replace(/&rsquo;/g, '\u2019');
    const ledNoteBody = (appSrc.match(/function ledNote\([^)]*\) \{[\s\S]*?\n        \}/) || [''])[0];
    const barText = ((ledNoteBody.match(/\? '([^']*)'/) || [])[1] || '').replace(/\\u2019/g, '\u2019');
    if (!shipped) briFail.push('#led-note not found in index.html');
    else if (!barText) briFail.push('ledNote Bar text not found in app.js');
    else if (shipped !== barText) briFail.push('#led-note text in index.html differs from ledNote Bar text in app.js');
}
if (briFail.length) { console.log('FAIL: brightness:', briFail); process.exit(1); }
console.log('[signalsweep self-test] brightness is its own setting, 3 levels: ok');

// The easter egg is another shared index, with no reply to catch a drift: the
// device deliberately does not report `egg` anywhere, so a scene added on one
// side only would just light the wrong thing. And it must stay transient --
// persisting it would make a board come back from a power cycle as a
// flashlight instead of a detector, which is the headless rule inverted.
const eggFail = [];
const fwHdr = readFileSync(new URL('../firmware/src/hardware_manager.h', import.meta.url), 'utf8');
const fwEgg = ((fwHdr.match(/enum EggScene[^{]*\{([^}]*)\}/) || [])[1] || '').match(/EGG_([A-Z]+)/g) || [];
const appEgg = ((appSrc.match(/const EGG_SCENES = \[([^\]]*)\]/) || [])[1] || '').match(/'(\w+)'/g) || [];
const eggCount = Number((fwHdr.match(/#define EGG_COUNT (\d+)/) || [])[1]);
if (fwEgg.length !== eggCount) eggFail.push('EGG_COUNT is ' + eggCount + ' but EggScene has ' + fwEgg.length);
fwEgg.forEach((s, i) => {
    if (("'" + s.slice(4).toLowerCase() + "'") !== appEgg[i]) eggFail.push(s + ' vs ' + appEgg[i]);
    if (!htmlSrc.includes('data-egg="' + i + '"')) eggFail.push('no button for scene ' + i);
});
if (!/setEggScene\(\(uint8_t\)constrain\(doc\["egg"\]\.as<int>\(\), 0, EGG_COUNT - 1\)\)/
    .test(readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8')))
    eggFail.push('the egg command does not clamp to EGG_COUNT - 1');
const setEggBody = (hwSrc.match(/void setEggScene\([^)]*\) \{[\s\S]*?\n\}/) || [''])[0];
if (/Preferences|putUChar|NVS_NS/.test(setEggBody)) eggFail.push('setEggScene persists the scene');
if (!/eggUntil/.test(setEggBody)) eggFail.push('setEggScene does not re-arm the timeout');
if (!/if \(eggScene && \(int32_t\)\(now - eggUntil\) >= 0\) eggScene = EGG_OFF;/.test(hwSrc))
    eggFail.push('the egg never expires on its own');
if (!/THEME_CLASSIC \|\| ledMode == LED_ONE \|\| eggScene/.test(applyThemeBody))
    eggFail.push('applyTheme recolours the flashlight');
// Nobody holding a flashlight is hunting. Gated in noteAlert(), like the hunt
// target, so the alert log keeps matching what you actually heard.
const noteAlertBody = (readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8')
    .match(/static bool noteAlert\([^)]*\) \{[\s\S]*?\n\}/) || [''])[0];
if (!/getEggScene\(\) != EGG_OFF/.test(noteAlertBody))
    eggFail.push('alerts still sound during the easter egg');
if (eggFail.length) { console.log('FAIL: easter egg:', eggFail); process.exit(1); }
console.log('[signalsweep self-test] egg scenes match firmware EggScene, transient: ok');

// Reminder chirp: every silencer is re-checked at chirp time (alerted was set
// before any later mute/hunt/egg/ignore), and the reminder path never logs,
// never counts and never goes through noteAlert(). Persisted, device-painted.
const remFail = [];
const mwSrc = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
const dueBody = (mwSrc.match(/static int dueReminderLocked\([^)]*\) \{[\s\S]*?\n\}/) || [''])[0];
if (!dueBody) remFail.push('dueReminderLocked() is gone');
for (const [re, what] of [[/getRemind\(\)/, 'the remind switch'], [/huntMac\.length\(\) == 0/, 'hunt'],
                          [/getEggScene\(\) == EGG_OFF/, 'the egg'], [/beepMask & \(1 << cat\)/, 'beep_mask'],
                          [/isIgnoredLocked\(t\.mac\)/, 'the ignore list'], [/t\.alerted/, 'alerted-only']])
    if (!re.test(dueBody)) remFail.push('reminder not gated by ' + what);
const remCall = (mwSrc.match(/if \(remindDue >= 0 && triggerReminderChirp[\s\S]*?\n        \}/) || [''])[0];
if (!remCall) remFail.push('the 1 Hz task no longer plays reminders');
const remChirp = (hwSrc.match(/bool triggerReminderChirp\([^)]*\) \{[\s\S]*?\n\}/) || [''])[0];
const NO_LOG = /logPending|alertLogWrite|sdLogWrite|alertsFired|noteAlert\(|pendingAlertConf/;
if (NO_LOG.test(dueBody + remCall + remChirp)) remFail.push('the reminder path logs, counts or goes through noteAlert()');
if (/flashActive/.test(remChirp)) remFail.push('the reminder uses flashActive (skips the theme)');
if (/\b(no)?tone\(/.test(remChirp)) remFail.push('the reminder calls tone()');
if (!/prefs\.putBool\("remind"/.test(hwSrc) || !/prefs\.getBool\("remind", true\)/.test(hwSrc))
    remFail.push('remind is not persisted in sweep-bz (default on)');
if (!/doc\["remind"\] = getRemind\(\)/.test(mwSrc)) remFail.push('remind is not in the push');
if (!/setRemindUi\(cfg\.remind\)/.test(appSrc) || !/setRemindUi\(data\.remind\)/.test(appSrc))
    remFail.push('app does not adopt remind from CMD:CFG and the push');
const toggleRemindBody = (appSrc.match(/function toggleRemind\(\) \{[\s\S]*?\n        \}/) || [''])[0];
if (/setRemindUi/.test(toggleRemindBody)) remFail.push('the remind switch paints optimistically');
if (/id="btn-remind"[^>]*type="checkbox"|<input[^>]*id="btn-remind"/.test(htmlSrc)) remFail.push('remind is a checkbox');
if (remFail.length) { console.log('FAIL: reminder chirp:', remFail); process.exit(1); }
console.log('[signalsweep self-test] reminder chirp gated, never logged, persisted: ok');

// The cable chirp is a two-sided handshake with no reply to fail loudly on: if
// either side renames a command the board just goes quiet. Both strings must
// appear on both sides.
const mainSrc = readFileSync(new URL('../firmware/src/main.cpp', import.meta.url), 'utf8');
for (const c of ["'CMD:HOST'", "'CMD:HOST:BYE'"]) {
    const fw = '"' + c.slice(1, -1) + '"';
    if (!appSrc.includes(c) || !mainSrc.includes(fw)) {
        console.log('FAIL: host handshake', c, 'missing from', appSrc.includes(c) ? 'main.cpp' : 'app.js');
        process.exit(1);
    }
}
console.log('[signalsweep self-test] cable host handshake matches firmware: ok');

// The vendor lists load with a silent catch (a missing name must never take
// the scope down), so this is the only place a list that stopped shipping shows.
for (const [f, min] of [['oui.txt', 20000], ['bt-company.txt', 1000]]) {
    const n = readFileSync(new URL('./public/' + f, import.meta.url), 'utf8').split('\n').filter(Boolean).length;
    if (n < min) { console.log('FAIL: public/' + f + ' has', n, 'entries'); process.exit(1); }
}
console.log('[signalsweep self-test] vendor lists ship: ok');

// Brand prefixes (BRANDS in app.js) must each name a real registry entry on a
// word boundary, or the row silently falls back to the raw registry text.
{
    const names = ['oui.txt', 'bt-company.txt'].flatMap(f => readFileSync(new URL('./public/' + f, import.meta.url), 'utf8')
        .split('\n').map(l => (l.split('\t')[1] || '').trim().toLowerCase()).filter(Boolean));
    const block = (appSrc.match(/const BRANDS = \[([\s\S]*?)\n\s*\];/) || [])[1] || '';
    const prefixes = [...block.matchAll(/\['([^']+)', '/g)].map(x => x[1]);
    const dead = prefixes.filter(p => !names.some(n => n.startsWith(p) && !/[a-z0-9]/.test(n.charAt(p.length))));
    if (prefixes.length < 40 || dead.length) { console.log('FAIL: brand prefixes', prefixes.length, 'dead:', dead); process.exit(1); }
    // Camera-maker hints resolve the same way ('$' = the whole name).
    const camBlock = (appSrc.match(/const CAMERA_MAKERS = \[([\s\S]*?)\];/) || [])[1] || '';
    const cams = [...camBlock.matchAll(/'([^']+)'/g)].map(x => x[1]);
    const camDead = cams.filter(p => p.endsWith('$') ? !names.includes(p.slice(0, -1))
        : !names.some(n => n.startsWith(p) && !/[a-z0-9]/.test(n.charAt(p.length))));
    if (cams.length < 15 || camDead.length) { console.log('FAIL: camera makers', cams.length, 'dead:', camDead); process.exit(1); }
    // Firmware labels are label-only: bleRole() is called only where no rule matched.
    const fwSrc = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
    if (!/matchedRule\.length\(\) == 0\) \{[\s\S]{0,400}?bleRole\(advertisedDevice\)/.test(fwSrc)) {
        console.log('FAIL: bleRole() must stay inside the no-rule-matched label branch'); process.exit(1);
    }
}
console.log('[signalsweep self-test] brand names resolve, BLE labels label-only: ok');

// The Flock wildcard-probe signature is the only way a current camera reaches
// the buzzer (management AP dead Dec 2025, BLE dead spring 2026). No host C++
// compiler ships here and there is no native test env, so we can't unit-test the
// C directly -- but a JS reimplementation would only prove the copy, not the
// firmware. So assert the invariants against the real source, the same way the
// BEEP_BITS and CMD:CFG checks above do. The emitter (over-the-air, two boards)
// is the runtime half of the proof.
const fw = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
const flockFail = [];

// Schema must be bumped, or deployed boards keep the stale rule set for ever.
const ver = Number((fw.match(/#define SIG_SCHEMA_VERSION\s+(\d+)/) || [])[1]);
if (!(ver >= 8)) flockFail.push('SIG_SCHEMA_VERSION is ' + ver + ', expected >= 8');

// Target cap (2026-10-16): every insert must make room first, or a busy road
// grows the list until the C5's internal heap runs out (bench: 58 KB -> 0.2 KB).
const pushes = (fw.match(/trackedTargets\.push_back\(/g) || []).length;
const capped = (fw.match(/makeRoomLocked\(\);\s*trackedTargets\.push_back\(/g) || []).length;
if (pushes === 0 || capped !== pushes) flockFail.push('trackedTargets.push_back without makeRoomLocked() first: ' + capped + '/' + pushes);

// Registry vendors (v16, "could an ordinary person own this?"): OUI-only rules,
// never heard on the air. Police/ALPR-only makers beep (70) and must route to
// their tab; business security makers list at 60 and must route to 'other'
// (All only) -- a "cam" in Verkada's category would file it under body cams.
const catKw = kw((appSrc.match(/function categoryOf\([\s\S]*?key: 'other'/) || [''])[0]);
const REGISTRY_VENDORS = {          // name fragment -> [weight, routing keyword or null]
    'Genetec': [70, 'alpr'], 'Neology': [70, 'alpr'],
    'WatchGuard Video': [70, 'body'], 'Digital Ally': [70, 'body'],
    'Ubicquia': [60, null], 'Motorola Solutions': [60, null], 'Verkada': [60, null],
    'Avigilon Alta': [60, null], 'Axis Communications': [60, null],
    'Iteris': [70, 'surveil'], 'BLIP Systems': [70, 'surveil'],
    // v19 (alpr_detector's table, IEEE-checked; sub-blocks included)
    'Utility Inc.': [70, 'body'], 'VIEVU': [70, 'body'], 'Digital Barriers': [70, 'body'],
    'Zepcam': [70, 'body'], 'PRO-VISION': [60, null], 'L-3 Mobile-Vision': [70, 'body'],
    'Sensys Traffic': [70, 'alpr'], 'Gatsometer': [70, 'alpr'],
    'Redflex': [70, 'alpr'], 'ELSAG': [70, 'alpr'], 'Perceptics': [70, 'alpr'], 'Ekin': [70, 'alpr'],
    'Stalker': [70, null], 'Kustom': [70, null], 'Decatur': [70, null], 'Federal Signal': [70, null],
    'Jenoptik': [60, null], 'Kapsch': [60, null], 'Elsag Datamat': [60, null], 'Selex ES': [60, null],
    'Havis': [60, null], 'Gamber-Johnson': [60, null], 'Harris': [60, null], 'EF Johnson': [60, null],
    'Tait': [60, null], 'Sepura': [60, null], 'Hytera': [60, null], 'Codan': [60, null],
    'Skydio': [60, 'drone'], 'Teal drone': [60, 'drone'], 'AeroVironment': [60, 'drone'], 'Shield AI': [60, 'drone'],
    'seen on Axon': [60, 'axon'],
    // v22
    'Fusus': [70, 'fusus'], 'Luxottica Tristar': [60, 'glasses']
};
for (const [v, [w, route]] of Object.entries(REGISTRY_VENDORS)) {
    const rules = [...fw.matchAll(new RegExp('addRule\\("[^"]*' + v + '[^"]*", "([^"]*)", "([^"]*)", "([^"]*)", "([^"]*)", "([^"]*)", (\\d+)\\);', 'g'))];
    if (!rules.length) flockFail.push(v + ' registry rule missing (or lost its explicit weight)');
    for (const [r, cat, oui, mfg, name, uuid, weight] of rules) {
        // One registry ID per rule: an OUI, or (Motorola Solutions, v19) a
        // SIG company ID / member UUID.
        if ([oui, mfg, name, uuid].filter(Boolean).length !== 1 || name) flockFail.push(v + ' rule is not a single registry ID: ' + r);
        if (Number(weight) !== w) flockFail.push(`${v} rule weight ${weight}, expected ${w}: ${r}`);
        const hit = [...catKw].find(k => cat.toLowerCase().includes(k));
        if (route ? hit !== route : (!catKw.size || hit))
            flockFail.push(`${v} category "${cat}" routes by "${hit}", expected ${route || 'other'}`);
    }
}

// 2026-09-21 firmware-dump cleanups. The Falcon hotspot is "Flock-" + 6 chars; a
// bare "flock" substring beeped for a TP-Link router named FlockNation.
if (/ssidStr\.indexOf\("flock"\)/.test(fw) || !/ssidStr\.startsWith\("flock-"\)/.test(fw))
    flockFail.push('Flock SSID match must be the "flock-" prefix, not a substring');
// 0x09C8 alone is not Flock; the battery is matched in code with a second fact.
if (/addRule\([^)]*"0x09C8"/i.test(fw)) flockFail.push('standalone 0x09C8 rule is back in the defaults');
const peng = (fw.match(/static bool blePenguin\([\s\S]*?\n\}/) || [''])[0];
if (!peng) flockFail.push('blePenguin() missing');
// A bare 10-digit name counts only after the 0x09C8 check: Apple Nearby Info
// sends the placeholder name "0102000000".
else if (peng.indexOf('isTenDigits(name, 0)') < peng.indexOf('0x09')) flockFail.push('blePenguin accepts a bare 10-digit name without mfg 0x09C8');

// Default OUI list invariants: the 2026-07-16 sync, and no randomized-MAC prefix.
const flockBlock = (fw.match(/const char\* flockOuis\[\] = \{([\s\S]*?)\};/) || [])[1] || '';
const ouis = [...flockBlock.matchAll(/"([0-9a-fA-F]{2}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2})"/g)].map(m => m[1].toLowerCase());
if (!ouis.includes('14:b5:cd')) flockFail.push('default OUIs missing 14:b5:cd');
if (ouis.includes('f8:a2:d6')) flockFail.push('default OUIs still ship f8:a2:d6 (Sony false positive)');
for (const o of ouis) {
    // loadWatchersSignatures() rejects these at load; shipping one as a default
    // means it silently never matches. Bit 1 (0x02) of the first octet.
    if (parseInt(o.slice(0, 2), 16) & 0x02) flockFail.push('default OUI ' + o + ' is locally-administered');
}

// The wildcard-probe weights must LIST but never beep alone (demoted 2026-11-14:
// the listed prefixes are mostly Lite-On's general blocks), and the
// path must be gated on the Flock category (not just any OUI) and on a wildcard
// SSID (not just any probe) -- both gates are what stop it firing on every phone.
const alertMin = Number((fw.match(/#define CONF_ALERT_MIN\s+(\d+)/) || [])[1]);
const wProbe = Number((fw.match(/#define W_WIFI_PROBE\s+(\d+)/) || [])[1]);
const wIeSig = Number((fw.match(/#define W_WIFI_IE_SIG\s+(\d+)/) || [])[1]);
const listMin = Number((fw.match(/#define CONF_LIST_MIN\s+(\d+)/) || [])[1]);
if (!(wProbe >= listMin && wProbe < alertMin)) flockFail.push('W_WIFI_PROBE ' + wProbe + ' must list (>= ' + listMin + ') and not beep alone (< ' + alertMin + ')');
if (!(wIeSig >= listMin && wIeSig < alertMin)) flockFail.push('W_WIFI_IE_SIG ' + wIeSig + ' must list (>= ' + listMin + ') and not beep alone (< ' + alertMin + ')');
if (!/if\s*\(flockOui && wildcardSsid\)/.test(fw)) flockFail.push('wildcard-probe scoring is not gated on flockOui && wildcardSsid');
// The 50:6f:9a:16:03:01:03 IE must NEVER alert on its own: consumer WiFi
// modules (AzureWave and others) send it, and standalone it beeped at passers-by.
if (/if\s*\(liteonSig\)\s*\{/.test(fw)) flockFail.push('liteonSig alerts standalone again -- it is a false-positive machine without the Flock OUI + wildcard gate');
if (!/if\s*\(sig\.category == "Flock Safety"\) flockOui = true;/.test(fw)) flockFail.push('flockOui is not set from the Flock Safety category');
// The Lite-On IE fingerprint bytes, in order: 50 6f 9a 16 03 01 03 at elen 7.
if (!/elen == 7[\s\S]{0,200}0x50[\s\S]{0,60}0x6F[\s\S]{0,60}0x9A[\s\S]{0,60}0x16[\s\S]{0,40}0x03[\s\S]{0,40}0x01[\s\S]{0,40}0x03/.test(fw))
    flockFail.push('Lite-On IE-sig bytes (50 6f 9a 16 03 01 03 / elen 7) not found in order');
// The only SSID Flock firmware builds is "Flock-" + 6 hex digits (WifiApService,
// 2026-09-21 dump); any 6 characters also matched "Flock-family". A substring
// rule ("fs_", "pigvision") beeps at "Chiefs_Guest": a Ubiquiti AP logged as ALPR
// on a 2026-09-25 drive.
const ssidRule = (fw.match(/if \(!ssidHit &&[^{]*\{/) || [''])[0];
if (!/startsWith\("flock-"\)/.test(ssidRule) || !/length\(\) == 12/.test(ssidRule))
    flockFail.push('Flock SSID rule must be the "flock-" prefix at exactly 12 chars');
if (!/strspn\(ssidStr\.c_str\(\) \+ 6, "0123456789abcdef"\) == 6/.test(ssidRule))
    flockFail.push('Flock SSID rule must require 6 hex digits after "flock-" -- "Flock-family" is not a camera');
if (/indexOf\(/.test(ssidRule)) flockFail.push('Flock SSID rule matches a substring again (fs_/pigvision) -- false positives on ordinary networks');

// Associated clients (data frames, filter off only): client-sent frames only
// (ToDS=1 FromDS=0), or a FromDS frame files the AP's RSSI under the client and
// Hunt walks you to the router; confidence 0, so a client never beeps. Channel
// lock is transient: a board that booted locked would be deaf with no sign of it.
{
    const dc = (fw.match(/static void noteDataClient[\s\S]*?\n\}/) || [''])[0];
    if (!/ds != 0x01/.test(dc)) flockFail.push('noteDataClient must take only ToDS=1/FromDS=0 (client-sent) frames');
    if (!/confidence = 0;/.test(dc) || /noteAlert/.test(dc)) flockFail.push('noteDataClient must list only (confidence 0, no noteAlert)');
    if (!/scanAll \? WIFI_PROMIS_FILTER_MASK_DATA/.test(fw)) flockFail.push('DATA frames must be filtered in only while scanAll is on');
    if (/put\w*\("(lock|chan)"/.test(fw)) flockFail.push('channel lock must never be persisted');
    // Hunt parks on the target's real channel, never the one a frame was heard on (2.4 GHz leakage).
    if (/huntChannel\s*=\s*packet->rx_ctrl\.channel/.test(fw) || !/huntChannel = c;/.test(fw)) flockFail.push('huntChannel must come from parkChannelLocked(), not rx_ctrl.channel');
    if (!/if \(wifiHunt\) pauseBle\(true\);\s*else if \(getBleScanOn\(\)\) pauseBle\(false\);/.test(fw) || !/if \(!huntPausedBle && getBleScanOn\(\)\) pauseBle\(false\);/.test(fw)) flockFail.push('a Wi-Fi hunt must pause the BLE scan, and neither it nor a ring may resume a scan the operator turned off');
}

// BLE Remote ID is UUID 0xFFFA, app code 0x0D, a message counter, then the
// message. Decoding from offset+5 (the counter) shifted every field a byte.
if (!/payload\[offset \+ 4\] == 0x0D\)[\s\S]{0,80}&payload\[offset \+ 6\]/.test(fw))
    flockFail.push('BLE Remote ID must decode from offset+6 (after app code 0x0D and the counter)');

// The phone analyzer calls a capture Flock only under the detector's own rule
// (listed OUI + wildcard + IE), so its OUI list must be exactly the firmware's:
// the community flockOuis[] loop plus every literal addRule(..., "Flock
// Safety", "<oui>", ...) (the IEEE-registered b4:1e:52 block lives as its own
// rule, not in the loop, but still sets flockOui -- see line ~1364).
const ouiRe = /[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}/g;
const fwLoopOuis = ((fw.match(/const char\* flockOuis\[\] = \{([^}]*)\}/) || [])[1] || '').match(ouiRe) || [];
const fwRuleOuis = [...fw.matchAll(/addRule\("[^"]+",\s*"Flock Safety",\s*"([0-9a-fA-F:]{8})"/g)].map(m => m[1]);
const fwOuis = [...new Set([...fwLoopOuis, ...fwRuleOuis])];
const appOuis = ((appSrc.match(/const FLOCK_OUIS = \[([^\]]*)\]/) || [])[1] || '').match(ouiRe) || [];
if (!fwOuis.length || fwOuis.slice().sort().join() !== appOuis.slice().sort().join())
    flockFail.push('app.js FLOCK_OUIS (' + appOuis.length + ') does not match firmware flockOuis[] + registered Flock Safety rules (' + fwOuis.length + ')');

if (flockFail.length) {
    console.log('FAIL: Flock wildcard-probe signature:', flockFail);
    process.exit(1);
}
console.log('[signalsweep self-test] Flock wildcard-probe signature intact: ok');

// Band badges (Task 1): the detector must report the Wi-Fi channel per target.
// The 4 Hz hunt frame must reach a cable host too, not only BLE: over USB the
// meter otherwise updates at the 1 Hz push rate.
if (!/"hunt_rssi\\":%d\}"[\s\S]{0,400}?sendBleSerial\(buf\);[\s\S]{0,300}?sendUsbLine\(buf\)/.test(fw)) { console.log('FAIL: hunt frame is not mirrored to USB'); process.exit(1); }
if (!/obj\["ch"\]\s*=\s*parkChannelLocked\(t\)/.test(fw)) { console.log('FAIL: firmware does not emit "ch" (band badges)'); process.exit(1); }
// Band badges (Task 2): the app must ingest the channel it was just given.
if (!/\bch:\s*t\.ch\b/.test(appSrc)) { console.log('FAIL: app.js does not ingest "ch"'); process.exit(1); }
// Band badges (finding 1): the channel must come from the AP's own DS
// Parameter Set IE, not just the hopper's tuned rx_ctrl.channel -- 2.4 GHz
// adjacent-channel leakage makes rx_ctrl.channel alone lie about the band.
if (!/id == 3 && elen == 1[\s\S]{0,80}dsCh\s*=/.test(fw)) { console.log('FAIL: firmware does not read the DS Parameter Set into dsCh'); process.exit(1); }

// USB connect + capture recovery. The plugin's requestPermission `granted` is
// always false on Android 12+ (FLAG_IMMUTABLE strips the extra), so trusting it
// made "OK" read as "denied"; a start the board never acked, a dead stream, or
// a disconnect mid-capture all left the capture page waiting forever.
const usbFail = [];
if (/const \{ granted \} = await window\.UsbSerial\.requestPermission/.test(appSrc)) usbFail.push("trusts requestPermission's granted flag again");
if (!/UsbSerial\.hasPermission\(/.test(appSrc)) usbFail.push('connect no longer re-checks hasPermission');
if (!/function onDeviceDisconnected\(why\) \{\s*noteDisconnect\(why\);\s*endLogSessionOnDrop\(\);/.test(appSrc)) usbFail.push('a dropped link no longer ends the recording');
if (!/addListener\('error'[\s\S]{0,400}?onDeviceDisconnected\(/.test(appSrc)) usbFail.push('USB stream error no longer disconnects');
if (!/sendCommand\(\{ raw: 'CMD:CAP:START:' \+ capReqSecs \+ \(capToSd \? ':SD' : ''\) \}\);\s*capArmAck\(false\)/.test(appSrc)) usbFail.push('capture start watchdog not armed');
if (!/function handleCapStat\(cap\) \{\s*(\/\/[^\n]*\n\s*)*if \(!capturing\) return;\s*clearTimeout\(capAckTimer\)/.test(appSrc)) usbFail.push('cap frames no longer disarm the watchdog');
// A board that reboots mid-capture goes silent; the app froze on its timer until force-quit.
if (!/if \(!cap\.done\) capAckTimer = setTimeout\([\s\S]{0,300}?capAbort\([\s\S]{0,300}?CAP_STALL_MS\)/.test(appSrc)) usbFail.push('capture stall watchdog gone (frozen timer on a board reboot)');
// A phone-file (USB) capture ends on disconnect; a card capture keeps its view
// and resumes on reconnect (user decision 2026-12-02, capOnFrame/capArmResume).
if (!/function onDeviceDisconnected\(why\)[\s\S]{0,1500}?if \(capturing && capToSd\) \{\s*capLinkLost = true;[\s\S]{0,300}?\} else if \(capturing\) capAbort\(/.test(appSrc)) usbFail.push('disconnect no longer ends a running USB capture / keeps a card one');
// Back used to exitApp(): the page died, the BLE link and USB port did not, and
// the reopened app could not re-adopt them (reconcile queried before initialize).
if (/addListener\('backButton'[^\n]*exitApp/.test(appSrc)) usbFail.push('back button finishes the Activity again (exitApp)');
if (!/async function reconcileConnection\(\) \{(?:(?!getConnectedDevices)[\s\S])*?BleClient\.initialize\(/.test(appSrc)) usbFail.push('reconcileConnection queries BLE before initialize()');
if (!/async function teardownUsb\(\) \{[\s\S]{0,400}?usbRawQueue = \[\];/.test(appSrc)) usbFail.push('teardownUsb no longer drops queued chunks (stale push repaints a disconnected strip)');
if (!/if \(document\.hidden \|\| offScreen\) setTimeout\(drainUsbQueue/.test(appSrc)) usbFail.push('USB drain relies on rAF alone (never runs with the screen off)');
if (usbFail.length) { console.log('FAIL: USB connect/capture recovery:', usbFail); process.exit(1); }
console.log('[signalsweep self-test] USB connect/capture recovery intact: ok');

// Alert log. The 16-byte record is a wire contract between alert_log.h and the
// parser in app.js, and the whole design rests on two things the compiler
// cannot check: the layout matching, and the flash write never happening on a
// radio callback (a LittleFS write is tens of ms; both callbacks must stay fast,
// and the BLE one holds watchersMutex).
const logSrc = readFileSync(new URL('../firmware/src/alert_log.h', import.meta.url), 'utf8');
const wwSrc  = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
const hwSrc2 = readFileSync(new URL('../firmware/src/hardware_manager.h', import.meta.url), 'utf8');
const logFail = [];

const recSize = (logSrc.match(/#define\s+ALERT_LOG_REC_SIZE\s+(\d+)/) || [])[1];
if (recSize !== '16') logFail.push(`ALERT_LOG_REC_SIZE is ${recSize}, app.js parses 16-byte records`);
if (!/for \(let i = 0; i \+ 16 <= bytes\.length; i \+= 16\)/.test(appSrc)) logFail.push('app.js no longer strides 16-byte records');
// Field offsets, as the header documents them and the parser reads them.
[['boot', 0], ['secs', 2], ['mac', 6], ['cat', 12], ['rule', 13], ['rssi', 14]].forEach(([f, off]) => {
    if (!new RegExp(`^//\\s+${off}\\s+\\d+\\s+${f}\\b`, 'm').test(logSrc)) logFail.push(`alert_log.h no longer documents ${f} at offset ${off}`);
});
if (!/bytes\[i\] \| \(bytes\[i \+ 1\] << 8\)/.test(appSrc)) logFail.push('app.js boot field moved off offset 0');
if (!/bytes\[i \+ 12\]/.test(appSrc)) logFail.push('app.js category field moved off offset 12');
if (!/bytes\[i \+ 13\]/.test(appSrc)) logFail.push('app.js rule index moved off offset 13');
if (!/\(bytes\[i \+ 14\] << 24\) >> 24/.test(appSrc)) logFail.push('app.js rssi moved off offset 14, or stopped sign-extending');

const maxRecs = (logSrc.match(/#define\s+ALERT_LOG_MAX_RECS\s+(\d+)/) || [])[1];
const appMax  = (appSrc.match(/const LOG_MAX_RECS = (\d+)/) || [])[1];
if (!maxRecs || maxRecs !== appMax) logFail.push(`ring capacity drifted: firmware ${maxRecs}, app ${appMax} (the fill gauge would lie)`);
// The bench env shrinks it with -D, so it has to stay overridable.
if (!/#ifndef ALERT_LOG_MAX_RECS/.test(logSrc)) logFail.push('ALERT_LOG_MAX_RECS is no longer overridable (the logtest bench env cannot shrink the ring)');

// Fresh-board defaults: trackers silent (0x37 = all but bit 3; Following, bit 5, on), flash log on.
const wwDefaults = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
if (!/static uint8_t beepMask = BEEP_MASK_DEFAULT;/.test(wwDefaults) || !/getUChar\("beepmask", BEEP_MASK_DEFAULT\)/.test(wwDefaults)) logFail.push('beep mask no longer boots to BEEP_MASK_DEFAULT');
if (!/static bool alertLogOn = true;/.test(wwDefaults) || !/getBool\("log", true\)/.test(wwDefaults)) logFail.push('flash alert log no longer defaults on');
if (!/#define BEEP_MASK_DEFAULT 0x37/.test(readFileSync(new URL('../firmware/src/mode_watchers_watch.h', import.meta.url), 'utf8'))) logFail.push('BEEP_MASK_DEFAULT is not all-but-trackers');

// Category byte order == AlertCategory order, or every logged alert reads back
// as the wrong kind of device.
const enumOrder = (hwSrc2.match(/enum AlertCategory \{([\s\S]*?)\}/) || [, ''])[1]
    .split('\n').map(l => (l.match(/ALERT_([A-Z]+)/) || [])[1]).filter(k => k && k !== 'COUNT');
const appCats = (appSrc.match(/const LOG_CATS = \[([^\]]*)\]/) || [, ''])[1]
    .split(',').map(s => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
const catWord = { ALPR: 'alpr', BODYCAM: 'body', DRONE: 'drone', TRACKER: 'tracker', GENERIC: 'other', FOLLOW: 'following' };
if (enumOrder.length !== appCats.length) {
    logFail.push(`LOG_CATS has ${appCats.length} entries, AlertCategory has ${enumOrder.length}`);
} else {
    enumOrder.forEach((e, i) => {
        const want = catWord[e];
        if (!want || !appCats[i].toLowerCase().includes(want)) {
            logFail.push(`LOG_CATS[${i}] is "${appCats[i]}" but AlertCategory[${i}] is ALERT_${e}`);
        }
    });
}

// The write must not be on the detection path. noteAlertForTarget() runs on both
// radio callbacks: it may only set a flag.
const noteFn = (wwSrc.match(/static void noteAlertForTarget\([\s\S]*?\n\}/) || [''])[0];
if (/alertLogWrite\(/.test(noteFn)) logFail.push('alertLogWrite() called from noteAlertForTarget -- that is a radio callback, and a LittleFS write is tens of ms');
if (!/t\.logPending = true/.test(noteFn)) logFail.push('noteAlertForTarget no longer flags the target for logging');
// ...and it must follow the alert decision, so a muted category and an active
// hunt (both refused by noteAlert) write nothing.
if (!/if \(noteAlert\([\s\S]{0,900}?logPending = true/.test(noteFn)) logFail.push('logPending set outside the noteAlert() gate -- muted categories or hunts would be logged');
// The flush happens after the mutex is released: holding it across flash I/O
// would stall the BLE scan callback for exactly as long as the write took. So
// the mutex must be given back between collecting the pending records (inside
// the lock) and writing them. Newline-agnostic on purpose -- the working copy
// is CRLF on Windows, and a literal \n here silently passed on LF and failed on
// CRLF.
const collectAt = wwSrc.indexOf('toLog.push_back');
const writeAt = wwSrc.indexOf('alertLogWrite(p.mac');
if (collectAt < 0 || writeAt < 0 || writeAt < collectAt ||
    !wwSrc.slice(collectAt, writeAt).includes('xSemaphoreGive(watchersMutex)')) {
    logFail.push('alert log flush no longer happens after xSemaphoreGive -- flash I/O under the detection mutex');
}
// A fitted card logs every alert whatever `log` says; `log` gates the flash ring only.
if (!/if \(alertLogOn\) alertLogWrite\(p\.mac/.test(wwSrc) || /if \(alertLogOn\) t\.logPending/.test(wwSrc)) logFail.push('the card log follows the log switch again (a drive with log off records nothing)');
if (!/alertLogTick\(\);/.test(wwSrc)) logFail.push('the 1 Hz task no longer ticks the log clock (millis rollover would rewind the ordering key)');

if (logFail.length) { console.log('FAIL: alert log:', logFail); process.exit(1); }
console.log('[signalsweep self-test] alert log record + write path: ok');

// Follow detection (follow_detect.h, 2026-12-03). The trip renames a target to
// FOLLOW_CATEGORY and every later piece (alert word, log cat, reminder, app
// label) reads that name, so the name must survive adverts and win the keyword
// race on both sides.
{
    const ww = wwDefaults, hh = hwSrc2, fl = [];
    const hc = readFileSync(new URL('../firmware/src/hardware_manager.cpp', import.meta.url), 'utf8');
    const fwFn = (hc.match(/AlertCategory alertCategoryFromName\([\s\S]*?\n\}/) || [''])[0];
    if (!(fwFn.indexOf('"follow"') >= 0 && fwFn.indexOf('"follow"') < fwFn.indexOf('"track"')))
        fl.push('alertCategoryFromName() no longer tests "follow" before "track"');
    const appFn = (appSrc.match(/function categoryOf\([\s\S]*?\n {8}\}/) || [''])[0];
    if (!(appFn.indexOf("'follow'") >= 0 && appFn.indexOf("'follow'") < appFn.indexOf("'track'")))
        fl.push('categoryOf() no longer tests follow before track');
    if (!/#define FOLLOW_CATEGORY "Following you"/.test(hh)) fl.push('FOLLOW_CATEGORY renamed (it is the wire/log label)');
    if (!/matchedCategory\.length\(\) > 0 && !target\.follow\.tripped/.test(ww))
        fl.push('an advert can rename a tripped follower back to Tracker');
    if (!/separatedTag && followNote\(/.test(ww) || !/separatedTag = \(fm == 1 \|\| fm == 2\)/.test(ww))
        fl.push('follow detection no longer limited to separated Find My tags (a Tile owner would trip every drive)');
    if (!/isKey\("bmv"\)\) mask \|= 1 << ALERT_FOLLOW/.test(ww) || !/putUChar\("bmv", 1\)/.test(ww))
        fl.push('beep mask migration gone: upgraded boards would get Following muted');
    if (!/#define ANIM_BOOT ALERT_COUNT/.test(hc)) fl.push('ANIM_BOOT must sit after the last category');
    const pio = readFileSync(new URL('../firmware/platformio.ini', import.meta.url), 'utf8');
    if (/FOLLOW_MIN_MS|FOLLOW_MIN_APS|FOLLOW_WARMUP_MS|FOLLOW_GAP_MS/.test(pio))
        fl.push('a FOLLOW_* bench override is in platformio.ini');
    if (fl.length) { console.log('FAIL: follow detection:', fl); process.exit(1); }
    console.log('[signalsweep self-test] follow detection wiring: ok');
}

// Reassembler resync: a BLE notification that opens a known message drops a
// stale partial (a torn push glued onto the next reply lost both on the bench).
// BLE only -- a USB/serial byte stream splits anywhere, so resyncing there would
// throw away good lines.
{
    const rs = [];
    const chunkFn = (appSrc.match(/function processIncomingChunk\([\s\S]*?\n {8}\}/) || [''])[0];
    if (!/RX_MSG_START\s*=\s*\/\^\(/.test(appSrc)) rs.push('RX_MSG_START pattern missing');
    if (!/if \(isBle && rxBuffer && RX_MSG_START\.test\(chunk\)\)/.test(chunkFn)) rs.push('processIncomingChunk no longer resyncs (BLE-gated) on a message start');
    if (!/rxDropped\+\+/.test(chunkFn)) rs.push('a resync drop is no longer counted as a dropped update');
    const calls = appSrc.match(/processIncomingChunk\([^)]*\)/g) || [];
    const ble = calls.filter(c => /, true\)$/.test(c)).length;
    if (ble !== 2) rs.push(`expected 2 BLE call sites passing true, found ${ble}`);
    if (!/processIncomingChunk\(text\)/.test(appSrc) || !/processIncomingChunk\(value\)/.test(appSrc)) rs.push('USB/serial call sites must not pass the BLE flag');
    // Bulk card/log replies pace per line (the 2 ms per-notification yield
    // lost the tail of a 3.6 KB SD:GET over BLE), and every high-rate USB
    // line goes through the mutex (the push landed inside an SDF: line).
    const bs = readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8');
    const ww = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
    if ((bs.match(/vTaskDelay\(pdMS_TO_TICKS\(BULK_LINE_PACE_MS\)\)/g) || []).length !== 2) rs.push('sendSdFile/sendAlertLog no longer pause BULK_LINE_PACE_MS per line');
    const getLines = +((bs.match(/#define SD_GET_LINES\s+(\d+)/) || [])[1]);
    if (!(getLines >= 1 && getLines <= 8)) rs.push('SD_GET_LINES (lines per CMD:SD:GET page) must be 1..8');
    const usbLines = +((bs.match(/#define SD_GET_LINES_USB\s+(\d+)/) || [])[1]);
    if (!(usbLines >= getLines && usbLines <= 128)) rs.push('SD_GET_LINES_USB must be SD_GET_LINES..128 (it holds loop() for the whole page)');
    if (!/pageLines = viaBle \? SD_GET_LINES : SD_GET_LINES_USB/.test(bs)) rs.push('BLE pages must stay SD_GET_LINES; only USB gets the big page');
    if (!/pageBytes = pageLines \* batch/.test(bs)) rs.push('the SD page no longer scales with the line size');
    if (!/sdRead\(name, off, buf, pageBytes, &size\)/.test(bs)) rs.push('read the SD page in ONE sdRead() (each call reopens + re-seeks, ~30 ms)');
    if (!/static void sendReply[\s\S]{0,120}?sendUsbLine\(payload\)/.test(bs)) rs.push('sendReply bypasses the USB line mutex');
    if (!/sendBleSerial\(jsonStr\);\s*sendUsbLine\(jsonStr\)/.test(ww)) rs.push('the 1 Hz push bypasses the USB line mutex');
    if (rs.length) { console.log('FAIL: rx resync:', rs); process.exit(1); }
    console.log('[signalsweep self-test] BLE-only reassembler resync: ok');
}

// Tag flood: always on, files under Tracker, and mutes exactly the two BLE
// alert calls (Ignore-style -- alerted stays clear). Cuts pinned.
{
    const rs = [];
    const ad = readFileSync(new URL('../firmware/src/attack_detectors.h', import.meta.url), 'utf8');
    const ww = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
    for (const c of ['TAGFLOOD_QUIET_MS\\s+30000u', 'TAGFLOOD_MAX_HITS\\s+3\\b', 'TAGFLOOD_EVIDENCE\\s+6\\b',
                     'TAGFLOOD_WINDOW_MS\\s+300000u', 'TAGFLOOD_HOLD_MS\\s+300000u', 'TAGFLOOD_MIN_RSSI\\s+\\(-80\\)'])
        if (!new RegExp('#define ' + c).test(ad)) rs.push('tag-flood constant drifted: ' + c);
    if (!/upsertAttackTarget\(String\(TAGFLOOD_TITLE ": "\)[^;]*"Tracker"\);/.test(ww)) rs.push('the tag-flood row no longer files under Tracker');
    // Driving past real AirTags trips the flood; it must never mute trackers again (2026-10-14).
    if (/floodMuted/.test(ww)) rs.push('tag flood mutes real trackers again');
    // Replay of 178 captures (2026-10-15): weak passing AirTags tripped 8 drives. The floor needs the advert's rssi.
    if (!/tagFloodNote\(fs, [^;]*, rssi, now\);/.test(ww)) rs.push('tag flood no longer passes rssi (the -80 dBm floor)');
    if (/attackDetect[^\n]*tagFlood|tagFlood[^\n]*attackDetect/.test(ww)) rs.push('tag flood must not be Attack-gated');
    // A sentinel row's "mac" is a name, so alertLogParseMac rejects it and the
    // one alert the flood row sounds never reached the flash log or the card.
    if (!/bool sentinel = t\.mac\.indexOf\(' '\) >= 0;\s*if \(sentinel\) \{ memset\(p\.mac, 0, 6\); p\.mac\[0\] = 0x02; \}/.test(ww) ||
        !/p\.rule = sentinel \? t\.mac : t\.matchedRule;/.test(ww)) rs.push('sentinel rows (Tag flood, BLE popup spam) are no longer logged under the reserved 02:00:00:00:00:00');
    if (rs.length) { console.log('FAIL: tag flood:', rs); process.exit(1); }
    console.log('[signalsweep self-test] tag flood: ok');
}

// BLE backpressure, the root cause of the torn/lost messages. notify() in both
// NimBLE-Arduino versions drops a notification silently when the mbuf pool is
// full; sendBleSerial() must go through notifyChunk(), which sees the result
// and resends the same chunk on a full queue, bounded.
{
    const rs = [];
    const bs = readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8');
    const cap = readFileSync(new URL('../firmware/src/mode_capture.cpp', import.meta.url), 'utf8');
    const ww = readFileSync(new URL('../firmware/src/mode_watchers_watch.cpp', import.meta.url), 'utf8');
    const appSrc = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
    const nc = (bs.match(/static bool notifyChunk\([\s\S]*?\n\}/) || [''])[0];
    if (!/ble_hs_mbuf_from_flat\(/.test(nc) || !/ble_gattc_notify_custom\(/.test(nc)) rs.push('notifyChunk no longer calls the host API where the result is visible');
    if (!/rc != BLE_HS_ENOMEM && rc != BLE_HS_EBUSY\) return false/.test(nc)) rs.push('notifyChunk no longer retries only on a full queue');
    if (!/for \(;;\)[\s\S]*vTaskDelay\(pdMS_TO_TICKS\(NOTIFY_RETRY_MS\)\)/.test(nc)) rs.push('notifyChunk no longer waits and resends the same chunk');
    if (!/NOTIFY_GIVEUP_MS\) return false/.test(nc) && !/>= giveUp\) return false/.test(nc)) rs.push('notifyChunk retry is no longer bounded');
    // The S3 drains ~1 x 512 B notification per ~300 ms on a phone link (bench
    // 2026-09-26: single waits up to 493 ms), so a 300 ms bound cut every bulk
    // reply at the 12-block pool. Short only on the NimBLE host task, where
    // the wait cannot be satisfied.
    if (!/xTaskGetCurrentTaskHandle\(\) == nimbleHostTask\s*\?\s*NOTIFY_GIVEUP_HOST_MS\s*:\s*NOTIFY_GIVEUP_MS/.test(nc)) rs.push('notifyChunk no longer waits longer off the NimBLE host task (bulk replies cut at 12 x 512 B on the S3)');
    if (!/nimbleHostTask = xTaskGetCurrentTaskHandle\(\);/.test(bs)) rs.push('onWrite no longer records the NimBLE host task');
    const sbs = (bs.match(/void bleSendRaw\([^)]*\) \{[\s\S]*?\n\}/) || [''])[0];
    if (!/notifyChunk\(/.test(sbs)) rs.push('sendBleSerial bypasses notifyChunk');
    if (/->notify\(/.test(bs)) rs.push('a bare notify() is back (it drops silently on a full pool)');
    if (!/while \(ok && offset < length\)/.test(sbs)) rs.push('sendBleSerial keeps sending a message after a chunk was given up on');
    if (!/static const size_t BLE_ATT_MAX_ATTR_LEN = 512;/.test(bs)) rs.push('the 512-byte BLE attribute cap is no longer a named constant');
    if (!/if \(attrLen > BLE_ATT_MAX_ATTR_LEN\) attrLen = BLE_ATT_MAX_ATTR_LEN;/.test(bs)) rs.push('bulkLineBytes no longer clamps the attribute length to 512 before sizing a line (the 513-byte SDF: line bug)');
    if (!/\(attrLen - 5\) \/ 4\) \* 3/.test(bs) || !/if \(n < 48\) n = 48;/.test(bs)) rs.push('bulkLineBytes no longer sizes a BLE line to one notification');
    if (!/if \(maxChunkSize > BLE_ATT_MAX_ATTR_LEN\) maxChunkSize = BLE_ATT_MAX_ATTR_LEN;/.test(sbs)) rs.push('sendBleSerial no longer clamps its chunk size to the 512-byte attribute cap');
    // The other direction: one write is one attribute too. A rule-set push
    // (~11 KB) sent as one write failed outright (bench 2026-10-06, MTU 517),
    // and split writes each routed alone were dropped as broken JSON.
    const chunk = Number((appSrc.match(/const BLE_WRITE_CHUNK\s*=\s*(\d+)/) || [])[1]);
    if (!(chunk > 0 && chunk <= 182)) rs.push('BLE_WRITE_CHUNK missing or larger than one packet at MTU 185');
    if (!/i \+= BLE_WRITE_CHUNK/.test(appSrc)) rs.push('sendCommandNow no longer splits a long BLE command into several writes');
    const ow = (bs.match(/class RxCallbacks[\s\S]*?\n\};/) || [''])[0];
    if (!/bleRxBuf \+= /.test(ow) || !/indexOf\('\\n'\)/.test(ow)) rs.push('onWrite no longer reassembles split writes up to the newline');
    if (!/line\.length\(\) > BLE_ROUTE_INLINE_MAX/.test(ow) || !/if \(bleLongPending\) \{/.test(bs)) rs.push('a long BLE command is routed on the NimBLE host task instead of loop()');
    if (!/bleRxBuf = "";\s*\/\/ a half-sent/.test(bs)) rs.push('onDisconnect no longer drops a half-received command');
    if (!/perLine = bulkLineBytes\(viaBle\) \/ ALERT_LOG_REC_SIZE/.test(bs)) rs.push('LOG: lines no longer carry whole 16-byte records');
    if (!/\\"done\\":true,\\"off\\":%u,\\"next\\":%u/.test(bs)) rs.push('the sdget done frame no longer echoes its request offset');
    if (!/'off' in o && o\.off !== st\.pageOff/.test(appSrc) || !/if \(o\.off !== st\.pageOff\) return;/.test(appSrc)) rs.push('the app no longer ignores a stale sdget header/done');
    if (!/if \(isCapturingToUsb\(\)\) \{ sendReply\("\{\\"sdget\\":\{\\"err\\":\\"busy\\"\}\}"\)/.test(bs)) rs.push('CMD:SD:GET is no longer refused during a USB capture');
    if (/Serial\.print\("CAP:"\)/.test(cap) || !/sendUsbLine\("CAP:", b64, olen\)/.test(cap)) rs.push('CAP: lines bypass the USB line mutex');
    if (!/static void capReply[\s\S]{0,80}?sendUsbLine\(/.test(cap)) rs.push('capReply bypasses the USB line mutex');
    if (/Serial\.printf\("\[ALERT\]/.test(ww)) rs.push('[ALERT] bypasses the USB line mutex');
    // A pulled card must not list as a healthy empty one (bench, 2026-09-26).
    const sd = readFileSync(new URL('../firmware/src/sd_store.cpp', import.meta.url), 'utf8');
    if (!/if \(!dir\) \{ fail\(\); return 0; \}/.test(sd)) rs.push('sdList no longer treats a failed directory open as a card failure');
    if (!/if \(wasOk && sdState\(\) != SD_OK && sdProbe\(\)\)/.test(bs)) rs.push('sendSdList no longer re-probes a card that failed during the listing');
    if (rs.length) { console.log('FAIL: BLE backpressure:', rs); process.exit(1); }
    console.log('[signalsweep self-test] BLE backpressure + page checks: ok');
}

// ---------------------------------------------------------------------------
// Signature schema (SquachWatch extraction, Phase 1). A rule may carry its own
// weight (registered-maker OUIs list at 60 without beeping) and an SSID prefix
// (Axon body cams in pairing mode). Both must survive every path a rule takes:
// the struct, the loader, and the writer a pushed rule set goes through --
// updateWatchersSignaturesJson() rebuilds each rule field by field, so a field
// it forgets is silently dropped the first time the app saves.
const sigFail = [];
const wwHdr = readFileSync(new URL('../firmware/src/mode_watchers_watch.h', import.meta.url), 'utf8');
if (!/int\s+weight\s*=\s*0;/.test(wwHdr)) sigFail.push('WatcherSignature has no `int weight = 0;`');
if (!/String\s+ssidPrefix;/.test(wwHdr)) sigFail.push('WatcherSignature has no `String ssidPrefix;`');
if (!/sig\.weight\s*=\s*s\["weight"\]/.test(wwSrc)) sigFail.push('loader never reads "weight"');
if (!/sig\.ssidPrefix\s*=\s*s\["ssid_prefix"\]/.test(wwSrc)) sigFail.push('loader never reads "ssid_prefix"');
if (!/ns\["weight"\]\s*=/.test(wwSrc)) sigFail.push('updateWatchersSignaturesJson drops "weight" from pushed rules');
if (!/ns\["ssid_prefix"\]\s*=/.test(wwSrc)) sigFail.push('updateWatchersSignaturesJson drops "ssid_prefix" from pushed rules');
// C5 heap (2026-12-03): the push held the rule set four times (router parse,
// re-parse, whole output doc, reload from file) and aborted in lock_init_generic.
// The router hands over its parsed array; the writer streams per rule and swaps.
const updFn = (wwSrc.match(/bool updateWatchersSignaturesJson\([^)]*\) \{[\s\S]*?\r?\n\}/) || [''])[0];
if (!/updateWatchersSignaturesJson\(JsonArrayConst sigs\)/.test(updFn)) sigFail.push('updateWatchersSignaturesJson takes raw text again (second parse)');
if (/deserializeJson|loadWatchersSignatures\(|serializeJsonPretty\(outDoc/.test(updFn))
    sigFail.push('updateWatchersSignaturesJson re-parses, builds a whole-set doc, or reloads from file');
if (!/loadedSignatures\.swap\(fresh\)/.test(updFn)) sigFail.push('pushed rules are not swapped in from the streamed set');

const matchFn = (wwSrc.match(/static int matchDeviceAgainstRule\([\s\S]*?\r?\n\}/) || [''])[0];
const uuidFn  = (wwSrc.match(/static bool uuidMatches\([\s\S]*?\r?\n\}/) || [''])[0];
// The v5 Raven removal: a 4-digit needle matched as a substring hits random
// 128-bit UUIDs, and at W_UUID (70) one hit beeps.
if (!uuidFn) sigFail.push('no uuidMatches() helper');
if (/indexOf/.test(uuidFn) || /Check Service UUID[\s\S]*?indexOf[\s\S]*?W_UUID/.test(matchFn))
    sigFail.push('service UUID matched as a substring again');
if (!/bitSize\(\)\s*==\s*16/.test(uuidFn)) sigFail.push('uuidMatches() has no exact 16-bit arm');
if (!/uuidMatches\(/.test(matchFn)) sigFail.push('matchDeviceAgainstRule() does not use uuidMatches()');
// v18: most trackers send their UUID only as service data; a rule that reads
// the UUID list alone never fires on them.
if (!/uuidMatches\(dev->getServiceDataUUID\(i\)/.test(matchFn)) sigFail.push('UUID rules no longer match service data');
// A random BLE address can start with any vendor prefix by chance (a driveway
// "Iteris" beep, 2026-10-21): OUI rules match public addresses only.
if (!/sig\.oui\.length\(\) > 0\) \{\s*if \(dev->getAddress\(\)\.getType\(\) != BLE_ADDR_PUBLIC\) return 0;/.test(matchFn))
    sigFail.push('BLE OUI rules match random addresses again');
// A device you drove away from must leave the list (2026-10-21: a "camera"
// held its roadside RSSI for minutes): the board stops reporting it after
// WATCHERS_REPORT_FRESH_MS and sends `age`; the app dates rows from `age`.
if (!/lastSeenMs > WATCHERS_REPORT_FRESH_MS\) continue;/.test(wwSrc) || !/obj\["age"\] = ageS;/.test(wwSrc))
    sigFail.push('push reports unheard devices as fresh again');
if (!/ts: now - \(Number\(t\.age\) \|\| 0\) \* 1000/.test(appSrc)) sigFail.push('app stamps rows with push time, not the board age');
// Axon's BWCDEVICE tag must be searched both ways round (it rides a little-endian 128-bit UUID).
if (!/F\[n - 1 - k\]/.test(wwSrc) || !/bleAxonBwc\(advertisedDevice\)/.test(wwSrc)) sigFail.push('BWCDEVICE detector missing or forward-only');
// v24: Axon's second tag rides the same both-ways search.
if (!/payloadHasTag\(p, len, "METROPOLISDEVICE", 16\)/.test(wwSrc)) sigFail.push('METROPOLISDEVICE tag missing from bleAxonBwc');
// v24: PorkChop BACON = vendor IE 50:52:4B AND type 0x01, on beacons, Attack only.
if (!/attackDetect && fsubtype == 8 && id == 221 && elen >= 4 &&\s*body\[b\+2\] == 0x50 && body\[b\+3\] == 0x52 && body\[b\+4\] == 0x4B &&\s*body\[b\+5\] == 0x01/.test(wwSrc))
    sigFail.push('PorkChop BACON check must need Attack, a beacon, OUI 50:52:4B and type 0x01');
// v25: DJI DroneID (26:37:12) and French drone (6A:5C:35 type 0x01) beacons.
if (!/fsubtype == 8 && id == 221 && elen >= 3 &&\s*body\[b\+2\] == 0x26 && body\[b\+3\] == 0x37 && body\[b\+4\] == 0x12/.test(wwSrc) ||
    !/fsubtype == 8 && id == 221 && elen >= 4 &&\s*body\[b\+2\] == 0x6A && body\[b\+3\] == 0x5C && body\[b\+4\] == 0x35 &&\s*body\[b\+5\] == 0x01/.test(wwSrc))
    sigFail.push('DJI DroneID or French drone beacon check missing');
// v25: Find My status byte bits 4-5 (AirGuard). Only AirTag (1) and other tags (2) are trackers.
if (!/\(static_cast<uint8_t>\(mfg\[4\]\) >> 4\) & 3/.test(wwSrc) || !/\(fm == 1 \|\| fm == 2\) \? W_TRACKER : W_FINDMY_DEVICE/.test(wwSrc))
    sigFail.push('Find My status byte no longer separates tags from AirPods / Apple devices');
// A drone alternating serial and CAA registration must keep the serial.
if (!/basicIdRank\(ty\) < basicIdRank\(t\.uasIdType\)/.test(wwSrc) || !/ODID_IDTYPE_SERIAL_NUMBER\) return 3/.test(wwSrc))
    sigFail.push('applyDroneData() no longer prefers the serial Basic ID');
if (!/sig\.ssidPrefix\.length\(\)\s*>\s*0\)\s*return 0;/.test(matchFn)) sigFail.push('SSID rules can match on BLE');
if (!/if \(sig\.weight > 0\) weight = sig\.weight;/.test(matchFn)) sigFail.push('BLE matcher ignores rule weight');

if (!/\(ouiOnly && sig\.weight > 0\) \? sig\.weight : W_WIFI_OUI/.test(wwSrc)) sigFail.push('Wi-Fi OUI path awards rule weight on a partial match (mfg_id/device_name/service_uuid unchecked on Wi-Fi)');
if (!/\(ouiOnly && sig\.weight > 0\) \? sig\.weight : W_WIFI_SSID/.test(wwSrc)) sigFail.push('SSID-prefix pass awards rule weight on a partial match (mfg_id/device_name/service_uuid unchecked on Wi-Fi)');
if (!/foundSsid\.startsWith\(sig\.ssidPrefix\)/.test(wwSrc)) sigFail.push('SSID prefix not matched as a case-sensitive prefix of the broadcast SSID');

// Fix: a rule's OUI/mfg_id/device_name/service_uuid conditions are an AND. On
// Wi-Fi only the OUI (or SSID prefix) can actually be checked, so a rule that
// also states a BLE-only condition must never get its own `weight` from a
// Wi-Fi partial match -- and the SSID-prefix pass must not skip a rule's OUI
// condition either. Both passes need the same "no BLE-only condition" guard.
const ouiOnlyGuards = (wwSrc.match(/sig\.mfgId\.length\(\)\s*==\s*0\s*&&\s*sig\.deviceName\.length\(\)\s*==\s*0\s*&&\s*sig\.serviceUuid\.length\(\)\s*==\s*0/g) || []).length;
if (ouiOnlyGuards < 2) sigFail.push('Wi-Fi OUI and SSID-prefix passes must each require a rule to have no BLE-only conditions before applying its own weight');
const ouiChecks = (wwSrc.match(/cleanMac\.startsWith\(cleanOui\)/g) || []).length;
if (ouiChecks < 2) sigFail.push('SSID-prefix pass does not also require the frame source MAC to match the rule\'s OUI');
if (!/matchedRule = sig\.name\.length\(\) > 0 \? sig\.name : "SSID prefix match"/.test(wwSrc)) sigFail.push('SSID-prefix pass has no fallback rule name (falls back to an empty String)');

if (sigFail.length) { console.log('FAIL: signature schema:', sigFail); process.exit(1); }
console.log('[signalsweep self-test] signature schema (weight, ssid_prefix): ok');

// ---------------------------------------------------------------------------
// Registry pin. Every default OUI rule written as a literal addRule() must be
// registered by the IEEE to the company its name claims. SquachWatch-CYD
// shipped Sonos as "Vigilant" for eleven releases; we shipped Fiberblaze and
// Bitworks as "Sierra Wireless". A re-import from someone else's table fails
// here. The Flock community list (flockOuis[], added in a loop) is exempt on
// purpose: it is the module makers Flock builds on, gated by the wildcard probe.
const regFail = [];
const ouiReg = new Map(readFileSync(new URL('./public/oui.txt', import.meta.url), 'utf8')
    .split(/\r?\n/).map(l => l.split('\t')).filter(p => p.length >= 2)
    .map(([k, v]) => [k.trim().toUpperCase(), v.trim()]));
const OUI_OWNER = {
    'Flock Safety MAC (registered block)': 'Flock Safety',
    'SoundThinking': 'ShotSpotter',
    'Axon Enterprise device': 'Axon Enterprise',
    'Cradlepoint Router': 'CradlePoint',
    'Peplink Router': 'PePWave',
    'Sierra Wireless Infrastructure': 'Sierra Wireless',
    'Genetec (AutoVu / Sharp)': 'Genetec',
    'Neology (ALPR / tolling)': 'Neology',
    'WatchGuard Video camera': 'WatchGuard Video',
    'Digital Ally camera': 'Digital Ally',
    'Ubicquia (streetlight node)': 'Ubicquia',
    'Motorola Solutions device': 'Motorola Solutions',
    'Verkada camera': 'Verkada',
    'Avigilon Alta device': 'Avigilon Alta',
    'Axis Communications camera': 'Axis Communications',
    'Iteris roadside sensor': 'Iteris',
    'BLIP Systems (BlipTrack sensor)': 'BLIP Systems',
    'Utility Inc. (BodyWorn) camera': 'Utility', 'VIEVU camera': 'VIEVU',
    'Digital Barriers camera': 'Digital Barriers', 'Zepcam camera': 'Zepcam',
    'PRO-VISION device': 'PRO-VISION', 'Redflex (traffic enforcement)': 'Redflex',
    'Sensys Traffic (traffic enforcement)': 'Sensys Traffic', 'Gatsometer (traffic enforcement)': 'Gatsometer',
    'Decatur Electronics radar': 'Decatur', 'Jenoptik device': 'Jenoptik',
    'Kapsch device': 'Kapsch', 'Elsag Datamat device': 'Elsag Datamat',
    'Havis (vehicle dock)': 'Havis', 'Harris radio': 'Harris', 'EF Johnson radio': 'E.F. Johnson',
    'Tait radio': 'Tait', 'Sepura radio': 'Sepura', 'Hytera radio': 'Hytera',
    'Codan radio': 'Codan', 'Codan (Daniels) radio': 'Daniels Electronics',
    'Skydio drone': 'Skydio', 'Teal drone': 'Teal', 'AeroVironment drone': 'AeroVironment',
    'Shield AI drone': 'Shield AI',
    'Luxottica Tristar device': 'Luxottica Tristar', 'Snap device': 'Snap'
};
const defaults = (wwSrc.match(/auto addRule = [\s\S]*?serializeJsonPretty\(doc, file\)/) || [''])[0];
let ouiRules = 0;
// The category argument may be the HACKING_GEAR_CATEGORY macro, not a literal.
for (const [, name, oui] of defaults.matchAll(/addRule\("([^"]+)",\s*(?:"[^"]*"|HACKING_GEAR_CATEGORY),\s*"([0-9a-fA-F:]{8})"/g)) {
    ouiRules++;
    const owner = ouiReg.get(oui.replace(/:/g, '').toUpperCase());
    // Deliberately unregistered prefixes, each with the reason it may exist,
    // and never above "listed, no beep" (checked below).
    const UNREGISTERED_OK = {
        '80:e1:26': 'ST STM32WB derived BLE address; a Flipper Zero uses it, so do other STM32WB devices',
        '80:e1:27': 'ST STM32WB derived BLE address; a Flipper Zero uses it, so do other STM32WB devices',
        'd8:1f:65': 'IEEE "Private"; field-attributed to Axon body cams (all-cameras-are-beacons, 9 MACs)'
    };
    if (UNREGISTERED_OK[oui.toLowerCase()] && (!owner || owner === 'Private')) {
        if (!new RegExp(`"${oui}", "", "", "", 60\\)`, 'i').test(defaults)) regFail.push(`unregistered ${oui} must list at 60, never beep`);
        continue;
    }
    const want = OUI_OWNER[name];
    if (!want) regFail.push(`OUI rule "${name}" (${oui}) has no registrant pinned in OUI_OWNER`);
    else if (!owner || !owner.toLowerCase().includes(want.toLowerCase()))
        regFail.push(`"${name}" ${oui} is registered to "${owner || 'nobody'}", not ${want}`);
}
if (ouiRules < 20) regFail.push(`only ${ouiRules} literal OUI rules parsed -- the regex drifted`);
// 0x058E is what Quest headsets send: never a rule. Meta Platforms' 0x01AB is
// on real Ray-Ban Meta (two captures, SquachWatch-CYD, v18) but only ever
// together with fd5f, in the same call -- alone it could be any Meta hardware.
if (/0x058E/i.test(defaults)) regFail.push('Meta company ID 0x058E (Quest headsets) added as a default rule');
for (const call of defaults.match(/addRule\([^;]*0x01AB[^;]*\);/gi) || [])
    if (!/fd5f/i.test(call)) regFail.push(`0x01AB without fd5f: ${call.replace(/\s+/g, ' ')}`);
// Ray-Ban/Oakley Meta glasses: each signal alone is a false-positive magnet
// (fd5f is plausibly on Meta's own Quest headsets too; the Luxottica company
// ID alone is weak), so the combined rule must carry BOTH in the same
// addRule call -- no default rule may state either one without the other.
for (const call of defaults.match(/addRule\([^;]*\);/g) || []) {
    const hasFd5f = /fd5f/i.test(call);
    const hasLux = /0x0D53|0x01AB/i.test(call);
    if (hasFd5f !== hasLux) regFail.push(`glasses rule states fd5f/0x0D53 without the other: ${call.replace(/\s+/g, ' ')}`);
}
if (!/#define SIG_SCHEMA_VERSION 28\b/.test(wwSrc)) regFail.push('SIG_SCHEMA_VERSION not bumped to 28');
if (!/\/\/   v28:/.test(wwSrc)) regFail.push('no v28 line in the SIG_SCHEMA_VERSION comment block');
// v27: Invoxia lists, never beeps; FA:0B:BC decodes only ASTM type 0x0D.
if (!/#define W_INVOXIA\s+60\b/.test(wwSrc)) regFail.push('Invoxia weight is no longer 60 (list only)');
if (!/bool astmFrame = body\[b\+5\] == 0x0D;/.test(wwSrc) || !/if \(astmFrame && odidLen > 0\)/.test(wwSrc))
    regFail.push('FA:0B:BC Remote ID feeds non-ASTM frames to the ODID decoder');
// v26: fcb2 is read by bleDultState() (near-owner bit), never a bare UUID rule.
if (/addRule\([^;]*"fcb2"/i.test(defaults)) regFail.push('bare fcb2 DULT rule is back (near-owner tags would beep)');
if (!/tracker_checks_test/.test(readFileSync(new URL('../firmware/test/run.sh', import.meta.url), 'utf8')))
    regFail.push('firmware/test/run.sh no longer runs tracker_checks_test');
if (!/int dW = \(dult == DULT_SEPARATED\) \? W_TRACKER : W_DULT_NEAR;/.test(wwSrc))
    regFail.push('DULT near-owner split gone from the BLE scorer');
// SmartTag: FD5A beeps only when the tag is away from its owner; FD59 (setup) lists.
if (!/#define W_TAG_NEAR\s+60\b/.test(wwSrc) || !/if \(smartTagAway\(/.test(wwSrc) ||
    !/if \(setup \|\| !smart\.empty\(\)\) \{\s*if \(weight\) \*weight = W_TAG_NEAR;/.test(wwSrc) || !/confidence \+= trackerW;/.test(wwSrc))
    regFail.push('SmartTag owner-state split gone from the BLE scorer (tags beside their owner would beep)');
// Google FMDN: a phone (Flags 0x02) or a 0x40 tag lists; only a separated tag beeps.
if (!/if \(fmdnAway\(frame, flags\)\) return[^;]*;\s*if \(weight\) \*weight = W_TAG_NEAR;/.test(wwSrc))
    regFail.push('FMDN split gone (Android phones and tags beside their owner would beep)');
// Deauth flood must skip retransmissions: a router re-sends a deauth up to 7
// times (Retry bit 0x08), and counting them faked a flood (upstream 2026-12-28).
if (!/fsubtype == 12 \|\| fsubtype == 10\)\) \{[\s\S]{0,400}?if \(payload\[1\] & 0x08\) return;/.test(wwSrc))
    regFail.push('deauth detector counts 802.11 retries (payload[1] & 0x08) -- a normal router can fake a flood');
// v20: BLE name substrings anyone can type never beep alone as Flock, and
// "fs_" (it matches "Chiefs_...") is gone.
for (const m of wwSrc.matchAll(/addRule\("Flock BLE Name"[^;]*;/g))
    if (!/, 60\);$/.test(m[0])) regFail.push('Flock BLE Name rule beeps alone again: ' + m[0]);
if (/"fs_"/.test(wwSrc.replace(/\/\/.*$/gm, ''))) regFail.push('"fs_" name rule is back');
// v14/v15, the "no consumer owns this" rule: surveillance-only vendors beep on
// their registered address alone (70). At 60 two Axon APs at a traffic stop
// listed and stayed silent (field, 2026-10-12).
for (const [name, cat, oui] of [['Axon Enterprise device', 'Axon', '00:25:df'],
                                ['Flock Safety MAC (registered block)', 'Flock Safety', 'b4:1e:52'],
                                ['SoundThinking', 'SoundThinking', 'd4:11:d6']])
    if (!wwSrc.includes(`addRule("${name}", "${cat}", "${oui}", "", "", "", 70)`)) regFail.push(`${name} (${oui}) no longer beeps alone (expected weight 70)`);
// Flock battery GATT services (v11): full 128-bit UUIDs, exact-matched, filed
// under "Flock Safety" so they route to the ALPR/camera lens and beep. A
// truncated UUID would fall into uuidMatches' 16-bit branch or never match.
for (const u of ['e8ccbb38-9532-46a8-9fe5-1814df172e6f', '20c944c1-add2-42d7-a638-967ee9a26ff6'])
    if (!new RegExp(`addRule\\("Flock battery[^"]*",\\s*"Flock Safety",\\s*"",\\s*"",\\s*"",\\s*"${u}",\\s*80\\)`).test(wwSrc))
        regFail.push(`no "Flock Safety" 128-bit UUID rule at 80 for ${u}`);
const hwCpp = readFileSync(new URL('../firmware/src/hardware_manager.cpp', import.meta.url), 'utf8');
if (!/c\.indexOf\("glasses"\)[^;]*\)\s*return ALERT_BODYCAM;/.test(hwCpp)) regFail.push('firmware does not route "glasses" to ALERT_BODYCAM');
// Every default company-ID rule must name the company the Bluetooth SIG
// registers that ID to. ESP32 Marauder comments Flipper's ID as 0x0FBA --
// that is a headset maker; Flipper Devices is 0x0E29. bt-company.txt keys
// are decimal.
const sigCo = new Map(readFileSync(new URL('./public/bt-company.txt', import.meta.url), 'utf8')
    .split(/\r?\n/).map(l => l.split('\t')).filter(p => p.length >= 2)
    .map(([k, v]) => [parseInt(k, 10), v.trim()]));
const MFG_OWNER = {
    'Axon (TASER company ID)': 'TASER International',
    'Motorola Solutions device': 'Motorola Solutions',
    'Ray-Ban / Oakley Meta glasses (Meta ID)': 'Meta Platforms',
    'Vuzix smart glasses': 'Vuzix',
    'Chipolo Tracker': 'CHIPOLO',
    'Ray-Ban / Oakley Meta glasses': 'Luxottica',
    'Snap Spectacles': 'Snapchat'
};
let mfgRules = 0;
for (const [, name, mfg] of defaults.matchAll(/addRule\("([^"]+)",\s*(?:"[^"]*"|HACKING_GEAR_CATEGORY),\s*"[^"]*",\s*"(0x[0-9a-fA-F]{4})"/g)) {
    mfgRules++;
    const owner = sigCo.get(parseInt(mfg, 16));
    const want = MFG_OWNER[name];
    if (!want) regFail.push(`company-ID rule "${name}" (${mfg}) has no registrant pinned in MFG_OWNER`);
    else if (!owner || !owner.toLowerCase().includes(want.toLowerCase()))
        regFail.push(`"${name}" ${mfg} is registered to "${owner || 'nobody'}", not ${want}`);
}
if (mfgRules < 3) regFail.push(`only ${mfgRules} literal company-ID rules parsed -- the regex drifted`);
// Scan the rule calls only: the comments above them name these values on purpose.
const ruleCalls = (defaults.match(/addRule\([^;]*\);/g) || []).join('\n');
if (/0x0FBA/i.test(ruleCalls)) regFail.push('0x0FBA added as Flipper -- it is a headset maker');
// v18: Flipper Devices' 0x0E29 and 0c:fa:22 are the BUSY Bar desk sign's; real
// Zeros send neither (SquachWatch-CYD bench, three Zeros). Never a rule again.
if (/0x0E29|0c:fa:22/i.test(ruleCalls)) regFail.push('Flipper Devices 0x0E29 / 0c:fa:22 is back -- it flags the BUSY Bar, not a Zero');
// v19: fe6d is the University of Tokyo's (SIG), not Axon's; feed/fd5a as UUID
// rules beep on Skullcandy headsets, and bleTrackerNetwork covers both tags.
for (const u of ['fe6d', 'feed', 'fd5a'])
    if (new RegExp(`"${u}"`, 'i').test(ruleCalls)) regFail.push(`UUID rule "${u}" is back (v19 removed it)`);
if (!/getServiceData\(NimBLEUUID\(\(uint16_t\)0xFEED\)\)/.test(wwSrc) || !/getServiceData\(NimBLEUUID\(\(uint16_t\)0xFD5A\)\)/.test(wwSrc))
    regFail.push('bleTrackerNetwork lost Tile FEED / SmartTag FD5A service data -- the v19 rule removal relied on it');
// Raven (v19): exact 16-bit UUIDs, listed only (60) -- at 70 one hit beeped (v5).
// v23 adds 3101/3102 (RF Sentinel, ACAB capture) to the same loop.
if (!/\{"3100", "3101", "3102", "3200", "3300", "3400", "3500"\}\)\s*addRule\("Flock Raven service UUID", "Flock Safety", "", "", "", u, 60\);/.test(defaults))
    regFail.push('Raven 3100-3500 rule must be exact UUIDs at 60');
// HeyCyan shares Apple ANCS's 96-bit base: only the full 128-bit UUID is safe.
if (!/"7905fff0-b5ce-4e99-a40f-4b1e122d00d0", 60\)/.test(defaults)) regFail.push('HeyCyan rule must be the full 128-bit UUID at 60');
// feb7/feb8 are on Quest headsets too (a Quest 2 matched on the bench, v19):
// never filed under a category that routes to glasses / the Cameras tab.
for (const call of ruleCalls.match(/addRule\([^;]*"feb[78]"[^;]*\);/gi) || [])
    if (/glasses|cam|body/i.test(call.split(',')[1])) regFail.push(`feb7/feb8 routed to glasses: ${call}`);
// 80:E1:26/27 is ST's STM32WB address derivation: a Flipper Zero uses it, but
// so does other STM32WB hardware. Allowed only as a listed-no-beep (60)
// "Hacking gear" hint whose name says what the signal proves -- never "Flipper".
for (const oui of ['80:e1:26', '80:e1:27']) {
    const call = (ruleCalls.match(new RegExp(`addRule\\([^;]*"${oui}"[^;]*\\);`, 'i')) || [''])[0];
    if (!call) regFail.push(`no ${oui} STM32WB rule`);
    else if (!/HACKING_GEAR_CATEGORY/.test(call) || !/,\s*60\)\s*;$/.test(call) || !/STM32WB/.test(call) || /"Flipper/.test(call))
        regFail.push(`${oui} rule must be Hacking gear, weight 60, named STM32WB, not "Flipper...": ${call.replace(/\s+/g, ' ')}`);
}
// The attack-gear defaults exist, all under "Hacking gear".
for (const want of ['"3081"', '"3082"', '"3083"', '"flipper"', '"Pineapple_"', '"pwned"', '"oui-spy"', '"snoopuntothem"', '"foxhunter"', '"ouispy-"', '"BruceNet"', '"GhostNet"', '"MarauderOTA"', '"01 Never gonna give you up"', '"Yell BRUCE for Password"', '"PORKCHOP"', '"BruceKarma"', '"BruceShell"', '"BRUCE-UDP"', '"BruceSniffer"', '"brucesniffer"', '"bruce-spammer"', '"bruce-flooder"', '"bruce-pn532-ble"', '"EvilPortal"', '"EvilAP"'])
    if (!new RegExp(`addRule\\([^;]*HACKING_GEAR_CATEGORY[^;]*${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(defaults))
        regFail.push(`no "Hacking gear" default rule carries ${want}`);
// v23. 0x034D: the IDO / VeryFit watch squatter (RF Sentinel) is dropped in the
// matcher itself, so pushed rules are covered too; the byte test is host-tested
// in firmware/test/axon_checks_test.cpp (the DetectionTest.kt:56 watch).
{
    const mf = (wwSrc.match(/static int matchDeviceAgainstRule\([\s\S]*?\r?\n\}/) || [''])[0];
    if (!/targetMfgId == TASER_COMPANY_ID && bleTaserIdSquatter\(dev\)\) \{\s*return 0;/.test(mf))
        regFail.push('0x034D squatter (IDO watch) is no longer dropped in matchDeviceAgainstRule()');
    if (!/axon_checks_test/.test(readFileSync(new URL('../firmware/test/run.sh', import.meta.url), 'utf8')))
        regFail.push('firmware/test/run.sh no longer runs axon_checks_test');
    if (!/capture_summary_test/.test(readFileSync(new URL('../firmware/test/run.sh', import.meta.url), 'utf8')))
        regFail.push('firmware/test/run.sh no longer runs capture_summary_test');
    if (!/battery_test/.test(readFileSync(new URL('../firmware/test/run.sh', import.meta.url), 'utf8')))
        regFail.push('firmware/test/run.sh no longer runs battery_test');
    if (!/ota_header_test/.test(readFileSync(new URL('../firmware/test/run.sh', import.meta.url), 'utf8')))
        regFail.push('firmware/test/run.sh no longer runs ota_header_test');
    if (!/pair_policy_test/.test(readFileSync(new URL('../firmware/test/run.sh', import.meta.url), 'utf8')))
        regFail.push('firmware/test/run.sh no longer runs pair_policy_test');
    if (!/follow_detect_test/.test(readFileSync(new URL('../firmware/test/run.sh', import.meta.url), 'utf8')))
        regFail.push('firmware/test/run.sh no longer runs follow_detect_test');
    // fe6c: the bare UUID lists (60); only a serial in its service data beeps,
    // and AxonCadabra's replayed serial never counts as Axon.
    for (const call of ruleCalls.match(/addRule\([^;]*"fe6c"[^;]*\);/gi) || [])
        if (!/,\s*60\);$/.test(call)) regFail.push('bare fe6c rule beeps again: ' + call);
    if (!/bleAxonSignal\(dev\) == AXON_SIG_CADABRA/.test(mf)) regFail.push('fe6c rules can name AxonCadabra as Axon');
    if (!/#define AXONCADABRA_SERIAL "X87002FP4"/.test(readFileSync(new URL('../firmware/src/axon_checks.h', import.meta.url), 'utf8')))
        regFail.push('AxonCadabra serial missing from axon_checks.h');
    // 90:3A:E6 is Parrot's MA-L: only its Remote ID vendor type 0x0D is a drone.
    if (!/body\[b\+2\] == 0x90 && body\[b\+3\] == 0x3A && body\[b\+4\] == 0xE6 && body\[b\+5\] == 0x0D/.test(wwSrc))
        regFail.push('Parrot 90:3A:E6 vendor IE scores W_DRONE without vendor type 0x0D');
    if (/ASTM \(90:3A:E6\)/.test(wwSrc)) regFail.push('90:3A:E6 called ASTM again (it is Parrot)');
}
if (regFail.length) { console.log('FAIL: registry:', regFail); process.exit(1); }
console.log(`[signalsweep self-test] ${ouiRules} default OUI rules match the IEEE registry: ok`);

// ---------------------------------------------------------------------------
// Per-device Ignore. It is a beep gate, never a detection gate, and it must
// sit before noteAlert() inside noteAlertForTarget() WITHOUT setting alerted:
// otherwise un-ignoring a device that is still here stays silent until it goes
// stale -- the bug the beep mask already avoids.
const igFail = [];
const noteFnIg = (wwSrc.match(/static void noteAlertForTarget\([\s\S]*?\r?\n\}/) || [''])[0];
const igAt = noteFnIg.indexOf('isIgnoredLocked(t.mac)');
if (igAt < 0) igFail.push('noteAlertForTarget() has no ignore gate');
if (igAt > noteFnIg.indexOf('noteAlert(')) igFail.push('ignore gate comes after noteAlert()');
if (!/isIgnoredLocked\(t\.mac\)\)\s*return;/.test(noteFnIg)) igFail.push('ignore gate does more than return (it must not touch t.alerted)');
if (!/#define IGNORE_MAX 16/.test(wwHdr)) igFail.push('IGNORE_MAX is not 16 in mode_watchers_watch.h');
if (!/const IGNORE_MAX = 16;/.test(appSrc)) igFail.push('app IGNORE_MAX drifted from firmware');
if (!/getBytesLength\("ignore"\)/.test(wwSrc) || !/%\s*sizeof\(IgnoreEntry\)/.test(wwSrc))
    igFail.push('restore does not validate the ignore blob length (a format change would read garbage MACs)');
const bsSrc = readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8');
if (!/doc\["ignore"\]\.is<const char\*>\(\)/.test(bsSrc) || !/doc\["unignore"\]\.is<const char\*>\(\)/.test(bsSrc))
    igFail.push('router has no ignore/unignore command');
if (!/getIgnoreJson\(/.test(bsSrc)) igFail.push('CMD:CFG does not carry the ignore list');
// getIgnoreJson() builds "ignore" via doc["ignore"].to<JsonArray>(), not the
// doc["key"] = ... pattern the cfgKeys scan above matches, so that check
// never actually covers this field -- assert directly that the app reads it,
// guarded the way an absent-means-unknown key must be (never Array.isArray
// false clearing the list).
if (!/Array\.isArray\(cfg\.ignore\)/.test(appSrc.replace(/\r\n/g, '\n')))
    igFail.push('app does not read cfg.ignore guarded by Array.isArray');
// The ignore gate runs on every above-threshold advert/beacon inside the BLE
// scan callback and the Wi-Fi promiscuous callback -- the two tightest
// stacks in the firmware. sscanf's several-hundred-byte frame has no business
// there (or anywhere else in this file); the MAC parse must be the stdio-free
// one shared with alert_log.cpp's alertLogParseMac().
if (/\bsscanf\s*\(/.test(wwSrc.replace(/\r\n/g, '\n')))
    igFail.push('mode_watchers_watch.cpp uses sscanf -- the ignore MAC parse must be stdio-free (see alertLogParseMac)');
if (igFail.length) { console.log('FAIL: ignore:', igFail); process.exit(1); }
console.log('[signalsweep self-test] ignore list gate + wire: ok');

// ---------------------------------------------------------------------------
// Crash report. The breadcrumb must live in memory a software reset does not
// zero (__NOINIT_ATTR: portable to the C5, unlike RTC_NOINIT_ATTR), be
// believed only after a panic/watchdog reset, and be sanity-checked (a
// half-surviving RAM image must not invent a crash). setup() calls init first.
// (mainSrc and wwSrc are declared above.)
const crFail = [];
let crSrc = '';
try { crSrc = readFileSync(new URL('../firmware/src/crash_report.cpp', import.meta.url), 'utf8'); } catch {}
if (!crSrc) crFail.push('no crash_report.cpp');
if (!/__NOINIT_ATTR/.test(crSrc)) crFail.push('breadcrumb is not __NOINIT_ATTR');
if (!/ESP_RST_PANIC/.test(crSrc) || !/ESP_RST_TASK_WDT/.test(crSrc)) crFail.push('not gated on a panic/watchdog reset');
if (!/CRUMB_MAGIC/.test(crSrc) || !/crumb\.up\s*</.test(crSrc)) crFail.push('breadcrumb not sanity-checked');
if (!/esp_core_dump_get_summary/.test(crSrc)) crFail.push('core dump summary never read');
const setupBody = (mainSrc.match(/void setup\(\) \{[\s\S]*?hardwareInit\(\);/) || [''])[0];
if (!/crashReportInit\(\);/.test(setupBody)) crFail.push('crashReportInit() is not called before hardwareInit() in setup()');
// An RTC-watchdog reset writes no dump: whatever is in the partition is an
// older crash's and must not be presented as this one's. And a missing or
// corrupt image is "no dump", checked before the summary is read.
const crNorm = crSrc.replace(/\r\n/g, '\n');
if (!/if \(r != ESP_RST_WDT && esp_core_dump_image_check\(\) == ESP_OK\) \{[\s\S]*?esp_core_dump_get_summary/.test(crNorm))
    crFail.push('core dump summary is read on ESP_RST_WDT or without esp_core_dump_image_check()');
if (!/crumb\.tgt\s*</.test(crSrc)) crFail.push('breadcrumb target count not sanity-checked');
if (!/crumb\.magic = 0;/.test(crSrc)) crFail.push('init does not clear the breadcrumb magic (an early crash would report up=0 as real)');
const tickFn = (crNorm.match(/void crashBreadcrumbTick\([\s\S]*?\n\}/) || [''])[0];
if (!/crumb\.tgt = targets > 9999 \? 9999 : targets;[\s\S]*crumb\.magic = CRUMB_MAGIC;/.test(tickFn)) crFail.push('tick must set the magic after the fields');
if (!/crumb\.tgt = targets > 9999 \? 9999 : targets;/.test(crSrc)) crFail.push('breadcrumb tgt is not clamped on write (a torn read could push it past the read-side check)');
// CMD:CRASH must exist only inside #ifdef SWEEP_CRASH_TEST blocks, in any
// file that could route a command. Strip those blocks and look for leftovers.
// The lazy match ends at the FIRST #endif, so a nested #if inside such a block
// would end it early (and leave the rest to be flagged) -- keep them flat.
const crashScan = ['main.cpp', 'ble_serial.cpp', 'mode_watchers_watch.cpp', 'crash_report.cpp']
    .map(f => { try { return readFileSync(new URL('../firmware/src/' + f, import.meta.url), 'utf8'); } catch { return ''; } })
    .join('\n').replace(/\r\n/g, '\n')
    .replace(/^[ \t]*#ifdef[ \t]+SWEEP_CRASH_TEST\b[\s\S]*?^[ \t]*#endif\b/gm, '');
if (/CMD:HANG/.test(crashScan)) crFail.push('CMD:HANG exists outside #ifdef SWEEP_CRASH_TEST -- it would ship');
// A C5 hung at the end of a capture until power was pulled: loop() must stay watched.
if (!/esp_task_wdt_reconfigure\(&wdt\);\s*enableLoopWDT\(\);/.test(crashScan)) crFail.push('the C5 loop() watchdog is gone (a hang needs a power pull again)');
if (/CMD:CRASH/.test(crashScan)) crFail.push('CMD:CRASH exists outside #ifdef SWEEP_CRASH_TEST -- it would ship');
const pioIni = readFileSync(new URL('../firmware/platformio.ini', import.meta.url), 'utf8');
if (/SWEEP_BAT_LOG/.test(pioIni)) crFail.push('platformio.ini sets SWEEP_BAT_LOG -- the bench battery log would ship');
if (/SWEEP_CRASH_TEST/.test(pioIni)) crFail.push('platformio.ini sets SWEEP_CRASH_TEST -- the crash hook would ship');
if (/SWEEP_TRIAL_(CRASH|HANG)/.test(pioIni)) crFail.push("platformio.ini sets SWEEP_TRIAL_* -- every update would roll back");
if (!/crashBreadcrumbTick\(/.test(wwSrc)) crFail.push('the 1 Hz task never updates the breadcrumb');
// The C5's one saved frame lands in panic_abort on an abort() (bt.c:562 is one),
// so the panic message is the only thing naming the cause there. IDF 5 only.
if (!/ESP_IDF_VERSION_MAJOR >= 5[\s\S]{0,120}esp_core_dump_get_panic_reason\(last\.reason/.test(crSrc))
    crFail.push('the C5 no longer reads the panic reason from the dump');
if (!/o\["reason"\]/.test(crSrc) || !/c\.reason/.test(appSrc)) crFail.push('the panic reason no longer reaches CMD:CFG and the app line');
if (crFail.length) { console.log('FAIL: crash report:', crFail); process.exit(1); }
console.log('[signalsweep self-test] crash report wiring: ok');

// ---------------------------------------------------------------------------
// Attack-gear rules (Phase 2a). Every rule filed under "Hacking gear" is
// matched only while the Attack toggle is on -- on ALL THREE rule paths:
// the BLE matcher, the Wi-Fi OUI loop and the SSID-prefix pass. One switch,
// one meaning: "tell me about attack tools". Flippers are common hobby gear;
// an always-on beep would cry wolf at every makerspace.
const agFail = [];
if (!/#define HACKING_GEAR_CATEGORY "Hacking gear"/.test(wwSrc)) agFail.push('no HACKING_GEAR_CATEGORY define');
const gateFn = (wwSrc.match(/static inline bool ruleGatedOff\([\s\S]*?\r?\n\}/) || [''])[0];
if (!/!attackDetect/.test(gateFn) || !/HACKING_GEAR_CATEGORY/.test(gateFn)) agFail.push('ruleGatedOff() does not test attackDetect against the category');
const bleMatch = (wwSrc.match(/static int matchDeviceAgainstRule\([\s\S]*?\r?\n\}/) || [''])[0];
if (!/if \(ruleGatedOff\(sig\)\) return 0;/.test(bleMatch)) agFail.push('BLE matcher ignores the Attack toggle');
const ouiLoopAt = wwSrc.indexOf('sig.oui.length() > 0 && sig.ssidPrefix.length() == 0');
if (ouiLoopAt < 0 || !/ruleGatedOff\(sig\)/.test(wwSrc.slice(ouiLoopAt - 300, ouiLoopAt + 200)))
    agFail.push('Wi-Fi OUI loop ignores the Attack toggle');
const ssidAt = wwSrc.indexOf('!foundSsid.startsWith(sig.ssidPrefix)');
if (ssidAt < 0 || !/ruleGatedOff\(sig\)/.test(wwSrc.slice(ssidAt - 300, ssidAt + 200)))
    agFail.push('SSID-prefix pass ignores the Attack toggle');
if (!/matchedCategory = HACKING_GEAR_CATEGORY;/.test(wwSrc)) agFail.push('pwnagotchi detector no longer uses HACKING_GEAR_CATEGORY');
// The category must route to generic (All tab only) -- no routing keyword in it.
for (const kw of ['tag', 'track', 'beacon', 'cam', 'surveil', 'drone', 'uas', 'body', 'axon', 'glasses', 'flock', 'alpr', 'plate', 'shotspotter', 'soundthinking', 'fusus'])
    if ('hacking gear'.includes(kw)) agFail.push(`"Hacking gear" contains the routing keyword "${kw}"`);
if (agFail.length) { console.log('FAIL: attack-gear rules:', agFail); process.exit(1); }
console.log('[signalsweep self-test] attack-gear rules gated by the Attack toggle: ok');

// ---------------------------------------------------------------------------
// BLE popup-spam detector must key on RANDOM addresses only (a room of real
// AirPods on public/static addresses is not spam) and use the shared window fn.
{
    const bs = [];
    if (!/attackDetect && !pubAddr && advertisedDevice->haveManufacturerData\(\)[\s\S]{0,400}\(uint8_t\)mfgd\[2\] == 0x07 \|\| \(uint8_t\)mfgd\[2\] == 0x0F/.test(wwSrc))
        bs.push('BLE-spam detector does not gate on !pubAddr + 0x07/0x0F');
    if (!/bleSpamNote\(&bleSpamState, key, rssi, now\)/.test(wwSrc)) bs.push('BLE-spam detector does not pass rssi to bleSpamNote (the AirPods-crowd floor)');
    if (bs.length) { console.log('FAIL: ble-spam detector:', bs); process.exit(1); }
    console.log('[signalsweep self-test] BLE popup-spam detector keys on random 0x07/0x0F: ok');
}

// ---------------------------------------------------------------------------
// UI warts found shooting marketing screens (2026-10-08). Each one put a false
// or broken-looking thing in a screenshot.
{
    const ui = [];
    // The hunt panel offered "Make it ring" on an AirTag. Same gate as the rows.
    if (!/id="fox-ring" hidden/.test(htmlSrc)) ui.push('fox panel Ring button is not hidden by default');
    if (!/ringEl\.hidden = !\(m && m\.ring\)/.test(appSrc)) ui.push('fox panel Ring button is not gated on the ring flag');
    // break-all split "conf 90" into "conf 9" / "0" on every scope row.
    if (/\.scope-sub \{[^}]*word-break:break-all/.test(htmlSrc)) ui.push('.scope-sub is break-all again (splits numbers mid-digit)');
    if (!/'conf\\u00a0' \+/.test(appSrc)) ui.push('"conf" and its number are no longer joined by a no-break space');
    // The map rebuilds its layers every push, so a popup closed in a second; labels are permanent.
    if ((appSrc.match(/bindTooltip\([^)]*MAP_LABEL\)/g) || []).length < 3) ui.push('map markers (you / drone / pilot) lost their permanent labels');
    if (!/#map \{[^}]*isolation:isolate/.test(htmlSrc)) ui.push('#map lost isolation:isolate (Leaflet attribution paints over the tab bar)');
    // The native app said "Web Bluetooth API: Not Supported" under a working Bluetooth button.
    if (!/if \(!isNativeApp\(\) && !\('bluetooth' in navigator\)\) \{[^}]*noBluetoothHelp/.test(appSrc)) ui.push('the app may say Bluetooth is missing (it has its own BLE)');
    if (ui.length) { console.log('FAIL: ui polish:', ui); process.exit(1); }
    console.log('[signalsweep self-test] ui polish guards: ok');
}

// No runtime third-party font/style loads: a Google Fonts link pings a third party on every
// open (the opsec reason vendor lookup is offline), and pull.html's CSP blocks it anyway.
// The brand kit's guidelines page loads one; that pattern must never be copied in here.
{
    const files = ['./index.html', './public/app.js', './src/main.js', '../site/index.html', '../site/pull.html'];
    const hits = files.filter(f => /fonts\.(googleapis|gstatic)\.com|use\.typekit|fonts\.bunny/
        .test(readFileSync(new URL(f, import.meta.url), 'utf8')));
    if (hits.length) { console.log('FAIL: third-party font host referenced in', hits); process.exit(1); }
    console.log('[signalsweep self-test] no third-party font hosts: ok');
}

// No PIN (2026-12-02): pins, finds, photos and labels live in app-private
// storage behind the phone's lock. Guard the three ways that could quietly
// regress: backup on (location data in a cloud backup), a photo written to
// shared Documents, or PIN-gate code/copy creeping back.
{
    const bad = [];
    const manifest = readFileSync(new URL('./android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
    if (!/android:allowBackup="false"/.test(manifest)) bad.push('allowBackup must be false');
    // API 31+: allowBackup=false does not stop device-to-device transfer.
    if (!/android:dataExtractionRules="@xml\/data_extraction_rules"/.test(manifest)) bad.push('dataExtractionRules missing');
    const rules = readFileSync(new URL('./android/app/src/main/res/xml/data_extraction_rules.xml', import.meta.url), 'utf8');
    for (const sec of ['cloud-backup', 'device-transfer']) {
        const body = (rules.match(new RegExp('<' + sec + '>([\\s\\S]*?)</' + sec + '>')) || [])[1] || '';
        for (const d of ['root', 'file']) if (!body.includes('domain="' + d + '" path="."')) bad.push(sec + ' must exclude ' + d);
    }
    for (const w of ['pinKey', 'openPinGate(', 'ensurePinUnlocked', 'encryptBytes'])
        if (appSrc.includes(w)) bad.push('app.js still has ' + w);
    if (/photoName[\s\S]{0,160}CapDirectory\.Documents/.test(appSrc)) bad.push('photo written to shared Documents');
    if (/encrypted behind your PIN|encrypted database/.test(htmlSrc)) bad.push('stale PIN copy in index.html');
    if (bad.length) { console.log('FAIL: no-PIN store:', bad); process.exit(1); }
    console.log('[signalsweep self-test] no-PIN store guards: ok');
}

// ---------------------------------------------------------------------------
// Site Survey live capture (docs/plans/2026-12-02-site-survey-live-capture-*).
// app.js exposes its capture internals through window.__capT() (selftest only).
const capFail = [];
const capT = () => global.__capT();
const hexBytes = h => Uint8Array.from(h.match(/../g).map(x => parseInt(x, 16)));
const capGoldenRows = readFileSync(new URL('../firmware/test/capture_golden.txt', import.meta.url), 'utf8')
    .split(/\r?\n/).filter(l => l && l[0] !== '#').map(l => {
        const c = l.split(' | ');
        return { rec: hexBytes(c[0]), kind: c[1].trim(), mac: c[2].trim(), bssid: c[3].trim(),
                 ch: +c[4], rssi: +c[5], ssid: c.slice(6).join(' | ') };
    });
// capGolden: the app summarizer reads every golden record exactly as the board's does.
if (typeof global.__capT !== 'function') capFail.push('capGolden: window.__capT missing');
else {
    const { capSummarize, CAP_KINDS } = capT();
    capGoldenRows.forEach((r, i) => {
        const s = capSummarize(r.rec);
        if (r.kind === 'TORN') { if (s !== null) capFail.push('capGolden row ' + i + ': expected TORN'); return; }
        if (!s || CAP_KINDS[s.kind] !== r.kind || s.mac !== r.mac || s.bssid !== r.bssid ||
            s.ch !== r.ch || s.rssi !== r.rssi || s.ssid !== r.ssid)
            capFail.push('capGolden row ' + i + ' (' + r.kind + '): ' + JSON.stringify(s));
    });
    if (capGoldenRows.length !== 18) capFail.push('capGolden: expected 18 rows, got ' + capGoldenRows.length);
    // capKindsOrder: CAP_KINDS indexes by the firmware's CapKind numbers.
    const hdrSrc = readFileSync(new URL('../firmware/src/capture_summary.h', import.meta.url), 'utf8');
    const en = ((hdrSrc.match(/enum CapKind[^{]*\{([\s\S]*?)\}/) || [])[1] || '').split(',').map(x => x.trim()).filter(Boolean);
    if (en.indexOf('CK_COUNT') !== CAP_KINDS.length || en.indexOf('CK_BLE') !== CAP_KINDS.indexOf('BLE ADV') ||
        en.indexOf('CK_EAPOL') !== CAP_KINDS.indexOf('EAPOL'))
        capFail.push('capKindsOrder: CAP_KINDS out of step with enum CapKind');
    // capTagsOurs: our own tag words, never the "MGMT/BEACON" style.
    if (CAP_KINDS.some(k => k.indexOf('/') >= 0)) capFail.push('capTagsOurs: a tag contains "/"');
}
// capLockWire: lock/focus commands exist, lock problems never use `error`
// (handleCapStat treats cap.error as a dead capture), the lock is never
// persisted, and card frames carry what the live screen reads.
{
    const capSrc = readFileSync(new URL('../firmware/src/mode_capture.cpp', import.meta.url), 'utf8');
    const bsSrc2 = readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8');
    if (!/CMD:CAP:CH:/.test(bsSrc2) || !/CMD:CAP:FOCUS:/.test(bsSrc2)) capFail.push('capLockWire: router lacks CMD:CAP:CH / CMD:CAP:FOCUS');
    if (!/\\"lockerr\\"/.test(capSrc)) capFail.push('capLockWire: no "lockerr" reply');
    if (/lock[^\n]*\\"error\\"/.test(capSrc)) capFail.push('capLockWire: a lock reply uses "error"');
    if (/Preferences|putUChar|nvs_set/.test(capSrc)) capFail.push('capLockWire: capture state persisted');
    for (const f of ['\\"k\\":[', '\\"s\\":[', '\\"bytes\\":', '\\"file\\":', '\\"focus\\":', '\\"lock\\":'])
        if (capSrc.indexOf(f) < 0) capFail.push('capLockWire: card frame lacks ' + f);
}
// Live model (Task 4): tables, caps, group addresses, card frames.
if (typeof global.__capT === 'function' && typeof capT().liveCapReset === 'function') {
    const T = capT();
    const g = i => T.capSummarize(capGoldenRows[i].rec);
    // capIngestTables: golden 0 beacon, 4 probe-resp, 5 ToDS data, 7 QoS null, 10 EAPOL, 12 BLE.
    T.liveCapReset(null, false);
    for (const i of [0, 4, 5, 7, 10, 12]) T.capIngest(g(i), false);
    let L = T.liveCap();
    const ap = L.aps.get('a4:2b:b0:11:9c:01');
    if (!ap || ap.bcn !== 2 || ap.data < 2 || ap.essid !== 'HomeNet') capFail.push('capIngestTables: AP row ' + JSON.stringify(ap));
    const cl = L.clients.get('3c:22:fb:0e:77:a1');
    if (!cl || cl.ap !== 'a4:2b:b0:11:9c:01') capFail.push('capIngestTables: client row ' + JSON.stringify(cl));
    const bl = L.ble.get('c8:4b:00:00:00:10');
    if (!bl || bl.name !== 'Govee_H5075') capFail.push('capIngestTables: BLE row');
    if (L.mix[0] !== 1 || L.mix[1] !== 1 || L.pkts !== 6) capFail.push('capIngestTables: mix/pkts ' + L.mix + ' ' + L.pkts);
    // capNoGroupClients: FromDS to broadcast is not a client.
    T.liveCapReset(null, false);
    T.capIngest(g(6), false);
    if (T.liveCap().clients.size !== 0) capFail.push('capNoGroupClients: broadcast became a client');
    // capIngestCaps: bounded tables, no paint per record.
    T.liveCapReset(null, false);
    const base = T.capSummarize(capGoldenRows[0].rec), bb = T.capSummarize(capGoldenRows[12].rec);
    for (let i = 0; i < 10000; i++) {
        const m = '02:00:00:' + [i >> 16, (i >> 8) & 255, i & 255].map(x => x.toString(16).padStart(2, '0')).join(':');
        T.capIngest({ ...base, mac: m, bssid: m }, false);
        T.capIngest({ ...bb, mac: m }, false);
    }
    L = T.liveCap();
    if (L.aps.size !== 300 || L.ble.size !== 500) capFail.push('capIngestCaps: aps ' + L.aps.size + ' ble ' + L.ble.size);
    if (L.paints !== 0) capFail.push('capIngestCaps: painted ' + L.paints + ' times during ingest');
    // capCardFrame: a card frame sets the exact tiles and feeds the sample.
    T.liveCapReset('CAP00012.SSC', true);
    T.capApplyCardFrame({ wifi: 10, ble: 2, bytes: 4096, k: [5, 2, 3, 0, 2], drops: 1, lock: 6, focus: '',
                          s: [[0, 'a4:2b:b0:11:9c:01', 'a4:2b:b0:11:9c:01', 6, -58, 'HomeNet']] });
    L = T.liveCap();
    if (L.pkts !== 12 || L.bytes !== 4096 || L.mix.join() !== '5,2,3,0,2' || L.lock !== 6 || L.aps.size !== 1 || L.drops !== 1)
        capFail.push('capCardFrame: ' + JSON.stringify({ pkts: L.pkts, bytes: L.bytes, mix: L.mix, lock: L.lock, aps: L.aps.size }));
    // capUsbLine: a raw CAP: line counts its bytes and ingests; a torn one does not.
    T.liveCapReset(null, false);
    const b64line = Buffer.from(capGoldenRows[0].rec).toString('base64');
    T.capIngestUsbLine(b64line);
    T.capIngestUsbLine(Buffer.from(capGoldenRows[15].rec).toString('base64'));
    L = T.liveCap();
    const tornLine = Buffer.from(capGoldenRows[15].rec).toString('base64');
    if (L.bytes !== b64line.length + 1 + tornLine.length + 1) capFail.push('capUsbLine: bytes ' + L.bytes);   // the file holds both
    if (L.pkts !== 1 || L.torn !== 1 || L.aps.size !== 1) capFail.push('capUsbLine: pkts ' + L.pkts + ' torn ' + L.torn);
} else capFail.push('capLiveModel: liveCapReset not exposed');
// Live screen (Task 5).
{
    const fnSrc = name => { const m = appSrc.indexOf('function ' + name + '('); if (m < 0) return ''; const e = appSrc.indexOf('\n        }', m); return appSrc.slice(m, e + 10); };
    // capRenderEscapes: hostile SSIDs / names render as text.
    const T = capT();
    const els = {};
    const realGet = global.document.getElementById;
    global.document.getElementById = id => (els[id] = els[id] || { id, innerHTML: '', textContent: '', style: {}, hidden: false,
        dataset: {}, classList: { add: noop, remove: noop, toggle: noop } });
    T.liveCapReset(null, false);
    const evil = T.capSummarize(capGoldenRows[0].rec);
    T.capIngest({ ...evil, ssid: '<img src=x onerror=alert(1)>' }, false);
    T.capIngest({ ...T.capSummarize(capGoldenRows[12].rec), ssid: '"><b>' }, false);
    T.capIngest({ ...T.capSummarize(capGoldenRows[3].rec), ssid: '<script>' }, false);
    T.capPaintLive(true); T.capPaintLive(false);
    const html = Object.values(els).map(e => e.innerHTML).join('\n');
    if (/<img|"><b>|<script>/.test(html)) capFail.push('capRenderEscapes: raw markup');
    if (html.indexOf('&lt;img') < 0) capFail.push('capRenderEscapes: AP name not shown');
    const feed = (els['cap-ticker'] || {}).innerHTML || '';
    if (feed.indexOf('BEACON') < 0) capFail.push('capRenderEscapes: feed empty');
    // capFeedTargets (style A, 2026-12-02): every feed line is the tap target,
    // carrying its MAC, and a Wi-Fi line its channel.
    if (!/class="tk[^"]*" data-mac="[0-9a-f:]{17}" data-ch="6"/.test(feed)) capFail.push('capFeedTargets: beacon line has no data-mac/data-ch');
    if (/data-ch="[^"]*">BLE/.test(feed)) capFail.push('capFeedTargets: a BLE line offers a channel lock');
    if (!/\d+ APs? · \d+ clients? · \d+ BLE/.test((els['cap-counts'] || {}).textContent || '')) capFail.push('capFeedTargets: no AP/client/BLE count line');
    global.document.getElementById = realGet;
    // capDistanceRules: no text filter / checkboxes / Pause; our tags; no seq/time in the ticker.
    const run = (htmlSrc.match(/<div id="cap-running"[\s\S]*?<div id="cap-done"/) || [''])[0];
    if (!run) capFail.push('capDistanceRules: #cap-running not found');
    if (/<input/i.test(run)) capFail.push('capDistanceRules: an <input> in the live screen');
    if (/Pause/i.test(run)) capFail.push('capDistanceRules: a Pause control');
    // capStyleA: the feed fills the screen; no tables, no tabs (user, 2026-12-02:
    // the tables pushed the stations off screen).
    if (/cap-table|cap-tabs/.test(run) || !/id="cap-counts"/.test(run)) capFail.push('capStyleA: tables/tabs still in the live screen');
    // capScrollsToRun: starting a capture scrolls the page header away.
    if (!/scrollIntoView/.test(fnSrc('paintCapture'))) capFail.push('capScrollsToRun: paintCapture never scrolls the live screen up');
    const paint = fnSrc('capPaintLive') + fnSrc('capTickerLine');
    if (!paint) capFail.push('capDistanceRules: capPaintLive not found');
    if (/MGMT\/|\.ts\b|toFixed\(3\)|\.seq\b/.test(paint)) capFail.push('capDistanceRules: ticker carries a seq/time or MGMT/ tag');
    // capLockNotOptimistic: long-press sends the lock; only the echo paints it.
    const lk = fnSrc('capLockRow');
    if (!/CMD:CAP:CH:/.test(lk) || /liveCap\.lock\s*=/.test(lk)) capFail.push('capLockNotOptimistic');
    // capFocusSend: a card capture steers the board's sample.
    if (!/CMD:CAP:FOCUS:/.test(fnSrc('capSetFocus'))) capFail.push('capFocusSend');
    // capLockErr: a lock problem toasts, never ends the capture.
    if (!/cap\.lockerr/.test(fnSrc('handleCapStat'))) capFail.push('capLockErr: handleCapStat ignores lockerr');
}
// capTab (user, 2026-12-02): captures are their own bottom-bar tab. Four tabs:
// Sweep · Capture · Survey · Settings. The live screen and the list of past
// captures live on Capture; finds, pins, the evidence export and Erase stay on Survey.
{
    const tabSrc = id => { const m = htmlSrc.indexOf('<main id="tab-' + id + '"'); return m < 0 ? '' : htmlSrc.slice(m, htmlSrc.indexOf('</main>', m)); };
    const capTab = tabSrc('capture'), survTab = tabSrc('survey');
    const order = [...htmlSrc.matchAll(/data-tab="(\w+)"/g)].map(m => m[1]).join(',');
    if (order !== 'sweep,capture,survey,settings') capFail.push('capTab: tab bar is ' + order);
    for (const id of ['cap-idle', 'cap-running', 'cap-done', 'caps-list']) if (capTab.indexOf('id="' + id + '"') < 0) capFail.push('capTab: #' + id + ' not on Capture');
    for (const id of ['finds-list', 'pins-body']) if (survTab.indexOf('id="' + id + '"') < 0) capFail.push('capTab: #' + id + ' not on Survey');
    if (/id="cap-running"|id="caps-list"/.test(survTab)) capFail.push('capTab: capture UI still on Survey');
    const fn = name => { const m = appSrc.indexOf('function ' + name + '('); return m < 0 ? '' : appSrc.slice(m, appSrc.indexOf('\n        }', m)); };
    if (!/showTab\('capture'\)/.test(fn('openFinder'))) capFail.push('capTab: openFinder does not open the Capture tab');
    if (!/showTab\('survey'\)/.test(appSrc.slice(appSrc.indexOf('function openPins'), appSrc.indexOf('function openPins') + 60))) capFail.push('capTab: pins left Survey');
    if (!/caps-list/.test(fn('renderFinds'))) capFail.push('capTab: renderFinds does not fill the Capture list');
    // capOnePlace (user, 2026-12-29): card captures are listed on Capture, with
    // the phone's own; Settings keeps only the session logs.
    if (!/cardCapRows\(\)/.test(fn('renderFinds'))) capFail.push('capOnePlace: the Capture list leaves out the card');
    if (!/sdKind\(f\.n\) !== 'Capture'/.test(fn('handleSdList'))) capFail.push('capOnePlace: Settings lists captures again');
    if (/Settings › Recording/.test(fn('capFinishSd'))) capFail.push('capOnePlace: a finished capture points at Settings');
    const T = capT();
    T.handleSdList({ state: 1, free: 100, total: 3, files: [{ n: 'CAP00002.SSC', s: 0 }, { n: 'CAP00003.SSC', s: 224923 }, { n: 'LOG00001.CSV', s: 300 }] });
    const rows = T.cardCapRows();
    if (rows.indexOf('CAP00003') < 0 || rows.indexOf('CAP00003') > rows.indexOf('CAP00002')) capFail.push('capOnePlace: card captures missing or not newest first');
    if (/LOG00001/.test(rows)) capFail.push('capOnePlace: a session log in the capture list');
    if (/data-sd-dl="CAP00002/.test(rows) || !/nothing was recorded/.test(rows)) capFail.push('capOnePlace: an empty capture is not shown as empty');
    T.handleSdList({ state: 1, free: 100, total: 0, files: [] });
    // capBusyResend: busy after our own resend is the first START running.
    T.setCap(true, true); T.capResentSet(true); T.capOnFrame({ error: 'busy' });
    if (!T.capturing()) capFail.push('capBusyResend: busy after a resend ended the capture');
    T.capOnFrame({ error: 'busy' });
    if (T.capturing()) capFail.push('capBusyResend: a real busy no longer ends the view');
    T.setCap(false, false); T.capClearAck();
    // capStartSafe: tasks exist before the detector stops, their creation is
    // checked, and a stuck writer reboots. A drain task that never existed left
    // the board "busy", deaf and holding a 0-byte file until power was pulled.
    const cs = readFileSync(new URL('../firmware/src/mode_capture.cpp', import.meta.url), 'utf8');
    const sc = (cs.match(/static void startCapture\([\s\S]*?\n\}/) || [''])[0];
    if ((sc.match(/xTaskCreatePinnedToCore\([^;]*?!= pdPASS/g) || []).length !== 2) capFail.push('capStartSafe: a capture task is created unchecked');
    if (!(sc.indexOf('captureDrainTask') > 0 && sc.indexOf('captureDrainTask') < sc.indexOf('stopWatchersWatch();'))) capFail.push('capStartSafe: the detector stops before the capture can run');
    if (!/drainTaskHandle != NULL && \(int32_t\)\(millis\(\) - drainBeatMs\) > CAP_STUCK_MS/.test(cs)) capFail.push('capStartSafe: no stuck-writer guard');
    // sdOnePass: stat-per-file listing took 4.5 s on a 251-file card.
    const sdc = readFileSync(new URL('../firmware/src/sd_store.cpp', import.meta.url), 'utf8');
    if (/openNextFile\(\)[;)]/.test(sdc.replace(/\/\/[^\n]*/g, ''))) capFail.push('sdOnePass: the card listing stats every file again');
}
// capPicker (user, 2026-12-02): what to capture is picked, not typed.
// Long-press a Sweep row -> a sheet with Copy and Capture; Capture carries the
// device (and a Wi-Fi channel) to the Capture tab. The Capture tab has no
// duration presets (Stop ends it, an hour bounds a forgotten one) and a
// Lock channel sheet. Everything else is "record everything".
{
    const fn = name => { const m = appSrc.indexOf('function ' + name + '('); return m < 0 ? '' : appSrc.slice(m, appSrc.indexOf('\n        }', m)); };
    const T = capT();
    // capRowSheet: the long-press opens the sheet; copying is one of its buttons.
    const cm = appSrc.slice(appSrc.indexOf("document.addEventListener('contextmenu', (e) => {"), appSrc.indexOf('function rowAct('));
    if (!/row-act-modal/.test(cm) || /clipboard/.test(cm)) capFail.push('capRowSheet: long-press still copies directly');
    if (!/id="row-act-modal"/.test(htmlSrc) || !/rowAct\('copy'\)/.test(htmlSrc) || !/rowAct\('capture'\)/.test(htmlSrc)) capFail.push('capRowSheet: no Copy/Capture sheet');
    // capNoPresets: no duration buttons; the request is the one-hour bound.
    if (/cap-dur|pickCapDuration/.test(htmlSrc + appSrc)) capFail.push('capNoPresets: duration presets still present');
    if (!/let capReqSecs = 3600;/.test(appSrc)) capFail.push('capNoPresets: capture is not bounded at an hour');
    // capLockChannels: the sheet offers only what the board hops.
    if (typeof T.capLockChannels !== 'function') capFail.push('capLockChannels: not exposed');
    else {
        const j = a => a.join(',');
        if (j(T.capLockChannels(null)) !== '1,2,3,4,5,6,7,8,9,10,11') capFail.push('capLockChannels: S3 ' + j(T.capLockChannels(null)));
        if (j(T.capLockChannels(0)) !== '1,2,3,4,5,6,7,8,9,10,11,36,40,44,48,149,153,157,161,165') capFail.push('capLockChannels: C5 both');
        if (j(T.capLockChannels(1)) !== '1,2,3,4,5,6,7,8,9,10,11') capFail.push('capLockChannels: C5 2.4');
        if (j(T.capLockChannels(2)) !== '36,40,44,48,149,153,157,161,165') capFail.push('capLockChannels: C5 5');
    }
    // capTargetApplied: a picked target becomes the focus (and the lock) once
    // the board says the capture started; never before (a lock needs a capture).
    if (typeof T.capSetTarget !== 'function') capFail.push('capTargetApplied: capSetTarget not exposed');
    else {
        const sent = [];
        const realSend = T.setSend(c => sent.push(c.raw || JSON.stringify(c)));
        T.setCap(false, false);
        T.capSetTarget({ mac: 'a4:2b:b0:11:9c:01', ch: 6, label: 'HomeNet' });
        // capStartSaysTarget: the Start button names what it will capture.
        if (!/cap-start-btn[\s\S]{0,200}textContent/.test(fn('paintCapTarget'))) capFail.push('capStartSaysTarget: Start still reads "this environment" with a target set');
        if (sent.length) capFail.push('capTargetApplied: sent before the capture started: ' + sent);
        T.liveCapReset(null, true);
        T.setCap(true, true);
        T.capOnFrame({ started: true, secs: 3600, file: 'CAP00001.SSC' });
        if (!T.liveCap() || T.liveCap().focus !== 'a4:2b:b0:11:9c:01') capFail.push('capTargetApplied: focus not set');
        if (sent.indexOf('CMD:CAP:CH:6') < 0 || sent.indexOf('CMD:CAP:FOCUS:a4:2b:b0:11:9c:01') < 0) capFail.push('capTargetApplied: sent ' + sent);
        if (T.capTarget()) capFail.push('capTargetApplied: target not consumed');
        T.capClearAck(); T.setCap(false, false);
        T.setSend(realSend);
    }
}
// Resume a card capture after the link drops (Task 6).
if (typeof capT().capOnFrame !== 'function') capFail.push('capResume: capOnFrame not exposed');
else {
    const T = capT();
    const frame = file => ({ wifi: 5, ble: 1, remain: 50, drops: 0, file, lock: 0, focus: '', bytes: 100, k: [1, 1, 1, 1, 1], s: [] });
    // capIgnoresStrangerUsb: a frame without `file` is not ours to adopt.
    T.setCap(false, false);
    T.capOnFrame({ wifi: 5, ble: 1, remain: 50, drops: 0, lock: 0 });
    if (T.capturing()) capFail.push('capIgnoresStrangerUsb: adopted a frame with no file');
    // capResumeAdopts: a card frame from a capture this page did not start.
    T.setCap(false, false);
    T.capOnFrame(frame('CAP00012.SSC'));
    if (!T.capturing() || T.capSdFile() !== 'CAP00012.SSC' || !T.liveCap() || T.liveCap().file !== 'CAP00012.SSC')
        capFail.push('capResumeAdopts');
    // capResumeKeepsTables: the link drops, the view and its tables survive;
    // the same file keeps them, a new file starts fresh.
    T.capOnFrame({ ...frame('CAP00012.SSC'), s: [[0, 'a4:2b:b0:11:9c:01', 'a4:2b:b0:11:9c:01', 6, -58, 'HomeNet']] });
    try { global.__signalsweepDisconnect('test'); } catch (e) { capFail.push('capResumeKeepsTables: disconnect threw ' + e.message); }
    if (!T.capturing() || !T.capLinkLost() || T.liveCap().aps.size !== 1) capFail.push('capResumeKeepsTables: view lost on disconnect');
    T.capOnFrame(frame('CAP00012.SSC'));
    if (T.capLinkLost() || T.liveCap().aps.size !== 1) capFail.push('capResumeKeepsTables: same file reset the tables');
    T.capOnFrame(frame('CAP00013.SSC'));
    if (T.liveCap().aps.size !== 0 || T.liveCap().file !== 'CAP00013.SSC') capFail.push('capResumeKeepsTables: new file kept old tables');
    // capResumeEndedAway: reconnect, no frame within 6 s -> the view ends.
    T.setCap(true, true);
    T.setLinkLost(true);
    const realST = global.setTimeout; let pending = null, delay = 0;
    global.setTimeout = (fn, ms) => { if (ms >= 6000) { pending = fn; delay = ms; return 1; } return realST(fn, ms); };
    T.capArmResume();
    global.setTimeout = realST;
    if (!pending || delay !== 6000) capFail.push('capResumeEndedAway: no 6 s timer armed');
    else {
        // capEndedAwayHonest: the final counts never reached the phone, so the
        // summary must not present the pre-drop count as the result.
        const els = {}, realGet = global.document.getElementById;
        global.document.getElementById = id => (els[id] = els[id] || { id, innerHTML: '', textContent: '', style: {}, hidden: false,
            dataset: {}, classList: { add: noop, remove: noop, toggle: noop } });
        try { pending(); } catch (e) {}
        global.document.getElementById = realGet;
        if (T.capturing()) capFail.push('capResumeEndedAway: still capturing after 6 s of silence');
        const sum = (els['cap-summary'] || {}).textContent || '';
        if (!/while (this phone was|you were) (away|disconnected)/.test(sum) || /\d+ packets/.test(sum)) capFail.push('capEndedAwayHonest: ' + JSON.stringify(sum));
    }
    T.setCap(false, false); T.setLinkLost(false);
}
// Final-review fixes.
{
    const T = capT();
    // capClientPwrNotAp: a FromDS frame's RSSI is the AP's; it must not set the station's PWR.
    T.liveCapReset(null, false);
    T.capIngest({ kind: 3, mac: '3c:22:fb:0e:77:a1', bssid: 'a4:2b:b0:11:9c:01', ch: 6, rssi: -70, ssid: '' }, false);
    T.capIngest({ kind: 4, mac: '3c:22:fb:0e:77:a1', bssid: 'a4:2b:b0:11:9c:01', ch: 6, rssi: -40, ssid: '' }, false);
    const c = T.liveCap().clients.get('3c:22:fb:0e:77:a1');
    if (!c || c.pwr !== -70) capFail.push('capClientPwrNotAp: client PWR ' + (c && c.pwr));
    // capHoldUnderFinger: no table repaint while a finger is down on the live screen.
    T.capHold(true);
    const before = T.liveCap().paints;
    T.capPaintLive(true);
    if (T.liveCap().paints !== before) capFail.push('capHoldUnderFinger: repainted the table under a finger');
    T.capHold(false);
    T.capPaintLive(true);
    if (T.liveCap().paints !== before + 1) capFail.push('capHoldUnderFinger: never repainted after release');
    T.capHold(true);
    T.capPaintLive(false);
    if (T.liveCap().paints !== before + 1) capFail.push('capHoldUnderFinger: the feed moved under a finger');
    T.capHold(false);
    // capHoldExpires (review 2): a long-press fires contextmenu and no click, so
    // a hold must never outlive ~1.5 s, and a new capture starts unheld.
    T.capHold(Date.now() - 2000);
    const p0 = T.liveCap().paints;
    T.capPaintLive(true);
    if (T.liveCap().paints !== p0 + 1) capFail.push('capHoldExpires: a 2 s old hold still froze the screen');
    T.capHold(true);
    T.liveCapReset(null, false);
    T.capPaintLive(true);
    if (T.liveCap().paints !== 1) capFail.push('capHoldExpires: a new capture started held');
    T.capHold(false);
    if (!/pointerup[\s\S]{0,120}capHoldAt = 0/.test(appSrc)) capFail.push('capHoldExpires: pointerup never releases the hold');
    // capElapsedFromStart (review 2): elapsed counts from the started ack, not
    // from an assumed 3600 s request; an adopted capture shows remaining time.
    if (typeof T.capClock !== 'function') capFail.push('capElapsedFromStart: capClock not exposed');
    else {
        if (T.capClock(Date.now() - 65000, 3500) !== '1:05') capFail.push('capElapsedFromStart: started 65 s ago -> ' + T.capClock(Date.now() - 65000, 3500));
        if (T.capClock(null, 240) !== '4:00 left') capFail.push('capElapsedFromStart: adopted -> ' + T.capClock(null, 240));
    }
    // capTargetWithoutStarted (review 2): a dropped `started` notification must
    // not lose the target; the first counter frame applies it.
    {
        const sent = [];
        const realSend = T.setSend(c => sent.push(c.raw || JSON.stringify(c)));
        T.setCap(false, false);
        T.capSetTarget({ mac: 'a4:2b:b0:11:9c:01', ch: 6, label: 'HomeNet' });
        T.liveCapReset(null, true);
        T.setCap(true, true);
        T.capOnFrame({ wifi: 5, ble: 1, remain: 3590, drops: 0, lock: 0, file: 'CAP00002.SSC', bytes: 10, k: [1, 0, 0, 0, 0], s: [] });
        if (sent.indexOf('CMD:CAP:CH:6') < 0 || T.capTarget()) capFail.push('capTargetWithoutStarted: ' + sent);
        T.capClearAck(); T.setCap(false, false); T.setSend(realSend);
    }
    // capTargetLabel (review 2): a nameless row does not print its MAC twice.
    if (!/label: \(lab && lab\.name\) \|\| m\.name \|\| m\.ssid \|\| ''/.test(appSrc)) capFail.push('capTargetLabel: label falls back to the MAC');
    // capRowSheetClosesOnDisconnect (review 2).
    if (!/row-act-modal/.test(appSrc.slice(appSrc.indexOf('function clearLiveState('), appSrc.indexOf('function clearLiveState(') + 1500))) capFail.push('capRowSheetClosesOnDisconnect');
    // capLockKeepsWatchdog: a lock reply leaves the stall alarm armed.
    T.setCap(true, false);
    T.liveCapReset(null, false);
    T.capOnFrame({ lock: 6 });
    if (!T.capAckArmed()) capFail.push('capLockKeepsWatchdog: lock reply disarmed the stall alarm');
    T.capOnFrame({ lockerr: 'bad channel' });
    if (!T.capAckArmed()) capFail.push('capLockKeepsWatchdog: lockerr disarmed the stall alarm');
    T.capClearAck();
    T.setCap(false, false);
}
if (capFail.length) { console.log('FAIL: capture:', capFail); process.exit(1); }
console.log('[signalsweep self-test] site survey live capture: ok');

// Settings > Board PIN.
{
    const pf = [], fn = n => (appSrc.match(new RegExp('function ' + n + '\\([\\s\\S]*?\\r?\\n        \\}\\r?\\n')) || [''])[0];
    const page = (htmlSrc.match(/<section class="set-page" id="setp-pin"[\s\S]*?<\/section>/) || [''])[0];
    const paints = (appSrc.match(/(?<!function )setPinUi\([^)]*\)/g) || []).sort().join();
    if (paints !== 'setPinUi(cfg.pin, cfg.phones),setPinUi(null)') pf.push('setPinUi is painted by something other than CFG and disconnect: ' + paints);
    if (!/<button class="set-idx" data-set="pin" id="set-idx-pin" hidden>/.test(htmlSrc)) pf.push('the Board PIN row must start hidden');
    if (!/getElementById\('set-idx-pin'\)\.hidden = pinOn === null/.test(fn('paintPin'))) pf.push('the row must hide on a board that reports no pin');
    const handlers = [...page.matchAll(/onclick="(\w+)\(/g)].map(m => m[1]);
    for (const h of ['savePin', 'addPhone', 'pairThisPhone', 'forgetPhones', 'turnPinOff']) if (!handlers.includes(h)) pf.push('no button calls ' + h + '()');
    for (const h of handlers) if (!new RegExp('function ' + h + '\\(').test(appSrc)) pf.push('onclick names a missing function: ' + h);
    for (const m of appSrc.matchAll(/localStorage\.setItem\(([^\n]*)/g)) if (/cfg-pin|\bpin\b/.test(m[1])) pf.push('the PIN may reach localStorage: ' + m[1]);
    if (/onDeviceDisconnected/.test(fn('pairThisPhone'))) pf.push('pairThisPhone() must not tear down the cable session');
    for (const f of ['forgetPhones', 'turnPinOff']) if (!/confirm\(/.test(fn(f))) pf.push(f + '() must ask first');
    if (!/if \(ble && !\(await openPairing\(\)\)\) return;[\s\S]*CMD:FORGET/.test(fn('forgetPhones'))) pf.push('forgetting over Bluetooth must open pairing first, or the owner is locked out');
    if (!/catch \(e\) \{[^}]*if \(await sendPin\(''\)\)/.test(fn('pairThisLink'))) pf.push('a failed first pairing must turn the PIN back off');
    // The app's idea of a good PIN is the board's.
    if (typeof global.__lockT !== 'function' || !global.__lockT().pinOk) pf.push('pinOk missing');
    else for (const [p, want] of [['482913', true], ['012345', true], ['123456', false], ['111111', false], ['12345', false], ['1234567', false], ['12a456', false], ['', false]])
        if (global.__lockT().pinOk(p) !== want) pf.push(`pinOk('${p}') is not ${want}`);
    // First connect to a board with no PIN: a popup that stays until answered,
    // once per board, never over the cable or on firmware without a PIN.
    if (typeof global.__lockT !== 'function' || !global.__lockT().suggestPin) pf.push('suggestPin missing');
    else {
        const els = {}, keep = [global.document.getElementById, global.document.querySelectorAll], T = global.__lockT();
        const el = id => { const on = new Set(); return { id, style: {}, dataset: {}, textContent: '', classList: { add: c => on.add(c), remove: c => on.delete(c), contains: c => on.has(c), toggle: (c, f) => (f ? on.add(c) : on.delete(c)) } }; };
        global.document.getElementById = id => (els[id] = els[id] || el(id));
        global.document.querySelectorAll = () => [];
        global.scrollTo = global.scrollTo || noop;
        const shown = () => { const m = global.document.getElementById('lock-info-modal').classList, was = m.contains('active'); m.remove('active'); return was; };
        const visit = (id, pin) => { T.setLink(id ? { deviceId: id } : null, false); T.setPinUi(pin, 0); T.suggestPin(); return shown(); };
        if (visit('PIN-OLD', undefined)) pf.push('older firmware was offered a PIN');
        if (visit(null, false)) pf.push('a cable link was offered a PIN');
        if (visit('PIN-ON', true)) pf.push('a board with a PIN was offered one');
        if (!visit('PIN-A', false)) pf.push('first connect must open the PIN popup');
        const act = els['lock-info-act'] || {}, no = els['lock-info-close'] || {};
        if (act.textContent !== 'Set PIN' || no.textContent !== 'Not now') pf.push('PIN popup buttons: ' + act.textContent + ' / ' + no.textContent);
        if (act.onclick) act.onclick();
        if (T.currentSetting() !== 'pin') pf.push('Set PIN must open Settings > Board PIN');
        if (visit('PIN-A', false)) pf.push('the same board asked twice');
        if (!visit('PIN-B', false)) pf.push('a second board must ask too');
        T.setPinUi(null); T.setLink(null, false); T.showTab('sweep');
        [global.document.getElementById, global.document.querySelectorAll] = keep;
    }
    if (pf.length) { console.log('FAIL: Board PIN page:', pf); process.exit(1); }
    console.log('[signalsweep self-test] Board PIN page: ok');
}

// Pocket link: Android freezes a background app in ~20 s, so a small service
// keeps it awake. It must run exactly while we hold or want a board.
{
    const kf = [], T = global.__lockT(), appSrc = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
    const src = f => { try { return readFileSync(new URL(f, import.meta.url), 'utf8'); } catch (e) { return ''; } };
    if (!T.setWant || !T.syncKeepAlive || !T.askNotify || !T.updateConnectionUI) kf.push('setWant/syncKeepAlive/askNotify missing');
    else {
        const keep = [global.Capacitor, global.KeepAlive, global.BleClient, global.document.getElementById], tick = () => new Promise(r => setTimeout(r, 0)), els = {};
        const el = () => { const on = new Set(); return { style: {}, dataset: {}, options: [], classList: { add: c => on.add(c), remove: c => on.delete(c), toggle: noop, contains: c => on.has(c) }, setAttribute: noop, removeAttribute: noop, appendChild: noop, querySelectorAll: () => [], querySelector: () => null }; };
        global.document.getElementById = id => (els[id] = els[id] || el());
        let calls = [], refuse = false;
        const said = () => { const c = calls.join(', '); calls = []; return c; };
        const expect = (name, want) => { const got = said(); if (got !== want) kf.push(`${name}: "${got}", not "${want}"`); };
        global.KeepAlive = { start: async o => { calls.push(o.text); if (refuse) throw new Error('app is in background'); }, stop: async () => { calls.push('stop'); }, askNotify: async () => { calls.push('ask'); } };
        global.Capacitor = { isNativePlatform: () => false };
        T.setLink(null, false); T.setWant(true); T.setWant(false); await tick(); expect('a browser', '');
        global.Capacitor = { isNativePlatform: () => true };
        T.setWant(true); T.setWant(true); await tick(); expect('looking', 'Looking for your SignalSweep');
        T.setLink({ deviceId: 'POCKET' }, true); T.syncKeepAlive(); await tick(); expect('connected', 'SignalSweep connected');
        T.setLink(null, true); T.syncKeepAlive(); await tick(); expect('dropped', 'Looking for your SignalSweep');
        T.cancelReconnect(); await tick(); expect('Disconnect', 'stop');
        refuse = true; T.setWant(true); await tick(); said(); refuse = false;
        T.syncKeepAlive(); await tick(); expect('refused by Android, back on screen', 'Looking for your SignalSweep');
        T.cancelReconnect(); await tick(); said();
        // Asleep, no timer runs: Android itself watches for the board and
        // wakes us. Which board: ours, and none while on the cable.
        const addrs = [], tried = [], start0 = global.KeepAlive.start;
        global.KeepAlive.start = async o => { addrs.push(o.addr); };
        localStorage.setItem('lastBleDeviceId', 'BELL');
        T.setWant(true); await tick(); T.cancelReconnect(); await tick();
        global.__capT().setConn('USB'); T.setWant(true); await tick(); T.cancelReconnect(); T.setLink(null, false); await tick();
        if (addrs.join() !== 'BELL,') kf.push('board to watch for: ' + addrs.join());
        global.BleClient = { isBonded: async () => false, getConnectedDevices: async () => [], disconnect: async () => {}, connect: async id => { tried.push(id); throw new Error('Connection timeout.'); } };
        await T.boardNear(); if (tried.length) kf.push('woken by a board nobody wants');
        T.setLink({ deviceId: 'BELL' }, true); await T.boardNear(); if (tried.length) kf.push('woken while already connected');
        T.setLink(null, true); await Promise.all([T.boardNear(), T.boardNear()]);
        if (tried.join() !== 'BELL') kf.push('board back in range: tried ' + tried.join());
        T.cancelReconnect(); global.KeepAlive.start = start0; localStorage.removeItem('lastBleDeviceId'); await tick(); said();
        // Permission: once per phone, Bluetooth only, never over another popup.
        localStorage.removeItem('notifyAsked');
        const popup = global.document.getElementById('lock-info-modal').classList, vis = global.document.visibilityState;
        T.setLink(null, false); T.askNotify(); expect('ask with no board', '');
        T.setLink({ deviceId: 'POCKET' }, false); popup.add('active'); global.document.visibilityState = 'visible';
        T.askNotify(); expect('ask over the PIN popup', ''); popup.remove('active');
        T.setOffScreen(true); T.askNotify(); expect('ask with the screen off', ''); T.setOffScreen(false);
        T.askNotify(); T.askNotify(); expect('ask', 'ask');
        global.document.visibilityState = vis; T.setLink(null, false); localStorage.removeItem('notifyAsked');
        [global.Capacitor, global.KeepAlive, global.BleClient, global.document.getElementById] = keep;
        // Hours in a pocket: a device unheard for 10 minutes is forgotten.
        const now = Date.now;
        T.ingestTargets([{ mac: 'EE:00:01', rssi: -60 }, { mac: 'EE:00:02', rssi: -60 }]); T.setHunt('EE:00:02');
        Date.now = () => now() + 9 * 60000; T.ingestTargets([]);
        if (!T.known('EE:00:01')) kf.push('forgot a device after 9 minutes');
        Date.now = () => now() + 11 * 60000; T.ingestTargets([]); Date.now = now;
        if (T.known('EE:00:01')) kf.push('a device unheard for 11 minutes is still in memory');
        if (!T.known('EE:00:02')) kf.push('forgot the device being hunted');
        T.setHunt(''); T.clearLiveState();
    }
    if ((appSrc.match(/\bwantConnection = (?!v;|want;|false;)/g) || []).length || (appSrc.match(/\bwantConnection = v;/g) || []).length !== 1 || (appSrc.match(/\bwantConnection = false;/g) || []).length !== 1)
        kf.push('wantConnection is written outside setWant()');
    if (!/offScreen = !\(state && state\.isActive\);\r?\n\s*if \(!offScreen\) \{ reconcileConnection\(\); syncKeepAlive\(\); \}/.test(appSrc)) kf.push('coming back on screen must retry the helper');
    // WebView stops a hidden page dead after 60 s (measured), so PocketWebView
    // doesn't tell it. document.hidden then lies: only offScreen is the truth.
    if (!/<com\.signalsweep\.app\.PocketWebView\s+android:id="@\+id\/webview"/.test(src('./android/app/src/main/res/layout/capacitor_bridge_layout_main.xml'))) kf.push('the page stops 60 s after the screen goes off');
    if (!/if \(document\.hidden \|\| offScreen\) setTimeout\(drainUsbQueue/.test(appSrc)) kf.push('USB frames wait for a screen that is off');
    if (!/keepAwakeHold = true;[\s\S]*?finally \{[^}]*keepAwakeHold = false;/.test(appSrc)) kf.push('a cable blip with the screen off stops the helper');
    const man = src('./android/app/src/main/AndroidManifest.xml'), java = src('./android/app/src/main/java/com/signalsweep/app/KeepAlive.java');
    const svc = (man.match(/<service[^>]*KeepAlive[^>]*>/) || [''])[0];
    if (!/exported="false"/.test(svc) || !/foregroundServiceType="connectedDevice"/.test(svc)) kf.push('manifest: KeepAlive service');
    for (const perm of ['POST_NOTIFICATIONS', 'FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_CONNECTED_DEVICE']) if (!man.includes(`android.permission.${perm}"`)) kf.push('manifest: ' + perm);
    if (!/VISIBILITY_SECRET/.test(java)) kf.push('the notification shows on a locked screen');
    if (!/void onTaskRemoved\(/.test(java)) kf.push('swiping the app away must let go of the board');
    if (!/connectGatt\(this, true,/.test(java) || !/PARTIAL_WAKE_LOCK/.test(java) || !/acquire\(\d+\)/.test(java) || !man.includes('android.permission.WAKE_LOCK"')) kf.push('a sleeping phone does not notice the board coming back');
    if (!/void onDestroy\(\) \{[^}]*unwatch\(\);/.test(java)) kf.push('Disconnect leaves Android reconnecting by itself');
    if (/startForegroundService\(/.test(java)) kf.push('startForegroundService + a quick stop crashes the app; use startService');
    if (!/registerPlugin\(KeepAlive\.class\);[\s\S]*super\.onCreate/.test(src('./android/app/src/main/java/com/signalsweep/app/MainActivity.java'))) kf.push('KeepAlive is not registered before super.onCreate');
    if (kf.length) { console.log('FAIL: pocket link:', kf); process.exit(1); }
    console.log('[signalsweep self-test] pocket link: ok');
}

// Phone alerts: the board marks each device it sounded for ("al"), the phone
// passes that on. Same decision as the buzzer, never a second opinion.
{
    const af = [], T = global.__lockT(), rd = f => { try { return readFileSync(new URL(f, import.meta.url), 'utf8'); } catch (e) { return ''; } };
    if (!T.checkPhoneAlerts) af.push('checkPhoneAlerts missing');
    else {
        const keep = [global.Capacitor, global.KeepAlive, Date.now], got = [];
        const real = Date.now, at = ms => { Date.now = () => real() + ms; };
        global.Capacitor = { isNativePlatform: () => true };
        global.KeepAlive = { alert: async o => { got.push(o); }, start: async () => {}, stop: async () => {}, clearAlerts: async () => {} };
        const hear = (...rows) => { got.length = 0; T.ingestTargets(rows.map(r => ({ rssi: -60, confidence: 90, al: 1, ...r }))); T.checkPhoneAlerts(); return got.map(o => o.type + ': ' + o.title + ' / ' + o.text).join(' | '); };
        const is = (name, a, b) => { if (a !== b) af.push(`${name}: "${a}", not "${b}"`); };
        T.clearLiveState(); T.setBeepUi(63); T.setPhoneAlerts(false); T.setOffScreen(true);
        const cam = { mac: 'AL:01', type: 'ALPR', name: 'Flock camera' };
        is('turned off', hear(cam), '');
        T.setPhoneAlerts(true); T.clearLiveState();
        is('camera', hear(cam), 'alpr: Camera nearby / Flock camera, close');
        is('still there', hear(cam), '');
        at(100000); hear(cam); at(200000); is('never left', hear(cam), '');
        at(330000); is('back after 2 min', hear(cam), 'alpr: Camera nearby / Flock camera, close');
        is('not marked by the board', hear({ mac: 'AL:02', type: 'Drone', al: undefined }), '');
        is('two at once, one buzz', hear({ mac: 'AL:03', type: 'Tracker', name: 'Tile', rssi: -80 }, { mac: 'AL:04', type: 'Tracker', name: 'AirTag', rssi: -50 }), 'tracker: 2 trackers nearby / AirTag, very close');
        is('follower', hear({ mac: 'AL:05', type: 'Following you', name: 'AirTag' }), 'follow: A tracker is following you / AirTag, close');
        is('address never shown', hear({ mac: 'AL:06', type: 'Drone' }), 'drone: Drone nearby / Close');
        T.setBeepUi(63 & ~2); is('muted type', hear({ mac: 'AL:07', type: 'Body Cam', name: 'Axon' }), ''); T.setBeepUi(63);
        T.setOffScreen(false); is('on screen', hear({ mac: 'AL:08', type: 'Body Cam', name: 'Axon' }), '');
        T.setOffScreen(true); is('seen on screen, then pocketed', hear({ mac: 'AL:08', type: 'Body Cam', name: 'Axon' }), '');
        hear({ mac: 'AL:09', type: 'Body Cam', name: 'Axon' });
        if (!got[0] || !/^#[0-9a-f]{6}$/i.test(got[0].color) && !/^var\(--ss-cat-bodycam\)$/.test(got[0].color)) af.push('no brand color: ' + JSON.stringify(got[0]));
        T.setPhoneAlerts(false); T.setOffScreen(false); T.setBeepUi(null); T.clearLiveState();
        [global.Capacitor, global.KeepAlive, Date.now] = keep;
    }
    const fw = rd('../firmware/src/mode_watchers_watch.cpp'), java = rd('./android/app/src/main/java/com/signalsweep/app/KeepAlive.java'), html = rd('./index.html');
    if (!/if \(t\.alerted\) obj\["al"\] = 1;/.test(fw)) af.push('the board does not mark what it alerted for');
    if (!/doc\["al"\] = true;/.test(rd('../firmware/src/ble_serial.cpp'))) af.push('CMD:CFG must say the board marks alerts');
    for (const t of ['alpr', 'bodycam', 'drone', 'tracker', 'generic', 'follow']) if (!java.includes('"' + t + '"')) af.push('no Android channel for ' + t);
    if (!/VISIBILITY_PRIVATE/.test(java) || !/setTimeoutAfter\(600000\)/.test(java)) af.push('alert notification: lock screen setting or 10 minute limit');
    if (!/setLargeIcon\(badge\(/.test(java)) af.push('Android 16 shows the app icon, so the type needs its colored picture');
    if (!/postDelayed\(lost, 60000\)/.test(java) || !/removeCallbacks\(lost\)[\s\S]*removeCallbacks\(lost\)/.test(java)) af.push('lost-board notice must be timed in the service and cancelled on return and on stop');
    if (!/id="phone-alerts-row"[^>]*hidden/.test(html) || !/id="btn-phone-alerts"/.test(html)) af.push('Settings > Alerts has no Phone alerts row');
    if (af.length) { console.log('FAIL: phone alerts:', af); process.exit(1); }
    console.log('[signalsweep self-test] phone alerts: ok');
}

// PIN-locked board: what the app does when the board says {"locked":true}.
{
    const lk = [], body = re => (appSrc.match(re) || [''])[0];
    if (typeof global.__lockT === 'function') global.tryReconnect = global.tryReconnect || global.__lockT().tryReconnect;
    if (typeof global.__lockT !== 'function') lk.push('window.__lockT missing');
    else {
        const { lockPlan, onBoardLocked, setLink } = global.__lockT();
        for (const [bonded, window, authFails, want] of [
            [true, false, 0, 'auth'], [true, false, 1, 'auth'], [true, true, 2, 'stale'],
            [false, true, 0, 'pair'], [false, false, 0, 'locked'],
            [null, false, 0, 'auth'], [null, false, 1, 'locked']]) {
            const got = lockPlan({ bonded, window, authFails });
            if (got !== want) lk.push(`lockPlan(${bonded}, ${window}, ${authFails}) = ${got}, not ${want}`);
        }
        // A refused pairing: one prompt however many locked frames arrive, then
        // the link is let go and nothing reconnects behind the user's back.
        let hushed = false;
        const calls = [], keep = [global.Capacitor, global.BleClient];
        global.Capacitor = { isNativePlatform: () => true };
        global.BleClient = { isBonded: async () => false, disconnect: async () => { calls.push('disconnect'); },
                             createBond: async (id, o) => { hushed = global.__lockT().cfgSeen(); calls.push('bond ' + o.timeout); throw new Error('Creating bond failed.'); } };
        setLink({ deviceId: 'AA' }, true);
        await Promise.all([onBoardLocked({ locked: true, window: true }), onBoardLocked({ locked: true, window: true })]);
        if (!hushed) lk.push('requestConfig retries still fire while the PIN box is open');
        if (calls.join() !== 'bond 35000,disconnect') lk.push('refused pairing did: ' + calls.join());
        if (global.__lockT().wantConnection()) lk.push('a refused pairing keeps reconnecting');
        // Android hangs up at once on a pairing the board forgot, before any
        // locked frame. Twice in a row says so; an unpaired phone never does.
        for (const [bonded, want] of [[true, false], [false, true]]) {
            global.BleClient = { isBonded: async () => bonded, disconnect: async () => {}, getConnectedDevices: async () => [{ deviceId: 'BB' + bonded }],
                                 connect: async () => {}, startNotifications: async () => { throw new Error('Not connected to device.'); } };
            setLink(null, true);
            await global.tryReconnect();
            if (!global.__lockT().wantConnection()) lk.push('one refused reconnect already gave up');
            await global.tryReconnect();
            if (global.__lockT().wantConnection() !== want) lk.push(`two refused reconnects, paired=${bonded}: still trying=${!want}`);
        }
        // A browser: Windows ignores the board's own request to pair, so the page
        // reads the one item that needs a PIN-proved link. Never with the window
        // shut unless it paired before: that PIN box could only fail.
        {
            const { setGatt, gotCfg } = global.__lockT(), realGet = global.document.getElementById, nodes = {};
            global.document.getElementById = id => (nodes[id] = nodes[id] || { style: {}, dataset: {}, options: [], textContent: '', innerHTML: '', classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, setAttribute: noop, removeAttribute: noop, appendChild: noop, querySelectorAll: () => [], querySelector: () => null });
            // Windows with an old pairing the board no longer has: refused at once.
            const refused = global.__lockT().friendlyError('Bluetooth connect', { code: 19, name: 'NetworkError', message: 'Connection Error: Connection attempt failed.' });
            if (!/remove it in your computer's Bluetooth settings/.test(refused)) lk.push('browser, refused at connect: ' + refused);
            const caps = [global.Capacitor, global.BleClient];
            global.Capacitor = global.BleClient = undefined;
            const meet = async (window, read) => {
                let reads = 0;
                nodes['lock-info-title'] = undefined;
                setGatt({ getPrimaryService: async () => ({ getCharacteristic: async u => { if (!/^6e400004-/.test(u)) throw new Error('wrong item ' + u); return { readValue: async () => { reads++; return read(); } }; } }) });
                setLink({ id: 'new each session ' + Math.random(), name: 'WEB' }, false);
                await onBoardLocked({ locked: true, window });
                const said = (nodes['lock-info-title'] || {}).textContent || '';
                setLink(null, false); setGatt(null);
                return reads + ' ' + said;
            };
            const no = async () => { throw new Error('GATT Error: Not authorized.'); }, yes = async () => { gotCfg(); };
            for (const [name, got, want] of [
                ['window shut, never paired', await meet(false, yes), '0 This board is locked'],
                ['window open, wrong PIN', await meet(true, no), '1 '],
                ['still not paired after that', await meet(false, yes), '0 This board is locked'],
                ['window open, right PIN', await meet(true, yes), '1 '],
                ['paired, window shut', await meet(false, yes), '1 '],
                ['the board forgot it', await meet(false, no), '1 Pair again']])
                if (got !== want) lk.push(`browser, ${name}: "${got}", not "${want}"`);
            // Windows connects with its old key, the board hangs up at once.
            for (const [name, want] of [['WEB', 'Pair again'], ['NEW', '']]) {
                localStorage.setItem('webPaired', '["WEB"]');
                nodes['lock-info-title'] = undefined;
                let hangUp = noop;
                Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: { requestDevice: async () => ({ id: 'new each session', name, addEventListener: (ev, f) => { hangUp = f; }, gatt: { connected: false, disconnect: noop, connect: async () => ({ getPrimaryService: async () => { hangUp(); throw new Error('GATT Server is disconnected. Cannot retrieve services.'); } }) } }) } });
                await global.__lockT().connectWebBluetooth();
                const said = (nodes['lock-info-title'] || {}).textContent || '';
                if (said !== want) lk.push(`browser, hung up on at connect, paired=${name === 'WEB'}: "${said}"`);
            }
            delete navigator.bluetooth;
            localStorage.removeItem('webPaired');
            global.document.getElementById = realGet;
            [global.Capacitor, global.BleClient] = caps;
        }
        setLink(null, false);
        // Launch: straight to the last board. The connect screen is for a phone
        // with no board yet, or one that doesn't answer (which keeps trying).
        const { connectLastBoard, cancelReconnect } = global.__lockT();
        if (!connectLastBoard) lk.push('connectLastBoard missing');
        else {
            const realGet = global.document.getElementById, els = {};
            const el = () => ({ style: {}, dataset: {}, options: [], classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, setAttribute: noop, removeAttribute: noop, appendChild: noop, querySelectorAll: () => [], querySelector: () => null });
            global.document.getElementById = id => (els[id] = els[id] || el());
            const launch = async (last, connect) => {
                const tried = [];
                if (last) localStorage.setItem('lastBleDeviceId', last); else localStorage.removeItem('lastBleDeviceId');
                global.BleClient = { isBonded: async () => false, getConnectedDevices: async () => [], startNotifications: async () => {}, write: async () => {},
                                     disconnect: async id => { tried.push('drop ' + id); }, connect: async id => { tried.push(id); return connect(); } };
                setLink(null, false);
                const done = await connectLastBoard(), want = global.__lockT().wantConnection();
                cancelReconnect(); setLink(null, false);
                return [done, want, tried.join()].join(' ');
            };
            for (const [name, got, want] of [
                ['last board there', await launch('LAST', async () => {}), 'true true LAST'],
                ['last board off', await launch('LAST', async () => { throw new Error('Connection timeout.'); }), 'false true LAST'],
                ['no board yet', await launch(null, async () => {}), 'false false '],
                ['owner picks another board meanwhile', await launch('LAST', async () => { cancelReconnect(); }), 'true false LAST,drop LAST']])
                if (got !== want) lk.push(`launch, ${name}: ${got}, not ${want}`);
            // Connected but the subscribe fails: the same session keeps failing
            // ("Already connected") until it is let go. Bench: 2 min offline.
            {
                let open = false, bad = true, drops = 0;
                localStorage.setItem('lastBleDeviceId', 'LAST');
                global.BleClient = { isBonded: async () => false, getConnectedDevices: async () => open ? [{ deviceId: 'LAST' }] : [], write: async () => {},
                    connect: async () => { open = true; }, disconnect: async () => { drops++; open = bad = false; },
                    startNotifications: async () => { if (bad) throw new Error('Setting notification timeout.'); } };
                setLink(null, true);
                const first = await global.__lockT().tryReconnect(), second = await global.__lockT().tryReconnect();
                if (first || !second || drops !== 1) lk.push(`a failed subscribe keeps the dead session: first=${first} second=${second} drops=${drops}`);
                cancelReconnect(); setLink(null, false);
            }
            // Paired over the cable, then unplugged: Bluetooth takes over by itself.
            const { pairThisPhone, reopenUsbQuietly, gotPair } = global.__lockT(), C = global.__capT(), usb = global.UsbSerial;
            const send = C.setSend(o => { if (o.raw === 'CMD:PAIR') setTimeout(() => gotPair({ addr: 'CABLE', secs: 120 }), 0); });
            const pairByCable = async bond => {
                global.BleClient = { initialize: async () => {}, isBonded: async () => false, connect: async () => {}, createBond: bond, disconnect: async () => {} };
                setLink(null, false); C.setConn('USB');
                await pairThisPhone();
                return global.__lockT().wantConnection();
            };
            if (await pairByCable(async () => { throw new Error('Creating bond failed.'); })) lk.push('a failed cable pairing looks for the board over Bluetooth');
            if (!(await pairByCable(async () => {})) || localStorage.getItem('lastBleDeviceId') !== 'CABLE') lk.push('after pairing by cable, unplugging must go to Bluetooth');
            // A cable blip reopens the cable: Bluetooth must not race it, and
            // must still take over if the board really is gone.
            C.setConn(null);
            let raced = null;
            global.UsbSerial = { listDevices: async () => { if (raced === null) { raced = false; return { devices: [{ vendorId: 0x303A, hasPermission: true }] }; } raced = global.__lockT().wantConnection(); return { devices: [] }; } };
            await reopenUsbQuietly();
            if (raced) lk.push('the Bluetooth retry races the cable reopening');
            if (!global.__lockT().wantConnection()) lk.push('a failed cable reopen gives up on Bluetooth');
            cancelReconnect(); setLink(null, false); C.setSend(send); global.UsbSerial = usb;
            localStorage.removeItem('lastBleDeviceId');
            global.document.getElementById = realGet;
        }
        [global.Capacitor, global.BleClient] = keep;
    }
    const pid = body(/function processIncomingData\(dataStr\) \{[\s\S]*?\r?\n        \}\r?\n/);
    if (!(pid.indexOf('data.locked') > 0 && pid.indexOf('data.locked') < pid.indexOf('syncDeviceState(data)')))
        lk.push('processIncomingData must handle data.locked before syncDeviceState');
    if (!/cancelReconnect\(\)/.test(body(/function showLockInfo\([\s\S]*?\r?\n        \}\r?\n/))) lk.push('showLockInfo must stop reconnecting');
    const start = body(/const RX_MSG_START = .*/);
    for (const k of ['locked', 'pair', 'pinerr']) if (!start.includes(k)) lk.push('RX_MSG_START does not know ' + k);
    if (!/setPinUi\(null\)/.test(body(/function clearLiveState\(\) \{[\s\S]*?\r?\n        \}\r?\n/))) lk.push('the last board\'s PIN state survives a disconnect');
    for (const t of ["This board is locked. Plug it into this phone with USB-C to pair, or use Add a phone on a phone that's already paired.",
                     'This board no longer knows this phone. Forget it in Bluetooth settings, then pair again.',
                     "Pairing didn't finish. Tap Connect to try again."])
        if (!appSrc.includes(t)) lk.push('missing copy: ' + t);
    if (!/if \(!connectionType && !\(await connectLastBoard\(\)\)\) openConnModal\(\)/.test(appSrc)) lk.push('launch must try the last board before the connect screen');
    for (const f of ['connectNativeBluetooth', 'connectUsb']) if (!/cancelReconnect\(\)/.test(body(new RegExp('async function ' + f + '\\(\\) \\{[\\s\\S]*?\\r?\\n        \\}\\r?\\n')))) lk.push(f + '() must stop the background reconnect first');
    if (!/createCharacteristic\(\s*CHARACTERISTIC_UUID_AUTH,\s*NIMBLE_PROPERTY::READ \| NIMBLE_PROPERTY::READ_ENC \| NIMBLE_PROPERTY::READ_AUTHEN\s*\)/.test(readFileSync(new URL('../firmware/src/ble_serial.cpp', import.meta.url), 'utf8')))
        lk.push('the board has no item that makes a browser pair');
    if (lk.length) { console.log('FAIL: locked board:', lk); process.exit(1); }
    console.log('[signalsweep self-test] locked board: ok');
}

const results = await global.__signalsweepSelfTest();
const failed = Object.entries(results).filter(([, v]) => !v).map(([k]) => k);
console.log('[signalsweep self-test]', results);
if (failed.length) {
    console.log('FAIL:', failed.join(', '));
    process.exit(1);
}
console.log('PASS');
process.exit(0);
