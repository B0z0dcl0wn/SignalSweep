// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

        // SignalSweep control app — one always-on detector.
        //
        // Opsec first: this app keeps NO passive trail. It shows what the device
        // is hearing RIGHT NOW and forgets it on close. The only thing that ever
        // persists to disk is (a) tiny UI preferences and (b) what you choose to
        // save: finds, labels, and the location pins a recording takes for the
        // categories you ticked when you started it. All of it stays in the
        // app's private storage.

        const NUS_SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
        const NUS_AUTH_UUID    = '6e400004-b5a3-f393-e0a9-e50e24dcca9e';   // ours: reading it needs the PIN
        const NUS_RX_UUID      = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
        const BLE_WRITE_CHUNK  = 180;   // bytes per BLE write; see sendCommandNow()
        const NUS_TX_UUID      = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

        let connectionType = null; // 'BLE' | 'SERIAL' | null

        function esc(v) {
            if (v == null) return '';
            return String(v).replace(/[&<>"']/g, (c) => (
                { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
            ));
        }

        // ---- Category → colour/label (mirrors the firmware buzzer words) -----
        // The device sounds a distinct pattern per category headless; here we
        // just spell it out. Keyword-tolerant so any signature `category` label
        // routes to the right bucket.
        function categoryOf(type) {
            const c = String(type || '').toLowerCase();
            // Nothing matched. This is its own state, not a weak match: with
            // the filter off most of the list is ordinary hardware, and folding
            // it into the generic bucket titled every unnamed phone "Match"
            // behind a warning triangle, then counted it under Cameras.
            if (!c) return { key: 'none', label: '', color: 'var(--ss-text-muted)', icon: '' };
            // First, as in the firmware: a follower is a tracker renamed on trip
            // ("Following you"), and the tracker test below would claim it. It
            // stays under the tracker key (Trackers tab, pin rules); only the
            // label and its own beep toggle (BEEP_BITS.follow) differ.
            if (c.indexOf('follow') >= 0)
                return { key: 'tracker', label: 'Following you', color: 'var(--ss-cat-tracker)', icon: 'alert' };
            if (c.indexOf('drone') >= 0 || c.indexOf('remote id') >= 0 || c.indexOf('uas') >= 0)
                return { key: 'drone',   label: 'Drone',      color: 'var(--ss-cat-drone)', icon: 'drone' };
            if (c.indexOf('track') >= 0 || c.indexOf('airtag') >= 0 || c.indexOf('tile') >= 0 ||
                c.indexOf('tag') >= 0 || c.indexOf('beacon') >= 0)
                return { key: 'tracker', label: 'Tracker',    color: 'var(--ss-cat-tracker)', icon: 'pin' };
            // ALPR before body cam, as in the firmware's alertCategoryFromName():
            // "ALPR / Camera" and "Surveillance Camera" both contain "cam".
            // SoundThinking (ShotSpotter) and Fusus are named here because the Cameras tab
            // is strictly ALPR + mass surveillance: anything without a keyword
            // lands in 'other', which is under Everything only.
            if (c.indexOf('flock') >= 0 || c.indexOf('alpr') >= 0 || c.indexOf('plate') >= 0 || c.indexOf('surveil') >= 0 ||
                c.indexOf('soundthinking') >= 0 || c.indexOf('shotspotter') >= 0 || c.indexOf('fusus') >= 0)
                return { key: 'alpr',    label: 'ALPR / Camera', color: 'var(--ss-cat-alpr)', icon: 'camera' };
            // Smart glasses count as a body cam (same tab, same beep, same
            // toggle), but the chip says what the device is.
            if (c.indexOf('glasses') >= 0)
                return { key: 'bodycam', label: 'Smart glasses', color: 'var(--ss-cat-bodycam)', icon: 'glasses' };
            if (c.indexOf('body') >= 0 || c.indexOf('axon') >= 0 || c.indexOf('cam') >= 0)
                return { key: 'bodycam', label: 'Body Cam',   color: 'var(--ss-cat-bodycam)', icon: 'video' };
            return { key: 'other', label: (type || 'Match'), color: 'var(--ss-cat-other)', icon: 'alert' };
        }

        // Brand colours are --ss-* tokens in index.html. HTML takes 'var(--ss-x)'
        // as is; canvas and Leaflet (SVG attributes) need the value, so resolve it.
        function cssColor(c) {
            const m = /^var\((--[\w-]+)\)$/.exec(c);
            if (!m || typeof getComputedStyle !== 'function') return c;
            return getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim() || c;
        }

        // One icon set for the whole UI: the line-icon sprite in index.html
        // (#i-<name>), drawn in the tab bar's style. Never emoji. A category
        // icon may take its category colour; everything else inherits.
        function ico(name, color) {
            if (!name) return '';
            return '<svg class="ico" aria-hidden="true"' + (color ? ' style="color:' + color + '"' : '') +
                   '><use href="#i-' + name + '"/></svg>';
        }

        // Signal bar 0-5 from RSSI.
        function signalBars(rssi) {
            const r = Number(rssi);
            let n = 0;
            if (r >= -55) n = 5; else if (r >= -65) n = 4; else if (r >= -75) n = 3;
            else if (r >= -85) n = 2; else if (r >= -95) n = 1; else n = 0;
            return '█'.repeat(n) + '░'.repeat(5 - n);
        }

        // Which radio heard it. The firmware sends "BLE", "WiFi" or "BLE+WiFi".
        // It used to be a word buried in the grey sub-line, which is unreadable
        // in a wall of rows, so it leads the title as a chip instead. Fixed
        // literals only — nothing device-supplied, nothing to escape.
        // `ap` is the firmware's link role: 1 = access point (beacons), 0 =
        // client (probe requests), undefined = not known / older firmware.
        // Band from the firmware's per-target channel ("ch"). Fixed literals
        // only -- nothing device-supplied reaches the chip text but a number.
        function bandOfChannel(ch) {
            const c = Number(ch);
            if (c >= 1 && c <= 14) return '2.4';
            if (c >= 36 && c <= 177) return '5';
            return null;
        }
        function bandChip(ch) {
            const b = bandOfChannel(ch);
            return b ? '<span class="radio-badge chan">' + b + 'G · ch ' + Number(ch) + '</span>' : '';
        }

        function radioBadges(protocol, ap, ch) {
            const p = String(protocol || '');
            const wifi = ap === 1 ? ico('antenna') + ' AP' : ap === 0 ? ico('phone') + ' Client' : 'Wi‑Fi';
            return (p.indexOf('BLE')  >= 0 ? '<span class="radio-badge ble">BLE</span>' : '') +
                   (p.indexOf('WiFi') >= 0 ? '<span class="radio-badge wifi">' + wifi + '</span>' : '') +
                   (p.indexOf('WiFi') >= 0 ? bandChip(ch) : '');
        }

        // ---- Vendor names -------------------------------------------------
        // Looked up OFFLINE from lists bundled in public/ (refresh with
        // tools/fetch-vendors.mjs). Never an online OUI API: that would hand
        // every MAC the device hears to a third party.
        // ponytail: ~1 MB OUI list, fetched once on first render; a trimmed
        // list is the upgrade if the bundle size ever matters.
        let ouiNames = new Map();   // 'AABBCC' -> vendor
        let btNames = new Map();    // BT SIG company id -> company
        let vendorsRequested = false;
        function loadVendors() {
            if (vendorsRequested || typeof fetch !== 'function') return;
            vendorsRequested = true;
            const text = function (u) { return fetch(u).then(function (r) { return r.ok ? r.text() : Promise.reject(u); }); };
            const parse = function (t, key) {
                const out = new Map();
                for (const line of t.split(/\r?\n/)) {
                    const i = line.indexOf('\t');
                    if (i > 0) out.set(key(line.slice(0, i)), line.slice(i + 1));
                }
                return out;
            };
            Promise.all([text('oui.txt'), text('bt-company.txt')]).then(function (r) {
                ouiNames = parse(r[0], String);
                btNames = parse(r[1], Number);
                renderScope();
            }).catch(function () { /* no names; rows still render. selftest.js checks the files ship. */ });
        }
        // Only a globally-unique address names its maker. BLE says so itself
        // (`pub`); for Wi-Fi the locally-administered bit (0x02 of the first
        // byte) marks a randomized MAC, which carries no vendor at all.
        function publicMac(m) {
            if (m.pub) return true;
            if (String(m.protocol || '').indexOf('WiFi') < 0) return false;
            return (parseInt(String(m.mac).slice(0, 2), 16) & 0x02) === 0;
        }
        const IGNORE_MAX = 16;              // firmware IGNORE_MAX; selftest pins the two
        let ignoredMacs = new Map();        // upper MAC -> AlertCategory, from CMD:CFG only
        // An ignore holds only while the address does. Public (BLE `pub`, or a
        // Wi-Fi MAC with the locally-administered bit clear) or BLE random
        // static (top two bits 11 -- a Tile keeps one for days). A rotating
        // address gets no button: an ignore that silently expires is a lie.
        function stableMac(m) {
            if (publicMac(m)) return true;
            if (String(m.protocol || '').indexOf('WiFi') >= 0) return false;
            return (parseInt(String(m.mac).slice(0, 2), 16) & 0xC0) === 0xC0;
        }
        // The registry wins wherever it applies. A public address's OUI was
        // assigned by the IEEE; a BLE company ID is whatever the firmware put
        // there, and cheap silicon puts junk (Govee's Telink thermometers send
        // 0x0001, which is Nokia -- seen on the bench). The company ID is the
        // fallback for random addresses and "Private" registrations.
        function vendorOf(m) {
            const o = publicMac(m) ? ouiNames.get(String(m.mac).replace(/[:-]/g, '').slice(0, 6).toUpperCase()) : '';
            if (o && o !== 'Private') return o;
            return (m.cid != null && btNames.get(m.cid)) || '';
        }

        // Registry names -> what people call the maker, plus the kind of thing
        // where the maker sells basically one kind. A wall of MACs means
        // nothing; "Google" means your Pixel. [lowercase registry-name prefix,
        // brand, kind, chip]. A prefix must end on a word boundary ("intel"
        // is not "Intelligent ..."); selftest.js fails if a prefix matches no
        // name in oui.txt / bt-company.txt. chip = the maker sells radio chips
        // to no-name brands, so the chip says what the gadget probably is.
        const BRANDS = [
            ['apple', 'Apple'], ['samsung', 'Samsung'], ['google', 'Google'], ['microsoft', 'Microsoft'],
            ['sony', 'Sony'], ['lg electronics', 'LG'], ['motorola mobility', 'Motorola'], ['lenovo', 'Lenovo'],
            ['oculus vr', 'Meta', 'VR headset'], ['huawei', 'Huawei'], ['honor', 'Honor'], ['oneplus', 'OnePlus'], ['guangdong oppo', 'Oppo'],
            ['vivo mobile', 'vivo'], ['realme', 'realme'], ['nothing technology', 'Nothing'],
            ['xiaomi', 'Xiaomi'], ['beijing xiaomi', 'Xiaomi'], ['amazon', 'Amazon'], ['nintendo', 'Nintendo'],
            ['intel', 'Intel'], ['dell', 'Dell'], ['hewlett packard', 'HP'], ['logitech', 'Logitech'],
            ['tp-link', 'TP-Link'], ['netgear', 'NETGEAR'], ['ubiquiti', 'Ubiquiti'], ['cisco', 'Cisco'],
            ['zte', 'ZTE'], ['nokia', 'Nokia'], ['tuya smart', 'Tuya', 'smart-home gadget'],
            ['allterco', 'Shelly', 'smart-home switch'], ['shelly', 'Shelly', 'smart-home switch'],
            ['shenzhen intellirocks', 'Govee', 'smart light or sensor'], ['signify', 'Philips Hue', 'light'],
            ['wyze labs', 'Wyze'], ['tesla', 'Tesla', 'car or phone key'], ['ford motor', 'Ford', 'car'],
            ['general motors', 'GM', 'car'], ['toyota motor', 'Toyota', 'car'], ['honda motor', 'Honda', 'car'],
            ['roku', 'Roku', 'streamer'], ['sonos', 'Sonos', 'speaker'], ['eero', 'eero', 'router'],
            ['bose', 'Bose', 'headphones or speaker'], ['harman', 'Harman/JBL', 'headphones or speaker'],
            ['sennheiser', 'Sennheiser', 'headphones'], ['skullcandy', 'Skullcandy', 'headphones'],
            ['beats electronics', 'Beats', 'headphones'], ['anker', 'Anker', 'charger or earbuds'],
            ['fitbit', 'Fitbit', 'fitness band'], ['garmin', 'Garmin', 'watch or bike computer'],
            ['polar electro', 'Polar', 'sports watch'], ['suunto', 'Suunto', 'sports watch'],
            ['withings', 'Withings', 'health watch or scale'], ['oura', 'Oura', 'smart ring'],
            // Chip makers: the brand on the box is someone else.
            ['zhuhai jieli', 'Jieli', 'cheap earbuds, watch or speaker', 1],
            ['bluetrum', 'Bluetrum', 'cheap earbuds or speaker', 1],
            ['airoha', 'Airoha', 'earbuds or headphones', 1], ['bestechnic', 'Bestechnic', 'earbuds', 1],
            ['actions technology', 'Actions', 'earbuds or speaker', 1],
            ['actions semiconductor', 'Actions', 'earbuds or speaker', 1],
            ['beken', 'Beken', 'cheap smart-home or audio gadget', 1],
            ['telink', 'Telink', 'smart light, remote or sensor', 1],
            ['espressif', 'Espressif', 'ESP32 board or smart-home gadget', 1],
            ['realtek', 'Realtek', 'Bluetooth gadget', 1], ['nordic semiconductor', 'Nordic', 'Bluetooth gadget', 1],
            ['silicon laboratories', 'Silicon Labs', 'smart-home or IoT gadget', 1],
            ['hon hai', 'Foxconn', 'Wi-Fi in a laptop, TV or console', 1],
            ['cloud network technology', 'Foxconn', 'Wi-Fi in a laptop, TV or console', 1],
            ['azurewave', 'AzureWave', 'Wi-Fi in a laptop or IoT gadget', 1],
            ['murata manufacturing', 'Murata', 'Wi-Fi in a phone or IoT gadget', 1],
            ['liteon', 'Lite-On', 'Wi-Fi in a laptop or TV', 1], ['lite-on', 'Lite-On', 'Wi-Fi in a laptop or TV', 1],
            ['universal global scientific', 'USI', 'Wi-Fi in a laptop or IoT gadget', 1]
        ];
        // { brand, kind, chip, vendor } for a device, or null with no maker.
        function brandOf(m) {
            const v = vendorOf(m);
            if (!v) return null;
            const n = v.toLowerCase();
            for (const [p, brand, kind, chip] of BRANDS)
                if (n.startsWith(p) && !/[a-z0-9]/.test(n.charAt(p.length))) return { brand, kind: kind || '', chip: !!chip, vendor: v };
            return { brand: v, kind: '', chip: false, vendor: v };
        }
        // Makers whose line is mostly cameras. A HINT, never a detection: the
        // 2026-10-10 home test proved an address can't tell a camera from a
        // plug, so the row says who made it and the user decides. Registry
        // prefixes on a word boundary; a trailing '$' means the whole name
        // ("Ring", not "Ring Solutions"). Broad makers (Amazon, Google, TP-Link,
        // Ubiquiti, Anker/eufy) are out on purpose. selftest checks each resolves.
        const CAMERA_MAKERS = ['wyze labs', 'hangzhou hikvision', 'zhejiang dahua', 'reolink',
            'arlo technology', 'ring$', 'hangzhou ezviz', 'lorex', 'swann communications', 'amcrest',
            'night owl', 'zmodo', 'zhejiang uniview', 'vivotek', 'mobotix', 'axis communications',
            'hanwha vision', 'samsung techwin', 'canary connect', 'simplisafe', 'shanghai imilab'];
        function cameraMaker(m) {
            const n = vendorOf(m).toLowerCase();
            return !!n && CAMERA_MAKERS.some(function (p) {
                return p.endsWith('$') ? n === p.slice(0, -1)
                                       : n.startsWith(p) && !/[a-z0-9]/.test(n.charAt(p.length));
            });
        }
        // Device labels: a name + icon you give a device you found. Only on a
        // stable address -- a label on a rotating MAC would be lost on the next
        // rotation, or worse, land on someone else's device. A label is a
        // name, never a match: it changes no category, beep or pin.
        const LABEL_ICONS = ['bulb', 'camera', 'plug', 'speaker', 'tv', 'thermostat',
                             'doorbell', 'lock', 'router', 'printer', 'phone', 'other'];
        const LABEL_SPRITE = { router: 'antenna', other: 'tag' };
        function labelIcon(key) { return LABEL_SPRITE[key] || key; }
        function labelOf(m) {
            if (!m || !stableMac(m)) return null;
            return labelsCache[String(m.mac).toUpperCase()] || null;
        }
        // Your label, as a cyan chip beside the title. Never the title itself:
        // what a device broadcasts about itself is evidence, your name is not.
        function labelChip(m) {
            const lab = labelOf(m);
            return lab ? '<span class="label-tag">' + ico(labelIcon(lab.icon)) + ' ' + esc(lab.name) + '</span> ' : '';
        }
        // Name it by whatever a person would recognise: its own name, then the
        // network it is announcing, then the rule it tripped, then its
        // address. Never invent a word for it.
        function rowTitle(m) {
            const maker = catOf(m).key === 'drone' ? droneMaker(m) : '';
            return (maker && maker + ' drone') || m.name || m.ssid || m.rule || guessTitle(brandOf(m)) || catOf(m).label || m.mac;
        }

        // The row's title when the device has no name, SSID or rule.
        function guessTitle(g) {
            if (!g) return '';
            if (g.chip) return g.kind.charAt(0).toUpperCase() + g.kind.slice(1);
            return g.brand + ' ' + (g.kind || 'device');
        }

        // Remote ID serials are ANSI/CTA-2063-A: a 4-char ICAO maker code, one
        // length char (1-9, A-F = 10-15), then that many chars. The length
        // check means a CAA registration or session ID can't pass as a serial.
        // ponytail: only codes we have seen confirmed; ICAO publishes no open
        // list, so add a code when a real serial proves it.
        const RID_MAKERS = { '1581': 'DJI', '1748': 'Autel' };
        function droneMaker(m) {
            const id = String(m.uasId || '');
            const n = parseInt(id.charAt(4), 16);
            if (n > 0 && id.length === 5 + n && RID_MAKERS[id.slice(0, 4)]) return RID_MAKERS[id.slice(0, 4)];
            // Wi-Fi Remote ID rides the drone's real MAC; DJI's OUI says so too.
            return /\bDJI\b/i.test(vendorOf(m)) ? 'DJI' : '';
        }

        // =====================================================================
        //  Live scope — what the device hears RIGHT NOW. Nothing persists.
        // =====================================================================
        // Keyed by MAC, dropped when the device stops reporting it (the firmware
        // prunes at 120 s and only reports matches, so this list IS the matches).
        let liveMatches = {};       // mac -> { mac, name, type, rule, rssi, protocol, confidence, tier, ts }
        // A row is dated from when the BOARD last heard it (`age`), not from
        // when the push arrived -- the board reports a device for 30 s after
        // its last advert, and stamping every push "now" kept a camera half a
        // mile back on screen at the RSSI it had beside you.
        const LIVE_STALE_MS = 30000; // board stops reporting at 30 s too
        const LIVE_FORGET_MS = 600000; // unheard this long: gone from memory too (hours in a pocket)
        const LIVE_FADE_MS = 8000;   // unheard this long: dimmed in place, "Ns ago"

        function ingestTargets(targets) {
            const now = Date.now();
            for (const t of targets) {
                if (!t.mac) continue;
                const prev = liveMatches[t.mac];
                liveMatches[t.mac] = {
                    mac: t.mac, name: t.name || '', type: t.type || '',
                    rule: t.matched_rule || '', rssi: t.rssi,
                    protocol: t.protocol || 'BLE', ssid: t.ssid || '',
                    // Associated client's network (filter off, from its data
                    // frames). Kept like ch: the AP's beacon may age out first.
                    net: t.net || (prev ? prev.net : ''),
                    al: !!t.al,   // the board sounded for this one
                    ap: t.ap, pub: !!t.pub, cid: t.cid, ring: !!t.ring,
                    // Last known channel: a push that omits it (older firmware,
                    // a BLE sighting of a BLE+WiFi device) must not blank the badge.
                    ch: t.ch != null ? t.ch : (prev ? prev.ch : undefined),
                    confidence: t.confidence || 0,
                    tier: t.tier || '', ts: now - (Number(t.age) || 0) * 1000,
                    // Decoded ASTM Remote ID, present only on drones. The
                    // firmware omits any field it does not actually know, so
                    // undefined here means "unknown", never "zero".
                    uasId: t.uas_id, operatorId: t.operator_id, selfId: t.self_id,
                    lat: t.lat, lng: t.lng, alt: t.alt, agl: t.agl,
                    speed: t.speed, heading: t.heading,
                    opLat: t.op_lat, opLng: t.op_lng,
                    href: t.href, vspeed: t.vspeed, uaType: t.ua_type,
                    ridStatus: t.rid_status, euCat: t.eu_cat, euClass: t.eu_class,
                    opLoc: t.op_loc
                };
                maybePin(liveMatches[t.mac]);
            }
            for (const mac in liveMatches)
                if (now - liveMatches[mac].ts > LIVE_FORGET_MS && mac !== huntMac) { delete liveMatches[mac]; delete rankAt[mac]; }
        }

        // ---- Lens: a filter over what the detector already found -----------
        // This is what replaces the old four-mode selector. The firmware is one
        // always-on detector watching every category at once, and a lens
        // cannot make it miss anything. Tabs are VIEW ONLY (2026-10-14): they
        // used to send a preset beep mask and set the pin filter too, which was
        // invisible -- tapping Everything quietly turned trackers back on mid
        // drive. Settings > Alerts is the only beep control; the Record popup's
        // toggles (recCats) the only pin filter.
        let lens = 'all';
        let viewMode = 'list';   // 'list' | 'map'

        function paintLens(key) {
            lens = key;
            document.querySelectorAll('#bands .band').forEach(function (el) {
                el.setAttribute('aria-selected',
                    el.getAttribute('data-lens') === key ? 'true' : 'false');
            });
            renderScope();
        }

        // Tab tap. Tapping the selected tab again goes back to Everything.
        function setLens(key) {
            if (key === lens && key !== 'all') key = 'all';
            paintLens(key);
        }

        // ---- Tabs ------------------------------------------------------------
        // Three panels under one header, switched by the bottom bar. Deliberately
        // not persisted: the app opens on Sweep because that is what the device
        // is for, and because a phone that reopens on Settings after a reboot
        // looks like it lost the connection.
        let currentTab = 'sweep';
        function showTab(name) {
            currentTab = name;
            document.querySelectorAll('.tab').forEach(el => {
                el.classList.toggle('active', el.id === 'tab-' + name);
            });
            document.querySelectorAll('#tabbar button').forEach(b => {
                b.setAttribute('aria-selected', b.dataset.tab === name ? 'true' : 'false');
            });
            if (name !== 'settings') showSetting(null);
            window.scrollTo(0, 0);
            // Survey's two lists are built on demand; Sweep repaints itself on
            // the next push, and the map needs its size recomputed after being
            // display:none (Leaflet measures a hidden container as 0x0).
            if (name === 'survey') {
                renderFinds();
                renderPins();
            } else if (name === 'capture') {
                if (!capturing) capStat = { wifi: 0, ble: 0, drops: 0, remain: capReqSecs };
                // Card state is read on open: a card pulled or filled since
                // connect would otherwise show stale. The reply repaints, and
                // asks for the card's captures (setSdUi).
                sdListed = false;
                if (connectionType && !capturing) sendCommand({ raw: 'CMD:CFG' });
                paintCapture();
                renderFinds();
            } else if (name === 'sweep' && viewMode === 'map' && map) {
                setTimeout(() => { try { map.invalidateSize(); } catch (e) {} }, 0);
            }
        }

        // Long-press a row: copy one line about it (buyer request). Android
        // fires contextmenu on a long-press; nothing else here uses it.
        function rowCopyText(m) {
            const lab = labelOf(m), own = m.name || m.ssid || m.rule || '';
            return [lab ? lab.name + (own ? ' · ' + own : '') : own, m.mac, vendorOf(m), m.rule || '',
                    m.rssi != null ? m.rssi + ' dBm' : '', m.ch ? 'ch ' + m.ch : '']
                .filter(Boolean).filter(function (v, i, a) { return a.indexOf(v) === i; }).join(' · ');
        }
        // Long-press a row: a sheet with Copy and Capture (user, 2026-12-02).
        let rowActMac = null;
        document.addEventListener('contextmenu', (e) => {
            const r = e.target.closest && e.target.closest('#targets-list [data-copy]');
            const m = r && liveMatches[r.dataset.copy];
            if (!m) return;
            e.preventDefault();
            rowActMac = r.dataset.copy;
            document.getElementById('row-act-title').textContent = rowCopyText(m);
            document.getElementById('row-act-modal').classList.add('active');
        });
        function rowAct(what) {
            document.getElementById('row-act-modal').classList.remove('active');
            const m = rowActMac && liveMatches[rowActMac];
            if (!m) return;
            if (what === 'copy') {
                Promise.resolve(navigator.clipboard && navigator.clipboard.writeText(rowCopyText(m)))
                    .then(() => showToast('Copied ' + m.mac, '✓'), () => showToast('Copy failed', '✕'));
                return;
            }
            if (capturing) { showToast('A capture is already running', '…'); openFinder(); return; }
            const lab = labelOf(m);
            const wifi = m.protocol === 'WiFi';
            if (/\s/.test(m.mac)) { openFinder(); return; }   // a summary row (Tag flood) has no device to pick
            const ch = wifi && capLockChannels(bandId).indexOf(m.ch) >= 0 ? m.ch : 0;   // never a channel the board can't lock
            capSetTarget({ mac: String(m.mac).toLowerCase(), ch: ch,
                           label: (lab && lab.name) || m.name || m.ssid || '' });
            openFinder();
        }
        document.addEventListener('click', (e) => {
            const t = e.target.closest('#tabbar button');
            if (t) { showTab(t.dataset.tab); return; }
            const si = e.target.closest('#set-index .set-idx');
            if (si) { showSetting(si.dataset.set); return; }
            const rc = e.target.closest('[data-reccat]');
            if (rc) { toggleRecCat(rc.dataset.reccat); return; }
            const lc = e.target.closest('[data-logcat]');
            if (lc && logView) {
                const k = Number(lc.dataset.logcat);
                logView.cat = logView.cat === k ? null : k;
                paintLogView();
                return;
            }
            const ui = e.target.closest('[data-unignore]');
            if (ui) sendCommand({ unignore: ui.dataset.unignore });
        });

        // Settings is an index of short screens. One extra tap to reach a
        // control, deliberately: these are set before you go out, and a single
        // eight-section scroll meant hunting for the one row you wanted.
        let currentSetting = null;
        function showSetting(key) {
            currentSetting = key || null;
            const idx = document.getElementById('set-index');
            const back = document.getElementById('set-back');
            const title = document.getElementById('set-title');
            if (!idx) return;
            idx.hidden = !!key;
            let label = 'Settings';
            document.querySelectorAll('.set-page').forEach(p => {
                const on = !!key && p.id === 'setp-' + key;
                p.hidden = !on;
                if (on) label = p.dataset.title || label;
            });
            if (back) back.hidden = !key;
            if (title) title.textContent = label;
            // On demand means exactly this: opening the page is the demand.
            // CMD:SIGS is several KB, so it is never sent on connect.
            if (key === 'signatures') requestSignatures();
            window.scrollTo(0, 0);
        }

        // Transient link state ("connecting", "reconnecting") painted into the
        // header's own connection line. It used to go to a hidden status badge,
        // so the app looked frozen for the whole of a slow BLE connect; the next
        // renderStatusStrip() overwrites it with the real board name.
        function setConnState(cls, text) {
            const d = document.getElementById('hdr-dot');
            const t = document.getElementById('hdr-dev');
            if (d) d.className = 'statdot ' + cls;
            if (t) t.textContent = text;
        }

        // Touching or scrolling freezes the list (renderScope) until the finger
        // is up and LIST_HOLD_MS has passed, so a 1 Hz push can't move the row
        // you are aiming at. ponytail: fixed delay; a "paused" chip if 3 s
        // ever feels like the app froze.
        const LIST_HOLD_MS = 3000;
        let listTouching = false, listHoldUntil = 0;
        function holdList() { listHoldUntil = Date.now() + LIST_HOLD_MS; }
        if (typeof document !== 'undefined' && document.addEventListener) {
            document.addEventListener('pointerdown', function (ev) {
                if (ev.target.closest && ev.target.closest('#targets-list')) listTouching = true;
            });
            ['pointerup', 'pointercancel'].forEach(function (t) {
                document.addEventListener(t, function () { if (listTouching) { listTouching = false; holdList(); } });
            });
            // scroll doesn't bubble; capture catches the page and any scroller.
            document.addEventListener('scroll', holdList, { capture: true, passive: true });
        }

        function toggleView() {
            viewMode = (viewMode === 'list') ? 'map' : 'list';
            const wrap = document.getElementById('map-wrap');
            const list = document.getElementById('targets-list');
            const btn  = document.getElementById('btn-view');
            if (wrap) wrap.style.display = (viewMode === 'map') ? 'block' : 'none';
            if (list) list.style.display = (viewMode === 'map') ? 'none' : 'block';
            if (btn)  btn.textContent = (viewMode === 'map') ? '\u2630 List' : 'Map';
            if (viewMode === 'map') initMap();
            renderScope();
        }

        // Which band a row belongs in.
        //
        // Three distinct states, and conflating them was putting ordinary
        // hardware under "Cameras":
        //   * no type and no rule      -> matched nothing at all
        //   * a rule but no type       -> matched something the firmware
        //                                 deliberately refuses to attribute,
        //                                 i.e. the Lite-On vendor IE, which is
        //                                 in countless consumer Wi-Fi chips.
        //                                 Real example: Nest cameras listed as
        //                                 "Cameras" off a prefix that only
        //                                 means "this chipset".
        //   * a type                   -> a real vendor category
        // Only the last belongs in a category band.
        function bandOf(m) {
            if (!m.type && !m.rule) return 'none';
            // A rule with no category is either a weak hint (the Lite-On IE,
            // which carries confidence) or a label-only name (appleRole /
            // bleRole: "Google Fast Pair accessory"), which carries none and
            // matched nothing -- calling that a hint oversold it.
            if (!m.type) return m.confidence ? 'weak' : 'none';
            // A category under the list threshold is a hint, not a match: the
            // 35 community Flock OUIs score 30 and are shared with consumer
            // Wi-Fi modules, so with the filter off they listed as ALPRs and
            // auto-pinned a Molekule air purifier on a 2026-12-01 drive.
            if (!(m.confidence >= 60)) return 'weak';
            return categoryOf(m.type).key;
        }
        // A row's category. A label-only row ("Google: Android / Google
        // device") has a rule but matched nothing; reading the category off
        // its rule text filed it under 'other', orange with a warning icon.
        function catOf(m) {
            return bandOf(m) === 'none' ? categoryOf('') : categoryOf(m.type || m.rule);
        }

        // Radio filter. When you are looking for one kind of thing, the other
        // radio's devices are noise -- and with the filter off most of the list
        // is Wi-Fi access points.
        let radio = 'any';   // 'any' | 'BLE' | 'WiFi'
        // Wi-Fi sub-filter, from the firmware's `ap` field. It only applies
        // (and is only on screen) while the Wi-Fi tab is selected, so a choice
        // left behind can never silently hide rows under another tab.
        let wifiRole = 'any';   // 'any' | 'ap' | 'client'

        // Radio and role are two variables but only five combinations are
        // reachable, so they are one row of five chips. They used to be two
        // rows, the second appearing and vanishing with the Wi-Fi tab, which
        // moved everything below it by a row mid-scan.
        const RADIO_CHIPS = {
            any:    ['any',  'any'],
            BLE:    ['BLE',  'any'],
            WiFi:   ['WiFi', 'any'],
            ap:     ['WiFi', 'ap'],
            client: ['WiFi', 'client']
        };
        function radioChipKey() {
            if (radio === 'any') return 'any';
            if (radio === 'BLE') return 'BLE';
            return wifiRole === 'any' ? 'WiFi' : wifiRole;
        }
        // AP and Client are only shown once Wi-Fi is the chosen radio: five
        // chips at rest was too many to read, and the split is meaningless
        // under All or BLE. They appear IN the same row rather than a second
        // one -- the old sub-row appeared and vanished with the Wi-Fi tab and
        // moved every result below it by a row mid-scan. The row's height
        // never changes; only how the columns divide.
        function paintRadioChips() {
            const sel = radioChipKey();
            const sub = radio === 'WiFi';
            const row = document.getElementById('radios');
            if (row) row.classList.toggle('five', sub);
            document.querySelectorAll('#radios .radio-tab').forEach(function (el) {
                const k = el.getAttribute('data-radio');
                if (k === 'ap' || k === 'client') el.hidden = !sub;
                el.setAttribute('aria-selected', k === sel ? 'true' : 'false');
            });
        }
        function setRadioChip(key) {
            const pair = RADIO_CHIPS[key];
            if (!pair) return;
            radio = pair[0];
            wifiRole = pair[1];
            paintRadioChips();
            renderScope();
        }
        // Kept as separate setters: they are the two independent variables
        // matchesRadio() reads, and app.js's own self-test drives them directly.
        function setRadio(key) { radio = key; paintRadioChips(); renderScope(); }
        function setWifiRole(key) { wifiRole = key; paintRadioChips(); renderScope(); }

        // A device seen on both radios counts as either.
        function matchesRadio(m) {
            if (radio === 'any') return true;
            if (String(m.protocol || '').indexOf(radio) < 0) return false;
            if (radio !== 'WiFi' || wifiRole === 'any') return true;
            return m.ap === (wifiRole === 'ap' ? 1 : 0);
        }

        // Is this row in band k? Shared by the list and the pin filter.
        function inLens(m, k) {
            if (k === 'all') return true;
            const c = bandOf(m);
            // "Cameras" is strictly ALPR + mass surveillance: the two buzzer
            // words ALPR and body cam (Axon counts as mass surveillance here).
            // NOT 'other' -- fleet routers, and any category with no keyword,
            // are Everything only, or a police-car router reads as a camera.
            // Not 'weak' either -- see bandOf().
            if (k === 'alpr') return c === 'alpr' || c === 'bodycam';
            return c === k;
        }

        // Live rows: heard recently, matching the current lens, strongest first.
        // The RSSI a row is ranked by moves only on an 8 dB change, so a row
        // sitting on a 5 dB bucket edge stops hopping between two slots.
        // Cleared with liveMatches (clearLiveState).
        let rankAt = {};
        function rankRssi(m) {
            const r = Number(m.rssi) || -999, k = String(m.mac).toUpperCase();
            if (rankAt[k] === undefined || Math.abs(r - rankAt[k]) >= 8) rankAt[k] = r;
            return rankAt[k];
        }
        function liveRows(forLens) {
            const now = Date.now();
            const k = forLens || lens;
            const rows = Object.values(liveMatches)
                .filter(function (m) { return now - m.ts < LIVE_STALE_MS; })
                // Filter on hides unmatched rows at once. The device stops
                // reporting them, but waiting for them to go stale left the
                // whole unfiltered list on screen for 8 s after the tap.
                .filter(function (m) {
                    return foxhuntMode || bandOf(m) !== 'none' ||
                        String(m.mac).toUpperCase() === huntMac.toUpperCase();
                })
                .filter(matchesRadio)
                // Locked: the radio hears one channel, so the list shows one.
                // BLE is unaffected by the lock and stays.
                .filter(function (m) {
                    return !lockCh || m.protocol !== 'WiFi' || m.ch === lockCh ||
                        String(m.mac).toUpperCase() === huntMac.toUpperCase();
                })
                .filter(function (m) { return inLens(m, k); })
                // Bucketed to 5 dB, MAC as tiebreak. Sorting on raw RSSI made
                // the list dance: a couple of dB of multipath swaps two rows,
                // every push, and you tap the wrong device because the one you
                // aimed at moved. Strongest-first still holds; the jitter does
                // not move anything.
                .sort(function (a, b) {
                    // Summary rows ("Tag flood: Tile", "BLE popup spam") go first:
                    // a flood is 90 fakes at one RSSI, and its own row sank among them.
                    const sa = /\s/.test(String(a.mac)), sb = /\s/.test(String(b.mac));
                    if (sa !== sb) return sa ? -1 : 1;
                    // No fade sink: a client heard a quarter of the time crossed
                    // LIVE_FADE_MS every few seconds and sank, then jumped back
                    // (field, 2026-12-01). Faded rows dim in place instead.
                    const ba = Math.round(rankRssi(a) / 5);
                    const bb = Math.round(rankRssi(b) / 5);
                    if (ba !== bb) return bb - ba;
                    return String(a.mac) < String(b.mac) ? -1 : 1;
                });
            // The hunted card is pinned to the top, directly under the
            // instrument, so the meter, the trace, "stop hunting" and the card
            // are all on screen at once -- you found it halfway down a long
            // list, and the readout is at the top of that list.
            if (huntMac) {
                const at = rows.findIndex(function (m) {
                    return String(m.mac).toUpperCase() === huntMac.toUpperCase();
                });
                if (at > 0) rows.unshift(rows.splice(at, 1)[0]);
            }
            return rows;
        }

        // ---- Same-box grouping ---------------------------------------------
        // A dual-band router or mesh node transmits from near-identical MACs:
        // same first five octets, last octet a few apart. Field captures (C5,
        // 2026-09-15) put ~32% of 5 GHz-only transmitters in exactly that
        // relation to a box already heard on 2.4 GHz. SSID never joins rows:
        // mesh networks and public hotspots share names across unrelated boxes,
        // and 44% of 5 GHz-only transmitters never send one.
        const SIBLING_SPAN = 4;
        // Two ways a pair of Wi-Fi rows is one box, chained through a group:
        //  * near-MAC radios: first 5 octets equal, last octet within SIBLING_SPAN
        //    (a dual-band box's 2.4 and 5 GHz radios);
        //  * virtual networks: last 5 octets equal, first octet differs, at least
        //    one with the locally-administered bit (0x02), same channel when both
        //    are known (guest / IoT / hotspot SSIDs on one radio). On six C5 field
        //    drives this rule found 941 groups; every one had at most one
        //    non-local MAC, 791 shared a channel and 3 did not -- those 3 pairs
        //    are exactly what the channel check refuses. Both rules together
        //    took the list from 6886 transmitters to 3665 rows.
        function groupSiblings(rows) {
            const parent = new Map();   // row -> row (union-find)
            const find = function (x) { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
            const union = function (x, y) { parent.set(find(x), find(y)); };
            const byHead = new Map(), byTail = new Map(), hex = new Map();
            for (const m of rows) {
                const o = m.protocol === 'WiFi' ? String(m.mac).toUpperCase().split(/[:-]/) : null;
                if (!o || o.length !== 6 || !o.every(function (x) { return /^[0-9A-F]{2}$/.test(x); })) continue;
                parent.set(m, m);
                hex.set(m, o.join(':'));
                const e = { m: m, first: parseInt(o[0], 16), last: parseInt(o[5], 16) };
                const h = o.slice(0, 5).join(':'), t = o.slice(1).join(':');
                if (!byHead.has(h)) byHead.set(h, []);
                if (!byTail.has(t)) byTail.set(t, []);
                byHead.get(h).push(e);
                byTail.get(t).push(e);
            }
            byHead.forEach(function (list) {
                list.sort(function (a, b) { return a.last - b.last; });
                for (let i = 1; i < list.length; i++)
                    if (list[i].last - list[i - 1].last <= SIBLING_SPAN) union(list[i].m, list[i - 1].m);
            });
            byTail.forEach(function (list) {
                for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
                    const a = list[i], b = list[j];
                    if (a.first === b.first || !((a.first | b.first) & 0x02)) continue;
                    const ca = Number(a.m.ch), cb = Number(b.m.ch);
                    if (ca > 0 && cb > 0 && ca !== cb) continue;
                    union(a.m, b.m);
                }
            });
            const groupOf = new Map();   // root row -> group
            const units = [];
            for (const m of rows) {
                if (!parent.has(m)) { units.push({ key: String(m.mac).toUpperCase(), members: [m] }); continue; }
                const r = find(m);
                let g = groupOf.get(r);
                if (!g) { g = { key: hex.get(m), members: [] }; groupOf.set(r, g); units.push(g); }
                g.members.push(m);
                // Key on the group's lowest MAC: stable while its members stay,
                // and two groups can never share one (a MAC is in one group).
                if (hex.get(m) < g.key) g.key = hex.get(m);
            }
            return units;
        }
        // The row that speaks for a group: a real vendor category beats a weak
        // hint beats no match. Ties keep the first member in list order --
        // that is not always the strongest signal, because hunt pinning can
        // splice the hunted radio to the front regardless of its RSSI.
        function unitLead(members) {
            const rank = function (m) { const b = bandOf(m); return b === 'none' ? 0 : b === 'weak' ? 1 : 2; };
            let best = members[0];
            for (const m of members) if (rank(m) > rank(best)) best = m;
            return best;
        }

        // ODID enum numbers -> words. Index = the number the firmware sends.
        const UA_TYPES = ['', 'Fixed wing', 'Rotorcraft', 'Gyroplane', 'VTOL hybrid', 'Ornithopter',
            'Glider', 'Kite', 'Free balloon', 'Captive balloon', 'Airship', 'Parachute', 'Rocket',
            'Tethered', 'Ground obstacle', 'Other'];
        const RID_STATUS = ['', 'On ground', 'Airborne', 'EMERGENCY', 'Remote ID failure'];
        const OP_LOC = ['takeoff point', 'live GPS', 'fixed spot'];
        const EU_CAT = ['', 'Open', 'Specific', 'Certified'];

        // Metres between two coordinates; equirectangular is plenty at drone range.
        function metresBetween(aLat, aLng, bLat, bLng) {
            const k = Math.PI / 180, x = (bLng - aLng) * k * Math.cos((aLat + bLat) / 2 * k), y = (bLat - aLat) * k;
            return Math.sqrt(x * x + y * y) * 6371000;
        }

        // Rows tapped open (drones today), upper-case MAC. Memory only,
        // cleared on disconnect like expandedGroups.
        let expandedRows = new Set();

        // Extra detail per category. Drones earn the most, because Remote ID is
        // a broadcast standard that hands us real values. Closed shows what you
        // act on (state, type, height, speed); a tap shows everything.
        function detailLine(m, cat, open) {
            const bits = [];
            if (cat.key === 'drone') {
                const st = RID_STATUS[m.ridStatus] || '';
                if (st) bits.push(m.ridStatus >= 3 ? '<span class="rid-alarm">' + st + '</span>' : '<b>' + st + '</b>');
                if (UA_TYPES[m.uaType]) bits.push('<b>' + UA_TYPES[m.uaType] + '</b>');
                // Height is over take-off unless the drone says ground (href 1);
                // labelling a take-off height "AGL" was wrong for DJI.
                if (m.agl != null) bits.push('<b>' + Math.round(m.agl) + ' m</b> ' + (m.href === 1 ? 'AGL' : 'up'));
                if (m.speed != null) bits.push('<b>' + Number(m.speed).toFixed(1) + ' m/s</b>');
                if (open) {
                    if (m.vspeed != null && Math.abs(m.vspeed) >= 0.3)
                        bits.push((m.vspeed > 0 ? 'climbing ' : 'descending ') + '<b>' + Math.abs(m.vspeed).toFixed(1) + ' m/s</b>');
                    if (m.heading != null) bits.push('Hdg <b>' + Math.round(m.heading) + '\u00b0</b>');
                    if (m.alt   != null) bits.push('Alt <b>' + Math.round(m.alt) + ' m</b> MSL');
                    if (m.uasId)      bits.push('Serial <b>' + esc(m.uasId) + '</b>');
                    if (m.operatorId) bits.push('Operator <b>' + esc(m.operatorId) + '</b>');
                    if (m.selfId)     bits.push(esc(m.selfId));
                    if (m.euCat || m.euClass)
                        bits.push('EU <b>' + [EU_CAT[m.euCat] || '', m.euClass ? 'C' + (m.euClass - 1) : ''].filter(Boolean).join(' ') + '</b>');
                    if (m.lat != null && m.lng != null)
                        bits.push('at <b>' + Number(m.lat).toFixed(5) + ', ' + Number(m.lng).toFixed(5) + '</b>');
                    if (m.opLat != null && m.opLng != null)
                        bits.push('pilot at <b>' + Number(m.opLat).toFixed(5) + ', ' + Number(m.opLng).toFixed(5) + '</b>' +
                            (OP_LOC[m.opLoc] ? ' (' + OP_LOC[m.opLoc] + ')' : '') +
                            (m.lat != null ? ', <b>' + Math.round(metresBetween(m.lat, m.lng, m.opLat, m.opLng)) + ' m</b> from it' : ''));
                }
                bits.push('<span class="scope-more">' + (open ? '\u25be less' : '\u25b8 more') + '</span>');
            }
            if (!bits.length) return '';
            return '<div class="scope-detail">' + bits.join(' \u00b7 ') + '</div>';
        }

        // Trackers get the two things you actually want when something may be
        // following you: walk it down, or make it announce itself.
        function actionRow(m, cat) {
            // Sentinel rows ("Tag flood: Tile", "BLE popup spam") have no address to act on.
            if (/\s/.test(String(m.mac))) return '';
            // Ignore is offered wherever a stable, categorised address is
            // shown, regardless of the tracker/foxhunt gate below -- it is a
            // per-device opt-out, not a foxhunt tool. Painted only from the
            // device's own CMD:CFG echo, never optimistically.
            const ignored = ignoredMacs.has(String(m.mac).toUpperCase());
            const ign = cat.key !== 'none' && stableMac(m)
                ? '<button class="scope-act" data-act="' + (ignored ? 'unignore' : 'ignore') +
                  '" data-mac="' + esc(m.mac) + '">' + (ignored ? ico('bell') + ' Unignore' : ico('bell-off') + ' Ignore') + '</button>'
                : '';
            // Hunt follows one MAC, so it is offered wherever that MAC will hold
            // still long enough to walk down: any stable address (the Ignore
            // test), plus trackers always (an AirTag away from its owner keeps
            // its random address ~a day). With the filter off, anything -- find
            // something on no list, then go and physically find it. Gating on
            // category alone hid Hunt on a public-address Axon body cam.
            if (cat.key !== 'tracker' && !foxhuntMode && !stableMac(m)) return ign ? '<div class="scope-actions">' + ign + '</div>' : '';
            const hunting = !!huntMac && huntMac.toUpperCase() === String(m.mac).toUpperCase();
            // Ring writes the standard Immediate Alert characteristic, which
            // only Find Me / Proximity keyfobs have. AirTags, Tiles and phones
            // ignore it, so the button appears only where the firmware heard
            // 0x1802/0x1803 advertised -- a button that almost never works is
            // a lie, not an option.
            const canRing = !!m.ring;
            const ch = String(m.protocol).indexOf('WiFi') >= 0 ? Number(m.ch) || 0 : 0;
            const locked = ch && ch === lockCh;
            return '<div class="scope-actions">' +
                '<button class="scope-act' + (hunting ? ' hunting' : '') +
                    '" data-act="hunt" data-mac="' + esc(m.mac) + '">' +
                    (hunting ? '\u25c9 Hunting \u2014 stop' : '\u25ce Hunt') + '</button>' +
                (ch
                    ? '<button class="scope-act' + (locked ? ' on' : '') + '" data-act="lock" data-ch="' + ch + '">' +
                      (locked ? 'Unlock ch ' : 'Lock ch ') + ch + '</button>'
                    : '') +
                (canRing
                    ? '<button class="scope-act" data-act="ring" data-mac="' + esc(m.mac) + '">' + ico('bell') + ' Ring</button>'
                    : '') +
                ign +
            '</div>';
        }

        // Map RSSI to a 0-1 meter fill. -95 dBm is the noise floor in practice,
        // -35 is "in the same room"; anything outside that is clamped.
        function rssiFrac(rssi) {
            const r = Number(rssi);
            if (!isFinite(r)) return 0;
            return Math.max(0, Math.min(1, (r + 95) / 60));
        }

        function renderScope() {
            loadVendors();
            // Each band shows its own count and the strongest signal in it right
            // now, whether or not it is the selected band. That is the point of
            // the strip: you can be reading Drones and still see that something
            // just got loud in Trackers.
            const keys = ['all', 'alpr', 'tracker', 'drone'];
            for (let i = 0; i < keys.length; i++) {
                const bandRows = liveRows(keys[i]);
                const el = document.getElementById('n-' + keys[i]);
                if (el) el.textContent = groupSiblings(bandRows).length;
                const meter = document.getElementById('m-' + keys[i]);
                const strongest = bandRows.length
                    ? Math.max.apply(null, bandRows.map(function (m) { return Number(m.rssi) || -999; }))
                    : null;
                if (meter) meter.style.width = (strongest == null ? 0 : rssiFrac(strongest) * 100) + '%';
                const tab = document.querySelector('#bands .band[data-lens="' + keys[i] + '"]');
                if (tab) tab.classList.toggle('live', bandRows.length > 0);
            }
            // The foxhunt panel draws to a canvas and touches elements that may
            // not exist in every context. It must never be able to take the
            // device list down with it -- the list is the part you actually
            // need on screen.
            try { renderFoxhunt(); } catch (e) { console.warn('foxhunt render failed:', e); }

            const rows = liveRows();
            const countEl = document.getElementById('scope-count');
            if (countEl) countEl.textContent = groupSiblings(rows).length;
            const dropEl = document.getElementById('scope-drop');
            if (dropEl) {
                // Only worth showing when a real fraction is being lost; the odd
                // dropped push is normal and not worth alarming anyone about.
                const total = rxOk + rxDropped;
                const bad = total > 10 && rxDropped / total > 0.1;
                dropEl.style.display = bad ? 'inline' : 'none';
                if (bad) dropEl.textContent = Math.round(100 * rxDropped / total) + '% of updates lost';
            }

            if (viewMode === 'map') { renderMap(rows); return; }

            const list = document.getElementById('targets-list');
            if (!list) return;
            // Hold the list still under a finger: a push that rebuilds it
            // between touchdown and click lands the tap on whatever row slid
            // into that slot. Counts and the fox panel above still update.
            if (listTouching || Date.now() < listHoldUntil) return;

            if (rows.length === 0) {
                list.innerHTML = '<div class="scope-empty">' +
                    (connectionType ? 'Listening\u2026 nothing matched right now. If the buzzer sounds, look around.'
                                    : 'Connect the device to see live matches. It still beeps on its own without the phone.') +
                    '</div>';
                return;
            }

            function rowHtml(m, extraBadges, extraHtml, noActions, forceHunted) {
                const cat = catOf(m);
                const g = brandOf(m);
                const guess = guessTitle(g);
                const title = rowTitle(m);
                // With the filter off the list contains devices that matched
                // nothing. Saying so is the difference between a tool and a
                // scaremonger: a listed device is not a detection.
                const band = bandOf(m);
                const unmatched = band === 'none';
                const weak = band === 'weak';
                // A group row speaks for its lead member, but the hunted
                // device inside it may not be the lead -- forceHunted lets
                // the group loop say "this unit is hunted" even when m itself
                // isn't the hunted MAC, so the outline still lands on the row
                // you're actually walking down.
                const isHunted = !!huntMac && (String(m.mac).toUpperCase() === huntMac.toUpperCase() || !!forceHunted);
                // A random address with no company ID has no maker to name;
                // say so rather than leave the blank unexplained.
                // The brand line says who made it; when it is already the
                // title it would only repeat itself.
                const vendor = g ? (g.chip ? g.brand + ' chip' : title === guess ? '' : g.brand)
                                 : (publicMac(m) || m.cid != null ? '' : 'random MAC');
                const expandable = cat.key === 'drone' && !/\s/.test(String(m.mac));
                const agoS = Math.floor((Date.now() - m.ts) / 1000);
                const faded = agoS * 1000 >= LIVE_FADE_MS && !isHunted;
                return '<div class="scope-row' + (unmatched ? ' unmatched' : '') + (faded ? ' faded' : '') + (expandable ? ' expandable' : '') +
                        (ignoredMacs.has(String(m.mac).toUpperCase()) ? ' ignored' : '') +
                        (isHunted ? ' hunted' : '') +
                        '"' + (expandable ? ' data-expand="' + esc(m.mac) + '"' : '') +
                        ' data-copy="' + esc(m.mac) + '"' +
                        ' style="border-left:4px solid ' + cat.color + '">' +
                    '<div class="scope-main">' +
                        '<div class="scope-title">' + radioBadges(m.protocol, m.ap, m.ch) + (extraBadges || '') +
                            (cat.icon ? ico(cat.icon, cat.color) + ' ' : '') + labelChip(m) + '<span class="scope-name">' + esc(title) + '</span>' +
                            // A weak hint has no vendor to name -- cat.label is
                            // just the rule text, which already appears below.
                            (unmatched || weak ? '' :
                                ' <span class="scope-cat" style="color:' + cat.color + '">' + esc(cat.label) + '</span>') +
                            (unmatched ? '<span class="unmatched-tag">no match</span>' : '') +
                            (weak ? '<span class="unmatched-tag">weak hint</span>' : '') +
                            (cameraMaker(m) ? '<span class="unmatched-tag">maker sells cameras</span>' : '') +
                            (ignoredMacs.has(String(m.mac).toUpperCase()) ? '<span class="unmatched-tag">ignored</span>' : '') +
                            (faded ? '<span class="unmatched-tag">' + agoS + ' s ago</span>' : '') +
                            (m.tier && !unmatched && !weak ? '<span class="tier-badge" style="color:' + cat.color + '">' + esc(m.tier) + '</span>' : '') +
                        '</div>' +
                        // Don't print the address twice when it is also the title.
                        '<div class="scope-sub">' +
                            // The protocol is a badge in the title now. Every
                            // part here is optional, so join what exists rather
                            // than leave a dangling separator behind.
                            [ esc(vendor),
                              (title === m.mac ? '' : '<span class="mono">' + esc(m.mac) + '</span>'),
                              (m.ssid && m.ssid !== title ? esc(m.ssid) : ''),
                              (m.net ? 'on ' + esc(m.net) : ''),
                              (m.rule && m.rule !== title ? esc(m.rule) : ''),
                              (unmatched ? '' : 'conf\u00a0' + (m.confidence | 0))
                            ].filter(Boolean).join(' \u00b7 ') + '</div>' +
                    '</div>' +
                    '<div class="scope-signal">' +
                        '<div class="scope-bars" style="color:' + cat.color + '">' + signalBars(m.rssi) + '</div>' +
                        '<div class="scope-rssi mono">' + esc(m.rssi) + ' dBm</div>' +
                    '</div>' +
                    detailLine(m, cat, expandedRows.has(String(m.mac).toUpperCase())) +
                    (extraHtml || '') +
                    (noActions ? '' : actionRow(m, cat)) +
                '</div>';
            }

            function unitHtml(u) {
                if (u.members.length === 1) return rowHtml(u.members[0]);
                const lead = unitLead(u.members);
                const hunted = !!huntMac && u.members.some(function (m) { return String(m.mac).toUpperCase() === huntMac.toUpperCase(); });
                const open = hunted || expandedGroups.has(u.key);
                // One chip per band heard, from that band's strongest radio.
                // Fixed 2.4-then-5 order -- Object.keys on a two-entry object
                // keyed '2.4'/'5' is not guaranteed to agree with which band
                // was heard first, and a chip order that jitters between
                // renders is its own small bug.
                const byBand = {};
                u.members.forEach(function (m) { const b = bandOfChannel(m.ch); if (b && !byBand[b] && m !== lead) byBand[b] = m.ch; });
                if (bandOfChannel(lead.ch)) delete byBand[bandOfChannel(lead.ch)];
                const extraBadges = ['2.4', '5'].filter(function (b) { return byBand[b]; })
                        .map(function (b) { return bandChip(byBand[b]); }).join('') +
                    '<span class="radio-badge nradios">' + u.members.length + ' radios</span>';
                // The lead is chosen for category, which can leave it without
                // a name of its own -- 44% of 5 GHz-only transmitters never
                // send an SSID. Borrow one from any member that has it, and
                // show the strongest member's signal rather than the lead's
                // (the lead can be the weaker radio of the pair). data-mac
                // and the action buttons still come from the real `lead`.
                const ssidMember = u.members.find(function (m) { return m.ssid; });
                const strongestRssi = Math.max.apply(null, u.members.map(function (m) { return Number(m.rssi) || -999; }));
                const leadForRow = Object.assign({}, lead, {
                    ssid: lead.ssid || (ssidMember ? ssidMember.ssid : ''),
                    rssi: strongestRssi
                });
                // A hunt holds the group open on its own; the toggle button
                // would do nothing while that's true (open is already forced
                // true), so don't offer a control that has no effect.
                const extraHtml = (hunted ? '' :
                        '<div class="scope-actions"><button class="scope-act" data-act="expand" data-group="' + esc(u.key) + '">' +
                        (open ? '\u25be Hide radios' : '\u25b8 Show ' + u.members.length + ' radios') + '</button></div>') +
                    (open ? '<div class="group-members">' + u.members.map(function (m) {
                        const mc = catOf(m);
                        return '<div class="group-member">' + bandChip(m.ch) +
                            ' <span class="mono">' + esc(m.mac) + '</span> \u00b7 <span class="mono">' + esc(m.rssi) + ' dBm</span>' +
                            actionRow(m, mc) + '</div>';
                    }).join('') + '</div>' : '');
                return rowHtml(leadForRow, extraBadges, extraHtml, true, hunted);
            }
            const units = groupSiblings(rows);
            list.innerHTML = (radio === 'WiFi' && wifiRole === 'any')
                ? networksHtml(units, unitHtml) : units.map(unitHtml).join('');
        }

        // The Wi-Fi view groups units by network: an AP by its own SSID, a
        // client by the SSID the board resolved for it (net). In a rental the
        // thing worth seeing is a network made of cameras, not one camera row
        // among sixty. Headers start closed; the hunted unit's network is held
        // open. ponytail: no AP/client sub-order or per-network channel yet.
        let expandedNets = new Set();   // network names opened; memory only
        // Every network a unit belongs to: one access point box often serves
        // several SSIDs (the bench Ubiquiti carries DaVinci and Frida), and it
        // belongs under each of them.
        function netsOf(u) {
            const names = [];
            u.members.forEach(function (m) {
                const n = m.ap === 1 ? m.ssid : m.net;
                if (n && names.indexOf(n) < 0) names.push(n);
            });
            return names.length ? names : [''];
        }
        function networksHtml(units, unitHtml) {
            const nets = new Map();
            units.forEach(function (u) {
                netsOf(u).forEach(function (k) {
                    if (!nets.has(k)) nets.set(k, []);
                    nets.get(k).push(u);
                });
            });
            const isHunted = function (u) {
                return !!huntMac && u.members.some(function (m) { return String(m.mac).toUpperCase() === huntMac.toUpperCase(); });
            };
            return Array.from(nets.entries())
                // Named first, then by name. Never by count: counts change every
                // push and the headers swapped places while you read them.
                .sort(function (a, b) { return (!a[0]) - (!b[0]) || a[0].localeCompare(b[0]); })
                .map(function (e) {
                    const k = e[0], us = e[1];
                    const aps = us.filter(function (u) { return u.members.some(function (m) { return m.ap === 1; }); }).length;
                    const rest = us.length - aps;
                    const cams = us.filter(function (u) { return u.members.some(cameraMaker); }).length;
                    const sub = [aps ? aps + (aps > 1 ? ' APs' : ' AP') : '',
                                 rest ? rest + (rest > 1 ? ' clients' : ' client') : '',
                                 cams ? cams + ' from camera makers' : ''].filter(Boolean).join(' · ');
                    const open = expandedNets.has(k) || us.some(isHunted);
                    return '<button class="scope-act net-head' + (open ? ' on' : '') + '" data-act="net" data-net="' + esc(k) + '">' +
                        (open ? '▾ ' : '▸ ') + (k ? esc(k) : 'No network name') +
                        '<span class="net-sub">' + sub + '</span></button>' +
                        (open ? us.map(unitHtml).join('') : '');
                }).join('');
        }

        // ---- Hunt / Ring ----------------------------------------------------
        // Hunt is the one thing the app can change about firmware behaviour: the
        // device's buzzer becomes an RSSI-driven Geiger clicker for that MAC so
        // you can physically walk it down. Detection never stops meanwhile.
        let huntMac = '';
        // Wi-Fi channel the board's hopper is locked to, 0 = sweeping. Painted
        // only from the push's "lock" (absent = sweeping); the board never
        // persists it, so a reboot or a fresh board reads 0.
        let lockCh = 0;
        let expandedGroups = new Set();   // group keys the user opened; in memory only
        let foxhuntMode = false;      // filter off: list everything, hunt anything
        // A push already in flight when you tap still carries the old scan_all,
        // and adopting it flipped the button back for a frame. Local intent
        // wins briefly; after that the device is the authority again, so a
        // write that never landed still repaints the truth.
        let filterPendingUntil = 0;
        // Signal strength for the locked target over the last ~40 samples. In
        // memory, cleared when the hunt stops or the link drops. It is a signal
        // trace, not a track -- there is no position in it.
        let huntTrace = [];
        const HUNT_TRACE_MAX = 40;

        function currentHuntMac() { return huntMac; }

        // ---- Label picker (hunt panel) ----
        function saveLabelFor(mac, name, icon) {
            name = String(name || '').trim().slice(0, 32);
            if (!name) return false;
            labelsCache[String(mac).toUpperCase()] = { name: name, icon: LABEL_ICONS.indexOf(icon) >= 0 ? icon : 'other' };
            savePins();
            return true;
        }
        function removeLabelFor(mac) {
            delete labelsCache[String(mac).toUpperCase()];
            savePins();
        }
        let labelPick = '';
        function paintLabelIcons() {
            document.querySelectorAll('[data-label-icon]').forEach(b =>
                b.classList.toggle('on', b.dataset.labelIcon === labelPick));
        }
        function openLabel() {
            if (!huntMac) return;
            const cur = labelsCache[huntMac.toUpperCase()];
            document.getElementById('label-name').value = cur ? cur.name : '';
            document.getElementById('label-remove').hidden = !cur;
            labelPick = cur ? cur.icon : '';
            paintLabelIcons();
            document.getElementById('label-modal').classList.add('active');
            setTimeout(() => document.getElementById('label-name').focus(), 100);
        }
        function closeLabel() { document.getElementById('label-modal').classList.remove('active'); }
        function saveLabel() {
            if (!saveLabelFor(huntMac, document.getElementById('label-name').value, labelPick)) {
                showToast('Give it a name first', 'info'); return;
            }
            closeLabel(); renderFoxhunt(); renderScope();
        }
        function removeLabel() {
            removeLabelFor(huntMac);
            closeLabel(); renderFoxhunt(); renderScope();
        }
        document.addEventListener('click', (e) => {
            const b = e.target.closest && e.target.closest('[data-label-icon]');
            if (!b) return;
            labelPick = b.dataset.labelIcon;
            paintLabelIcons();
        });

        // Only append when the sample is actually new, so standing still doesn't
        // fill the trace with duplicates of one reading. Fed by both the 1 Hz
        // push and the 4 Hz hunt frame.
        function pushHuntSample(rssi, ts) {
            const last = huntTrace.length ? huntTrace[huntTrace.length - 1] : null;
            if (last && last.ts === ts) return;
            huntTrace.push({ rssi: Number(rssi), ts: ts });
            if (huntTrace.length > HUNT_TRACE_MAX) huntTrace.shift();
        }

        function toggleFoxhunt() {
            if (!connectionType) { showToast('Connect the device first', '…'); return; }
            foxhuntMode = !foxhuntMode;
            // Listing only. The buzzer stays gated by the firmware's alert
            // threshold either way, so turning the filter off shows you every
            // phone in the room without beeping at a single one.
            sendCommand({ scan_all: foxhuntMode });
            filterPendingUntil = Date.now() + 1500;
            paintFilter();
            // The radio strip is always on screen and its choice is yours, not
            // the filter's — it used to appear and reset with foxhunt mode.
            if (!foxhuntMode && huntMac) stopHunt();
            showToast(foxhuntMode ? 'Showing every device the board tracks'
                                  : 'Showing matches only',
                      foxhuntMode ? '\u25ce' : '\u25c9');
            renderScope();
        }

        // Lit means filtering, which is the normal state. It used to be lit
        // when the filter was OFF and read "Filter: matches" unlit, backwards.
        // With nothing connected the board's filter is unknown, so it shows
        // "—" like Alerts rather than a confident "On".
        function paintFilter() {
            const btn = document.getElementById('btn-foxhunt');
            if (!btn) return;
            if (!connectionType) {
                btn.classList.remove('on', 'off');
                btn.textContent = '—';
                return;
            }
            // The toggle standard: name the thing, show its state. On means
            // filtering (matches only), so foxhuntMode -- filter OFF -- is unlit.
            btn.classList.toggle('on', !foxhuntMode);
            btn.classList.toggle('off', foxhuntMode);
            btn.textContent = foxhuntMode ? 'Filter: Off' : 'Filter: On';
        }

        function huntTarget(mac) {
            const same = huntMac && huntMac.toUpperCase() === String(mac).toUpperCase();
            if (same) { stopHunt(); return; }
            huntMac = String(mac);
            huntTrace = [];
            sendCommand({ hunt: huntMac });
            showToast('Locked on \u2014 follow the beeps', '\u25c9');
            renderScope();
            // You locked on from halfway down a long list; the instrument is at
            // the top of it. Bring it to you -- the hunted card is pinned
            // directly beneath, so both land on screen together.
            const fox = document.getElementById('fox');
            if (fox && fox.scrollIntoView) fox.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }

        // A deliberate tap on a row button, never chained off a system dialog.
        // Painted only from the CMD:CFG echo, like every device-owned setting.
        function ignoreTarget(mac) {
            const m = liveMatches[mac] || {};
            const what = m.rule || m.name || 'this device';
            if (!confirm('Ignore ' + what + ' ' + mac + '? It will still be listed, but won\'t beep.')) return;
            sendCommand({ ignore: mac });
        }
        function paintIgnoreList() {
            const n = document.getElementById('ignore-count');
            const el = document.getElementById('ignore-list');
            if (n) n.textContent = '(' + ignoredMacs.size + '/' + IGNORE_MAX + ')';
            if (!el) return;
            el.innerHTML = ignoredMacs.size
                ? [...ignoredMacs].map(([mac, c]) => '<button class="ctrl-btn" data-unignore="' + esc(mac) + '">'
                    + esc(LOG_CATS[c] || 'Device') + ' ' + esc(mac) + ' ✕</button>').join('')
                : (connectionType
                    ? '<p class="set-note">None. Ignore a device from its row on the Sweep screen.</p>'
                    : '<p class="set-note">Connect the board to see its list.</p>');
        }

        function stopHunt() {
            huntMac = '';
            huntTrace = [];
            sendCommand({ hunt: '' });   // "" clears; see ble_serial.cpp
            showToast('Hunt stopped', '\u25cb');
            renderScope();
        }

        // The foxhunt instrument. Big enough to read at arm's length, because
        // you are meant to be walking and listening to the device, not staring
        // at the phone.
        function renderFoxhunt() {
            const panel = document.getElementById('fox');
            if (!panel) return;
            if (!huntMac) { panel.style.display = 'none'; return; }
            panel.style.display = 'block';

            const m = liveMatches[huntMac] ||
                      liveMatches[Object.keys(liveMatches).find(function (k) {
                          return k.toUpperCase() === huntMac.toUpperCase();
                      })];

            const nameEl  = document.getElementById('fox-name');
            const macEl   = document.getElementById('fox-mac');
            const rssiEl  = document.getElementById('fox-rssi');
            const trendEl = document.getElementById('fox-trend');
            const ringEl  = document.getElementById('fox-ring');
            if (macEl) macEl.textContent = huntMac;
            // Same rule as the row buttons: only a target the firmware heard
            // advertising Immediate Alert / Link Loss. An AirTag never rings.
            if (ringEl) ringEl.hidden = !(m && m.ring);
            // Labels only stick to an address that stays put.
            const labelEl = document.getElementById('fox-label');
            if (labelEl) {
                labelEl.hidden = !(m && stableMac(m));
                labelEl.textContent = labelsCache[huntMac.toUpperCase()] ? 'Edit label' : 'Label';
            }
            // Same test the firmware uses to pause its BLE scan for the hunt.
            const noteEl = document.getElementById('fox-note');
            if (noteEl) noteEl.hidden = !(m && m.protocol === 'WiFi');

            if (!m) {
                if (nameEl)  nameEl.textContent = 'Lost signal';
                if (rssiEl)  rssiEl.textContent = '--';
                if (trendEl) { trendEl.textContent = 'no signal'; trendEl.style.color = 'var(--ss-dim)'; }
                drawTrace();
                return;
            }

            const cat = catOf(m);
            const lab = labelOf(m);
            const own = m.name || m.rule || guessTitle(brandOf(m)) || cat.label;
            if (nameEl) nameEl.textContent = lab ? lab.name + (own ? ' · ' + own : '') : own;
            if (rssiEl) rssiEl.textContent = m.rssi;

            pushHuntSample(m.rssi, m.ts);

            // Warmer/colder from the last handful of samples against the ones
            // before them. 3 dB is roughly the smallest change worth acting on;
            // below that the reading is just multipath noise.
            if (trendEl) {
                const t = huntTrace.map(function (p) { return p.rssi; });
                if (t.length < 4) {
                    trendEl.textContent = 'reading\u2026';
                    trendEl.style.color = 'var(--ss-dim)';
                } else {
                    const avg = (a) => a.reduce(function (x, y) { return x + y; }, 0) / a.length;
                    // Last three samples against the three before them. At the
                    // hunt frame's 4 Hz that is ~1.5 s of history; the old
                    // 4-against-6 window was ~10 s at 1 Hz, which is why the
                    // screen read cold while the buzzer was already warming.
                    const delta = avg(t.slice(-3)) - avg(t.slice(-6, -3));
                    if (delta > 3)       { trendEl.textContent = 'warmer';  trendEl.style.color = 'var(--ss-live)'; }
                    else if (delta < -3) { trendEl.textContent = 'colder';  trendEl.style.color = 'var(--accent-amber)'; }
                    else                 { trendEl.textContent = 'holding'; trendEl.style.color = 'var(--ss-dim)'; }
                }
            }
            drawTrace();
        }

        function drawTrace() {
            const cv = document.getElementById('fox-trace');
            if (!cv || !cv.getContext) return;
            const dpr = window.devicePixelRatio || 1;
            const w = cv.clientWidth, h = cv.clientHeight;
            if (!w || !h) return;
            if (cv.width !== w * dpr || cv.height !== h * dpr) {
                cv.width = w * dpr; cv.height = h * dpr;
            }
            const ctx = cv.getContext('2d');
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, w, h);

            // Baseline so an empty trace still reads as an instrument at rest
            // rather than a broken element.
            ctx.strokeStyle = 'rgba(140,170,210,0.18)';
            ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(0, h - 0.5); ctx.lineTo(w, h - 0.5); ctx.stroke();
            if (huntTrace.length < 2) return;

            const step = w / (HUNT_TRACE_MAX - 1);
            const y = (r) => h - 2 - rssiFrac(r) * (h - 4);
            const x0 = w - (huntTrace.length - 1) * step;

            ctx.beginPath();
            huntTrace.forEach(function (p, i) {
                const x = x0 + i * step;
                if (i === 0) ctx.moveTo(x, y(p.rssi)); else ctx.lineTo(x, y(p.rssi));
            });
            ctx.strokeStyle = cssColor('var(--ss-cat-tracker)');
            ctx.lineWidth = 2;
            ctx.lineJoin = 'round';
            ctx.stroke();

            ctx.lineTo(x0 + (huntTrace.length - 1) * step, h);
            ctx.lineTo(x0, h);
            ctx.closePath();
            ctx.fillStyle = cssColor('var(--ss-cat-tracker)');
            ctx.globalAlpha = 0.14;
            ctx.fill();
            ctx.globalAlpha = 1;
        }

        function ringTarget(mac) {
            sendCommand({ ring: String(mac) });
            showToast('Ringing\u2026', 'bell');
        }

        // Delegated, because a MAC is device-supplied text and must never be
        // interpolated into an onclick string.
        document.addEventListener('click', function (ev) {
            if (!ev.target || !ev.target.closest) return;
            // Must match the band-strip markup in index.html. This selector
            // was left pointing at the old '#lens-row .lens-tab' when the tabs
            // were rebuilt as '#bands .band', which silently made every tab
            // dead: no error, no visual difference, just nothing happening.
            const tab = ev.target.closest('#bands .band');
            if (tab) { setLens(tab.getAttribute('data-lens')); return; }
            const rt = ev.target.closest('#radios .radio-tab');
            if (rt) { setRadioChip(rt.getAttribute('data-radio')); return; }
            const lm = ev.target.closest('#led-modes .radio-tab');
            if (lm) { setLed(Number(lm.getAttribute('data-led'))); return; }
            const bri = ev.target.closest('#bri-modes .radio-tab');
            if (bri) { setBri(Number(bri.getAttribute('data-bri'))); return; }
            const vm = ev.target.closest('#sound-modes .radio-tab[data-vol]');
            if (vm) { setVol(Number(vm.getAttribute('data-vol'))); return; }
            const tc = ev.target.closest('#theme-modes .theme-chip');
            if (tc) { setTheme(Number(tc.getAttribute('data-theme'))); return; }
            const bm = ev.target.closest('#band-modes .radio-tab');
            if (bm) { setBand(Number(bm.getAttribute('data-band'))); return; }
            const sm = ev.target.closest('#sound-modes .radio-tab[data-sound]');
            if (sm) { setSound(sm.getAttribute('data-sound') === '1'); return; }
            const eg = ev.target.closest('#egg-scenes .radio-tab');
            if (eg) { setEggAsk(Number(eg.getAttribute('data-egg'))); return; }
            // Three taps on the logo inside 1.5 s. Anything slower is someone
            // adjusting their grip, so the counter resets rather than
            // accumulating stray taps over a whole session.
            const br = ev.target.closest('#brand');
            if (br) {
                const now = Date.now();
                eggTaps = (now - eggLastTap < 1500) ? eggTaps + 1 : 1;
                eggLastTap = now;
                if (eggTaps >= 3) { eggTaps = 0; openEgg(); }
                return;
            }
            const act = ev.target.closest('.scope-act');
            if (!act) {
                // A tap anywhere else on an expandable row opens or closes it.
                const row = ev.target.closest('.scope-row[data-expand]');
                if (!row) return;
                const k = String(row.getAttribute('data-expand')).toUpperCase();
                if (expandedRows.has(k)) expandedRows.delete(k); else expandedRows.add(k);
                listHoldUntil = 0;
                renderScope();
                return;
            }
            listHoldUntil = 0;   // the tap landed; let its own re-render through
            if (act.getAttribute('data-act') === 'expand') {
                const g = act.getAttribute('data-group');
                if (expandedGroups.has(g)) expandedGroups.delete(g); else expandedGroups.add(g);
                renderScope();
                return;
            }
            if (act.getAttribute('data-act') === 'net') {
                const k = act.getAttribute('data-net');
                if (expandedNets.has(k)) expandedNets.delete(k); else expandedNets.add(k);
                renderScope();
                return;
            }
            if (act.getAttribute('data-act') === 'lock') {
                const c = Number(act.getAttribute('data-ch'));
                setChanLock(c === lockCh ? 0 : c);
                return;
            }
            const mac = act.getAttribute('data-mac');
            if (act.getAttribute('data-act') === 'hunt') huntTarget(mac);
            else if (act.getAttribute('data-act') === 'ring') ringTarget(mac);
            else if (act.getAttribute('data-act') === 'ignore') ignoreTarget(mac);
            else if (act.getAttribute('data-act') === 'unignore') sendCommand({ unignore: mac });
        });

        // =====================================================================
        //  Live map. Live ONLY.
        // =====================================================================
        // The map came back; the trail it used to come with did not. Rules that
        // hold here, and the reason each one exists:
        //
        //   * ONE-SHOT position only (getFix), never watchPosition. A passive
        //     position watch is a location history in RAM, and a location
        //     history is the thing this whole redesign exists to not have.
        //   * No breadcrumb polyline. Same reason.
        //   * No offline tile cache. Cached tiles persist on disk and record
        //     which areas you downloaded -- a weak trail, but a real one.
        //   * Nothing here is written to storage, and it all clears on
        //     disconnect along with liveMatches.
        //
        // What gets drawn:
        //   * You: a small dot at your last fix.
        //   * Drones: a solid marker at their DECODED coordinate. That number is
        //     real -- the aircraft broadcast it.
        //   * Everything else: a dashed circle of RSSI-estimated radius around
        //     YOU. Deliberately not a marker, because we do not know where the
        //     thing is; we only know roughly how far. A pin would be a lie.
        //   * Saved pins: only once unlocked. Detecting never asks for the PIN.
        let map = null, meLayer = null, liveLayer = null, pinLayer = null;
        let mapFix = null;   // {lat, lng, acc} -- last one-shot fix, memory only

        // Very rough log-distance path loss. Good enough to say "close" vs "far"
        // and nothing more, which is exactly what the dashed ring claims.
        // ponytail: fixed exponent; add a calibration knob if it reads badly in
        // the field, since real environments vary far more than this model does.
        function rssiMeters(rssi) {
            const r = Number(rssi);
            if (!isFinite(r)) return 100;
            const m = Math.pow(10, (-59 - r) / 20);
            return Math.max(5, Math.min(400, m * 10));
        }

        function initMap() {
            if (map || !window.L) return;
            const el = document.getElementById('map');
            if (!el) return;
            map = window.L.map(el, { zoomControl: true, attributionControl: true })
                    .setView([0, 0], 2);
            // Standard OSM tiles, darkened in CSS rather than a ready-made dark
            // basemap: CARTO's dark_all now returns "API KEY REQUIRED" stamped
            // across every tile, and a detector should not depend on a keyed
            // service to draw a map at all.
            window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
                maxZoom: 19,
                attribution: '&copy; OpenStreetMap contributors'
            }).addTo(map);
            meLayer   = window.L.layerGroup().addTo(map);
            liveLayer = window.L.layerGroup().addTo(map);
            pinLayer  = window.L.layerGroup().addTo(map);
            recenterMap();
        }

        async function recenterMap() {
            try {
                const fix = await getFix();
                mapFix = { lat: fix.lat, lng: fix.lng, acc: fix.acc };
                if (map) map.setView([mapFix.lat, mapFix.lng], 16);
                renderScope();
            } catch (e) {
                showToast('No location fix available', '!');
            }
        }

        // Permanent labels: the layers are rebuilt every push, which closes a
        // popup within a second, so an unlabelled dot could never say what it was.
        const MAP_LABEL = { permanent: true, direction: 'right', offset: [8, 0], className: 'map-label' };

        function renderMap(rows) {
            if (!map || !window.L) return;
            const live = cssColor('var(--ss-live)');
            meLayer.clearLayers();
            liveLayer.clearLayers();

            if (mapFix) {
                window.L.circleMarker([mapFix.lat, mapFix.lng], {
                    radius: 6, color: live, fillColor: live, fillOpacity: 0.9, weight: 2
                }).addTo(meLayer).bindPopup('You').bindTooltip('You', MAP_LABEL);
                if (mapFix.acc) {
                    window.L.circle([mapFix.lat, mapFix.lng], {
                        radius: mapFix.acc, color: live, weight: 1, opacity: 0.3, fill: false
                    }).addTo(meLayer);
                }
            }

            let ringed = 0;
            for (const m of rows) {
                const cat = catOf(m);
                const color = cssColor(cat.color);   // Leaflet writes SVG attributes: no var()
                const title = esc(m.name || m.rule || cat.label);
                const label = ico(cat.icon) + ' ' + title;
                if (m.lat != null && m.lng != null) {
                    // A real, broadcast coordinate: it gets a real marker.
                    window.L.circleMarker([m.lat, m.lng], {
                        radius: 8, color: color, fillColor: color, fillOpacity: 0.85, weight: 2
                    }).addTo(liveLayer).bindPopup(ico(cat.icon) + ' ' + title + '<br>' + esc(m.mac))
                      .bindTooltip(label, MAP_LABEL);
                    if (m.opLat != null && m.opLng != null) {
                        window.L.circleMarker([m.opLat, m.opLng], {
                            radius: 6, color: color, fillColor: cssColor('var(--ss-bg)'), fillOpacity: 0.6, weight: 2
                        }).addTo(liveLayer).bindPopup('Operator of ' + title).bindTooltip('Pilot', MAP_LABEL);
                    }
                } else if (mapFix) {
                    // Distance only. Dashed, unfilled, centred on you -- it must
                    // never read as "the thing is here".
                    window.L.circle([mapFix.lat, mapFix.lng], {
                        radius: rssiMeters(m.rssi), color: color, weight: 1.5,
                        dashArray: '6 6', fill: false, opacity: 0.8
                    }).addTo(liveLayer).bindPopup(ico(cat.icon) + ' ' + title + '<br>' + esc(m.mac) +
                        '<br>within ~' + Math.round(rssiMeters(m.rssi)) + ' m (signal strength only)');
                    ringed++;
                }
            }

            renderMapPins();

            const note = document.getElementById('map-note');
            if (note) {
                // Prose on one line, the button on the next: inline, the ring count
                // wrapped onto the button's line and read as a stray word.
                note.innerHTML = '<div>' + (mapFix ? '' : 'No fix yet. ') +
                    'Solid markers are broadcast coordinates (drones). ' +
                    'Dashed rings are distance-from-you estimates from signal strength \u2014 ' +
                    'not locations.' + (ringed ? ' ' + ringed + (ringed === 1 ? ' ring.' : ' rings.') : '') + '</div>' +
                    '<div style="margin-top:6px"><button class="scope-act" onclick="recenterMap()">\u27f3 Recenter</button>' +
                    (pinsCache.length ? '' : ' <span style="opacity:0.7">Saved pins appear once unlocked.</span>') + '</div>';
            }
        }

        // Saved pins overlay the live map.
        // Redrawn only when the pins change: renderMap runs every 1.5 s, and
        // clearing the layer each time closed a pin's popup before it could be read.
        // ponytail: JSON of the whole list per repaint; fine for tens of pins.
        let pinsDrawn = '';
        function renderMapPins() {
            if (!pinLayer || !window.L) return;
            const drawn = JSON.stringify(pinsCache);
            if (drawn === pinsDrawn) return;
            pinsDrawn = drawn;
            pinLayer.clearLayers();
            for (const pin of pinsCache) {
                if (pin.lat == null || pin.lng == null) continue;
                const cat = categoryOf(pin.category || pin.rule);
                // Never Leaflet's plain marker: its default PNG icon 404s under Vite and
                // shows a broken image. A dot like every other marker, with a
                // thick light ring so a saved pin never reads as a live drone.
                window.L.circleMarker([pin.lat, pin.lng], {
                    radius: 7, color: cssColor('var(--ss-text)'), fillColor: cssColor(cat.color),
                    fillOpacity: 0.9, weight: 3
                }).addTo(pinLayer)
                    .bindPopup(ico('pin') + ' ' + esc(pin.name || pin.rule || cat.label) +
                               '<br>' + esc(pin.mac) +
                               '<br>' + esc(new Date(pin.ts).toLocaleString()));
            }
        }

        // Repaint on a timer so stale rows fade even when no new data arrives.
        setInterval(renderScope, 1500);
        // Paint the resting state immediately: an unpainted status strip looks
        // like a hung app, and the resting state ("nothing connected, location
        // off, not recording") is the honest answer on first load.
        if (typeof document !== 'undefined' && document.addEventListener) {
            document.addEventListener('DOMContentLoaded', function () {
                renderStatusStrip();
                renderScope();
            });
        }

        // =====================================================================
        //  Incoming telemetry
        // =====================================================================
        // BLE notifications are unacknowledged, and a telemetry push is split
        // across many of them. Lose one chunk and the reassembled line is
        // truncated JSON, so the whole second's data is discarded -- which looks
        // exactly like "the device found nothing". Count it and show it, rather
        // than logging to a console nobody has open on a phone.
        let rxDropped = 0;
        let rxOk = 0;

        function processIncomingData(dataStr) {
            // Capture data lines are raw base64, not JSON, and come fast -- route
            // them straight to the file writer before the JSON parser sees them.
            if (capturing && dataStr.charCodeAt(0) === 67 /* 'C' */ && dataStr.startsWith('CAP:')) {
                capAppend(dataStr.slice(4));
                capIngestUsbLine(dataStr.slice(4));
                return;
            }
            // Alert-log readback payload, same shape as CAP: -- raw base64, not
            // JSON, so route it before the parser. Only while a read is running.
            if (logRx && dataStr.charCodeAt(0) === 76 /* 'L' */ && dataStr.startsWith('LOG:')) {
                try { logRx.recs.push(unb64(dataStr.slice(4))); } catch (e) {}
                logRx.arm();
                return;
            }
            // Card download payload (SDF: base64), only while a download runs.
            if (sdRx && dataStr.charCodeAt(0) === 83 /* 'S' */ && dataStr.startsWith('SDF:')) {
                // A line that will not decode is counted, never dropped quietly:
                // the page's done frame checks the byte count and re-asks.
                try { const b = unb64(dataStr.slice(4)); sdRx.parts.push(b); sdRx.pageBytes += b.length; }
                catch (e) { sdRx.bad++; }
                sdRx.arm();
                return;
            }
            try {
                const data = JSON.parse(dataStr);
                rxOk++;
                // A PIN-locked board sends this and nothing else until we prove
                // ourselves.
                if (data.locked) { onBoardLocked(data); return; }
                if (typeof data.ota === 'string') { onOta(data); return; }   // CFG's "ota" is a boolean
                if (data.pair) { lastPair = data.pair; return; }   // reply to CMD:PAIR
                if (data.pinerr) { lastPinErr = data.pinerr; return; }
                // Capture progress / completion frame ({"cap":{...}}).
                if (data.cap) { capOnFrame(data.cap); return; }
                // Alert-log readback header / done frame ({"logrd":{...}}).
                if (data.logrd) { handleLogFrame(data.logrd); return; }
                if (data.sdls) { handleSdList(data.sdls); return; }
                if (data.sdget) { handleSdGet(data.sdget); return; }
                if (data.sdrm) { if (data.sdrm.err) showToast('Delete failed: ' + data.sdrm.err, '✕'); return; }
                // Ring result: the firmware reports whether the write landed.
                if (typeof data.ring === 'string' && 'ok' in data) {
                    showToast(data.ok ? 'Ring landed — listen for it'
                                      : 'Ring failed — out of range or not ringable',
                              data.ok ? 'bell' : 'alert');
                    return;
                }
                // The 4 Hz hunt frame: one target, one number, and deliberately
                // NOT a renderScope() -- rebuilding the list four times a second
                // would put the rows back to moving under your thumb, which is
                // the thing this whole path exists to stop.
                if ('hunt_rssi' in data) {
                    const hm = liveMatches[data.hunt] ||
                               liveMatches[Object.keys(liveMatches).find(function (k) {
                                   return k.toUpperCase() === String(data.hunt).toUpperCase();
                               })];
                    const now = Date.now();
                    if (hm) { hm.rssi = data.hunt_rssi; hm.ts = now; }
                    pushHuntSample(data.hunt_rssi, now);
                    try { renderFoxhunt(); } catch (e) { console.warn('foxhunt render failed:', e); }
                    return;
                }
                // The device is the authority on its own state. Both flags
                // persist in NVS (sweep-st), so a board that ran headless
                // comes back still hunting or still unfiltered -- the app has
                // to adopt what the telemetry says in either direction rather
                // than assume defaults. Adopted BEFORE rendering: the other
                // order drew one push under the old filter, which left stale
                // unmatched rows (with Hunt buttons) up until the next push.
                if ('targets' in data) syncDeviceState(data);
                if (data.targets) {
                    ingestTargets(data.targets);
                    checkPhoneAlerts();
                    renderScope();
                }
                if (data.cfg) {
                    cfgSeen = true;
                    applyConfigToSettings(data);
                    // A board that has been running headless may already be
                    // hunting something or have its filter off. Adopt that on
                    // connect rather than waiting for the first push.
                    syncDeviceState(data);
                }
                // Reply to CMD:SIGS. Carries neither `targets` nor `cfg`.
                if (Array.isArray(data.signatures)) setSigUi(data.signatures);
            } catch (e) {
                // Only a line that looks like JSON is a lost update. Opening the
                // cable resets the board, and its boot banner ("ESP-ROM:...",
                // "rst:0x15 ...") used to count as dropped telemetry: the badge
                // read "29% of updates lost" right after a clean connect.
                if (dataStr.indexOf('"') === -1) return;
                rxDropped++;
                console.warn('Data parse error (dropped ' + rxDropped + ' of ' +
                             (rxDropped + rxOk) + '):', e);
            }
        }

        // =====================================================================
        //  Environment capture (USB only): raw packet log to a phone file.
        // =====================================================================
        // The detector reports only what it already judged interesting. To find
        // an UNKNOWN signature -- e.g. a Flock camera on a randomized MAC that
        // carries only the weak Lite-On IE, which never clears the alert gate --
        // you need the raw air, not the detector's verdict. The board streams
        // base64 "CAP:" lines over USB; we append them to a file on the phone,
        // then pull it to a PC and run analyze-capture.py. BLE NUS is far too
        // slow for this, so capture is USB/SERIAL only. This is NOT a passive
        // trail: nothing is written unless the user starts a capture.
        let capturing = false;
        let capFileName = null;
        let capBuf = '';              // accumulates CAP lines between file flushes
        let capFlushTimer = null;
        // ponytail: no duration picker (user, 2026-12-02). Stop ends a capture;
        // the hour only bounds a forgotten one, since the detector is paused.
        let capReqSecs = 3600;
        let capToSd = false;          // this capture is being written to the board's SD card
        let capSdFile = null;         // the card file name, from the started ack
        let capStat = { wifi: 0, ble: 0, drops: 0, remain: 0 };
        let capWriteFailed = false;
        let capWakeLock = null;       // keep the screen on during a capture

        // A capture streams a flood of USB data; if the screen turns off Android
        // backgrounds the WebView and the capture dies with nothing saved. A
        // screen wake lock keeps the page foreground for the duration. The lock
        // is auto-released when the page hides, so re-acquire when it returns.
        // The cable holds it too, for the whole connection (cableWake, set by
        // setHostKeepalive): with the screen off the USB stream stalls and the
        // live list goes stale, capture or not.
        let cableWake = false;
        async function capAcquireWake() {
            try { if (navigator.wakeLock && !capWakeLock) capWakeLock = await navigator.wakeLock.request('screen'); }
            catch (e) {}
        }
        function capReleaseWake() {
            if (cableWake) return;   // a capture ending must not drop the cable's hold
            try { if (capWakeLock) { capWakeLock.release(); capWakeLock = null; } } catch (e) {}
        }
        document.addEventListener('visibilitychange', () => {
            // The OS drops the lock on hide without telling us; forget it so we re-request.
            if (document.visibilityState !== 'visible') { capWakeLock = null; return; }
            if (capturing || cableWake || updOn) capAcquireWake();
        });

        function capNativeFs() {
            return !!(window.CapFilesystem && window.CapDirectory && window.CapEncoding);
        }
        function capIsUsb() {
            return connectionType === 'USB' || connectionType === 'SERIAL';
        }
        function capStamp(at) {
            const d = at || new Date(), p = n => String(n).padStart(2, '0');
            return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
                   p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
        }

        // REC chip: elapsed since this page saw the board's started ack; a
        // capture adopted mid-run (no ack seen) shows what the board has left.
        let capStartedAt = null;
        function capClock(startedAt, remain) {
            const mmss = t => Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
            return startedAt ? mmss(Math.max(0, Math.floor((Date.now() - startedAt) / 1000))) : mmss(remain || 0) + ' left';
        }
        // What to capture: a device picked from Sweep (long-press -> Capture)
        // and/or a channel from the Lock sheet. Applied when the board says the
        // capture started (a lock needs a running capture). Memory only.
        let capTarget = null;   // { mac, ch, label }
        function capSetTarget(t) { capTarget = t && (t.mac || t.ch) ? t : null; paintCapTarget(); }
        function capApplyTarget() {
            const t = capTarget;
            capTarget = null;
            if (!t) return;
            if (t.ch) sendCommand({ raw: 'CMD:CAP:CH:' + t.ch });
            if (t.mac && liveCap) { liveCap.focus = ''; capSetFocus(t.mac); }
            paintCapTarget();
        }
        function paintCapTarget() {
            const el = document.getElementById('cap-target');
            if (!el) return;
            const t = capTarget;
            const btn = document.getElementById('cap-start-btn');
            if (btn) btn.textContent = '◉ Capture ' + (!t ? 'everything' : t.mac ? (t.label || t.mac) : 'channel ' + t.ch);
            el.innerHTML = !t ? 'Target: <b>everything</b>'
                : 'Target: <b>' + esc(t.label || t.mac || 'channel ' + t.ch) + '</b>' +
                  (t.mac && t.label !== t.mac ? ' <span class="cap-legend">' + esc(t.mac) + '</span>' : '') +
                  (t.ch && (t.mac || t.label) ? ' · ch ' + t.ch : '') + ' <button class="cap-chip on" onclick="capSetTarget(null)">clear</button>';
        }
        // The channels the board actually hops (mode_capture's hop list): the
        // S3 1-11; the C5 by its band setting (c5_radio.h c5BuildHop).
        function capLockChannels(band) {
            const g24 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], g5 = [36, 40, 44, 48, 149, 153, 157, 161, 165];
            if (band === null || band === undefined) return g24;
            return (band === 2 ? [] : g24).concat(band === 1 ? [] : g5);
        }
        function openLockSheet() {
            const cur = capturing ? (liveCap && liveCap.lock) || 0 : (capTarget && capTarget.ch) || 0;
            document.getElementById('lock-grid').innerHTML = [0].concat(capLockChannels(bandId)).map(c =>
                '<button class="ctrl-btn' + (c === cur ? ' on' : '') + '" data-lockch="' + c + '">' + (c ? c : 'All') + '</button>').join('');
            document.getElementById('lock-modal').classList.add('active');
        }
        function pickLock(ch) {
            document.getElementById('lock-modal').classList.remove('active');
            if (capturing) { sendCommand({ raw: 'CMD:CAP:CH:' + ch }); return; }   // the echo paints it
            const t = capTarget || {};
            capSetTarget({ mac: t.mac || '', label: t.label || '', ch: ch });
        }
        document.addEventListener('click', e => {
            const b = e.target.closest && e.target.closest('#lock-grid [data-lockch]');
            if (b) pickLock(+b.dataset.lockch);
        });

        // Capture now lives inline on the Finder page; this just opens it.
        function openCapture() { openFinder(); }
        // "Done" on the finished-capture panel: reset back to the idle state
        // within the Finder page (does not close the page or stop anything).
        function closeCapture() {
            lastAnalysis = null;
            capSdFile = null;
            paintAnalysis();
            if (!capturing) { capStat = { wifi: 0, ble: 0, drops: 0, remain: capReqSecs }; }
            paintCapture();
            renderFinds();
        }

        function paintCapture() {
            const idle = document.getElementById('cap-idle');
            const run = document.getElementById('cap-running');
            const done = document.getElementById('cap-done');
            if (!idle) return;
            const appearing = capturing && run.style.display !== 'block';
            idle.style.display = capturing ? 'none' : 'block';
            run.style.display = capturing ? 'block' : 'none';
            // The page title and intro are not needed while capturing: put the
            // live screen at the top (user, 2026-12-02).
            if (appearing && run.scrollIntoView) run.scrollIntoView({ block: 'start' });
            done.style.display = 'none';
            const warn = document.getElementById('cap-usb-warn');
            const start = document.getElementById('cap-start-btn');
            const usbOk = capIsUsb() && capNativeFs();
            const cardOk = sdState === 1;
            if (warn) warn.style.display = (usbOk || cardOk) ? 'none' : 'block';
            const sdRow = document.getElementById('cap-to-sd-row');
            if (sdRow) sdRow.style.display = (usbOk && cardOk) ? 'block' : 'none';
            // The card is what a capture lands on, so say what the board has.
            const sdLine = document.getElementById('cap-sd-status');
            if (sdLine) sdLine.textContent = !connectionType || sdState === null ? '—'
                : sdState === 1 ? 'SD card' + (sdFree !== null ? ' · ' + (sdFree / 1024).toFixed(1) + ' GB free' : '')
                : sdState === 3 ? 'SD card full' : sdState === 2 ? 'SD card error' : 'No SD card';
            // Never disable Start: a disabled button swallows the tap, and then
            // nothing says why. startCapture() explains instead.
            if (capturing) {
                document.getElementById('cap-remain').textContent = capClock(capStartedAt, capStat.remain);
                capPaintLive(true);
            }
        }

        async function startCapture() {
            const usb = capIsUsb();
            const box = document.getElementById('cap-to-sd');
            // Over Bluetooth the card is the only place a capture can go.
            capToSd = sdState === 1 && (!usb || (box && box.checked));
            if (!usb && !capToSd) { showToast('Plug the board in by USB cable, or fit an SD card', '✕'); return; }
            if (!capToSd && !capNativeFs()) { showToast('File storage unavailable', '✕'); return; }
            // A phone hunting for WiFi keeps sending random-MAC probe requests
            // from right beside the board: the strongest random-MAC device in
            // the capture, which is exactly what a camera at the pole looks
            // like. Android won't let an app switch WiFi off, so ask. A phone
            // connected to WiFi probes far less, so skip the ask then.
            // ponytail: navigator.connection.type can't tell "WiFi off" from
            // "on but not connected", hence "is it off?" as a one-tap confirm.
            // Bluetooth is asked every time: the phones' own BLE adverts (Google
            // FEF3/FCF1 service data) land in every capture, WiFi connected or not.
            const phoneNet = (navigator.connection && navigator.connection.type) || 'unknown';
            // A card capture started over Bluetooth: that Bluetooth IS the
            // link, so asking for it off first would cut the start command.
            // The board keeps capturing to the card without the phone.
            const bleCard = capToSd && !usb;
            const radios = bleCard ? (phoneNet === 'wifi' ? '' : 'WiFi')
                         : phoneNet === 'wifi' ? 'Bluetooth' : 'WiFi and Bluetooth';
            const ask = radios
                ? (radios.indexOf(' and ') > 0 ? "Are " : "Is ") + radios + " off on every phone you're carrying?\n\n" +
                  "Phones broadcast nonstop and drown out what you're looking for. " +
                  "Mobile data is fine.\n\n"
                : "Phones broadcast nonstop and drown out what you're looking for.\n\n";
            const bleNote = bleCard
                ? "This phone's own Bluetooth will show up in the capture. For the cleanest " +
                  "capture, start it, then turn this phone's Bluetooth off or walk away: the " +
                  "board keeps capturing to the card.\n\n"
                : '';
            if (!confirm(ask + bleNote + "OK: start capturing\nCancel: not yet")) return;
            if (capToSd) {
                capFileName = null;
                capSdFile = null;
                capStat = { wifi: 0, ble: 0, drops: 0, remain: capReqSecs };
                liveCapReset(null, true);
                capturing = true;
                sendCommand({ raw: 'CMD:CAP:START:' + capReqSecs + (capToSd ? ':SD' : '') });
                capArmAck(false);
                showToast('Capturing to the card. You can walk away', '◉');
                paintCapture();
                return;
            }
            capFileName = 'signalsweep-capture-' + capStamp() + '.sscap';
            capBuf = '';
            capWriteFailed = false;
            capStat = { wifi: 0, ble: 0, drops: 0, remain: capReqSecs };
            const header = '#SSCAP v1 secs=' + capReqSecs + ' phone_net=' + phoneNet + ' t=' + new Date().toISOString() + '\n';
            try {
                await window.CapFilesystem.writeFile({
                    path: capFileName, data: header,
                    directory: window.CapDirectory.Documents,
                    encoding: window.CapEncoding.UTF8
                });
            } catch (e) {
                showToast('Could not create capture file', '✕');
                return;
            }
            liveCapReset(null, false);
            liveCap.bytes = header.length;
            capturing = true;
            capAcquireWake();   // keep the screen on so the OS can't kill the capture
            sendCommand({ raw: 'CMD:CAP:START:' + capReqSecs + (capToSd ? ':SD' : '') });
            capArmAck(false);
            capFlushTimer = setInterval(capFlush, 1000);
            showToast('Capturing — keep the board still', '◉');
            paintCapture();
        }

        function stopCaptureManual() {
            if (capturing) sendCommand({ raw: 'CMD:CAP:STOP' });
        }

        function capAppend(b64line) {
            capBuf += b64line + '\n';
            // Flush eagerly if the buffer gets large, so a crash loses little and
            // memory stays bounded in a dense environment.
            if (capBuf.length > 65536) capFlush();
        }
        async function capFlush() {
            if (!capBuf || capWriteFailed) return;
            const chunk = capBuf; capBuf = '';
            try {
                await window.CapFilesystem.appendFile({
                    path: capFileName, data: chunk,
                    directory: window.CapDirectory.Documents,
                    encoding: window.CapEncoding.UTF8
                });
            } catch (e) {
                capWriteFailed = true;
                showToast('Capture write failed — stopping', '✕');
                stopCaptureManual();
            }
        }

        // Start watchdog. A capture once sat at a full countdown with zero
        // counters and a header-only file: the board never answered, and
        // nothing on this side ever gave up. Any {"cap"} frame (the board acks
        // immediately) disarms it; silence gets one resend, then an abort.
        let capAckTimer = null;
        const CAP_STALL_MS = 6000;
        let capResent = false;
        function capArmAck(retried) {
            capResent = !!retried;
            clearTimeout(capAckTimer);
            capAckTimer = setTimeout(() => {
                if (!capturing) return;
                if (retried) { capAbort("The board didn't start the capture — reconnect and try again", true); return; }
                sendCommand({ raw: 'CMD:CAP:START:' + capReqSecs + (capToSd ? ':SD' : '') });
                capArmAck(true);
            }, 5000);
        }

        // End a capture that did not finish normally. deleteFile: the file holds
        // only its header, so keeping it would just add an empty survey.
        async function capAbort(msg, deleteFile) {
            // A card capture has no capFileName -- there is nothing on the phone
            // to delete or flush, and deleteFile:true here must not be handed to
            // CapFilesystem with a null path.
            if (capToSd) {
                capturing = false;
                clearTimeout(capAckTimer); capAckTimer = null;
                capReleaseWake();
                showToast(msg, '✕');
                paintCapture();
                sdListCaptures();   // show what did reach the card
                return;
            }
            capturing = false;
            clearTimeout(capAckTimer); capAckTimer = null;
            capReleaseWake();
            if (capFlushTimer) { clearInterval(capFlushTimer); capFlushTimer = null; }
            if (deleteFile) {
                capBuf = '';
                try { await window.CapFilesystem.deleteFile({ path: capFileName, directory: window.CapDirectory.Documents }); } catch (e) {}
            } else {
                await capFlush();
            }
            showToast(msg, '✕');
            paintCapture();
            renderFinds();
        }

        // Capture frames now ride BLE too: a phone that did not start this
        // capture (e.g. one begun over USB from a PC) can receive an unsolicited
        // frame, including a terminal error -- acting on it would delete a file
        // this session never opened. Only react while WE are capturing.
        // Every {"cap"} frame lands here. A card frame (it names its `file`) is
        // adopted even when this page is not capturing: that is the resume after
        // a dropped link, or a fresh page. A frame without `file` from a capture
        // we did not start stays ignored (it might delete a file we never opened).
        let capResumeTimer = null;
        function capOnFrame(cap) {
            if (cap.file && !cap.done && !cap.error && !('started' in cap)) {
                if (!capturing) {
                    capturing = true; capToSd = true; capSdFile = cap.file; capStartedAt = null;
                    capStat = { wifi: 0, ble: 0, drops: 0, remain: cap.remain || 0 };
                }
                if (!liveCap || liveCap.file !== cap.file) liveCapReset(cap.file, true);
            }
            if (capLinkLost) { capLinkLost = false; clearTimeout(capResumeTimer); capResumeTimer = null; }
            handleCapStat(cap);
            if (capturing) paintCapture();
        }
        // After a reconnect: if the capture finished while we were away, no
        // frame ever comes. Give it 6 s, then end the view with the card note.
        function capArmResume() {
            if (!capLinkLost) return;
            clearTimeout(capResumeTimer);
            capResumeTimer = setTimeout(() => {
                capResumeTimer = null;
                if (capLinkLost) { capLinkLost = false; capFinishSd(true); }
            }, 6000);
        }

        // A lock reply is proof of life but carries no counters: keep the stall
        // alarm armed exactly as a 1 Hz frame would.
        function capRearmStall() {
            clearTimeout(capAckTimer);
            capAckTimer = setTimeout(() => {
                if (capturing) capAbort(capToSd
                    ? 'The board stopped answering mid-capture. What reached the card is kept.'
                    : 'The board stopped answering mid-capture. The partial capture was kept.', false);
            }, CAP_STALL_MS);
        }

        function handleCapStat(cap) {
            if (!capturing) return;
            clearTimeout(capAckTimer); capAckTimer = null;
            // Lock replies carry no counters: never let them zero the tiles,
            // and a lock problem never ends a capture. The next 1 Hz frame
            // (under a second away) re-arms the stall watchdog.
            if (cap.lockerr) { showToast('Lock: ' + cap.lockerr, '✕'); capRearmStall(); return; }
            if ('lock' in cap && !('wifi' in cap)) {
                if (liveCap) { liveCap.lock = cap.lock || 0; capPaintLive(true); }
                capRearmStall();
                return;
            }
            // "busy" straight after our own resend is the board running the first
            // START (slow on a card with hundreds of files), not a failure.
            if (cap.error === 'busy' && capResent) { capResent = false; capRearmStall(); return; }
            if (cap.error) { capAbort('Capture: ' + cap.error, !capToSd); return; }
            // Stall watchdog: the board sends a frame every second. Silence
            // means it rebooted (C5 BT-controller assert) or hung (2026-10-14);
            // without this the timer froze with no error until a force-quit.
            if (!cap.done) capAckTimer = setTimeout(() => {
                if (capturing) capAbort(capToSd
                    ? 'The board stopped answering mid-capture. What reached the card is kept.'
                    : 'The board stopped answering mid-capture. The partial capture was kept.', false);
            }, CAP_STALL_MS);
            if ('started' in cap) { capStartedAt = Date.now(); if (cap.file) { capSdFile = cap.file; if (liveCap) liveCap.file = cap.file; } capApplyTarget(); return; }
            if (capTarget) capApplyTarget();   // the started notification was lost: apply on the first counter frame
            if (liveCap) {
                liveCap.lock = cap.lock || 0;
                liveCap.drops = cap.drops || 0;
                if (capToSd) capApplyCardFrame(cap);
            }
            capStat.wifi = cap.wifi || 0;
            capStat.ble = cap.ble || 0;
            capStat.drops = cap.drops || 0;
            capStat.remain = cap.remain || 0;
            if (cap.done) { if (capToSd) capFinishSd(); else capFinish(); return; }
            paintCapture();
        }

        // A card capture never touches the phone's storage: say where it is and
        // how to get it.
        // away: the capture ended while the link was down, so its final counts
        // never reached this phone; say so rather than show the pre-drop count.
        function capFinishSd(away) {
            capturing = false;
            capReleaseWake();
            capFileName = null;   // a photo logged now belongs to the card file, not an older phone one
            const total = capStat.wifi + capStat.ble;
            document.getElementById('cap-done-title').textContent = away ? 'Capture ended' : '✓ Capture saved';
            document.getElementById('cap-summary').textContent = away
                ? 'It ended while this phone was disconnected. What reached the card is in the list below' + (capSdFile ? ' as ' + capSdFile : '') + '.'
                : total + ' packets saved on the card' + (capSdFile ? ' as ' + capSdFile : '') +
                  (capStat.drops > 0 ? ', ' + capStat.drops + ' dropped' : ', none dropped') + '. It is in the list below.';
            document.getElementById('cap-path').textContent = '';
            // A photo still logs against a card capture (by its card name);
            // only the adb pull needs a file on the phone. No analysis either:
            // the packets are on the card, so the find carries no signature.
            document.getElementById('cap-log-step').style.display = '';
            document.getElementById('cap-pull').hidden = true;
            lastAnalysis = null;
            paintAnalysis();
            document.getElementById('cap-idle').style.display = 'none';
            document.getElementById('cap-running').style.display = 'none';
            document.getElementById('cap-done').style.display = 'block';
            showToast(away ? 'Capture ended while disconnected' : 'Capture saved on the card', away ? '…' : '✓');
            sdListCaptures();   // the new file joins the list, and its real size is checked
        }

        async function capFinish() {
            capturing = false;
            capReleaseWake();
            if (capFlushTimer) { clearInterval(capFlushTimer); capFlushTimer = null; }
            await capFlush();
            let path = capFileName;
            try {
                const { uri } = await window.CapFilesystem.getUri({
                    path: capFileName, directory: window.CapDirectory.Documents
                });
                path = decodeURIComponent(uri).replace(/^file:\/\//, '');
            } catch (e) {}
            const total = capStat.wifi + capStat.ble;
            document.getElementById('cap-done-title').textContent = '✓ Capture saved';
            document.getElementById('cap-summary').textContent =
                total + ' packets (' + capStat.wifi + ' WiFi, ' + capStat.ble + ' BLE)' +
                (capStat.drops > 0 ? ', ' + capStat.drops + ' dropped — the air was busier than USB could carry' : ', none dropped');
            document.getElementById('cap-path').textContent = 'adb pull "' + path + '"';
            document.getElementById('cap-log-step').style.display = '';
            document.getElementById('cap-pull').hidden = false;
            // Analyze the capture we just wrote, on the phone, and surface the
            // suspect signature. This is the "signature finder".
            lastAnalysis = null;
            try {
                const r = await window.CapFilesystem.readFile({
                    path: capFileName, directory: window.CapDirectory.Documents, encoding: window.CapEncoding.UTF8
                });
                lastAnalysis = analyzeCaptureText(r.data);
            } catch (e) {}
            paintAnalysis();
            document.getElementById('cap-idle').style.display = 'none';
            document.getElementById('cap-running').style.display = 'none';
            document.getElementById('cap-done').style.display = 'block';
            renderFinds();
            showToast(lastAnalysis && lastAnalysis.flockDetected ? 'Flock signature detected' : 'Capture saved',
                      lastAnalysis && lastAnalysis.flockDetected ? 'alert' : '✓');
        }

        // =====================================================================
        //  Opt-in, consented location pins (evidence you choose).
        // =====================================================================
        // Pins are written only while a recording runs, only for the categories
        // ticked in its start popup. Each is ONE location fix for one matched
        // device (never a continuous track). Pins, finds and device labels live in the app's
        // private storage, guarded by the phone's lock screen (2026-12-02: the
        // old 4-digit PIN fell to one GPU in seconds once the blob was off the
        // phone, so it was a prompt, not protection). Backup is off in the
        // manifest so this never rides a cloud backup.
        const STORE_KEY        = 'pinStoreV3';
        const LEGACY_STORE_KEY = 'pinStoreV1';   // the old AES blob; read only by migrateLegacyStore
        let pinsCache = [];            // location pins
        let findsCache = [];           // investigation "finds" (Survey tab)
        let labelsCache = {};          // upper-case MAC -> {name, icon}
        const handledMacs = new Set(); // already pinned (or skipped) in this recording

        // Chunked: spreading a whole photo into fromCharCode overflows the call
        // stack from ~0.5 MB up, which silently lost every logged photo.
        function b64(bytes) {
            const u = new Uint8Array(bytes);
            let s = '';
            for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
            return btoa(s);
        }
        function unb64(s) { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }

        function loadStore() {
            let obj = null;
            try { obj = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch (e) {}
            pinsCache = (obj && obj.pins) || [];
            findsCache = (obj && obj.finds) || [];
            labelsCache = (obj && obj.labels) || {};
        }
        // Name kept from the PIN days: every caller already says savePins().
        async function savePins() {
            const body = JSON.stringify({ v: 3, pins: pinsCache, finds: findsCache, labels: labelsCache });
            try { localStorage.setItem(STORE_KEY, body); }
            catch (e) { showToast('Could not save', '✕'); }
        }

        // ---- One-shot convert from the old PIN store ------------------------
        function legacyStoreExists() {
            try { return !!localStorage.getItem(LEGACY_STORE_KEY); } catch (e) { return false; }
        }
        async function deriveKey(pin, saltBytes) {
            const enc = new TextEncoder();
            const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
            return crypto.subtle.deriveKey(
                { name: 'PBKDF2', salt: saltBytes, iterations: 150000, hash: 'SHA-256' },
                base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        }
        // Throws on a wrong PIN before touching anything. Merges into what is
        // already saved (pins made after the upgrade, before converting), moves
        // each photo out of shared Documents into private storage, and only then
        // drops the old blob.
        async function migrateLegacyStore(pin) {
            const raw = JSON.parse(localStorage.getItem(LEGACY_STORE_KEY));
            const key = await deriveKey(pin, unb64(raw.salt));
            const dec = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(raw.iv) }, key, unb64(raw.ct));
            const obj = JSON.parse(new TextDecoder().decode(dec));
            const pins = Array.isArray(obj) ? obj : (obj.pins || []);   // v1 was a bare array
            const finds = Array.isArray(obj) ? [] : (obj.finds || []);
            for (const f of finds) {
                if (!f.photo || !/\.enc$/.test(f.photo) || !capNativeFs()) continue;
                try {
                    const r = await window.CapFilesystem.readFile({ path: f.photo, directory: window.CapDirectory.Documents });
                    const buf = unb64(r.data);
                    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12) }, key, buf.slice(12));
                    const name = 'photos/' + f.photo.replace(/^.*\//, '').replace(/\.enc$/, '.jpg');
                    await window.CapFilesystem.writeFile({ path: name, data: b64(new Uint8Array(pt)), directory: window.CapDirectory.Data, recursive: true });
                    try { await window.CapFilesystem.deleteFile({ path: f.photo, directory: window.CapDirectory.Documents }); } catch (e) {}
                    f.photo = name;
                } catch (e) { f.photo = null; }   // ponytail: an unreadable photo is dropped, the find is kept
            }
            pinsCache = pinsCache.concat(pins);
            findsCache = findsCache.concat(finds);
            await savePins();
            try { localStorage.removeItem(LEGACY_STORE_KEY); } catch (e) {}
            return pins.length + finds.length;
        }

        function wipePins() {
            if (capNativeFs()) findsCache.forEach(f => {
                if (f.photo) window.CapFilesystem.deleteFile({ path: f.photo, directory: window.CapDirectory.Data }).catch(() => {});
            });
            try { localStorage.removeItem(STORE_KEY); localStorage.removeItem(LEGACY_STORE_KEY); } catch (e) {}
            pinsCache = []; findsCache = []; labelsCache = {};
        }
        loadStore();

        // ---- Location status ------------------------------------------------
        // A fix vaguer than this is worse than no fix: a pin is evidence of
        // where a camera is, and one saved at plus-or-minus 200 m points at the
        // wrong building. The old build discarded such fixes silently, so a
        // whole drive could record nothing while looking healthy. Show it.
        const FIX_ACCURACY_MAX_M = 50;

        // Deliberately NOT a live GPS state: there is no watchPosition here, so
        // this reports the last one-shot fix and nothing more. "Off" genuinely
        // means nothing has asked for location yet, which is the resting state.
        let gpsState = { state: 'off', acc: null };

        function setGpsState(state, acc) {
            gpsState = { state: state, acc: (acc == null ? null : acc) };
            renderStatusStrip();
        }

        function gpsDisplay() {
            switch (gpsState.state) {
                case 'locating': return { dot: 'warn', text: 'Locating\u2026' };
                case 'denied':   return { dot: 'bad',  text: 'Permission denied' };
                case 'sysoff':   return { dot: 'bad',  text: 'Location is off' };
                case 'failed':   return { dot: 'bad',  text: 'No fix' };
                case 'fix': {
                    const a = Math.round(gpsState.acc);
                    return (gpsState.acc <= FIX_ACCURACY_MAX_M)
                        ? { dot: 'ok',   text: '\u00b1' + a + ' m' }
                        : { dot: 'warn', text: '\u00b1' + a + ' m \u2014 too vague to pin' };
                }
                default: return { dot: 'off', text: 'Off' };
            }
        }

        // Which board this is and how long it has been up. Name comes from
        // CMD:CFG, because over a cable all you would otherwise see is a port.
        // Uptime is asked once and counted on here; the alert count rides the
        // push. All three belong to one board and are cleared on disconnect.
        let devName = '';
        let bootAt = null;
        let alertCount = null;

        // Battery (C5 in battery mode only). Painted from the push; absent = none.
        let bat = null, batMv = null, batFit = false;
        function setBatUi(b) {
            bat = b;
            const row = document.getElementById('bat-row');
            if (!row) return;
            row.hidden = !batFit && !bat;
            const left = !bat ? 'reading'
                : bat.usb ? 'charging'
                : typeof bat.min === 'number' ? 'about ' + fmtUptime(Math.round(bat.min / 5) * 300) + ' left'
                : 'estimating time left';
            // On USB the charger lifts the voltage, so a % would read high: say charging.
            document.getElementById('bat-status').textContent =
                (bat && !bat.usb ? bat.pct + '% · ' : '') + left + (batMv ? ' · ' + (batMv / 1000).toFixed(2) + ' V at connect' : '');
        }

        // The header's connection bar button. It is a labelled button, not a
        // tappable name: a glyph on the name line was a control nobody would
        // find. Disconnecting asks first, since it sits under a thumb.
        function hdrTap() {
            if (!connectionType) { openConnModal(); return; }
            if (confirm('Disconnect from ' + (devName || 'the device') + '?\n\n' +
                        'It keeps scanning and beeping on its own.')) disconnectDevice();
        }

        function fmtUptime(s) {
            if (s < 60) return s + 's';
            const m = Math.floor(s / 60);
            if (m < 60) return m + 'm';
            const h = Math.floor(m / 60);
            if (h < 24) return h + 'h ' + (m % 60) + 'm';
            return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
        }

        function renderStatusStrip() {
            const set = (dotId, textId, cls, text) => {
                const d = document.getElementById(dotId);
                const t = document.getElementById(textId);
                if (d) d.className = 'statdot ' + cls;
                if (t) t.textContent = text;
            };
            // Short forms: the name, the uptime and the alert count share one
            // line with the Disconnect button, and "Bluetooth" alone cost
            // enough of it to ellipsize the board's own name.
            const via = { BLE: 'BLE', USB: 'USB', SERIAL: 'Serial' }[connectionType] || connectionType;
            set('hdr-dot', 'hdr-dev',
                connectionType ? 'ok' : 'off',
                !connectionType ? 'Not connected'
                    : devName ? devName + ' · ' + via : via);
            const act = document.getElementById('hdr-act');
            if (act) {
                act.textContent = connectionType ? 'Disconnect' : 'Connect';
                act.classList.toggle('disc', !!connectionType);
            }
            // Uptime and the alert count ride the same line as the board name.
            // Both are how you prove the headless path worked, so they stay on
            // Sweep; they just no longer need a card to say it.
            const bits = [];
            // On battery the charge takes the uptime's place: all three left the
            // board's name four letters wide on a phone.
            if (bat) bits.push(bat.usb ? 'charging' : 'bat ' + bat.pct + '%');
            else if (bootAt !== null) bits.push(fmtUptime(Math.max(0, Math.floor((Date.now() - bootAt) / 1000))));
            if (alertCount !== null) bits.push(alertCount + (alertCount === 1 ? ' alert' : ' alerts'));
            const st = document.getElementById('hdr-stats');
            if (st) st.textContent = bits.length ? ' · ' + bits.join(' · ') : '';
            // The GPS readout appears only while there is something to say.
            // Idle it read "Location: Off" forever and owned a third of a card.
            const g = gpsDisplay();
            const gw = document.getElementById('hdr-gps');
            if (gw) gw.hidden = (gpsState.state === 'off');
            set('st-gps-dot', 'st-gps', g.dot, g.text);
            // Here rather than only on a change: a reconnect whose scan_all
            // matches the old value would otherwise leave "—" up.
            paintFilter();
            // The Record bar's elapsed time and counters ride the same 1 Hz
            // push rather than a timer of their own.
            paintLogSession();
        }

        // One-shot location (never watchPosition — no passive trail).
        // quiet = a sighting mid-recording: never a toast or a jump to Android's
        // location settings while driving. The header's GPS readout still says.
        function getFix(quiet) {
            return new Promise((resolve, reject) => {
                const ok = (pos) => resolve({
                    lat: pos.coords.latitude, lng: pos.coords.longitude,
                    acc: pos.coords.accuracy
                });
                setGpsState('locating');
                const done = (pos) => { setGpsState('fix', pos.coords.accuracy); ok(pos); };
                const failed = (err) => {
                    // A refused permission and a cold lock that timed out need
                    // opposite responses: one is a settings problem, the other
                    // is worth standing still outside for another few seconds.
                    const denied = err && (err.code === 1 ||
                        /denied|permission/i.test(err.message || ''));
                    setGpsState(denied ? 'denied' : 'failed');
                    reject(err);
                };
                if (window.Geolocation && window.Geolocation.getCurrentPosition) {
                    // Location switched off system-wide used to read as a cold
                    // lock: "Locating..." then "No fix", which sends you outside
                    // to wait for a fix that can never come. Say so and open the
                    // switch instead.
                    const native = window.Capacitor && window.Capacitor.isNativePlatform() && window.BleClient;
                    (native ? window.BleClient.isLocationEnabled() : Promise.resolve(true))
                        .catch(() => true)
                        .then((on) => {
                            if (on) {
                                return window.Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000 })
                                    .then(done, failed);
                            }
                            setGpsState('sysoff');
                            if (!quiet) {
                                showToast('Location is off. Turn it on, then try again.', 'alert');
                                window.BleClient.openLocationSettings().catch(() => {});
                            }
                            reject(new Error('Location is off'));
                        });
                } else if (navigator.geolocation) {
                    navigator.geolocation.getCurrentPosition(done, failed, { enableHighAccuracy: true, timeout: 15000 });
                } else {
                    setGpsState('failed');
                    reject(new Error('No geolocation available'));
                }
            });
        }

        // ---- What a recording pins ----
        // Asked once, in the popup Record opens, never per device (2026-12-21:
        // a four-button prompt per match could not be read while driving).
        // Names are fixed per key, never cat.label: 'other' labels itself with
        // whatever vendor string tripped it. A "Following you" row is a tracker.
        const REC_CATS = [['alpr', 'ALPR / cameras'], ['bodycam', 'Body cams & smart glasses'], ['drone', 'Drones'],
                          ['tracker', 'Trackers'],
                          // The catch-all, named for what scores high enough to pin.
                          ['other', 'Hacking & police gear', 'Flipper, Pineapple, police radar, rules you added']];
        const REC_CATS_KEY = 'recCats';
        // Trackers start off: 14 of 16 pins on the 2026-12-07 drive were
        // strangers' tags, and every pin is one more point on the trail.
        let recCats = new Set(['alpr', 'bodycam']);
        try {
            const saved = JSON.parse(localStorage.getItem(REC_CATS_KEY));
            if (Array.isArray(saved)) recCats = new Set(saved.filter(k => REC_CATS.some(c => c[0] === k)));
            // The per-device prompt's leftovers.
            ['pinMute', 'pinAuto', 'recordEnabled'].forEach(k => localStorage.removeItem(k));
        } catch (e) {}

        function paintRecCats() {
            const el = document.getElementById('rec-cats');
            if (!el) return;
            el.innerHTML = REC_CATS.map(function (c) {
                const on = recCats.has(c[0]);
                return '<button class="snd-row" role="switch" aria-checked="' + on + '" data-reccat="' + c[0] + '"><span class="snd-label">'
                     + esc(c[1]) + (c[2] ? '<em>' + esc(c[2]) + '</em>' : '') + '</span><span class="set-toggle snd-state ' + (on ? 'on' : 'off') + '">'
                     + (on ? 'On' : 'Off') + '</span></button>';
            }).join('');
        }
        function toggleRecCat(key) {
            if (recCats.has(key)) recCats.delete(key); else recCats.add(key);
            try { localStorage.setItem(REC_CATS_KEY, JSON.stringify([...recCats])); } catch (e) {}
            paintRecCats();
        }

        // The fix is taken when the device is FIRST SEEN. One-shot (getFix,
        // never watchPosition), shared for 10 s so a burst of matches is one
        // request; a disconnect drops it.
        let sightFix = null, sightFixAt = 0;
        function sightingFix() {
            if (!sightFix || Date.now() - sightFixAt > 10000) {
                sightFixAt = Date.now();
                sightFix = getFix(true).catch(() => null);
            }
            return sightFix;
        }
        function dropSightingFixes() { sightFix = null; }

        async function maybePin(match) {
            const sess = logSession;
            if (!sess || !Array.isArray(sess.cats)) return;
            // Pins are for things that actually matched. Weak hints and
            // label-only rows ("Apple: iPhone") never pin: one filter-off drive
            // pinned 4,635 passers-by.
            const band = bandOf(match);
            if (band === 'none' || band === 'weak') return;
            // Only what clears the board's beep line (CONF_ALERT_MIN): the phone
            // must never claim more than the buzzer does. A list-only 60 (the
            // Flock wildcard probe, a Find My device) is shown, never pinned.
            if (!(match.confidence >= 70)) return;
            const key = categoryOf(match.type || match.rule).key;
            if (sess.cats.indexOf(key) < 0) return;
            // A sentinel row has no place to pin, and while a tag flood is live
            // every fake tag would be a pin, so none for trackers. Before
            // handledMacs, so a real tag still counts once the flood ends.
            // ponytail: covers every tracker type, not just the flooded one; the
            // fakes' rows don't say which network they belong to.
            if (/\s/.test(String(match.mac))) return;
            if (key === 'tracker' &&
                Object.values(liveMatches).some(function (m) {
                    return /^Tag flood:/.test(m.mac) && Date.now() - m.ts < LIVE_STALE_MS;
                })) return;
            if (handledMacs.has(match.mac)) return;
            handledMacs.add(match.mac);
            const m = Object.assign({}, match);   // the row moves on while the fix comes in
            const fix = await sightingFix();
            // Stopped (or the link dropped) while the fix was coming: consent
            // ended with the recording, so nothing is saved.
            // Un-marked, so a blip that resumes the recording can still pin it.
            if (logSession !== sess) { handledMacs.delete(match.mac); return; }
            if (fix && fix.acc <= FIX_ACCURACY_MAX_M) { await writePin(m, fix); return; }
            sess.skipped = (sess.skipped || 0) + 1;
            paintLogSession();
        }

        async function writePin(m, fix) {
            const cat = catOf(m);
            pinsCache.push({
                mac: m.mac, category: cat.label, rule: m.rule || '', name: m.name || '',
                rssi: m.rssi, lat: fix.lat, lng: fix.lng, acc: fix.acc, ts: Date.now()
            });
            await savePins();
            paintLogSession();
            showToast('Pinned ' + cat.label + ' (' + pinsCache.length + ' total)', 'pin');
        }

        // ---- Convert the old PIN store (one time) ----
        function convertLegacyStore() {
            document.getElementById('pin-input').value = '';
            document.getElementById('pin-error').textContent = '';
            document.getElementById('pin-gate-modal').classList.add('active');
            setTimeout(() => document.getElementById('pin-input').focus(), 100);
        }
        function closePinGate() {
            document.getElementById('pin-gate-modal').classList.remove('active');
        }
        async function submitPin() {
            const pin = document.getElementById('pin-input').value;
            if (!pin) return;
            let n;
            try { n = await migrateLegacyStore(pin); }
            catch (e) { document.getElementById('pin-error').textContent = 'Wrong PIN. Nothing changed.'; return; }
            closePinGate();
            renderPins(); renderFinds(); paintLogSession();
            showToast('Converted ' + n + ' pins and finds', '✓');
        }
        function discardLegacyStore() {
            if (!confirm('Delete the old locked pins and finds without opening them? This cannot be undone.')) return;
            try { localStorage.removeItem(LEGACY_STORE_KEY); } catch (e) {}
            closePinGate();
            renderPins(); renderFinds();
            showToast('Old pins deleted', 'trash');
        }
        const LEGACY_NOTE = '<div class="scope-empty">Older pins are still locked with your old PIN.<br>' +
            '<button class="ctrl-btn" style="margin-top:0.7rem" onclick="convertLegacyStore()">Convert</button></div>';

        // ---- Pins view / export ----
        // Pins live in the Survey tab beside the logged finds: same store,
        // same kind of record.
        function openPins() { showTab('survey'); }
        function renderPins() {
            const body = document.getElementById('pins-body');
            if (!body) return;
            const legacy = legacyStoreExists() ? LEGACY_NOTE : '';
            if (pinsCache.length === 0) {
                body.innerHTML = legacy || '<div class="scope-empty">No pins yet. Tap <strong>Record</strong> on the Sweep screen and confirm a device to drop one.</div>';
            } else {
                body.innerHTML = legacy + pinsCache.map((p, i) => {
                    const cat = categoryOf(p.category);
                    return '<div class="scope-row" style="border-left:4px solid ' + cat.color + '">' +
                        '<div class="scope-main">' +
                            '<div class="scope-title">' + ico(cat.icon) + ' ' + esc(p.category) + (p.photo ? ' ' + ico('camera') : '') + '</div>' +
                            '<div class="scope-sub">' + esc(p.mac || (p.source === 'camera-log' ? 'photo log' : '')) + ' · ' + p.lat.toFixed(5) + ', ' + p.lng.toFixed(5) +
                                ' · ±' + Math.round(p.acc) + 'm · ' + new Date(p.ts).toLocaleString() + '</div>' +
                        '</div>' +
                        '<button class="scope-del" onclick="deletePin(' + i + ')">✕</button>' +
                    '</div>';
                }).join('');
            }
        }
        async function deletePin(i) {
            pinsCache.splice(i, 1);
            await savePins();
            renderPins();
        }
        // One store: this takes the logged finds, their photos and device labels too.
        function wipePinsConfirm() {
            if (!confirm('Delete every saved pin, logged find, photo and device label permanently? This cannot be undone.')) return;
            wipePins();
            renderPins();
            renderFinds();
            showToast('Everything saved was wiped', 'trash');
        }

        function xmlAttr(v) { return esc(v); }
        function exportPinsFile() {
            if (pinsCache.length === 0) { showToast('No pins to export', 'info'); return; }
            const blob = new Blob([JSON.stringify(pinsCache, null, 2)], { type: 'application/json' });
            downloadBlob(blob, 'signalsweep-pins-' + Date.now() + '.json');
        }
        // OSM: exporting CAMERA locations is the DeFlock use case, not a movement
        // leak — the pins are devices you consented to mark, never a track of you.
        function exportPinsOSM() {
            if (pinsCache.length === 0) { showToast('No pins to export', 'info'); return; }
            let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="SignalSweep">\n';
            pinsCache.forEach((p, i) => {
                xml += '  <node id="-' + (i + 1) + '" lat="' + p.lat.toFixed(7) + '" lon="' + p.lng.toFixed(7) + '">\n';
                xml += '    <tag k="man_made" v="surveillance"/>\n';
                xml += '    <tag k="surveillance:type" v="camera"/>\n';
                xml += '    <tag k="signalsweep:category" v="' + xmlAttr(p.category) + '"/>\n';
                if (p.mac) xml += '    <tag k="signalsweep:mac" v="' + xmlAttr(p.mac) + '"/>\n';
                xml += '  </node>\n';
            });
            xml += '</osm>\n';
            downloadBlob(new Blob([xml], { type: 'application/xml' }), 'signalsweep-pins-' + Date.now() + '.osm');
        }
        function downloadBlob(blob, name) {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = name;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            showToast('Exported ' + name, '✓');
        }

        // =====================================================================
        //  Camera evidence: a photo + GPS pin of a surveillance camera.
        // =====================================================================
        // Triggered from the capture-done screen so the photo and GPS are tied
        // to that camera's packet capture. The photo is a file in the app's
        // private storage (Directory.Data), never shared Documents -- photos are
        // far too big for the localStorage store. (The OS camera keeps its own
        // temp copy of the shot; we can't scrub the OS cache. The note says so.)

        // The analysis of the most recent capture, so "Log this device" can
        // auto-attach the detected signature.
        let lastAnalysis = null;

        // On-phone port of analyze-capture.py's core: parse the .sscap records,
        // walk 802.11 IEs, and find devices carrying the exact Flock fingerprint
        // 50:6f:9a:16:03:01:03. Returns a suspect + a signature to attach.
        // The firmware's Flock OUI set: mode_watchers_watch.cpp's community
        // flockOuis[] loop PLUS the standalone IEEE-registered "Flock Safety
        // MAC (registered block)" rule (b4:1e:52) -- both set flockOui=true on
        // the firmware side, so both belong here. selftest.js fails if the two
        // drift. The analyzer calls a capture Flock only under the detector's
        // own rule: one of these OUIs + a wildcard probe + the IE. The IE alone
        // rides consumer WiFi (a China Dragon module at the bench), so on any
        // other MAC it says nothing.
        const FLOCK_OUIS = [
            "b4:1e:52", "70:c9:4e", "3c:91:80", "d8:f3:bc", "80:30:49", "b8:35:32",
            "14:5a:fc", "74:4c:a1", "08:3a:88", "9c:2f:9d", "c0:35:32", "94:08:53",
            "e4:aa:ea", "f4:6a:dd", "24:b2:b9", "00:f4:8d", "d0:39:57",
            "e8:d0:fc", "e0:4f:43", "b8:1e:a4", "70:08:94", "58:8e:81", "ec:1b:bd",
            "58:00:e3", "90:35:ea", "5c:93:a2", "64:6e:69", "14:b5:cd",
            "04:0d:84", "1c:34:f1", "38:5b:44", "94:34:69",
            "b4:e3:f9", "f0:82:c0", "e0:0a:f6"
        ];
        const FLOCK_OUI_SET = new Set(FLOCK_OUIS);
        // ---- Live capture summaries (Site Survey live screen) ----
        // One line per record. The board's twin is firmware/src/capture_summary.h
        // (it summarizes card captures, which never reach the phone raw); both
        // are held to firmware/test/capture_golden.txt by selftest. CAP_KINDS is
        // indexed by the board's CapKind numbers: never reorder one alone.
        const CAP_KINDS = ['BEACON', 'PROBE?', 'PROBE<-', 'DATA->AP', 'DATA<-AP', 'QOSNULL', 'AUTH', 'ASSOC',
                           'DEAUTH', 'DISASSOC', 'ACTION', 'EAPOL', 'CTRL', 'MGMT', 'DATA', 'BLE ADV'];
        const CAP_MIX = ['beacon', 'probe', 'data', 'mgmt', 'ble'];
        function capMixBucket(kind) {
            if (kind === 0) return 0;
            if (kind === 1 || kind === 2) return 1;
            if (kind === 3 || kind === 4 || kind === 5 || kind === 11 || kind === 14) return 2;
            if (kind === 15) return 4;
            return 3;
        }
        function capMac(b, o) {
            let z = true, out = [];
            for (let i = 0; i < 6; i++) { if (b[o + i]) z = false; out.push(b[o + i].toString(16).padStart(2, '0')); }
            return z ? '' : out.join(':');
        }
        const capTextDec = new TextDecoder('utf-8', { fatal: false });
        function capText(b) {
            return capTextDec.decode(b.subarray(0, 32)).replace(/[\x00-\x1f\x7f]/g, '?');
        }
        const CAP_EAPOL_LLC = [0xAA, 0xAA, 0x03, 0x00, 0x00, 0x00, 0x88, 0x8E];
        // rec: one whole capture record (15-byte header + payload). null = torn.
        function capSummarize(rec) {
            if (!rec || rec.length < 15) return null;
            const capLen = rec[13] | (rec[14] << 8), radio = rec[0], ch = rec[9];
            if (capLen > 256 || 15 + capLen > rec.length) return null;
            if (radio === 1) { if (capLen < 7) return null; }
            else if (radio === 0) { if (ch === 0 || ch > 177 || capLen < 10) return null; }
            else return null;
            const p = rec.subarray(15, 15 + capLen), n = capLen;
            const out = { kind: 0, mac: '', bssid: '', ch, rssi: (rec[10] << 24) >> 24, ssid: '' };
            if (radio === 1) {
                out.kind = 15; out.mac = capMac(p, 0);
                let name = null;
                for (let i = 7; i + 1 < n;) {
                    const l = p[i];
                    if (l === 0 || i + 1 + l > n) break;
                    const t = p[i + 1];
                    if (t === 0x09 || (t === 0x08 && !name)) name = p.subarray(i + 2, i + 1 + l);
                    i += 1 + l;
                }
                if (name) out.ssid = capText(name);
                return out;
            }
            const type = (p[0] >> 2) & 3, sub = (p[0] >> 4) & 0xF;
            if (type === 1) { out.kind = 12; out.mac = capMac(p, 4); return out; }
            if (n < 24) return null;
            const toDs = !!(p[1] & 1), fromDs = !!(p[1] & 2);
            if (type === 2) {
                if (sub === 4 || sub === 12) out.kind = 5;
                else {
                    const body = 24 + ((sub & 8) ? 2 : 0) + ((toDs && fromDs) ? 6 : 0);
                    const eapol = !(p[1] & 0x40) && n >= body + 8 && CAP_EAPOL_LLC.every((v, j) => p[body + j] === v);
                    out.kind = eapol ? 11 : (toDs && !fromDs) ? 3 : (fromDs && !toDs) ? 4 : 14;
                }
                if (fromDs && !toDs) { out.mac = capMac(p, 4); out.bssid = capMac(p, 10); }
                else if (toDs && !fromDs) { out.mac = capMac(p, 10); out.bssid = capMac(p, 4); }
                else { out.mac = capMac(p, 10); out.bssid = capMac(p, 16); }
                return out;
            }
            if (type === 3) { out.kind = 14; out.mac = capMac(p, 10); out.bssid = capMac(p, 16); return out; }
            out.kind = sub === 8 ? 0 : sub === 4 ? 1 : sub === 5 ? 2 : sub === 11 ? 6 : sub <= 3 ? 7
                     : sub === 12 ? 8 : sub === 10 ? 9 : (sub === 13 || sub === 14) ? 10 : 13;
            out.mac = capMac(p, 10); out.bssid = capMac(p, 16);
            let i = (out.kind === 0 || out.kind === 2) ? 36 : out.kind === 1 ? 24 : n;
            // An AP's channel is its own DS element (IE 3), not the tuned one (see capture_summary.h).
            let gotSsid = false;
            while (i + 2 <= n) {
                const l = p[i + 1];
                if (i + 2 + l > n) break;
                if (p[i] === 0 && !gotSsid) {
                    gotSsid = true;
                    const b = p.subarray(i + 2, i + 2 + l);
                    if (b.some(x => x)) out.ssid = capText(b);   // all-zero = hidden
                } else if (p[i] === 3 && l === 1 && out.kind !== 1 && p[i + 2]) {
                    out.ch = p[i + 2];
                }
                i += 2 + l;
            }
            return out;
        }

        // ---- Live capture model ----
        // USB: every CAP: record is summarized here (exact). Card capture: the
        // board's 1 Hz frame carries exact counts plus <= 5 sampled lines, so the
        // tables are approximate (`sampled`). Memory only; cleared per capture.
        const CAP_CAPS = { aps: 300, clients: 500, ble: 500 };
        const CAP_TICKER = 40;
        let liveCap = null;
        let capLinkLost = false;   // card capture whose link dropped (see onDeviceDisconnected)
        let capTickerTimer = null, capTableTimer = null;
        function liveCapReset(file, sampled) {
            capHoldAt = 0;
            liveCap = { file: file || null, sampled: !!sampled, pkts: 0, bytes: 0, mix: [0, 0, 0, 0, 0],
                        drops: 0, lock: 0, focus: '', aps: new Map(), clients: new Map(), ble: new Map(),
                        ticker: [], rate: [], torn: 0, paints: 0 };
        }
        // Insert/refresh one row; when full, drop the row heard longest ago.
        // ponytail: linear eviction scan, fine at 500 rows; a heap if caps grow.
        function capRow(map, key, cap, make) {
            let r = map.get(key);
            if (!r) {
                if (map.size >= cap) {
                    let oldK = null, oldT = Infinity;
                    for (const [k, v] of map) if (v.seen < oldT) { oldT = v.seen; oldK = k; }
                    map.delete(oldK);
                }
                r = make();
                map.set(key, r);
            }
            r.seen = Date.now();
            return r;
        }
        const capGroup = m => !m || (parseInt(m.slice(0, 2), 16) & 1) === 1;
        function capIngest(s, viaSample) {
            if (!liveCap || !s) return;
            if (!viaSample) { liveCap.pkts++; liveCap.mix[capMixBucket(s.kind)]++; }
            liveCap.ticker.push(s);
            if (liveCap.ticker.length > CAP_TICKER) liveCap.ticker.shift();
            const k = s.kind;
            if (k === 15) {
                const r = capRow(liveCap.ble, s.mac, CAP_CAPS.ble, () => ({ mac: s.mac, name: '', pwr: 0, adv: 0 }));
                r.pwr = s.rssi; r.adv++;
                if (s.ssid) r.name = s.ssid;
            } else if ((k === 0 || k === 2) && s.bssid) {
                const r = capRow(liveCap.aps, s.bssid, CAP_CAPS.aps, () => ({ bssid: s.bssid, ch: 0, pwr: 0, bcn: 0, data: 0, essid: '' }));
                r.ch = s.ch; r.pwr = s.rssi; r.bcn++;
                if (s.ssid) r.essid = s.ssid;
            }
            const isData = k === 3 || k === 4 || k === 5 || k === 11 || k === 14;
            if (isData && s.bssid) { const ap = liveCap.aps.get(s.bssid); if (ap) ap.data++; }
            if ((isData && k !== 14) || k === 1) {
                if (capGroup(s.mac)) return;   // broadcast/multicast is not a station
                const r = capRow(liveCap.clients, s.mac, CAP_CAPS.clients, () => ({ mac: s.mac, ap: '', ch: 0, pwr: 0, pkts: 0, probes: [] }));
                // A FromDS frame's RSSI is the AP's, not the station's: let it link the
                // station to its AP, never set its PWR (or you'd walk to the router).
                if (k !== 4) { r.pwr = s.rssi; r.pkts++; r.ch = s.ch; }
                if (k !== 1 && s.bssid && !capGroup(s.bssid)) r.ap = s.bssid;
                if (k === 1 && s.ssid && r.probes.indexOf(s.ssid) < 0 && r.probes.length < 5) r.probes.push(s.ssid);
            }
            if (!viaSample) capSchedulePaint();
        }
        function capIngestUsbLine(b64) {
            if (!liveCap) return;
            liveCap.bytes += b64.length + 1;   // the line as the file gets it
            let s = null;
            try { s = capSummarize(unb64(b64)); } catch (e) {}
            if (!s) { liveCap.torn++; return; }
            capIngest(s, false);
        }
        function capApplyCardFrame(cap) {
            if (!liveCap) return;
            liveCap.pkts = (cap.wifi || 0) + (cap.ble || 0);
            if (typeof cap.bytes === 'number') liveCap.bytes = cap.bytes;
            if (Array.isArray(cap.k) && cap.k.length === 5) liveCap.mix = cap.k.slice();
            liveCap.drops = cap.drops || 0;
            liveCap.lock = cap.lock || 0;
            if (typeof cap.focus === 'string') liveCap.focus = cap.focus;
            for (const r of (cap.s || [])) {
                if (!Array.isArray(r) || r.length < 6 || !(r[0] >= 0 && r[0] < CAP_KINDS.length)) continue;
                capIngest({ kind: r[0], mac: String(r[1]), bssid: String(r[2]), ch: +r[3], rssi: +r[4], ssid: String(r[5]) }, true);
            }
            capSchedulePaint();
        }
        // Packets per second over the last ~second (sampled at paint time).
        function capRate() {
            if (!liveCap) return 0;
            const now = Date.now(), r = liveCap.rate;
            r.push([now, liveCap.pkts]);
            while (r.length > 2 && now - r[1][0] >= 1000) r.shift();
            if (r.length > 6) r.shift();
            const dt = (now - r[0][0]) / 1000;
            return dt > 0 ? Math.round((liveCap.pkts - r[0][1]) / dt) : 0;
        }
        // Never paint per record: the ticker at most every 250 ms, the rest
        // once a second. Timers, not rAF (rAF stops on a hidden page).
        function capSchedulePaint() {
            if (!capTickerTimer) capTickerTimer = setTimeout(() => { capTickerTimer = null; capPaintLive(false); }, 250);
            if (!capTableTimer) capTableTimer = setTimeout(() => { capTableTimer = null; capPaintLive(true); }, 1000);
        }
        const capSize = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';
        function capFocusHit(mac, bssid) { const f = liveCap.focus; return !f || mac === f || bssid === f; }
        // One ticker line: our tag, who, channel, signal, name. Deliberately no
        // sequence number and no timestamp column (design doc: keep distance).
        function capTickerLine(t) {
            const tag = CAP_KINDS[t.kind] || '?';
            const name = t.ssid ? ' "' + t.ssid + '"' : '';
            const ap = t.bssid && liveCap && liveCap.aps.get(t.bssid);
            const ch = t.kind === 15 ? 0 : (ap && ap.ch) || t.ch;   // a client's channel is its AP's
            // No focus highlight: focus already filters the feed to that device.
            return '<div class="tk tk-' + CAP_MIX[capMixBucket(t.kind)] +
                '" data-mac="' + esc(t.mac || '') + '"' + (ch ? ' data-ch="' + ch + '"' : '') + '>' +
                esc(tag.padEnd(8) + ' ' + (t.mac || '-').padEnd(17) + ' ' + String(t.ch || '').padStart(3) + ' ' +
                    String(t.rssi).padStart(4) + name) + '</div>';
        }
        // A finger is down on the live screen: hold table repaints, or the row
        // or tab it pressed is replaced before the click lands.
        // A long-press fires contextmenu and no click, so the hold also ends
        // shortly after pointerup and can never outlive CAP_HOLD_MAX_MS.
        const CAP_HOLD_MAX_MS = 1500;
        let capHoldAt = 0;
        function capPaintLive(tables) {
            if (!liveCap) return;
            if (capHoldAt && Date.now() - capHoldAt < CAP_HOLD_MAX_MS) { capSchedulePaint(); return; }
            capHoldAt = 0;
            liveCap.paints++;
            const L = liveCap, $ = id => document.getElementById(id);
            const tk = $('cap-ticker');
            if (tk) tk.innerHTML = L.ticker.filter(t => capFocusHit(t.mac, t.bssid)).map(capTickerLine).join('');
            if (!tables) return;
            const set = (id, v) => { const e = $(id); if (e) e.textContent = v; };
            set('cap-pkts', L.pkts.toLocaleString());
            set('cap-size', capSize(L.bytes));
            set('cap-rate', capRate() + '/s');
            const d = $('cap-drops');
            if (d) { d.textContent = L.drops; d.style.color = L.drops > 0 ? 'var(--accent-red)' : ''; }
            const tot = L.mix.reduce((a, b) => a + b, 0);
            const mx = $('cap-mix');
            if (mx) mx.innerHTML = tot ? L.mix.map((v, i) => v ? '<i class="mix-' + CAP_MIX[i] + '" style="flex:' + v + '"></i>' : '').join('') : '';
            set('cap-mix-legend', tot ? L.mix.map((v, i) => CAP_MIX[i] + ' ' + Math.round(100 * v / tot) + '%').join(' · ') : '');
            const ap = L.focus && L.aps.get(L.focus);
            const st = $('cap-state');
            if (st) st.innerHTML = (!L.lock && !L.focus) ? '<span class="cap-chip on">Everything</span>'
                : (L.lock ? '<button class="cap-chip on" data-capclear="lock">ch ' + L.lock + ' · only</button>' : '') +
                  (L.focus ? '<button class="cap-chip on" data-capclear="focus">focus: ' + esc(ap && ap.essid ? ap.essid : L.focus) + '</button>' : '');
            const sm = $('cap-sampled');
            if (sm) sm.hidden = !L.sampled;
            const ll = $('cap-linklost');
            if (ll) ll.hidden = !capLinkLost;
            const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
            set('cap-counts', plural(L.aps.size, 'AP') + ' · ' + plural(L.clients.size, 'client') + ' · ' + L.ble.size + ' BLE');
        }
        // Focus: a view filter (the file keeps everything). On a card capture
        // the board is told too, so its 5 sampled lines come from that device.
        function capSetFocus(mac) {
            if (!liveCap) return;
            liveCap.focus = liveCap.focus === mac ? '' : mac;
            if (capToSd) sendCommand({ raw: 'CMD:CAP:FOCUS:' + liveCap.focus });
            capPaintLive(true); capPaintLive(false);
        }
        // Lock: the board parks its hopper. The chip paints only from the echo.
        function capLockRow(tr) {
            const ch = tr && tr.dataset ? +tr.dataset.ch : 0;
            if (!ch) { showToast('No channel known for that one yet', '✕'); return; }
            sendCommand({ raw: 'CMD:CAP:CH:' + ch });
            showToast('Locking to channel ' + ch + '…', '◉');
        }
        {
            let lpTimer = null, lpFired = false, lpX = 0, lpY = 0;
            const inLive = e => e.target && e.target.closest && e.target.closest('#cap-running');
            document.addEventListener('pointerdown', e => {
                capHoldAt = inLive(e) ? Date.now() : 0;
                const tr = inLive(e) && e.target.closest('.tk[data-ch]');
                lpFired = false;
                if (!tr) return;
                lpX = e.clientX; lpY = e.clientY;
                lpTimer = setTimeout(() => { lpFired = true; lpTimer = null; capLockRow(tr); }, 500);
            });
            const cancel = () => { clearTimeout(lpTimer); lpTimer = null; };
            // The click (if any) lands before this timer, still under the hold.
            document.addEventListener('pointerup', () => { cancel(); setTimeout(() => { capHoldAt = 0; }, 300); });
            document.addEventListener('pointercancel', () => { cancel(); capHoldAt = 0; });
            document.addEventListener('pointermove', e => { if (lpTimer && Math.hypot(e.clientX - lpX, e.clientY - lpY) > 10) cancel(); });
            document.addEventListener('contextmenu', e => { if (inLive(e) && e.target.closest('.tk[data-mac]')) e.preventDefault(); });
            document.addEventListener('click', e => {
                capHoldAt = 0;
                if (!inLive(e)) return;
                if (lpFired) { lpFired = false; return; }   // the long-press already acted
                const c = e.target.closest('[data-capclear]');
                if (c) {
                    if (c.dataset.capclear === 'lock') sendCommand({ raw: 'CMD:CAP:CH:0' });
                    else capSetFocus(liveCap ? liveCap.focus : '');
                    return;
                }
                const tr = e.target.closest('.tk[data-mac]');
                if (tr && tr.dataset.mac) capSetFocus(tr.dataset.mac);
            });
        }

        function analyzeCaptureText(text) {
            const FLOCK = [0x50, 0x6f, 0x9a, 0x16, 0x03, 0x01, 0x03];
            let wifi = 0, ble = 0, strongest = null, n = 0;
            const flock = {};   // mac -> {rssi, count, random, ssid}
            for (const line of text.split('\n')) {
                const t = line.trim();
                if (!t || t[0] === '#') continue;
                // Bound the work: a 10-min dense capture is ~30k records; this cap
                // can't truncate a real one but stops a pathological file freezing
                // the UI. The Flock IE rides every probe, so a cap never misses it.
                if (++n > 60000) break;
                let rec;
                try { rec = unb64(t); } catch (e) { continue; }
                if (rec.length < 15) continue;
                const radio = rec[0];
                const rssi = (rec[10] << 24) >> 24;              // int8
                const capLen = rec[13] | (rec[14] << 8);
                const payload = rec.subarray(15, 15 + capLen);
                if (radio === 1) { ble++; continue; }
                wifi++;
                if (payload.length < 24) continue;
                const fc0 = payload[0];
                if (((fc0 >> 2) & 3) !== 0) continue;            // mgmt only
                const fsub = (fc0 >> 4) & 0xf;
                const a2 = Array.from(payload.subarray(10, 16));
                const mac = a2.map(b => b.toString(16).padStart(2, '0')).join(':');
                const random = !!(a2[0] & 0x02);
                if (!strongest || rssi > strongest.rssi) strongest = { mac, rssi, random };
                let i = fsub === 4 ? 24 : 36, ssid = null, hasFlock = false, wildcard = false;
                while (i + 2 <= payload.length) {
                    const id = payload[i], ln = payload[i + 1];
                    if (i + 2 + ln > payload.length) break;
                    if (id === 0 && ln > 0) { try { ssid = new TextDecoder().decode(payload.subarray(i + 2, i + 2 + ln)); } catch (e) {} }
                    if (id === 0 && ln === 0 && fsub === 4) wildcard = true;
                    if (id === 221 && ln === 7) {
                        let m = true;
                        for (let k = 0; k < 7; k++) if (payload[i + 2 + k] !== FLOCK[k]) { m = false; break; }
                        if (m) hasFlock = true;
                    }
                    i += 2 + ln;
                }
                // The detector's rule, exactly: listed Flock OUI + wildcard + IE.
                if (hasFlock && wildcard && FLOCK_OUI_SET.has(mac.slice(0, 8))) {
                    const f = flock[mac] || (flock[mac] = { rssi: -999, count: 0, random, ssid: null });
                    f.rssi = Math.max(f.rssi, rssi); f.count++;
                    if (ssid) f.ssid = ssid;
                }
            }
            const list = Object.entries(flock).map(([mac, f]) => ({ mac, ...f })).sort((a, b) => b.rssi - a.rssi);
            const randomN = list.filter(f => f.random).length;
            return {
                wifi, ble,
                flockDetected: list.length > 0,
                flockMacs: list.length, flockRandom: randomN,
                flockStrongest: list.length ? list[0].rssi : null,
                suspect: list[0] || strongest,
                signature: list.length > 0
                    ? { type: 'flock-ie', label: 'Flock probe + IE (listed Flock OUI)',
                        macs: list.length, randomMacs: randomN, rssi: list[0].rssi, sampleMac: list[0].mac }
                    : (strongest ? { type: 'strongest', label: 'strongest device (no Flock signature)',
                        rssi: strongest.rssi, sampleMac: strongest.mac, random: strongest.random } : null)
            };
        }

        function paintAnalysis() {
            const el = document.getElementById('cap-analysis');
            if (!el) return;
            const a = lastAnalysis;
            if (!a) { el.innerHTML = ''; return; }
            if (a.flockDetected) {
                // Only ever the detector's own rule (listed Flock OUI + wildcard
                // probe + IE), so the phone never cries wolf where the board wouldn't.
                el.innerHTML = '<div style="color:var(--accent-red);font-weight:700;font-size:1.05rem;">' + ico('alert') + ' Flock signature</div>' +
                    '<p class="set-note">' + a.flockMacs + ' device(s) on a known Flock MAC prefix sending wildcard probes with the Flock IE, ' +
                    'strongest <strong>' + a.flockStrongest + ' dBm</strong>. This is the same rule the detector beeps on.</p>';
            } else {
                el.innerHTML = '<p class="set-note">No Flock signature in this capture. Strongest device: ' +
                    (a.suspect ? esc(a.suspect.mac) + ' at ' + a.suspect.rssi + ' dBm' : 'none') +
                    '. If you were next to a camera and see nothing, it may be on cellular, which no SignalSweep board hears, or on 5 GHz, which only the XIAO ESP32-C5 hears. You can still log the device.</p>';
            }
        }

        // Log a device to the encrypted finds database. Photo-survives-GPS: the
        // photo is saved and the find is created FIRST; GPS is filled in after,
        // so a slow fix in the field never throws away a good shot.
        // category is the operator's call, from the picker: 'ALPR / Camera',
        // 'Surveillance Camera' or 'Unconfirmed'. Only the first two export as
        // map points (findOsmNode).
        async function logDevice(category) {
            category = category || 'Unconfirmed';
            if (!window.Camera || !capNativeFs()) { showToast('Camera unavailable on this platform', '✕'); return; }
            {
                const sig = lastAnalysis && lastAnalysis.signature ? lastAnalysis.signature : null;
                // Android can kill the app while the camera is in front, and the
                // photo then comes back through appRestoredResult to a fresh app
                // that has lost lastAnalysis. Stash what the find
                // needs; the capture file beside it is already plaintext on disk.
                try { localStorage.setItem(PENDING_FIND_KEY, JSON.stringify({ sig: sig, capture: capFileName || capSdFile || null, category: category })); } catch (e) {}
                let shot;
                try {
                    shot = await window.Camera.getPhoto({ quality: 70, allowEditing: false, resultType: 'base64', source: 'CAMERA', saveToGallery: false });
                } catch (e) { showToast('Photo cancelled', '…'); return; }
                if (!shot || !shot.base64String) { showToast('No photo taken', '✕'); return; }
                await saveFindFromShot(shot.base64String, sig, capFileName || capSdFile || null, category);
            }
        }

        const PENDING_FIND_KEY = 'pendingFind';
        async function saveFindFromShot(base64, sig, capture, category) {
                let photoName = null;
                try {
                    photoName = 'photos/dev-' + Date.now() + '.jpg';
                    await window.CapFilesystem.writeFile({ path: photoName, data: base64, directory: window.CapDirectory.Data, recursive: true });
                } catch (e) { showToast('Could not save the photo', '✕'); return; }
                const find = {
                    id: 'f' + Date.now(), ts: Date.now(),
                    category: category || 'Unconfirmed', label: '',
                    signature: sig, photo: photoName, capture: capture,
                    lat: null, lng: null, acc: null
                };
                findsCache.push(find);
                await savePins();
                try { localStorage.removeItem(PENDING_FIND_KEY); } catch (e) {}
                renderFinds();
                showToast('Device logged — getting GPS…', 'camera');
                // GPS in the background; the find is already saved.
                try {
                    const fix = await getFix();
                    find.lat = fix.lat; find.lng = fix.lng; find.acc = fix.acc;
                    await savePins();
                    renderFinds();
                    showToast('Location added (±' + Math.round(fix.acc) + 'm)', 'pin');
                } catch (e) {
                    showToast('Saved without GPS — add location later', 'alert');
                }
        }

        // The other half of the camera round-trip: Android restarted the app
        // while the camera was open, so getPhoto()'s promise died with the old
        // page and the shot arrives here instead. Without this the photo was
        // silently dropped and the log stayed empty.
        if (window.App && window.App.addListener) {
            window.App.addListener('appRestoredResult', (r) => {
                if (!r || r.pluginId !== 'Camera' || !r.success || !r.data || !r.data.base64String) return;
                let ctx = {};
                try { ctx = JSON.parse(localStorage.getItem(PENDING_FIND_KEY)) || {}; } catch (e) {}
                openFinder();
                saveFindFromShot(r.data.base64String, ctx.sig || null, ctx.capture || null, ctx.category || 'Unconfirmed');
            });
        }

        // Full evidence bundle for DeFlock: copy each find's photo out of
        // private storage, write
        // coordinates + signature (OSM + CSV), and copy the linked raw captures
        // into one folder. A find with no GPS yet still exports photo + signature
        // + capture -- just no OSM node.
        // Only a camera the operator confirmed becomes a map point. A "Not sure"
        // photo in cameras.osm would put a surveillance node on OpenStreetMap on
        // a guess; it stays in the CSV and the log instead.
        const FIND_OSM_TYPE = { 'ALPR / Camera': 'ALPR', 'Surveillance Camera': 'camera' };
        function findOsmNode(f, i, sigLabel, photoOut) {
            const type = FIND_OSM_TYPE[f.category];
            if (!type || f.lat == null) return '';
            return '  <node id="-' + (i + 1) + '" lat="' + f.lat.toFixed(7) + '" lon="' + f.lng.toFixed(7) + '">\n' +
                   '    <tag k="man_made" v="surveillance"/>\n' +
                   '    <tag k="surveillance:type" v="' + type + '"/>\n' +
                   '    <tag k="signalsweep:category" v="' + xmlAttr(f.category) + '"/>\n' +
                   '    <tag k="signalsweep:signature" v="' + xmlAttr(sigLabel) + '"/>\n' +
                   (photoOut ? '    <tag k="signalsweep:photo" v="' + photoOut + '"/>\n' : '') +
                   '  </node>\n';
        }
        async function exportEvidenceBundle() {
            if (!capNativeFs()) { showToast('File storage unavailable', '✕'); return; }
            {
                if (!findsCache.length) { showToast('Nothing to export yet — tap a survey, then Log this device', 'info'); return; }
                const dir = 'signalsweep-evidence-' + capStamp();
                const D = window.CapDirectory.Documents, U = window.CapEncoding.UTF8;
                let csv = 'ts,lat,lng,acc_m,category,signature,sample_mac,photo,capture\n';
                let osm = '<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="SignalSweep">\n';
                let photos = 0, caps = 0;
                for (let i = 0; i < findsCache.length; i++) {
                    const f = findsCache[i];
                    const photoOut = f.photo ? 'photo-' + i + '.jpg' : '';
                    const sigLabel = f.signature ? f.signature.label : '';
                    const sampleMac = f.signature ? (f.signature.sampleMac || '') : '';
                    csv += [f.ts, f.lat != null ? f.lat : '', f.lng != null ? f.lng : '',
                            f.acc != null ? Math.round(f.acc) : '', '"' + (f.category || '') + '"',
                            '"' + sigLabel + '"', sampleMac, photoOut, f.capture || ''].join(',') + '\n';
                    osm += findOsmNode(f, i, sigLabel, photoOut);
                    if (f.photo) {
                        try {
                            const r = await window.CapFilesystem.readFile({ path: f.photo, directory: window.CapDirectory.Data });
                            await window.CapFilesystem.writeFile({ path: dir + '/' + photoOut, data: r.data, directory: D, recursive: true });
                            photos++;
                        } catch (e) {}
                    }
                    if (f.capture) {
                        try {
                            const c = await window.CapFilesystem.readFile({ path: f.capture, directory: D, encoding: U });
                            await window.CapFilesystem.writeFile({ path: dir + '/' + f.capture, data: c.data, directory: D, encoding: U, recursive: true });
                            caps++;
                        } catch (e) {}
                    }
                }
                osm += '</osm>\n';
                await window.CapFilesystem.writeFile({ path: dir + '/cameras.csv', data: csv, directory: D, encoding: U, recursive: true });
                await window.CapFilesystem.writeFile({ path: dir + '/cameras.osm', data: osm, directory: D, encoding: U, recursive: true });
                showToast(findsCache.length + ' finds · ' + photos + ' photos → Documents/' + dir, '✓');
            }
        }

        // ---- The Survey tab (investigation workflow) ----
        // openFinder/closeFinder keep their names: they are what the capture
        // flow and the onclicks already call, and they now just move tabs.
        function openFinder() { showTab('capture'); }
        function closeFinder() { showTab('sweep'); }
        // Every capture on the phone is a survey. The list reads the .sscap files
        // themselves, so viewing needs no PIN and keeps no second history.
        // ponytail: verdicts are computed on tap, not per row; analyzing every
        // capture on each render would stall the page once there are a few.
        async function listSurveys() {
            if (!capNativeFs()) return [];
            try {
                const r = await window.CapFilesystem.readdir({ path: '', directory: window.CapDirectory.Documents });
                return r.files.map(f => typeof f === 'string' ? { name: f } : f)
                    .filter(f => /^signalsweep-capture-\d{8}-\d{6}\.sscap$/.test(f.name))
                    .sort((a, b) => b.name.localeCompare(a.name));
            } catch (e) { return []; }
        }
        function surveyWhen(name) {
            const m = name.match(/(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
            return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).toLocaleString() : name;
        }
        // The board's own captures, for the top of the Capture list (user,
        // 2026-12-29: one place for captures -- a card capture used to show only
        // under Settings, so the Capture tab said "No captures yet" after three).
        const CARD_CAPS_SHOWN = 8;
        let cardCapsAll = false;
        function cardCapRows() {
            const caps = sdFiles.filter(f => sdKind(f.n) === 'Capture');
            const shown = cardCapsAll ? caps : caps.slice(0, CARD_CAPS_SHOWN);
            return shown.map(f =>
                '<div class="scope-row" style="border-left:4px solid var(--accent-cyan)">' +
                    '<div class="scope-main">' +
                        '<div class="scope-title">' + esc(f.n.replace(/\.SSC$/, '')) + '</div>' +
                        '<div class="scope-sub">On the SD card · ' + (f.s ? sdSize(f.s) : 'empty, nothing was recorded') + '</div>' +
                    '</div>' +
                    (f.s ? '<button class="set-toggle" data-sd-dl="' + esc(f.n) + '">' + (capNativeFs() ? 'Copy to phone' : 'Download') + '</button>' : '') +
                    '<button class="scope-del" data-sd-rm="' + esc(f.n) + '" aria-label="Delete capture from the card">✕</button>' +
                '</div>').join('') +
                (caps.length > shown.length ? '<button class="ctrl-btn" style="width:100%;margin:6px 0;" onclick="showAllCardCaps()">Show all ' + caps.length + ' on the card</button>' : '');
        }
        function showAllCardCaps() { cardCapsAll = true; renderFinds(); }
        // Two lists from one store: past captures (with how many photos were
        // logged against each) on the Capture tab, every logged find on Survey.
        async function renderFinds() {
            const capsEl = document.getElementById('caps-list');
            const el = document.getElementById('finds-list');
            const surveys = await listSurveys();
            const setCount = (id, n) => { const c = document.getElementById(id); if (c) c.textContent = n; };
            const cardRows = cardCapRows();   // after the await: sdFiles may have just arrived
            setCount('caps-count', surveys.length + sdFiles.filter(f => sdKind(f.n) === 'Capture').length);
            setCount('finds-count', findsCache.length);
            const byCap = {};
            findsCache.forEach(f => { byCap[f.capture] = (byCap[f.capture] || 0) + 1; });
            if (capsEl) capsEl.innerHTML = cardRows + (surveys.length ? surveys.map(s =>
                '<div class="scope-row" style="border-left:4px solid var(--accent-cyan)">' +
                    '<div class="scope-main" data-survey="' + esc(s.name) + '" style="cursor:pointer">' +
                        '<div class="scope-title">' + ico('antenna') + ' ' + esc(surveyWhen(s.name)) + (byCap[s.name] ? ' · ' + ico('camera') + ' ' + byCap[s.name] : '') + '</div>' +
                        '<div class="scope-sub">On this phone · ' + (s.size ? sdSize(s.size) + ' · ' : '') + 'tap to analyze</div>' +
                    '</div>' +
                    '<button class="scope-del" data-del-survey="' + esc(s.name) + '" aria-label="Delete capture">✕</button>' +
                '</div>').join('')
                : cardRows ? '' : '<div class="scope-empty">' + (connectionType ? 'No captures yet. Start one above.'
                    : 'No captures on this phone. Connect the board to see the ones on its SD card.') + '</div>');
            if (!el) return;
            const html = legacyStoreExists() ? LEGACY_NOTE : '';
            if (!findsCache.length) { el.innerHTML = html + '<div class="scope-empty">No finds yet. Log a device from the Capture tab.</div>'; return; }
            el.innerHTML = html + findsCache.map((f, i) => {
                const cat = categoryOf(f.category);
                const loc = (f.lat != null)
                    ? (f.lat.toFixed(5) + ', ' + f.lng.toFixed(5) + ' · ±' + Math.round(f.acc) + 'm')
                    : ico('alert') + ' no location yet';
                const sig = f.signature
                    ? esc(f.signature.label) + (f.signature.randomMacs ? ' · ' + f.signature.randomMacs + ' random MACs' : '')
                    : 'no signature';
                return '<div class="scope-row" style="border-left:4px solid ' + cat.color + '">' +
                    '<div class="scope-main">' +
                        '<div class="scope-title">' + ico(cat.icon) + ' ' + esc(f.category) + (f.photo ? ' ' + ico('camera') : '') + '</div>' +
                        '<div class="scope-sub">' + sig + '<br>' + loc + ' · ' + new Date(f.ts).toLocaleString() + '</div>' +
                    '</div>' +
                    '<button class="scope-del" onclick="deleteFind(' + i + ')">✕</button>' +
                '</div>';
            }).reverse().join('');
        }
        // Reopen a saved survey: analyze it again and show the finished-capture
        // panel, so Log this device attaches the photo to THIS capture.
        async function openSurvey(name) {
            if (capturing) { showToast('Finish the running capture first', '…'); return; }
            try {
                const r = await window.CapFilesystem.readFile({ path: name, directory: window.CapDirectory.Documents, encoding: window.CapEncoding.UTF8 });
                lastAnalysis = analyzeCaptureText(r.data);
            } catch (e) { showToast('Could not read that survey', '✕'); return; }
            capFileName = name;
            document.getElementById('cap-done-title').textContent = 'Saved capture';
            document.getElementById('cap-summary').textContent = surveyWhen(name) + ' · ' +
                (lastAnalysis.wifi + lastAnalysis.ble) + ' packets (' + lastAnalysis.wifi + ' WiFi, ' + lastAnalysis.ble + ' BLE)';
            document.getElementById('cap-path').textContent = 'adb pull "/sdcard/Documents/' + name + '"';
            document.getElementById('cap-log-step').style.display = '';
            document.getElementById('cap-pull').hidden = false;
            paintAnalysis();
            document.getElementById('cap-idle').style.display = 'none';
            document.getElementById('cap-running').style.display = 'none';
            document.getElementById('cap-done').style.display = 'block';
            document.getElementById('cap-done').scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        async function deleteSurvey(name) {
            if (!confirm('Delete this survey capture from the phone? Logged photos stay in the log.')) return;
            try { await window.CapFilesystem.deleteFile({ path: name, directory: window.CapDirectory.Documents }); }
            catch (e) { showToast('Could not delete that survey', '✕'); return; }
            if (capFileName === name) closeCapture(); else renderFinds();
        }
        // Survey file names ride data- attributes with one delegated listener.
        document.addEventListener('click', (e) => {
            const open = e.target.closest('[data-survey]');
            if (open) { openSurvey(open.dataset.survey); return; }
            const del = e.target.closest('[data-del-survey]');
            if (del) deleteSurvey(del.dataset.delSurvey);
        });
        function deleteFind(i) {
            const f = findsCache[i];
            if (f && f.photo && window.CapFilesystem) {
                window.CapFilesystem.deleteFile({ path: f.photo, directory: window.CapDirectory.Data }).catch(() => {});
            }
            findsCache.splice(i, 1);
            savePins();
            renderFinds();
        }

        // =====================================================================
        //  Alarm tuning + signature editor (device commands)
        // =====================================================================
        // Null until the device tells us. The mute persists on the board, so a
        // detector muted in the field comes back muted -- an app that assumed
        // ON would show a lie, and with two boards around it would show the
        // wrong board's lie. Painted only from CMD:CFG, like the radios.
        let buzzerOn = null;
        let scanRestartNoted = '';
        let crashNotedBoot = '';
        // Last crash reported by the connected board (cfg.crash), or null.
        // Belongs to one board -- cleared on disconnect in clearLiveState(),
        // same as the ignore list, so a board swap can't paint board A's
        // crash onto board B's Device page.
        let lastCrash = null;
        // Reset reason (esp_reset_reason()), the same codes as the connect
        // toast above -- a few words each, not the toast's shorter wording,
        // because this line is the one place that says which watchdog fired.
        const CRASH_RESET_LABEL = { 4: 'panic', 5: 'interrupt watchdog',
                                     6: 'task watchdog', 7: 'RTC watchdog' };
        // up/heap may be absent (crashed before the first 1 Hz breadcrumb
        // tick) -- say "no details" rather than print NaN/undefined, and
        // never invent a task/uptime that was never measured.
        function crashText(c) {
            const label = CRASH_RESET_LABEL[c.reset];
            const lead = 'Last crash' + (label ? ' (' + label + ')' : '') + ': ';
            const h = typeof c.up === 'number'
                ? (c.up >= 3600 ? (c.up / 3600).toFixed(1) + ' h' : (c.up < 60 ? '<1 min' : Math.round(c.up / 60) + ' min'))
                : null;
            const mem = typeof c.heap === 'number' ? Math.round(c.heap / 1024) + ' KB free' : null;
            const when = h && mem ? 'after ' + h + ', ' + mem : null;
            const body = c.task && when ? c.task + ' ' + when
                       : c.task || when || 'no details';
            // C5 dumps carry the panic message ("assert failed: ... bt.c:562");
            // on an abort() it names the cause the PC cannot.
            return lead + body
                + (c.reason ? ' — ' + c.reason : '')
                + (c.dump ? '' : ' — no core dump')
                + (c.same === false ? ' (older firmware)' : '');
        }
        function paintCrash() {
            const row = document.getElementById('crash-row');
            const txt = document.getElementById('crash-text');
            if (!row || !txt) return;
            row.hidden = !lastCrash;
            if (lastCrash) txt.textContent = crashText(lastCrash);
        }
        // For addr2line against the ELF of the firmware that crashed.
        function copyCrash() {
            if (!lastCrash) return;
            const s = JSON.stringify(Object.assign({ board: devName }, lastCrash));
            (navigator.clipboard ? navigator.clipboard.writeText(s) : Promise.reject())
                .then(() => showToast('Crash report copied', 'clipboard'))
                .catch(() => showToast(s, 'alert'));
        }
        // ---- Device identity (name / random address) ------------------------
        // Both live in the firmware's NVS and are read at boot before the BLE
        // stack comes up, so saving either restarts the board. The device is
        // the source of truth -- with more than one board around, the app must
        // never assume it knows what a given device is called. We ask on
        // connect (CMD:CFG) rather than have the firmware push it every second;
        // identity is static config and the 1 Hz payload is the tight budget.
        // ---- Versions ----
        // APP_VERSION comes from src/main.js (Vite's appVersion()); the board's
        // "fw" from CMD:CFG (firmware/fw_version.py, same format, selftest pins
        // it). A release is exactly vX.Y.Z; anything else is an alpha build.
        let APP_VERSION = (typeof window !== 'undefined' && window.APP_VERSION) || '';
        const RELEASES_API = 'https://api.github.com/repos/B0z0dcl0wn/SignalSweep/releases/latest';
        const RELEASES_PAGE = 'https://github.com/B0z0dcl0wn/SignalSweep/releases/latest';
        const RELEASES_DL = 'https://github.com/B0z0dcl0wn/SignalSweep/releases/download/';
        const FLASHER_URL = 'https://flash.signalsweep.net/';
        let devFw = null;          // null = not connected; '' = board reports none (pre-fw firmware)
        let boardOta = false, boardChip = '';   // can the app update it, and which file it takes
        let fwBarDismissed = false;   // per connect, reset in clearLiveState()
        const relVer = s => { const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(s || ''); return m ? [+m[1], +m[2], +m[3]] : null; };
        const baseVer = s => { const m = /^v(\d+)\.(\d+)\.(\d+)/.exec(s || ''); return m ? [+m[1], +m[2], +m[3]] : null; };
        const cmpVer = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
        // Warn only when the board's major.minor is behind a RELEASE app. Never
        // for alpha on either side (the bench); no fw at all = older than this.
        // ponytail: the flasher republishes alpha firmware on main pushes between
        // tags, so a buyer flashing then never gets nudged. Rare with batched
        // pushes; upgrade = compare alpha fw by baseVer() when the app is a release.
        function fwBehind(app, fw) {
            const a = relVer(app);
            if (!a || fw === null) return false;
            if (fw === '') return true;
            const f = relVer(fw);
            return !!f && cmpVer([f[0], f[1], 0], [a[0], a[1], 0]) < 0;
        }
        // The update button compares the full version: an alpha counts as the
        // release it was built after, so v0.14.0 alpha 3 sees v0.14.1, not v0.14.0.
        function newerRelease(tag, app) {
            const t = relVer(tag), a = baseVer(app);
            return !!t && (!a || cmpVer(t, a) > 0);
        }
        function openExternal(url) {
            // Capacitor hands an off-app navigation to the system browser.
            if (window.Capacitor && window.Capacitor.isNativePlatform()) location.href = url;
            else window.open(url, '_blank', 'noopener');
        }
        // ---- Update board ----
        // The APK carries the firmware it was released with (app/tools/bundle-fw.mjs),
        // signed, so one app update brings the board along with no more downloads.
        // The hosted app carries none and points at the flasher as before.
        const verNum = s => {   // the same rule as firmware/fw_version.py fw_num()
            const m = /^v(\d+)\.(\d+)\.(\d+)(?: alpha (\d+)-g)?/.exec(s || '');
            return m ? m[1] * 10000000 + m[2] * 100000 + m[3] * 1000 + Math.min(+(m[4] || 0), 999) : 0;
        };
        const boardUpdateState = (fw, ota, info) =>
            fw === null || !info || verNum(fw) >= info.num ? 'none' : ota ? 'offer' : 'website';
        const OTA_WINDOW = 8192;   // the board's buffer: never leave more than this unconfirmed
        const OTA_WHY = { bad: 'The update file is damaged.', chip: 'This update is for a different board.',
            size: 'This board has no room for the update.', old: 'Your board already has a newer version.',
            sig: 'The update is not signed by SignalSweep, so the board refused it.',
            busy: 'Your board is busy. Try again in a minute.', stopped: 'Update stopped.', lost: 'Lost the connection.',
            sum: 'The update arrived damaged.', flash: 'The board could not save the update.', none: 'The board did not answer.' };
        let fwInfo = null;         // { ver, num } of the bundled files, null when there are none
        let updOn = false;         // from the tap until it ends; nothing else may be sent meanwhile
        let updSay = '';           // progress or result shown in the bar
        let updRestart = false;    // saved, waiting for the board to come back
        let updAt = 0;             // when it was saved
        let updGot = 0, updMsg = null, updWake = null, updCancel = false;
        let updName = '';          // the board updSay is about
        let updWant = null;        // { num, ver, said } sent; judged when the board is back
        let updWrite = null;       // selftest's pretend link
        if (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.isNativePlatform())
            fetch('fw/info.json').then(r => r.ok ? r.json() : null).then(i => { fwInfo = i; paintVersion(); }).catch(() => {});

        function onOta(m) {
            if (m.ota === 'got') {
                if (m.n <= updGot) return;   // the board repeats itself when it goes quiet
                updGot = m.n;
            } else updMsg = m;
            if (updWake) updWake();
        }
        function otaWait(ms) {
            return new Promise(res => {
                const t = setTimeout(done, ms);
                function done() { clearTimeout(t); updWake = null; res(); }
                updWake = done;
            });
        }
        function otaWrite(part) {
            if (updWrite) return updWrite(part);
            if (connectionType === 'USB') return window.UsbSerial.write({ portId: usbPortId, data: bytesToB64(part) });
            return window.BleClient.writeWithoutResponse(bleDevice.deviceId, NUS_SERVICE_UUID, NUS_RX_UUID,
                new DataView(part.buffer, part.byteOffset, part.length));
        }
        function updPaint(say) { updSay = say; paintVersion(); }

        async function sendBoardUpdate() {
            if (updOn) return;
            updName = devName;
            const cable = connectionType === 'USB';
            if (capturing || logSession) { updPaint('Stop the recording or capture first, then update.'); return; }
            updOn = true; updRestart = updCancel = false; updGot = 0; updMsg = null; updWant = null;
            const from = devFw || 'its old version';
            updPaint('Getting ready...');
            capAcquireWake();
            let why = '';
            try {
                const r = await fetch('fw/' + boardChip + '.ssu');
                if (!r.ok) throw new Error('no file for this board');
                const f = new Uint8Array(await r.arrayBuffer()), body = f.subarray(152), size = body.length;
                const want = { num: fwInfo.num, ver: fwInfo.ver, said: '' };
                await sendCommand({ ota: bytesToB64(f.subarray(0, 152)) });
                if (!updMsg) await otaWait(8000);
                if (!updMsg || updMsg.ota !== 'ready') why = (updMsg && updMsg.why) || 'none';
                else {
                    updMsg = null;
                    let step = 4096;
                    if (connectionType === 'BLE' && !updWrite) step = Math.min(509, await window.BleClient.getMtu(bleDevice.deviceId) - 3);
                    let at = 0, shown = -1;
                    while (!updMsg) {
                        const n = Math.min(step, size - at, OTA_WINDOW - (at - updGot));
                        if (n > 0 && !updCancel) { await otaWrite(body.subarray(at, at + n)); at += n; }
                        else {
                            // The board gives up after 5 s without a whole block and
                            // says so; silence for longer means the link is gone.
                            const before = updGot;
                            await otaWait(9000);
                            if (!updMsg && updGot === before) { updMsg = { ota: 'fail', why: 'none' }; break; }
                        }
                        const pct = Math.floor(updGot * 100 / size);   // what the board has, not what the phone sent
                        if (pct !== shown && !updMsg) { shown = pct; updPaint(updCancel ? 'Stopping...' : 'Sending... ' + pct + '%. Keep your phone nearby.'); }
                    }
                    // The last word can be lost to the restart itself.
                    if (updMsg.ota === 'done' || (updMsg.why === 'lost' && updGot === size)) updWant = want;
                    else why = updMsg.why;
                }
            } catch (e) { console.error('Board update:', e); why = why || (updMsg && updMsg.why) || 'lost'; }
            updOn = false;
            updRestart = !!updWant; updAt = Date.now();
            capReleaseWake();
            updPaint(updWant ? 'Saved. Your board is restarting...'
                             : (OTA_WHY[why] || OTA_WHY.stopped) + ' Your board is still on ' + from + '.');
            if (updRestart && cable) reopenAfterUpdate();
        }
        // On the cable a restart can look like an unplug, and Android forgets the
        // USB permission with it: ask once when the board is back, never in a loop.
        // Or the link never drops (C5): then nothing says it restarted, so ask it.
        async function reopenAfterUpdate() {
            for (let i = 0; i < 20 && updRestart; i++) {
                await new Promise(r => setTimeout(r, 1000));
                if (updRestart && connectionType) sendCommand({ raw: 'CMD:CFG' });
                else if (updRestart && await reopenUsbQuietly(true)) { if (connectionType) return; break; }
            }
            if (updRestart) { updRestart = false; updPaint('Saved. Connect to your board again to finish.'); }
        }
        function cancelBoardUpdate() { updCancel = true; updPaint('Stopping...'); }

        // Back after the restart: did the new version stay? Kept until another
        // board answers, because a bad version can start and still roll back.
        const TRIAL_S = 32;   // the board keeps a new version after 30 s; losing power before that brings the old one back
        function judgeUpdate(name, uptime) {
            updRestart = false;
            if (name !== updName) { updSay = ''; updWant = null; return; }
            if (!updWant) return;
            const up = verNum(devFw) >= updWant.num, trial = up && uptime < TRIAL_S;
            const say = trial ? 'Your board is testing ' + updWant.ver + '. Keep it powered for 30 seconds.'
                : up ? 'Both on ' + updWant.ver + '.'
                : 'The new version didn\'t get through its first 30 seconds, so your board went back to ' + devFw + '. Keep it powered and try again.';
            if (trial) setTimeout(() => { if (connectionType) sendCommand({ raw: 'CMD:CFG' }); }, (TRIAL_S - uptime) * 1000);
            if (say === updWant.said) return;   // every settings reply lands here; OK must stick
            updWant.said = updSay = say;
            fwBarDismissed = false;
        }

        function paintVersion() {
            const fwEl = document.getElementById('ver-fw');
            if (fwEl) fwEl.textContent = devFw === null ? '-' : (devFw || 'not reported (older firmware)');
            const bar = document.getElementById('fw-bar');
            if (!bar) return;
            const st = boardUpdateState(devFw, boardOta, fwInfo);
            const old = st === 'website' || (!fwInfo && fwBehind(APP_VERSION, devFw));
            bar.hidden = !(updOn || updSay || (!fwBarDismissed && (st === 'offer' || old)));
            if (bar.hidden) return;
            const board = devFw || 'an older version';
            document.getElementById('fw-bar-msg').textContent = updSay ||
                (st === 'offer' ? 'Your board is on ' + board + '. This app has ' + fwInfo.ver + '. Updating needs a steady connection, so keep your phone next to the board.'
                 : st === 'website' ? 'Your board is on ' + board + '. One last update from a computer, then it\'s done from here.'
                 : 'Firmware ' + (devFw || '(no version)') + ' is older than this app (' + APP_VERSION + ').');
            document.getElementById('fw-bar-web').hidden = updOn || !!updSay || !old;
            const go = document.getElementById('fw-bar-go');
            go.hidden = updOn || updRestart || st !== 'offer';
            go.textContent = updSay ? 'Try again' : 'Update board';
            const no = document.getElementById('fw-bar-no');
            no.textContent = updOn ? 'Cancel' : updSay ? 'OK' : 'Not now';
            no.hidden = updOn && updCancel;
        }
        function dismissFwBar() {
            if (updOn) { cancelBoardUpdate(); return; }
            updSay = ''; fwBarDismissed = true; paintVersion();
        }
        // ponytail: the ONLY network request this app makes on its own account,
        // and only when tapped. No background check: a detector that phones home
        // leaves a trail. Nothing about the board goes in it. selftest pins this.
        async function checkForUpdate() {
            const out = document.getElementById('ver-result');
            out.textContent = 'Checking...';
            try {
                const r = await fetch(RELEASES_API, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
                if (!r.ok) throw new Error('HTTP ' + r.status);
                const rel = await r.json();
                const tag = String(rel.tag_name || '');
                if (newerRelease(tag, APP_VERSION)) {
                    out.textContent = tag + ' is available.';
                    showAppUpdate(tag, rel);
                } else out.textContent = 'Up to date (latest is ' + (tag || 'unknown') + ').';
            } catch (e) {
                out.textContent = 'Could not check: ' + e.message;
            }
        }

        let appApk = '', appReady = false, appLoading = false;   // the .apk on offer, downloaded, downloading
        const appPopupOpen = () => document.getElementById('update-modal').classList.contains('active');
        function showAppUpdate(tag, rel) {
            // Only an .apk on this repo's releases; without one, Update opens the page.
            appApk = (rel.assets || []).map(x => String(x.browser_download_url || ''))
                .find(u => u.startsWith(RELEASES_DL) && u.endsWith('.apk')) || '';
            appReady = false;
            const notes = String(rel.body || '').split('\n').filter(l => /^[-*] /.test(l)).map(l => l.slice(2).replace(/\*\*/g, '').trim());
            document.getElementById('update-title').textContent = tag + ' is out';
            document.getElementById('update-notes').replaceChildren(...(notes.length ? notes : ['No notes for this version.']).map(t => {
                const li = document.createElement('li');
                li.textContent = t;
                return li;
            }));
            document.getElementById('update-msg').textContent = '';
            document.getElementById('update-go').hidden = false;
            document.getElementById('update-modal').classList.add('active');
        }

        // Update in the popup: download here, then Android's own Install box.
        async function startAppUpdate() {
            const msg = document.getElementById('update-msg'), go = document.getElementById('update-go');
            if (appLoading) return;
            if (!appApk) { openExternal(RELEASES_PAGE); return; }
            // Installing closes the app.
            if (capturing || logSession) { msg.textContent = 'Stop the recording or capture first, then update.'; return; }
            if (updOn) { msg.textContent = 'Let the board finish updating first.'; return; }
            let sub = null;
            appLoading = go.hidden = true;
            try {
                if (!appReady) {
                    msg.textContent = 'Downloading...';
                    sub = await window.Updater.addListener('progress', p => {
                        if (!appPopupOpen()) window.Updater.cancel();   // closing the popup stops it
                        go.hidden = true;
                        msg.textContent = 'Downloading... ' + p.pct + '%';
                    });
                    await window.Updater.download({ url: appApk });
                    if (!appPopupOpen()) return;
                    appReady = true;
                }
                msg.textContent = 'Tap Install when Android asks, then Open. The first time, Android has you allow SignalSweep to install apps.';
                await window.Updater.install();
            } catch (e) {
                msg.textContent = 'The download didn\'t finish (' + e.message + '). Check your internet connection and try again.';
                if (appReady) msg.textContent = 'Android couldn\'t open the update: ' + e.message;
            } finally {
                if (sub) sub.remove();
                appLoading = go.hidden = false;
            }
        }
        if (typeof document !== 'undefined' && document.getElementById('ver-check') &&
            window.Capacitor && window.Capacitor.isNativePlatform())
            document.getElementById('ver-check').hidden = false;   // APK only; the web app is always current

        function applyConfigToSettings(cfg) {
            devFw = typeof cfg.fw === 'string' ? cfg.fw : '';
            boardOta = !!cfg.ota; boardChip = cfg.chip || '';
            // Up for longer than since it was saved: not restarted yet.
            if (!(updRestart && cfg.uptime > (Date.now() - updAt) / 1000 + 2)) judgeUpdate(cfg.ble_name || 'SignalSweep', cfg.uptime);
            paintVersion();
            if (typeof cfg.uptime === 'number') setTimeout(function () { readPendingLog(cfg.ble_name); }, 1500);
            const nameEl = document.getElementById('cfg-name');
            const rndEl  = document.getElementById('cfg-randmac');
            if (nameEl && typeof cfg.ble_name === 'string') nameEl.value = cfg.ble_name;
            if (rndEl) rndEl.checked = !!cfg.rand_mac;
            devRandMac = !!cfg.rand_mac;
            setPinUi(cfg.pin, cfg.phones);
            suggestPin();
            askNotify();
            boardMarksAlerts = !!cfg.al;
            paintPhoneAlerts();
            authFails = 0;
            setRxOnlyUi(!!cfg.rx_only);
            setRadioUi(cfg);
            if (typeof cfg.attack === 'boolean') setAttackUi(cfg.attack);
            if (typeof cfg.beep_mask === 'number') setBeepUi(cfg.beep_mask);
            setBuzzerUi(cfg.buzzer);
            setLedUi(cfg.led);
            setBriUi(cfg.bri);
            setThemeUi(cfg.theme);
            setVolUi(cfg.vol);
            setRemindUi(cfg.remind);
            setBandUi(cfg.band);
            // Absent means "unknown" (the board couldn't lock its list in
            // time), never "empty" -- keep the last list the app had.
            if (Array.isArray(cfg.ignore)) {
                ignoredMacs = new Map(cfg.ignore.map(([mac, c]) => [String(mac).toUpperCase(), c]));
                paintIgnoreList();
                renderScope();
            }
            if (cfg.ignore_full) showToast('Ignore list full (' + IGNORE_MAX + ')', 'alert');
            devName = (typeof cfg.ble_name === 'string' && cfg.ble_name) || 'SignalSweep';
            if (typeof cfg.uptime === 'number') bootAt = Date.now() - cfg.uptime * 1000;
            setClockUi(cfg.epoch);
            setSdUi(cfg.sd, cfg.sd_free);
            batFit = !!cfg.bat_fit;
            batMv = typeof cfg.bat_mv === 'number' ? cfg.bat_mv : null;
            setBatUi(batFit ? bat : null);
            // F2 pairing hole: if the {time} push queued ahead of this CFG
            // request was dropped (a USB-open reset can land between the two),
            // the reply still arrives and stops the retry loop above with the
            // board's epoch never actually set. Catch that here, once per
            // connection, and only for firmware that reports epoch at all --
            // older firmware omits the field, which must never trigger a resend.
            if (typeof cfg.epoch === 'number' && !timeResyncSent) {
                const now = Math.floor(Date.now() / 1000);
                if (cfg.epoch === 0 || Math.abs(cfg.epoch - now) > 5) {
                    timeResyncSent = true;
                    sendCommand({ time: now });
                }
            }
            // A board that crashed says so once per boot (CMD:CFG arrives three
            // times on connect). Codes are esp_reset_reason().
            const crash = { 4: 'crashed (panic)', 5: 'hit a watchdog', 6: 'hit a watchdog',
                            7: 'hit a watchdog', 9: 'browned out' }[cfg.reset];
            const bootKey = devName + '@' + Math.round(bootAt / 10000);
            if (crash && crashNotedBoot !== bootKey) {
                crashNotedBoot = bootKey;
                showToast(devName + ' restarted: it ' + crash, 'alert');
            }
            // Keep the reset reason alongside the crash detail -- crashText()
            // leads the line with it, and Copy JSON should carry it too.
            lastCrash = cfg.crash ? Object.assign({ reset: cfg.reset }, cfg.crash) : null;
            paintCrash();
            // The board restarted its own Bluetooth scan after finding it
            // stopped (C5 went BLE-deaf for a drive, 2026-12-04). Say so once a boot.
            if (cfg.scan_restarts > 0 && scanRestartNoted !== bootKey) {
                scanRestartNoted = bootKey;
                showToast(devName + ' restarted its Bluetooth scan ' + cfg.scan_restarts + 'x this boot', 'alert');
            }
            // Alert log. log_boot/log_secs are the board's current ordering key:
            // the bookmark a session starts from. They also feed this phone's
            // own fallback guess (noteBootEpoch/logBootEpochs) for dating
            // records from a boot the board itself never anchored -- no host
            // connected before power was lost. A board any phone reached while
            // running anchors its own boots (host_time.h / alert_log.cpp
            // epochs.bin) and that wins; this is only the "nobody else dated
            // it" case.
            if (typeof cfg.log_n === 'number') logHeld = cfg.log_n;
            if (typeof cfg.log_boot === 'number') logBootNow = cfg.log_boot;
            if (typeof cfg.log_secs === 'number') logSecsNow = cfg.log_secs;
            noteBootEpoch(logBootNow, logSecsNow);
            if (typeof cfg.log === 'boolean') setLogUi(cfg.log);
            renderStatusStrip();
        }

        // Which categories the buzzer is allowed to speak. One bit per firmware
        // AlertCategory -- this bit order IS the contract with
        // hardware_manager.h's enum; change one, change both.
        const BEEP_BITS = { alpr: 1, bodycam: 2, drone: 4, tracker: 8, generic: 16, follow: 32 };

        // Device is the authority, same as the radios: the boxes paint from the
        // last CMD:CFG, never optimistically. The mask persists on the board, so
        // one that ran headless comes back with its own idea of what beeps.
        // The last mask the DEVICE confirmed, null until it tells us. Every
        // toggle is computed from this, never from the DOM -- that is the whole
        // fix. These rows used to be <input type="checkbox">, and a checkbox
        // flips itself on tap before any write is even attempted, so a rejected
        // or dropped write left the box showing a mask the board did not have,
        // for the rest of the session, with nothing on screen to say so.
        let deviceBeepMask = null;
        // What we have asked the device for but have not yet seen echoed back.
        // Toggles chain off this so a second tap inside the ~1 s echo window
        // builds on the first instead of overwriting it -- computing every tap
        // from the last CONFIRMED mask silently discarded the earlier one
        // (measured on the bench: five quick taps that should have muted
        // everything left two categories still sounding). This decides only
        // what the next command asks for; the rows still paint from the device.
        let pendingMask = null;
        let pendingSince = 0;
        // A write that never lands must not leave a phantom for later taps to
        // build on, so intent expires and the next tap resyncs to the truth.
        const PENDING_TTL_MS = 3000;

        function setBeepUi(mask) {
            if (pendingMask !== null &&
                (mask === pendingMask || Date.now() - pendingSince > PENDING_TTL_MS)) {
                pendingMask = null;
            }
            if (typeof mask !== 'number') pendingMask = null;
            deviceBeepMask = (typeof mask === 'number') ? mask : null;
            for (const key in BEEP_BITS) {
                const el = document.getElementById('beep-' + key);
                if (el) el.classList.remove('pending');
            }
            paintAlertRows();
            setSoundsSummary();
        }

        // Flip one bit off the device-confirmed mask and send the whole mask.
        // No optimistic paint and no success toast: the acknowledgement is the
        // next frame from the device, which the 1 Hz echo guarantees is under a
        // second away. If the write never lands, that frame repaints the old
        // value and the row goes back on its own -- self-healing, with
        // sendCommand's own transport error toast saying why.
        function toggleBeep(key) {
            const base = pendingMask !== null ? pendingMask : deviceBeepMask;
            if (base === null) { showToast('Waiting for the device', '…'); return; }
            const bit = BEEP_BITS[key];
            if (!bit) return;
            pendingMask = base ^ bit;
            pendingSince = Date.now();
            const el = document.getElementById('beep-' + key);
            if (el) el.classList.add('pending');
            sendCommand({ beep_mask: pendingMask });
        }

        // Each category row is a plain On/Off switch. Sound and Lights are
        // global, so "will this row actually do anything" is one line above
        // the list (#alerts-dead) rather than a per-row chip: with both
        // outputs off, five switches reading On must not stand unqualified.
        function paintAlertRows() {
            for (const key in BEEP_BITS) {
                const el = document.getElementById('beep-' + key);
                if (!el) continue;
                const on = deviceBeepMask === null ? null : (deviceBeepMask & BEEP_BITS[key]) !== 0;
                el.dataset.on = on === null ? '' : (on ? '1' : '0');
                const state = el.querySelector('.snd-state');
                if (!state) continue;
                state.textContent = on === null ? '—' : on ? 'On' : 'Off';
                state.classList.toggle('on', on === true);
                state.classList.toggle('off', on === false);
            }
            const dead = document.getElementById('alerts-dead');
            if (dead) dead.hidden = phoneAlerts || !(buzzerOn === false && ledMode === 0);
        }

        // What is currently muted, on the Alerts heading itself, so the
        // section says what it is set to before you scroll into it.
        // The icon says how (bell both, volume sound only, bulb lights only, bell-off nothing
        // can alert), the word says how many categories.
        function setSoundsSummary() {
            const btn = document.getElementById('alerts-summary');
            if (!btn) return;
            if (deviceBeepMask === null || buzzerOn === null) {
                btn.textContent = '—';
                btn.classList.remove('on');
                return;
            }
            const keys = Object.keys(BEEP_BITS);
            const n = keys.filter(k => (deviceBeepMask & BEEP_BITS[k]) !== 0).length;
            const sound = buzzerOn, light = ledMode !== 0;
            const icon = n === 0 || (!sound && !light && !phoneAlerts) ? 'bell-off'
                       : sound === light ? 'bell' : sound ? 'volume' : 'bulb';
            const one = n === 1 ? { alpr: 'ALPR', bodycam: 'body cams', drone: 'drones', tracker: 'trackers', generic: 'other', follow: 'following trackers' }[keys.find(k => deviceBeepMask & BEEP_BITS[k])] : null;
            const what = !sound && !light && !phoneAlerts ? 'off'
                       : n === 0 ? 'none' : n === keys.length ? 'all' : one || n + '/' + keys.length;
            btn.innerHTML = ico(icon) + ' ' + esc(what);
            btn.classList.toggle('on', icon !== 'bell-off');
        }

        // The device is the authority on the radios too: the toggles never
        // paint themselves optimistically, they paint what the last cfg reply
        // said, and the firmware answers every BLE_SCAN/WIFI_SCAN command with
        // a fresh one. Absent keys (older firmware) leave the button alone.
        function setRadioUi(cfg) {
            const paint = (id, on) => {
                const b = document.getElementById(id);
                if (!b || typeof on !== 'boolean') return;
                b.textContent = on ? 'On' : 'Off';
                b.classList.toggle('on', on);
                b.classList.toggle('off', !on);
                b.dataset.on = on ? '1' : '0';
            };
            paint('btn-ble-scan', cfg.ble_scan);
            paint('btn-wifi-scan', cfg.wifi_scan);
        }

        function toggleRadio(id, cmdPrefix) {
            const b = document.getElementById(id);
            const on = !b || b.dataset.on !== '0';
            sendCommand({ raw: cmdPrefix + (on ? ':OFF' : ':ON') });
        }
        function toggleBleScan()  { toggleRadio('btn-ble-scan', 'CMD:BLE_SCAN'); }
        function toggleWifiScan() { toggleRadio('btn-wifi-scan', 'CMD:WIFI_SCAN'); }

        // Attack-gear detection. The device is the authority (it persists the
        // flag), so the button paints only from cfg/push, never optimistically.
        let deviceAttack = false;
        let attackPendingUntil = 0;
        const ATTACK_PENDING_MS = 1500;
        function setAttackUi(on) {
            deviceAttack = !!on;
            const b = document.getElementById('btn-attack');
            if (!b) return;
            b.textContent = on ? 'On' : 'Off';
            b.classList.toggle('on', !!on);
            b.classList.toggle('off', !on);
        }
        function toggleAttack() {
            const want = !deviceAttack;
            attackPendingUntil = Date.now() + ATTACK_PENDING_MS;
            setAttackUi(want);
            sendCommand({ attack: want });
        }

        // Reminder chirp. The device is the authority and persists it; the
        // switch paints ONLY from cfg/push frames (the firmware answers the
        // command with a fresh CMD:CFG), never on tap.
        let deviceRemind = null;
        function setRemindUi(on) {
            if (typeof on !== 'boolean') return;   // older firmware: row stays hidden
            deviceRemind = on;
            const row = document.getElementById('remind-row');
            if (row) row.hidden = false;
            const b = document.getElementById('btn-remind');
            if (!b) return;
            b.textContent = on ? 'On' : 'Off';
            b.classList.toggle('on', on);
            b.classList.toggle('off', !on);
        }
        function toggleRemind() {
            if (deviceRemind === null) return;
            sendCommand({ remind: !deviceRemind });
        }

        // ===================== Alert log =====================
        // The board records every alert its buzzer sounds to its own flash
        // (firmware/src/alert_log.h). No phone is required, which is the point:
        // a detector wired into a car logs the whole drive while the phone is in
        // a pocket, dead, or at home. The app only turns it on and reads it back.
        //
        // Start/Stop is an app-side BOOKMARK, not a board mode. The board keeps
        // logging either way; a session just remembers "from here" so Stop can
        // read back that stretch. Stopping never disables the board's log.
        let deviceLog = false;
        let logPendingUntil = 0;
        const LOG_PENDING_MS = 1500;
        // Mirrors ALERT_LOG_MAX_RECS in firmware/src/alert_log.h; selftest pins them.
        const LOG_MAX_RECS = 100000;
        const LOG_SESSION_KEY = 'logSession';
        const LOG_EPOCHS_KEY = 'logBootEpochs';
        let logHeld = 0, logBootNow = 0, logSecsNow = 0;
        let logSession = null;   // { boot, secs, at }

        // A record carries (boot, seconds-since-boot), never a wall clock: the
        // board has no clock of its own and is deliberately offline. Any boot this phone has
        // actually seen can be dated, though, so remember when each one started
        // and old records become real timestamps. First observation wins --
        // later ones drift with the board's own clock.
        let logBootEpochs = {};
        try { logBootEpochs = JSON.parse(localStorage.getItem(LOG_EPOCHS_KEY) || '{}'); } catch (e) { logBootEpochs = {}; }

        function saveBootEpochs() {
            const keys = Object.keys(logBootEpochs).map(Number).sort(function (a, b) { return a - b; });
            while (keys.length > 200) delete logBootEpochs[keys.shift()];
            try { localStorage.setItem(LOG_EPOCHS_KEY, JSON.stringify(logBootEpochs)); } catch (e) {}
        }

        function noteBootEpoch(boot, secs) {
            if (!boot || typeof secs !== 'number') return;
            if (logBootEpochs[boot]) return;
            logBootEpochs[boot] = Date.now() - secs * 1000;
            saveBootEpochs();
        }

        // Anchors the board stored itself (from a host time push).
        // They win over this phone's own guesses: the board saw the boot, while
        // the phone may never have. Seconds on the wire, ms here.
        //
        // NOT persisted, and NOT merged into the global logBootEpochs: those
        // anchors come back on every readback keyed only by boot number, with
        // no board identity attached, so reading board A then board B would
        // silently date B's boots with A's anchors (and the collision would
        // never surface -- both boards can reuse boot 7). Each read gets its
        // own map (logRx.epochs); logWallClock checks that map first and only
        // falls back to logBootEpochs (this phone's own per-boot guesses,
        // still global, still the right thing for a board this phone has
        // watched continuously) when the current read has nothing for a boot.
        function adoptBoardEpochs(map, into) {
            Object.keys(map).forEach(function (b) {
                if (typeof map[b] === 'number' && map[b] > 0) into[b] = map[b] * 1000;
            });
        }

        function setLogUi(on) {
            deviceLog = !!on;
            const b = document.getElementById('btn-log');
            if (b) {
                b.textContent = on ? 'On' : 'Off';
                b.classList.toggle('on', !!on);
                b.classList.toggle('off', !on);
            }
            const note = document.getElementById('log-note');
            if (note) {
                if (!on) {
                    note.textContent = 'Off. ' + (sdState === 1
                        ? 'The SD card still logs every alert; this is the copy in the board\'s own memory.'
                        : 'Without an SD card the board keeps no record of what it beeped at.');
                } else {
                    const pct = Math.min(100, Math.round((logHeld / LOG_MAX_RECS) * 1000) / 10);
                    note.textContent = 'Recording every alert on the board, with or without the phone. '
                        + logHeld.toLocaleString() + ' held (' + pct + '% full)'
                        + (logHeld >= LOG_MAX_RECS ? ' — oldest are being overwritten.' : '.');
                }
            }
            paintLogSession();
        }

        // The Record bar on Sweep. Idle it is one button; running it is a lit
        // bar reading elapsed, what has gone into the log, what has been
        // pinned, and which category is being pinned -- so "am I recording?"
        // and "recording what?" are both answered without a tap.
        function paintLogSession() {
            const bar  = document.getElementById('rec-bar');
            const b    = document.getElementById('btn-record-session');
            const read = document.getElementById('rec-read');
            const stop = document.getElementById('btn-record-stop');
            if (!bar || !b) return;
            const live = !!logSession;
            bar.classList.toggle('live', live);
            b.textContent = live ? '● REC' : '● Record';
            if (stop) stop.hidden = !live;
            if (!read) return;
            if (!live) {
                read.textContent = connectionType
                    ? 'Log what the board beeps at, and pin what you choose.'
                    : 'Connect the board to record an outing.';
                return;
            }
            // m:ss, not fmtUptime's "4m": a recording that reads "0m" for its
            // first whole minute looks like it did not start.
            const secs = Math.max(0, Math.floor((Date.now() - logSession.at) / 1000));
            const el = secs < 3600
                ? Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0')
                : Math.floor(secs / 3600) + ':' + String(Math.floor(secs / 60) % 60).padStart(2, '0')
                  + ':' + String(secs % 60).padStart(2, '0');
            const alerts = alertCount === null ? null : Math.max(0, alertCount - logSession.alerts0);
            const pins = Math.max(0, pinsCache.length - logSession.pins0);
            const bits = [el];
            if (alerts !== null) bits.push(alerts + (alerts === 1 ? ' alert' : ' alerts'));
            if (pins) bits.push(pins + (pins === 1 ? ' pin' : ' pins'));
            if (logSession.skipped) bits.push(logSession.skipped + ' not pinned (no good GPS fix)');
            const cats = logSession.cats || [];
            read.textContent = bits.join(' · ') + ' — ' + (!cats.length ? 'no location saved'
                : 'pinning ' + (cats.length === REC_CATS.length ? 'everything'
                    : REC_CATS.filter(c => cats.indexOf(c[0]) >= 0).map(c => c[1]).join(', ')));
        }

        function toggleAlertLog() {
            const want = !deviceLog;
            logPendingUntil = Date.now() + LOG_PENDING_MS;
            setLogUi(want);
            sendCommand({ log: want });
        }

        // Nobody who taps Start wants to be told they cannot. Enabling is
        // announced rather than silent, and it stays on afterwards -- the car
        // case depends on the board still logging once you walk away.
        function toggleLogSession() {
            if (!connectionType) { showToast('Connect the device first', '…'); return; }
            if (logSession) { stopLogSession(); return; }
            paintRecCats();
            const m = document.getElementById('rec-modal');
            if (m) m.classList.add('active');
        }

        // The board's clock now: log_secs arrives once per connection, so count
        // on from bootAt (see startLogSession).
        function logSecsAt() {
            return bootAt === null ? logSecsNow
                : Math.max(logSecsNow, Math.floor((Date.now() - bootAt) / 1000));
        }

        function startLogSession() {
            const m = document.getElementById('rec-modal');
            if (m) m.classList.remove('active');
            if (!connectionType) { showToast('Connect the device first', '…'); return; }
            if (logSession) return;
            if (!deviceLog) {
                logPendingUntil = Date.now() + LOG_PENDING_MS;
                setLogUi(true);
                sendCommand({ log: true });
            }
            // One bracketed act. Recording an outing means both halves: the
            // board writes what it beeped at, and the phone pins the categories
            // ticked in the popup.
            // The bookmark must be the board's clock NOW, not when we connected.
            // log_boot/log_secs arrive only in the CMD:CFG reply, which is asked
            // for once per connection, so logSecsNow is frozen at connect time --
            // starting a recording an hour into a drive bookmarked an hour ago
            // and read back alerts from before the tap. log_secs is seconds since
            // boot, which is exactly what bootAt (from cfg.uptime) tracks, so it
            // can be recomputed here with no extra round trip and no extra bytes
            // on the push, which is the tightest budget on the device.
            logSession = {
                boot: logBootNow, secs: logSecsAt(), at: Date.now(), dev: devName || '',
                alerts0: (alertCount === null ? 0 : alertCount),
                pins0: pinsCache.length,
                // The consent, frozen for this recording: a dropped link that
                // resumes carries it on, a new recording asks again.
                cats: [...recCats], skipped: 0
            };
            handledMacs.clear();
            // Ask for location now, while the popup's answer is fresh, and wake
            // a cold GPS. The fix itself is thrown away.
            if (recCats.size) getFix().catch(() => {});
            try { localStorage.setItem(LOG_SESSION_KEY, JSON.stringify(logSession)); } catch (e) {}
            paintLogSession();
            showToast('Recording — the board is logging', '●');
        }

        // A recording ends when the link does (field, 2026-12-01: a dropped
        // link left REC running for an hour). The board kept logging, so the
        // bookmark is parked and read back on the next connect to that board.
        const LOG_PENDING_KEY = 'logPendingRead';
        function endLogSessionOnDrop() {
            if (!logSession) return;
            const sess = logSession;
            logSession = null;
            try { localStorage.removeItem(LOG_SESSION_KEY); localStorage.setItem(LOG_PENDING_KEY, JSON.stringify(Object.assign({ parkedAt: Date.now() }, sess))); } catch (e) {}
            paintLogSession();
            showToast('Recording stopped: board disconnected. Reconnect and it saves the log.', '○');
        }
        function readPendingLog(cfgName) {
            let sess = null;
            try { sess = JSON.parse(localStorage.getItem(LOG_PENDING_KEY) || 'null'); localStorage.removeItem(LOG_PENDING_KEY); } catch (e) {}
            if (!sess) return;
            // Another board's boot numbers mean nothing here.
            if (sess.dev && cfgName && sess.dev !== cfgName) { showToast('Recording was on ' + sess.dev + ', not read back', '○'); return; }
            // A blip (the 2026-12-01 USB -71, a quick replug) carries the
            // recording on rather than ending it; the board logged throughout.
            if (Date.now() - (sess.parkedAt || 0) < 60000) {
                delete sess.parkedAt;
                logSession = sess;
                try { localStorage.setItem(LOG_SESSION_KEY, JSON.stringify(sess)); } catch (e) {}
                paintLogSession();
                showToast('Reconnected: still recording', '✓');
                return;
            }
            saveAlertLog(false, sess);
        }

        function stopLogSession() {
            const sess = logSession;
            logSession = null;
            try { localStorage.removeItem(LOG_SESSION_KEY); } catch (e) {}
            // Stopping never turns the board's own log off: the car case wants
            // it still logging after you put the phone away.
            paintLogSession();
            saveAlertLog(false, sess);
        }

        // ---- readback ----------------------------------------------------
        // Bulk, so it follows the capture precedent: a JSON header frame, then
        // base64 payload lines, then a done frame. Paged with an explicit skip
        // because several alerts can share one second, which a timestamp-only
        // cursor would force the app to de-duplicate.
        let logRx = null;
        const LOG_RX_TIMEOUT_MS = 12000;
        // The board-supplied anchors from the most recent readback -- see the
        // comment on adoptBoardEpochs for why this is separate from
        // logBootEpochs and lives only in memory, one board at a time.
        let lastReadEpochs = {};
        // The board sent its own dates (any `epochs` key, even empty). Then a
        // start it doesn't list is undated: this phone's guesses are keyed by
        // boot number alone, so they could be another board's.
        let lastReadDated = false;

        function handleLogFrame(o) {
            if (!logRx) return;
            if (o.names) logRx.names = String(o.names).split('\n').filter(Boolean);
            if (o.epochs) { logRx.dated = true; adoptBoardEpochs(o.epochs, logRx.epochs); }
            if (o.err) { logRx.fail('device: ' + o.err); return; }
            if ('more' in o) logRx.more = !!o.more;
            if (o.done) logRx.page();
        }

        function readAlertLog(fromBoot, fromSecs, onProgress) {
            return new Promise(function (resolve, reject) {
                if (logRx) { reject(new Error('a readback is already running')); return; }
                const st = {
                    recs: [], names: [], epochs: {}, more: false, skip: 0, timer: null,
                    fail: function (msg) { clearTimeout(st.timer); logRx = null; reject(new Error(msg)); },
                    arm: function () {
                        clearTimeout(st.timer);
                        st.timer = setTimeout(function () { st.fail('the board stopped replying'); }, LOG_RX_TIMEOUT_MS);
                    },
                    page: function () {
                        // One page done. Keep going only while the board says
                        // more remain, advancing skip by what actually arrived.
                        if (onProgress) onProgress(st.recs.length);
                        if (!st.more) {
                            clearTimeout(st.timer); logRx = null;
                            lastReadEpochs = st.epochs;
                            lastReadDated = !!st.dated;
                            resolve({ recs: st.recs, names: st.names, epochs: st.epochs });
                            return;
                        }
                        st.skip = st.recs.length;
                        st.more = false;
                        st.arm();
                        sendCommand({ raw: 'CMD:LOG:READ:' + fromBoot + ':' + fromSecs + ':' + st.skip });
                    }
                };
                logRx = st;
                st.arm();
                sendCommand({ raw: 'CMD:LOG:READ:' + fromBoot + ':' + fromSecs + ':0' });
            });
        }

        // 16-byte fixed records; the layout is the wire contract with
        // firmware/src/alert_log.h and app/selftest.js pins the two together.
        function parseLogRecords(chunks, names) {
            const out = [];
            for (const bytes of chunks) {
                for (let i = 0; i + 16 <= bytes.length; i += 16) {
                    const boot = bytes[i] | (bytes[i + 1] << 8);
                    const secs = (bytes[i + 2] | (bytes[i + 3] << 8) |
                                  (bytes[i + 4] << 16) | (bytes[i + 5] << 24)) >>> 0;
                    let mac = '';
                    for (let k = 0; k < 6; k++) {
                        mac += (k ? ':' : '') + bytes[i + 6 + k].toString(16).padStart(2, '0');
                    }
                    const ruleIdx = bytes[i + 13];
                    out.push({
                        boot: boot, secs: secs,
                        mac: mac.toUpperCase(),
                        cat: bytes[i + 12],
                        rule: (names && ruleIdx < names.length) ? names[ruleIdx] : '',
                        rssi: (bytes[i + 14] << 24) >> 24
                    });
                }
            }
            return out;
        }

        // Category byte -> label. Mirrors AlertCategory in
        // firmware/src/hardware_manager.h; selftest pins the order.
        const LOG_CATS = ['ALPR / Camera', 'Body Cam', 'Drone', 'Tracker', 'Other', 'Following you'];

        function logWallClock(rec) {
            // The current read's board anchors win -- they name the board that
            // was just asked. Only a board too old to send any falls back to
            // this phone's own guesses.
            const epoch = lastReadEpochs[rec.boot] || (!lastReadDated && logBootEpochs[rec.boot]);
            return epoch ? new Date(epoch + rec.secs * 1000) : null;
        }

        function logWhen(rec) {
            const when = logWallClock(rec);
            const pad = function (n) { return String(n).padStart(2, '0'); };
            return when
                ? when.getFullYear() + '-' + pad(when.getMonth() + 1) + '-' + pad(when.getDate()) +
                  ' ' + pad(when.getHours()) + ':' + pad(when.getMinutes()) + ':' + pad(when.getSeconds())
                // A boot nobody dated (no host connected before the
                // power went) cannot be placed in time. Say how far into it.
                : 'boot ' + rec.boot + ' +' + rec.secs + 's';
        }

        function logVendor(rec) {
            try { return vendorOf({ mac: rec.mac, pub: true }) || ''; } catch (e) { return ''; }
        }

        function logLine(rec) {
            const cat = LOG_CATS[rec.cat] || ('cat ' + rec.cat);
            const vend = logVendor(rec);
            return [logWhen(rec).padEnd(19), cat.padEnd(13), rec.mac, vend.padEnd(18),
                    rec.rule ? '"' + rec.rule + '"' : '', String(rec.rssi)]
                   .join('  ').replace(/\s+$/, '');
        }

        function logSummary(recs) {
            const by = {};
            const macs = {};
            for (const r of recs) {
                const k = LOG_CATS[r.cat] || 'Other';
                by[k] = (by[k] || 0) + 1;
                macs[r.mac] = 1;
            }
            return { total: recs.length, devices: Object.keys(macs).length, by: by };
        }

        // Oldest-first records -> one entry per device and category, newest first.
        function logDevices(recs) {
            const by = new Map();
            for (const r of recs) {
                const k = r.mac + '|' + r.cat;
                const d = by.get(k) || { mac: r.mac, cat: r.cat, best: -128, recs: [] };
                by.delete(k); by.set(k, d);      // re-insert: the last heard ends up last
                d.recs.push(r);
                if (r.rule) d.rule = r.rule;
                if (r.rssi > d.best) d.best = r.rssi;
            }
            return [...by.values()].reverse();
        }

        // The last hour, across restarts. This start is placed by the board's own
        // clock, earlier ones by wall clock. A start nobody dated stays only if
        // it could be inside the hour: not when a LATER start is already older.
        function logLastHour(recs, bootNow, secsNow, nowMs) {
            const cut = nowMs - 3600000;
            const old = Object.keys(lastReadEpochs).map(Number)
                .filter(b => b < bootNow && lastReadEpochs[b] <= cut);
            const newestOld = old.length ? Math.max.apply(null, old) : -1;
            return recs.filter(function (r) {
                if (r.boot === bootNow) return r.secs >= secsNow - 3600;
                const w = logWallClock(r);
                return w ? w.getTime() >= cut : r.boot > newestOld;
            });
        }

        // Read from the bookmark on, or null once the reason has been toasted.
        async function fetchLog(boot, secs) {
            showToast('Reading the log from the board…', '…');
            try {
                const got = await readAlertLog(boot, secs, function (n) {
                    if (n && n % 512 === 0) showToast('Read ' + n + '…', '…');
                });
                return parseLogRecords(got.recs, got.names);
            } catch (e) {
                showToast('Could not read the log: ' + e.message, 'alert');
                return null;
            }
        }

        // Settings > Recording > View log. Reads only what the range needs, and
        // writes no file.
        async function viewLog(range) {
            if (!connectionType) { showToast('Connect the device first', '…'); return; }
            if (range !== 'all' && !logBootNow) { showToast('Still waiting for the board. Try again in a moment.', '…'); return; }
            const boot = logBootNow, secs = logSecsAt();
            let from = [0, 0];
            if (range === 'drive') from = [boot, 0];
            // ponytail: up for less than an hour reads back 20 starts. More
            // restarts than that inside an hour would be missed.
            if (range === 'hour') from = secs >= 3600 ? [boot, secs - 3600] : [Math.max(0, boot - 20), 0];
            let recs = await fetchLog(from[0], from[1]);
            if (!recs) return;
            if (range === 'hour') recs = logLastHour(recs, boot, secs, Date.now());
            if (!recs.length) { showToast('Nothing logged in that range', '○'); return; }
            showLogView(recs, { hour: 'last hour', drive: 'since the board powered on', all: 'the whole log' }[range], '');
        }

        // Writes the human file. Plaintext in Documents beside the .sscap
        // captures, deliberately: it carries no location, and a PIN prompt on
        // the move is how a log never gets saved.
        async function saveAlertLog(everything, sess) {
            if (!connectionType) { showToast('Connect the device first', '…'); return; }
            const from = (!everything && sess) ? sess : { boot: 0, secs: 0 };
            const recs = await fetchLog(from.boot | 0, from.secs | 0);
            if (!recs) return;
            const skip = sess && sess.skipped ? sess.skipped + ' not pinned: no GPS fix good enough.' : '';
            if (!recs.length) { showToast('Nothing logged in that range. ' + skip, '○'); return; }

            const sum = logSummary(recs);
            const name = 'signalsweep-log-' + capStamp() + '.txt';
            const head = [
                '# SignalSweep alert log',
                '# board: ' + (devName || 'unknown') + '   pulled: ' + new Date().toLocaleString(),
                '# ' + sum.total + ' alerts from ' + sum.devices + ' devices',
                '# times are local. "boot N +Ms" = a boot this phone never saw, so it cannot be dated.',
                '# this file holds no location. Pins, if you saved any, are in the app.',
                ''
            ].join('\n');
            const body = recs.map(logLine).join('\n') + '\n';

            let saved = null;
            if (!(window.Capacitor && window.Capacitor.isNativePlatform())) {
                // In a browser the Filesystem plugin "succeeds" into IndexedDB,
                // where nobody will ever find it.
                downloadBlob(new Blob([head + body], { type: 'text/plain' }), name);
                saved = 'Downloaded ' + name + '. ';
            } else if (capNativeFs()) {
                try {
                    await window.CapFilesystem.writeFile({
                        path: name, data: head + body,
                        directory: window.CapDirectory.Documents,
                        encoding: window.CapEncoding.UTF8, recursive: true
                    });
                    saved = 'Saved to Documents as ' + name + '. ';
                } catch (e) {
                    showToast('Could not write the file: ' + e.message, 'alert');
                }
            }
            showLogView(recs, everything ? 'the whole log' : 'this recording',
                (saved || 'Not saved to a file. ') + skip);
        }

        // The readout: totals, then every device. In memory only; it goes when
        // the board disconnects, like the live list.
        let logView = null;   // { recs, label, note, cat }
        const LOG_VIEW_DEVICES = 200, LOG_VIEW_TIMES = 50;
        function showLogView(recs, label, note) {
            logView = { recs: recs, label: label, note: note, cat: null };
            paintLogView();
            const m = document.getElementById('logsum-modal');
            if (m) m.classList.add('active');
        }
        function clearLogView() {
            logView = null;
            const m = document.getElementById('logsum-modal');
            if (m) m.classList.remove('active');
            const b = document.getElementById('logsum-body');
            if (b) b.innerHTML = '';
        }

        function logDeviceRow(d) {
            const c = categoryOf(LOG_CATS[d.cat] || 'Other'), n = d.recs.length;
            const newest = d.recs.slice(-LOG_VIEW_TIMES).reverse();
            return '<details class="log-dev"><summary><span class="log-dev-t"><strong style="color:' + esc(c.color) + '">'
                + ico(c.icon) + ' ' + esc(d.rule || LOG_CATS[d.cat] || 'Other') + '</strong><span>'
                + esc([logVendor(d), d.mac].filter(Boolean).join(' · ')) + '</span><span>'
                + esc(logWhen(d.recs[n - 1])) + '</span></span><span class="log-dev-n">'
                + n + '×<br>' + d.best + ' dBm</span></summary><div class="log-dev-times">'
                + newest.map(r => '<div><span>' + esc(logWhen(r)) + '</span><span>' + r.rssi + ' dBm</span></div>').join('')
                + (n > newest.length ? '<div>and ' + (n - newest.length) + ' earlier</div>' : '')
                + '</div></details>';
        }

        function paintLogView() {
            const body = document.getElementById('logsum-body');
            if (!body || !logView) return;
            const sum = logSummary(logView.recs);
            let html = '<div class="logsum-big">' + sum.total + '</div>'
                     + '<div class="logsum-sub">alert' + (sum.total === 1 ? '' : 's') + ' from ' + sum.devices + ' device'
                     + (sum.devices === 1 ? '' : 's') + ', ' + esc(logView.label) + '</div><div class="logsum-rows">';
            LOG_CATS.forEach(function (k, i) {
                if (!sum.by[k]) return;
                const c = categoryOf(k), on = logView.cat === i;
                html += '<button class="logsum-row' + (on ? ' on' : '') + '" aria-pressed="' + on + '" data-logcat="' + i
                      + '"><span style="color:' + esc(c.color) + '">' + ico(c.icon) + ' ' + esc(k) + '</span><strong>'
                      + sum.by[k] + '</strong></button>';
            });
            html += '</div>';
            if (logView.note) html += '<p class="set-note">' + esc(logView.note) + '</p>';
            const recs = logView.cat === null ? logView.recs
                : logView.recs.filter(r => (LOG_CATS[r.cat] ? r.cat : LOG_CATS.indexOf('Other')) === logView.cat);
            const section = function (title, part) {
                const devs = logDevices(part);
                if (!devs.length) return '';
                return '<h3 class="set-label">' + title + '</h3>' + devs.slice(0, LOG_VIEW_DEVICES).map(logDeviceRow).join('')
                    + (devs.length > LOG_VIEW_DEVICES ? '<p class="set-note">Showing the latest ' + LOG_VIEW_DEVICES + ' of '
                        + devs.length + ' devices. Save the whole log to see them all.</p>' : '');
            };
            html += section('Latest first', recs.filter(r => logWallClock(r)));
            html += section('Time unknown', recs.filter(r => !logWallClock(r)));
            body.innerHTML = html;
        }

        function clearAlertLogConfirm() {
            if (!connectionType) { showToast('Connect the device first', '…'); return; }
            if (!confirm('Erase the alert log on the board? ' + logHeld.toLocaleString()
                         + ' records will be gone for good.')) return;
            sendCommand({ raw: 'CMD:LOG:CLEAR' });
            logHeld = 0;
            setLogUi(deviceLog);
            showToast('Log cleared', '○');
        }

        // The device is the authority on this; the app only mirrors what the
        // last CMD:CFG said.
        let deviceRxOnly = false;
        function setRxOnlyUi(quiet) {
            deviceRxOnly = quiet;
            const btn = document.getElementById('btn-rxonly');
            if (btn) {
                btn.textContent = quiet ? 'On' : 'Off';
                btn.classList.toggle('on', quiet);
                btn.classList.toggle('off', !quiet);
            }
        }

        // Deliberately a toggle, not a one-way door. Over BLE, going quiet
        // severs the link that carries the command, so the only way back is
        // the BOOT button. Over a USB cable nothing is severed at all -- the
        // radio goes quiet and the wire keeps working -- so the app must be
        // able to put the device back on the air. A control that could only
        // ever silence would strand the operator in the one situation where
        // recovery is trivial.
        function toggleReceiveOnly() {
            if (deviceRxOnly) {
                sendCommand({ rx_only: false });
                setRxOnlyUi(false);
                showToast('Advertising again', '✓');
                return;
            }
            const overBle = connectionType === 'BLE';
            const warning = overBle
                ? 'THIS CONNECTION WILL DROP and the app will not reconnect on its own. ' +
                  'To get back in, connect with a USB cable and turn this off. Or tap ' +
                  'the BOOT button (inside the case on a cased unit) to make it ' +
                  'discoverable for two minutes.'
                : 'This cable is unaffected and keeps full control -- only the radio ' +
                  'goes quiet. Bluetooth clients will not see the device until you ' +
                  'turn advertising back on here.';
            if (!confirm(
                'Receive-only stops the device advertising itself, so nobody — ' +
                'including whatever it is watching for — can see it on the air.\n\n' +
                warning + '\n\nIt keeps scanning and keeps beeping.')) return;
            sendCommand({ rx_only: true });
            // Only meaningful on BLE: stand down the capped-backoff loop,
            // because the device is deliberately gone rather than faulty.
            if (overBle) cancelReconnect();
            setRxOnlyUi(true);
            showToast(overBle ? 'Receive-only — use a USB cable to turn it off' : 'Receive-only — radio quiet', '●');
        }

        // Park the board's Wi-Fi hopper on one channel (0 sweeps again). The
        // banner and the row buttons repaint from the next push, not from here.
        function setChanLock(ch) {
            sendCommand({ chan: ch });
            showToast(ch ? 'Locking to channel ' + ch : 'Sweeping all channels', 'antenna');
        }

        function paintLock() {
            const bar = document.getElementById('lock-bar');
            if (!bar) return;
            bar.hidden = !lockCh;
            if (lockCh) bar.textContent = 'Locked: ch ' + lockCh + ' · other channels unheard · tap to unlock';
        }

        function syncDeviceState(data) {
            const devLock = Number(data.lock) || 0;
            if (devLock !== lockCh) { lockCh = devLock; paintLock(); }
            const devHunt = data.hunt || '';
            if (devHunt.toUpperCase() !== huntMac.toUpperCase()) {
                huntMac = devHunt;
                huntTrace = [];
            }
            // The sound settings ride the 1 Hz push as well as the CMD:CFG
            // reply, so the controls reconcile with the board every second
            // rather than once per connection. This is what makes a lost write
            // self-heal instead of stranding the app until a factory reset.
            if (typeof data.beep_mask === 'number') setBeepUi(data.beep_mask);
            if (typeof data.buzzer === 'boolean') setBuzzerUi(data.buzzer);
            if (typeof data.led === 'number') setLedUi(data.led);
            if (typeof data.bri === 'number') setBriUi(data.bri);
            if (typeof data.theme === 'number') setThemeUi(data.theme);
            if (typeof data.vol === 'number') setVolUi(data.vol);
            if (typeof data.remind === 'boolean') setRemindUi(data.remind);
            if (typeof data.band === 'number') setBandUi(data.band);
            const devAll = !!data.scan_all;
            if (devAll !== foxhuntMode && Date.now() > filterPendingUntil) {
                foxhuntMode = devAll;
                paintFilter();
            }
            // attack rides the push conditionally (absent = off), and the app
            // adopts it, so a board that ran headless comes back showing its
            // real state. attackPendingUntil ignores a stale echo right after a tap.
            const devAtk = !!data.attack;
            if (devAtk !== deviceAttack && Date.now() > attackPendingUntil) setAttackUi(devAtk);
            // Alert logging rides the push conditionally too (absent = off).
            const devLog = !!data.log;
            if (devLog !== deviceLog && Date.now() > logPendingUntil) setLogUi(devLog);
            if (typeof data.alerts === 'number') alertCount = data.alerts;
            setBatUi(typeof data.bat === 'number'
                ? { pct: data.bat, usb: !!data.bat_usb, min: data.bat_min } : null);
            // Every push, so uptime ticks with no timer of its own.
            renderStatusStrip();
        }

        // BLE notifications are unacknowledged, and the app asks for the config
        // exactly once. If that one reply is dropped every settings control
        // paints a stale or default value for the whole session, silently. So
        // ask again until one lands, then stop.
        let cfgSeen = false;
        const CFG_RETRY_MS = [400, 1500, 4000];
        // F2: the {time} push and CMD:CFG are queued together, but a USB-open
        // reset can land between them and eat only the push -- the CFG reply
        // still arrives, satisfies cfgSeen, and the retry loop above stops
        // asking. One extra resend per connection, gated on the reply itself
        // (applyConfigToSettings), catches that without retrying forever.
        let timeResyncSent = false;

        // Board PIN state, from CMD:CFG only. null = not connected, or firmware
        // from before PIN pairing.
        let pinOn = null, pinPhones = null;

        function requestConfig() {
            cfgSeen = false;
            timeResyncSent = false;
            CFG_RETRY_MS.forEach(ms => setTimeout(() => {
                if (!cfgSeen && connectionType) {
                    // The phone's clock is the authority. Sent with every
                    // attempt, ahead of CMD:CFG on the same queue: opening a USB
                    // port resets the board, so a lone push can land mid-boot and
                    // vanish, but a CFG reply proves the push before it landed
                    // too. The {"time"} reply is itself a CFG reply.
                    sendCommand({ time: Math.floor(Date.now() / 1000) });
                    sendCommand({ raw: 'CMD:CFG' });
                }
            }, ms));
        }

        // ---- A PIN-locked board ----
        // The pairing itself is Android's (or the browser's): the app never sees
        // the PIN on this path. `authFails` counts paired-but-refused attempts on
        // one board; a CFG reply is the proof that it worked.
        let authFails = 0, authFailId = null, lockBusy = false, linkGen = 0;

        // bonded: true/false, or null where nobody can tell (a browser).
        function lockPlan({ bonded, window, authFails }) {
            if (bonded === false) return window ? 'pair' : 'locked';
            // One failure is walking out of range. Two in a row on a paired phone
            // means the board forgot it.
            if (bonded) return authFails >= 2 ? 'stale' : 'auth';
            return authFails ? 'locked' : 'auth';
        }

        // A paired phone was hung up on. True once that means "forgotten".
        async function boardForgotUs(id) {
            try { if (!(await window.BleClient.isBonded(id))) return false; } catch (e) { return false; }
            if (id !== authFailId) { authFailId = id; authFails = 0; }
            authFails++;
            if (lockPlan({ bonded: true, window: false, authFails }) !== 'stale') return false;
            showLockInfo('stale');
            return true;
        }

        // Ask for CFG until it lands, the link drops, or time is up.
        async function waitConfig(ms) {
            const gen = linkGen, end = Date.now() + ms;
            requestConfig();
            for (let i = 1; Date.now() < end; i++) {
                await new Promise(r => setTimeout(r, 250));
                if (linkGen !== gen || connectionType !== 'BLE') return false;
                if (cfgSeen) return true;
                if (i % 12 === 0) sendCommand({ raw: 'CMD:CFG' });   // typing a PIN outlasts requestConfig's retries
            }
            return false;
        }

        // A browser can't say whether it is paired, so remember it. Reading the
        // protected item is what brings up the PIN box, or, once paired, opens
        // the link with no box.
        function webPaired() {
            try { return JSON.parse(localStorage.getItem('webPaired') || '[]'); } catch (e) { return []; }
        }
        // By name: Chrome hands out a new id every session.
        async function webAuth(name, open) {
            const paired = webPaired(), known = paired.includes(name);
            if (!known && !open) { showLockInfo('webLocked'); return; }
            cfgSeen = true;   // the PIN box is up: hush requestConfig's retries
            if (!known) showToast('Type the board\'s PIN when your browser asks.', 'lock');
            try {
                const svc = await gattServer.getPrimaryService(NUS_SERVICE_UUID);
                await (await svc.getCharacteristic(NUS_AUTH_UUID)).readValue();
            } catch (e) {
                console.warn('webAuth:', e);
                if (known) { showLockInfo('webStale'); return; }
                await disconnectDevice();
                showToast("Pairing didn't finish. Tap Connect to try again.", 'alert');
                return;
            }
            try { localStorage.setItem('webPaired', JSON.stringify(paired.filter(x => x !== name).concat(name).slice(-20))); } catch (e) {}
            await waitConfig(8000);
        }

        async function onBoardLocked(frame) {
            if (lockBusy || connectionType !== 'BLE') return;   // it repeats every second
            lockBusy = true;
            try {
                const id = bleDevice && (bleDevice.deviceId || bleDevice.id);
                const native = !!(window.Capacitor && window.Capacitor.isNativePlatform() && window.BleClient);
                if (id !== authFailId) { authFailId = id; authFails = 0; }
                let bonded = null;
                if (native) try { bonded = !!(await window.BleClient.isBonded(id)); } catch (e) {}
                else { await webAuth(bleDevice && bleDevice.name, !!frame.window); return; }
                const plan = lockPlan({ bonded, window: !!frame.window, authFails });
                if (plan === 'auth') {
                    sendCommand({ raw: 'CMD:AUTH' });
                    if (await waitConfig(8000)) return;
                    authFails++;
                    if (connectionType === 'BLE') sendCommand({ raw: 'CMD:CFG' });   // still up: ask to be told again
                } else if (plan === 'pair') {
                    cfgSeen = true;   // stop asking: a write that dies with the link would toast over ours
                    try {
                        await window.BleClient.createBond(id, { timeout: 35000 });
                    } catch (e) {
                        await disconnectDevice();
                        showToast("Pairing didn't finish. Tap Connect to try again.", 'alert');
                        return;
                    }
                    await waitConfig(8000);
                } else showLockInfo(plan);
            } finally { lockBusy = false; }
        }

        const LOCK_INFO = {
            // title, text, button, what it does
            webLocked: ['This board is locked', "On a phone that's already paired, open Settings > Board PIN and tap Add a phone. Then connect here within 2 minutes. A USB cable works too.",
                        'Connect with USB', () => connectUsb()],
            webStale: ['Pair again', "This board no longer knows this computer. Remove it in your computer's Bluetooth settings, then pair again.", ''],
            locked: ['This board is locked', "This board is locked. Plug it into this phone with USB-C to pair, or use Add a phone on a phone that's already paired.",
                     'Connect with USB-C', () => connectUsb()],
            stale: ['Pair again', 'This board no longer knows this phone. Forget it in Bluetooth settings, then pair again.',
                    'Bluetooth settings', () => { if (window.BleClient) window.BleClient.openBluetoothSettings().catch(() => {}); }],
        };
        function showLockInfo(kind) {
            cancelReconnect();
            authFails = 0;   // the next Connect is a fresh try
            disconnectDevice();
            showPairInfo(...LOCK_INFO[kind]);
        }
        // One button (none if `label` is empty) and Close.
        function showPairInfo(title, text, label, act, close = 'Close') {
            const modal = document.getElementById('lock-info-modal');
            if (!modal) return;
            closeConnModal();
            document.getElementById('lock-info-title').textContent = title;
            document.getElementById('lock-info-text').textContent = text;
            const btn = document.getElementById('lock-info-act');
            btn.hidden = !label;
            btn.textContent = label;
            document.getElementById('lock-info-close').textContent = close;
            btn.onclick = () => { modal.classList.remove('active'); act(); };
            modal.classList.add('active');
        }

        // ---- Settings > Board PIN ----
        let devRandMac = false, pinChanging = false, lastPair = null, lastPinErr = null;
        const isNativeApp = () => !!(window.Capacitor && window.Capacitor.isNativePlatform());
        const nap = ms => new Promise(r => setTimeout(r, ms));
        async function until(test, ms) {
            for (const end = Date.now() + ms; Date.now() < end; await nap(100)) if (test()) return true;
            return !!test();
        }

        // Painted from CMD:CFG only. null = not connected, or older firmware.
        function setPinUi(on, phones) {
            pinOn = typeof on === 'boolean' ? on : null;
            pinPhones = typeof phones === 'number' ? phones : null;
            if (!pinOn) pinChanging = false;
            paintPin();
        }
        function paintPin() {
            const page = document.getElementById('setp-pin');
            if (!page) return;
            document.getElementById('set-idx-pin').hidden = pinOn === null;
            if (pinOn === null) {
                for (const id of ['cfg-pin1', 'cfg-pin2']) document.getElementById(id).value = '';
                if (currentSetting === 'pin') showSetting(null);
            }
            const form = !pinOn || pinChanging, blocked = !pinOn && devRandMac;
            document.getElementById('pin-summary').textContent = pinOn ? 'On' : 'Off';
            document.getElementById('pin-on').hidden = !pinOn;
            document.getElementById('pin-phones').textContent = 'Phones paired: ' + (pinPhones || 0) + ' of 3';
            document.getElementById('pin-pair-this').hidden = !(connectionType === 'USB' && isNativeApp());
            document.getElementById('pin-form').hidden = !form;
            document.getElementById('pin-form-title').textContent = pinOn ? 'New PIN' : 'Set a PIN';
            document.getElementById('pin-save').disabled = blocked;
            document.getElementById('pin-note').textContent = blocked ? 'Turn off the random Bluetooth address first.'
                : pinChanging ? 'Phones already paired stay paired.'
                : 'Only phones you pair can connect. Your phone and the board both keep a record of the pairing.';
            document.getElementById('cfg-randmac').disabled = !!pinOn;
            document.getElementById('randmac-pin').hidden = !pinOn;
        }
        function changePin() { pinChanging = !pinChanging; paintPin(); }

        // Once per board, and only on a link a stranger could also make.
        function suggestPin() {
            const id = bleDevice && bleDevice.deviceId;
            if (pinOn !== false || devRandMac || connectionType !== 'BLE' || !id) return;
            try {
                const seen = JSON.parse(localStorage.getItem('pinHinted') || '[]');
                if (seen.includes(id)) return;
                localStorage.setItem('pinHinted', JSON.stringify(seen.concat(id).slice(-20)));
            } catch (e) { return; }
            showPairInfo('Protect this board', 'Right now, anyone nearby with the app can connect to your SignalSweep and change its settings. Set a six-digit PIN so only your phones can connect.',
                'Set PIN', () => { showTab('settings'); showSetting('pin'); }, 'Not now');
        }

        // Same rule as pinValid() on the board.
        const pinOk = p => /^\d{6}$/.test(p) && !/^(\d)\1{5}$/.test(p) && p !== '123456';

        async function savePin() {
            const a = document.getElementById('cfg-pin1'), b = document.getElementById('cfg-pin2');
            const pin = a.value.trim();
            if (!/^\d{6}$/.test(pin)) { showToast('A PIN is six digits.', 'alert'); return; }
            if (!pinOk(pin)) { showToast('That one is too easy to guess. Pick another.', 'alert'); return; }
            if (pin !== b.value.trim()) { showToast("The two PINs don't match.", 'alert'); return; }
            const wasOn = pinOn, link = connectionType;
            if (!(await sendPin(pin))) return;
            a.value = b.value = '';
            pinChanging = false; paintPin();
            if (wasOn) { showToast('PIN changed'); return; }
            if (link === 'BLE' && isNativeApp()) { await pairThisLink(); return; }
            showPairInfo('PIN set', link === 'BLE'
                ? 'Now disconnect, connect again within 2 minutes, and type the PIN when your browser asks.'
                : 'Now pair a phone: tap Pair this phone here on a phone, or Connect on another phone within 2 minutes.', '');
        }
        // True once the board itself says the PIN is in that state.
        async function sendPin(pin) {
            lastPinErr = null;
            cfgSeen = false;
            sendCommand({ pin });
            await until(() => lastPinErr || (cfgSeen && pinOn === !!pin) || !connectionType, 5000);
            if (cfgSeen && pinOn === !!pin && !lastPinErr) return true;
            showToast(lastPinErr === 'bad pin' ? "The board didn't accept that PIN. Pick another."
                : lastPinErr === 'random address' ? 'Turn off the random Bluetooth address first.'
                : "The board didn't save the PIN. Try again.", 'alert');
            return false;
        }
        // The first phone: pair the link we are already on.
        async function pairThisLink() {
            try {
                await window.BleClient.createBond(bleDevice.deviceId, { timeout: 35000 });
                requestConfig();
                showToast('Paired. This phone connects by itself from now on.');
            } catch (e) {
                // Undo at once: Android drops the link seconds after a refused
                // pairing, and an owner with no cable would be locked out.
                if (await sendPin('')) showToast("Pairing didn't finish, so the PIN is still off. Try again.", 'alert');
                else showToast('Pairing failed. Tap Connect and type the PIN within 2 minutes.', 'alert');
            }
        }
        // Open the board's 2-minute pairing window. Its reply, or null.
        async function openPairing() {
            lastPair = null;
            sendCommand({ raw: 'CMD:PAIR' });
            await until(() => lastPair, 4000);
            if (lastPair && !lastPair.err) return lastPair;
            showToast(!lastPair ? "The board didn't answer. Try again."
                : lastPair.err === 'receive-only' ? 'Turn off receive-only first, in Emissions.' : 'Set a PIN first.', 'alert');
            return null;
        }
        async function addPhone() {
            const ble = connectionType === 'BLE';
            if (!(await openPairing())) return;
            if (ble) { cancelReconnect(); await disconnectDevice(); }
            showPairInfo('Add a phone', (ble ? 'This phone let go of the board. ' : '') +
                'On the new phone, tap Connect within 2 minutes and type the PIN.' +
                (ble ? " Tap Connect here when you're done." : ' If another phone is using the board, tap Disconnect on it first.'), '');
        }
        // Over the cable: the board hands us its Bluetooth address, and the
        // pairing runs beside the cable session, which must survive it.
        async function pairThisPhone() {
            let addr = null;
            try {
                await window.BleClient.initialize({ androidNeverForLocation: true });
                const p = await openPairing();
                if (!p) return;
                addr = p.addr;
                const known = await window.BleClient.isBonded(addr);
                let dropped = false;
                for (let i = 0; ; i++) {   // a first connect often fails for no reason
                    try { dropped = false; await window.BleClient.connect(addr, () => { dropped = true; }); break; }
                    catch (e) { if (i >= 3) throw e; await nap(700); }
                }
                if (known) {
                    await nap(1500);   // Android hangs up at once if the board forgot us
                    if (dropped) { showPairInfo(...LOCK_INFO.stale); return; }
                }
                await window.BleClient.createBond(addr, { timeout: 35000 });
                rememberDevice(addr);
                setWant(true);   // unplugging goes to Bluetooth by itself
                requestConfig();
                showToast('Paired. You can unplug now.');
            } catch (e) {
                console.warn('pairThisPhone:', e);
                showToast("Pairing didn't finish. Tap Pair this phone to try again.", 'alert');
            } finally {
                if (addr) try { await window.BleClient.disconnect(addr); } catch (e) {}
            }
        }
        async function forgetPhones() {
            const ble = connectionType === 'BLE';
            if (!confirm('Forget every paired phone, this one too? ' +
                (ble ? 'You then have 2 minutes to pair again; after that you need the USB-C cable. ' : '') +
                'If someone else knows the PIN, change it first.')) return;
            if (ble && !(await openPairing())) return;
            cancelReconnect();
            sendCommand({ raw: 'CMD:FORGET' });
            if (ble) { await until(() => !connectionType, 3000); showLockInfo('stale'); }
            else showToast('Phones forgotten');
        }
        async function turnPinOff() {
            if (!confirm('Turn the PIN off? Anyone nearby will be able to connect to this board.')) return;
            if (await sendPin('')) showToast('PIN is off');
        }

        // The phone sets the board's clock on every connect, so "off by" here
        // means the push was lost or rejected.
        function setClockUi(epoch) {
            const el = document.getElementById('cfg-clock');
            if (!el) return;
            // Older firmware has no `epoch` field at all, which reads as
            // "Not connected" forever if this bails -- say why instead.
            if (typeof epoch !== 'number') { el.textContent = 'Clock not reported by this firmware'; return; }
            const off = epoch ? Math.round(epoch - Date.now() / 1000) : null;
            const sync = off === null ? 'not set' : Math.abs(off) <= 5 ? 'synced' : ('off by ' + off + ' s');
            el.textContent = sync + ' · time from the phone until power off';
        }

        // Optional microSD card. Painted only from the device (CMD:CFG / sdls).
        let sdState = null, sdFree = null;
        let sdListed = false;   // the Capture tab has asked for this card's list
        function setSdUi(state, free) {
            const el = document.getElementById('sd-status');
            if (typeof state !== 'number') { sdState = null; if (el) el.textContent = 'Card not reported by this firmware'; return; }
            sdState = state; sdFree = typeof free === 'number' ? free : null;
            if (currentTab === 'capture' && !capturing) {
                // Only before a finished capture's panel is up: this repaints to idle.
                if (document.getElementById('cap-done').style.display !== 'block') paintCapture();
                if (state === 1 && !sdListed) sdListCaptures();
            }
            if (!el) return;
            const gb = sdFree !== null ? (sdFree / 1024).toFixed(1) + ' GB free' : '';
            // A card pushed in while the board is powered often does not answer
            // until a power cycle, and nothing on the board can tell you that.
            // An exFAT card fails the mount exactly like an empty slot (the
            // prebuilt FatFs has FF_FS_EXFAT 0), and Windows formats anything
            // over 32 GB exFAT, so say so here.
            const replug = ' If a card is fitted, unplug and replug the board — a card inserted while it\'s powered may not answer until a power cycle.'
                         + ' The card must be FAT32: cards over 32 GB come exFAT, which the board can\'t read.';
            el.textContent = state === 1 ? 'SD card' + (gb ? ' · ' + gb : '')
                           : state === 3 ? 'Card full: download and delete files to make room'
                           : state === 2 ? 'Card error: check it is seated.' + replug
                           : 'No card.' + replug;
        }

        // Card file list, download and delete. `sdls` carries at most the
        // newest 64 LOG + newest 64 CAP files; `total` is the true count, so a
        // fuller card gets a note rather than silently hiding files.
        let sdFiles = [];
        let sdRx = null;
        const SD_BLE_BYTES_PER_SEC = 1300; // measured 2026-09-26, OnePlus 7T
        const SD_PAGE_TIMEOUT_MS = 5000;   // ponytail: measured estimate, refine on the bench

        function sdListCaptures() {
            if (!connectionType) return;
            sdListed = true;
            sendCommand({ raw: 'CMD:SD:LS' });
        }
        function sdRefresh() {
            if (!connectionType) { showToast('Not connected', '✕'); return; }
            sendCommand({ raw: 'CMD:SD:LS' });
        }

        function sdKind(n) { return /^CAP\d{5}\.SSC$/.test(n) ? 'Capture' : /^LOG\d{5}\.CSV$/.test(n) ? 'Session log' : 'File'; }
        function sdSize(s) { return s >= 1048576 ? (s / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(s / 1024)) + ' KB'; }

        function handleSdList(o) {
            setSdUi(o.state, o.free);
            sdFiles = (o.files || []).slice().sort(function (a, b) { return a.n < b.n ? 1 : -1; });
            renderFinds();   // captures belong to the Capture tab
            // The card has the last word on a capture that just ended: a 0-byte
            // file means nothing was recorded, whatever the panel said.
            const mine = !capturing && capSdFile && !capFileName && sdFiles.find(function (f) { return f.n === capSdFile; });
            if (mine && !mine.s) {
                document.getElementById('cap-done-title').textContent = 'Nothing was recorded';
                document.getElementById('cap-summary').textContent = mine.n + ' is empty on the card. Try again, and check the card is seated.';
            }
            const box = document.getElementById('sd-files');
            if (!box) return;
            const other = sdFiles.filter(function (f) { return sdKind(f.n) !== 'Capture'; });
            if (!other.length) { box.innerHTML = '<p class="set-note">' + (o.state === 1 ? 'No session logs on the card yet.' : 'Card unavailable') + '</p>'; return; }
            const note = (typeof o.total === 'number' && o.total > sdFiles.length)
                ? '<p class="set-note">The card holds ' + o.total + ' files; only the newest are listed.</p>' : '';
            box.innerHTML = note + other.map(function (f) {
                return '<div class="set-row sd-file"><span class="sd-name">' + esc(f.n) + ' · ' + sdSize(f.s) + ' · ' + esc(sdKind(f.n)) + '</span>' +
                       '<span class="sd-acts"><button class="set-toggle" data-sd-dl="' + esc(f.n) + '">Download</button>' +
                       '<button class="set-toggle" data-sd-rm="' + esc(f.n) + '">Delete</button></span></div>';
            }).join('');
        }

        document.addEventListener('click', function (e) {
            const dl = e.target.closest && e.target.closest('[data-sd-dl]');
            if (dl) { sdDownload(dl.getAttribute('data-sd-dl')); return; }
            const rm = e.target.closest && e.target.closest('[data-sd-rm]');
            if (rm) sdDelete(rm.getAttribute('data-sd-rm'));
        });

        function sdDelete(name) {
            if (!connectionType) { showToast('Not connected', '✕'); return; }
            if (!confirm('Delete ' + name + ' from the card? This cannot be undone.')) return;
            sendCommand({ raw: 'CMD:SD:RM:' + name });   // a fresh list, or {"sdrm":{"err"}}
        }

        // Each GET is one page. BLE notifications are unacknowledged, so the
        // done frame's `next` is only trusted if the bytes that actually
        // decoded add up to it; otherwise the page is thrown away and asked
        // for again -- a hole in a capture would be silent corruption. A page
        // whose done frame never arrives (the tail of a bulk reply is what BLE
        // drops) is the same case: the timeout re-asks rather than failing.
        function handleSdGet(o) {
            const st = sdRx;
            if (!st) return;
            if (o.err) { st.fail('device: ' + o.err); return; }
            // The header and the done frame both echo the request's offset. A
            // retry re-asks the same offset, so the header for it also clears
            // any stragglers from the attempt it replaced; a done frame that
            // arrives before this attempt's header (or for another offset)
            // belongs to a request we already gave up on and is ignored.
            if ('size' in o) {
                if (o.off !== st.pageOff) return;
                st.size = o.size; st.hdr = true;
                st.parts.length = st.pageStart; st.pageBytes = 0; st.bad = 0;
                st.arm(); return;
            }
            if (!o.done) return;
            if (('off' in o && o.off !== st.pageOff) || !st.hdr) return;
            if (st.bad || st.pageBytes !== o.next - st.pageOff) {
                st.retry('transfer kept dropping data — try USB');
                return;
            }
            st.retries = 0;
            st.got += st.pageBytes;
            st.next = o.next;
            if (o.more) { st.progress(); st.get(o.next); return; }
            if (st.got === st.size) st.finish();
            else st.fail('got ' + st.got + ' of ' + st.size + ' bytes');
        }

        async function sdDownload(name) {
            if (sdRx) { showToast('A download is already running', '✕'); return; }
            const f = sdFiles.find(function (x) { return x.n === name; });
            if (!f) return;
            if (!capIsUsb() && sdKind(name) === 'Capture' && f.s > 65536) {
                const mins = Math.max(1, Math.round(f.s / SD_BLE_BYTES_PER_SEC / 60));
                if (!confirm('This capture is ' + sdSize(f.s) + '. Over Bluetooth that takes about ' + mins +
                             ' min; over a USB cable, seconds. Download over Bluetooth anyway?')) return;
            }
            const parts = await new Promise(function (resolve, reject) {
                const st = {
                    name: name, parts: [], size: f.s, next: 0, timer: null,
                    got: 0, pageOff: 0, pageStart: 0, pageBytes: 0, bad: 0, retries: 0, hdr: false,
                    get: function (off) {
                        st.pageOff = off; st.pageStart = st.parts.length; st.pageBytes = 0; st.bad = 0; st.hdr = false;
                        st.arm();
                        sendCommand({ raw: 'CMD:SD:GET:' + name + ':' + off });
                    },
                    // Discard this page's parts and ask again from its start.
                    // Shared by a short page and a page that timed out; only
                    // after the cap does the download fail.
                    retry: function (why) {
                        if (++st.retries > 3) { st.fail(why); return; }
                        st.parts.length = st.pageStart;
                        st.get(st.pageOff);
                    },
                    // A page is 8 lines over BLE (SD_GET_LINES), 64 over USB
                    // (SD_GET_LINES_USB), each well under a second, so 5 s of
                    // silence means the page was lost.
                    arm: function () { clearTimeout(st.timer); st.timer = setTimeout(function () { st.retry('the board stopped replying'); }, SD_PAGE_TIMEOUT_MS); },
                    // Only clear sdRx if it's still THIS attempt: a disconnect
                    // (or a later attempt) may already have replaced/nulled it,
                    // and a stale timer firing after that must not stomp on a
                    // new download that started in the meantime.
                    fail: function (m) { clearTimeout(st.timer); if (sdRx === st) sdRx = null; reject(new Error(m)); },
                    progress: function () {
                        const msg = 'Copying ' + name + ' · ' + Math.round(100 * st.next / Math.max(1, st.size)) + '%';
                        const el = document.getElementById('sd-status'); if (el) el.textContent = msg;
                        capsNote(msg);
                    },
                    finish: function () { clearTimeout(st.timer); if (sdRx === st) sdRx = null; resolve(st.parts); }
                };
                sdRx = st;
                st.get(0);
            }).catch(function (e) { showToast('Download failed: ' + e.message, '✕'); return null; });
            // Disconnected mid-download: the status line was already repainted
            // for no board, and sdState is the last board's, not this moment's.
            capsNote('');
            if (connectionType) setSdUi(sdState, sdFree);
            if (!parts) return;
            await sdSaveDownload(name, parts);
        }

        function capsNote(msg) {
            const el = document.getElementById('caps-note');
            if (el) { el.textContent = msg; el.hidden = !msg; }
        }

        async function sdSaveDownload(name, parts) {
            let len = 0;
            parts.forEach(function (p) { len += p.length; });
            const all = new Uint8Array(len);
            let o = 0;
            parts.forEach(function (p) { all.set(p, o); o += p.length; });
            const text = new TextDecoder().decode(all);
            // Named for when it was captured (the board's header), not when it was
            // copied; "t=-" means the board never learned the time.
            const at = new Date((text.slice(0, 200).match(/ t=(\d{4}-[\d:T-]+Z)/) || [])[1] || NaN);
            const out = sdKind(name) === 'Capture'
                ? 'signalsweep-capture-' + capStamp(isNaN(at) ? null : at) + '.sscap'
                : 'signalsweep-log-' + capStamp() + '-' + name.replace(/\.CSV$/, '') + '.csv';   // keeps the card's boot number
            // Desktop browser: no Documents folder, so a normal download.
            if (!capNativeFs()) { downloadBlob(new Blob([all]), out); return; }
            try {
                await window.CapFilesystem.writeFile({
                    path: out, data: text,
                    directory: window.CapDirectory.Documents,
                    encoding: window.CapEncoding.UTF8
                });
            } catch (e) { showToast('Could not save ' + out, '✕'); return; }
            showToast('Saved ' + out, '✓');
            if (sdKind(name) === 'Capture') renderFinds();   // appears in the Captures list
        }

        function saveIdentity() {
            const nameEl = document.getElementById('cfg-name');
            const rndEl  = document.getElementById('cfg-randmac');
            const name = nameEl ? nameEl.value.trim() : '';
            const rand = rndEl ? !!rndEl.checked : false;
            if (rand && !confirm(
                'Randomizing the BLE address means the phone cannot silently reconnect ' +
                'after the device reboots \u2014 you will have to pick it from the dialog ' +
                'every time. Turn it on anyway?')) {
                if (rndEl) rndEl.checked = false;
                return;
            }
            // Empty name is meaningful: it restores the "SignalSweep" default.
            sendCommand({ ble_name: name, rand_mac: rand });
            showToast('Saved \u2014 device is restarting', '\u21bb');
        }

        // Device is the authority: a tap asks and the firmware's cfg reply
        // repaints. No optimistic paint -- if the command never lands the
        // button must not claim it did.
        function setSound(on) {
            if (buzzerOn === null) { showToast('Waiting for the device', '…'); return; }
            if (on === buzzerOn) return;
            const el = document.querySelector('#sound-modes .radio-tab[data-sound="' + (on ? 1 : 0) + '"]');
            if (el) el.classList.add('pending');
            sendCommand({ buzzer: on });
        }

        // One row for mute + volume: Off | Low | Med | High. Firmware that
        // reports no volume (volLevel null) gets Off | On instead.
        function paintSound() {
            document.querySelectorAll('#sound-modes .radio-tab').forEach(function (el) {
                const v = el.getAttribute('data-vol'), s = el.getAttribute('data-sound');
                let pressed;
                if (v !== null) {
                    el.hidden = volLevel === null;
                    pressed = buzzerOn === true && Number(v) === volLevel;
                } else if (s === '1') {
                    el.hidden = volLevel !== null;
                    pressed = buzzerOn === true && volLevel === null;
                } else {
                    pressed = buzzerOn === false;
                }
                el.setAttribute('aria-pressed', pressed ? 'true' : 'false');
                el.classList.remove('pending');
            });
        }

        function setBuzzerUi(on) {
            buzzerOn = (typeof on === 'boolean') ? on : null;
            paintSound();
            paintAlertRows();
            setSoundsSummary();
        }

        // LED mode as reported: 0 off, 1 one LED, 2 bar at Low, 3 bar at any
        // other brightness (firmware getLedMode). Same contract as the buzzer --
        // painted only from device frames, a tap just asks and marks the
        // button pending until the reply lands. Firmware that reports `bri`
        // gets Off / One / Bar, and Bar is sent as 4 (keep the brightness);
        // older firmware gets its own four buttons, Dim (2) and Full (3).
        let ledMode = null;
        let briLevel = null;   // see setBriUi
        // One Lights button's state. v = its data-led, led = reported led,
        // split = the board reports `bri` (Off / One / Bar instead of the
        // legacy Off / One / Dim / Full).
        function ledButtonState(v, led, split) {
            if (v === 4) return { hidden: !split, on: led !== null && led >= 2 };
            if (v >= 2) return { hidden: split, on: led === v };
            return { hidden: false, on: led === v };
        }
        // Whether tapping data-led n changes nothing: Bar (4) is already on
        // when the board reports Bar at either level (2 or 3).
        function ledTapIsNoop(n, led) {
            return n === led || (n === 4 && led >= 2);
        }
        // The Lights description, naming the buttons the board shows: Bar
        // when it reports `bri` (bri is a number), Dim / Full when it does not.
        function ledNote(bri) {
            return typeof bri === 'number'
                ? 'What the LED bar shows. Bar lights the whole bar for alerts; One lights a single LED in the alert\u2019s color; Off keeps the bar dark, even during an alert.'
                : 'What the LED bar shows. Full lights the whole bar for alerts and Dim does the same, dimmer; One lights a single LED in the alert\u2019s color; Off keeps the bar dark, even during an alert.';
        }
        function paintLed() {
            const split = briLevel !== null;
            document.querySelectorAll('#led-modes .radio-tab').forEach(function (el) {
                const st = ledButtonState(Number(el.getAttribute('data-led')), ledMode, split);
                el.hidden = st.hidden;
                el.setAttribute('aria-pressed', st.on ? 'true' : 'false');
                el.classList.remove('pending');
            });
            const note = document.getElementById('led-note');
            if (note) note.textContent = ledNote(briLevel);
        }
        function setLedUi(n) {
            ledMode = (typeof n === 'number') ? n : null;
            paintLed();
            paintAlertRows();
            setSoundsSummary();
            paintThemeNote();
        }
        function setLed(n) {
            if (ledMode === null) { showToast('Waiting for the device', '…'); return; }
            if (ledTapIsNoop(n, ledMode)) return;
            const el = document.querySelector('#led-modes .radio-tab[data-led="' + n + '"]');
            if (el) el.classList.add('pending');
            sendCommand({ led: n });
        }

        // Brightness: 0 low, 1 med, 2 high (firmware BRI_LEVEL order; selftest
        // pins the count). Applies to every Lights option. Same contract as the
        // LED mode -- painted only from device frames. The row stays hidden,
        // and Lights keeps its legacy Dim / Full, for firmware that does not
        // report it.
        function setBriUi(n) {
            briLevel = (typeof n === 'number') ? n : null;
            const row = document.getElementById('bri-row');
            if (row) row.hidden = briLevel === null;
            document.querySelectorAll('#bri-modes .radio-tab').forEach(function (el) {
                const on = briLevel !== null && Number(el.getAttribute('data-bri')) === briLevel;
                el.setAttribute('aria-pressed', on ? 'true' : 'false');
                el.classList.remove('pending');
            });
            paintLed();
            // Night Ops' note names Low or Dim depending on whether `bri` is
            // reported, and `bri` can arrive after theme and led.
            paintThemeNote();
        }
        function setBri(n) {
            if (briLevel === null) { showToast('Waiting for the device', '…'); return; }
            if (n === briLevel) return;
            const el = document.querySelector('#bri-modes .radio-tab[data-bri="' + n + '"]');
            if (el) el.classList.add('pending');
            sendCommand({ bri: n });
        }

        // Volume: 0 low, 1 med, 2 high (firmware VOL_DUTY order; selftest pins
        // the count). Same contract as the LED mode -- painted only from device
        // frames. The row stays hidden for firmware that does not report it.
        let volLevel = null;
        function setVolUi(n) {
            volLevel = (typeof n === 'number') ? n : null;
            paintSound();
        }
        function setVol(n) {
            if (volLevel === null || buzzerOn === null) { showToast('Waiting for the device', '…'); return; }
            if (n === volLevel && buzzerOn) return;
            const el = document.querySelector('#sound-modes .radio-tab[data-vol="' + n + '"]');
            if (el) el.classList.add('pending');
            // Unmute first, so the board's level-preview chirp is audible.
            if (!buzzerOn) sendCommand({ buzzer: true });
            if (n !== volLevel) sendCommand({ vol: n });
        }

        // Theme: firmware ThemeId, same index order (selftest pins it). One
        // pick sets the bar's colour and the buzzer's pitch. Same contract as
        // the LED mode -- painted only from device frames, a tap just asks.
        const THEMES = ['classic', 'night', 'terminal', 'glacier', 'party'];
        let themeId = null;
        // The two things a theme costs you, said plainly under the picker.
        // bri = the reported brightness level, or null / undefined when the
        // board reports none (its bar levels are then the legacy Dim / Full).
        function themeNote(theme, led, bri) {
            // One LED is Classic-only regardless of theme -- check it first,
            // or Party's note would show even though One overrides it.
            if (typeof theme === 'number' && theme !== 0 && led === 1)
                return 'One LED keeps Classic colours, so you can still tell alerts apart.';
            // Night Ops renders Bar at Low whatever the brightness (firmware
            // ledRenderBri); the note states that rule whenever Night Ops is on
            // with Bar, at any brightness.
            if (theme === 1 && (led === 2 || led === 3))
                return typeof bri === 'number' ? 'Night Ops holds the bar at Low.' : 'Night Ops holds the bar at Dim.';
            if (theme === 4 && led !== 0) return 'Party lights the whole bar all the time. Anyone nearby can see it.';
            return '';
        }
        function paintThemeNote() {
            const el = document.getElementById('theme-note');
            if (!el) return;
            const t = themeNote(themeId, ledMode, briLevel);
            el.textContent = t;
            el.hidden = !t;
        }
        function setThemeUi(n) {
            themeId = (typeof n === 'number') ? n : null;
            document.querySelectorAll('#theme-modes .theme-chip').forEach(function (el) {
                const on = themeId !== null && Number(el.getAttribute('data-theme')) === themeId;
                el.setAttribute('aria-pressed', on ? 'true' : 'false');
                el.classList.remove('pending');
            });
            paintThemeNote();
        }
        function setTheme(n) {
            if (themeId === null) { showToast('Waiting for the device', '…'); return; }
            if (n === themeId) return;
            const el = document.querySelector('#theme-modes .theme-chip[data-theme="' + n + '"]');
            if (el) el.classList.add('pending');
            sendCommand({ theme: n });
        }

        // =====================================================================
        //  Easter egg. Three taps on the logo.
        //
        //  Firmware EggScene, same index order (selftest pins it). This is the
        //  ONE control in the app that paints optimistically, and the exception
        //  is deliberate: the device does not report `egg` in CMD:CFG or the
        //  push, because a toy has no business in the tightest budget on the
        //  device or in the persistence rules. What makes that safe is the
        //  firmware's own 5-minute expiry -- so the app's job is not to be the
        //  authority, it is to keep saying "still here" while the page is open.
        const EGG_SCENES = ['off', 'torch', 'lantern', 'campfire', 'sos', 'strobe', 'scanner', 'matrix', 'rainbow'];
        const EGG_KEEPALIVE_MS = 60000;   // firmware expires the scene at 5 min
        let eggScene = 0;
        let eggKeepalive = null;
        let eggTaps = 0, eggLastTap = 0, eggTyper = null;

        // Lines are hand-wrapped to ~34 characters: the terminal is pre-wrap
        // monospace, and anything longer folds raggedly at 412 px.
        const EGG_BOOT = [
            'SIGNALSWEEP :: maintenance shell',
            'GREETINGS PROFESSOR FALKEN.',
            '',
            'SHALL WE PLAY A GAME?',
            'The only winning move is to',
            'point 8 LEDs at something.',
            '',
            '> setec astronomy ....... ok',
            '> too many secrets ...... ok',
            '> hack the planet ...... <b>ok</b>',
            '',
            'Nothing here is saved. Pull the',
            'power and the board goes back to',
            'work like this never happened.'
        ];

        function eggType() {
            const el = document.getElementById('egg-term');
            if (!el) return;
            let i = 0;
            el.innerHTML = '';
            clearInterval(eggTyper);
            eggTyper = setInterval(function () {
                if (i >= EGG_BOOT.length) {
                    clearInterval(eggTyper);
                    eggTyper = null;
                    el.innerHTML += '<span class="egg-cur">_</span>';
                    return;
                }
                el.innerHTML += EGG_BOOT[i++] + '\n';
            }, 120);
        }

        function openEgg() {
            const m = document.getElementById('egg-modal');
            if (!m) return;
            // A disconnected app already has the connect modal up, and the egg
            // would stack on top of it: Escape/Back then closes the one you
            // cannot see first, which reads as the exit being broken.
            document.querySelectorAll('.modal-overlay.active').forEach(function (el) {
                el.classList.remove('active');
            });
            m.classList.add('active');
            eggType();
            // Straight to Torch: that is what the page is for, and making a
            // flashlight cost a second tap in the dark is the wrong default.
            if (connectionType) { eggScene = 1; sendCommand({ egg: 1 }); }
            paintEgg();
            clearInterval(eggKeepalive);
            eggKeepalive = setInterval(function () {
                if (eggScene) sendCommand({ egg: eggScene });
            }, EGG_KEEPALIVE_MS);
        }

        // Every exit funnels here: the x, the backdrop, Escape and Back. Turning
        // the bar off is the courtesy; the firmware timeout is the guarantee.
        function closeEgg() {
            const m = document.getElementById('egg-modal');
            if (m) m.classList.remove('active');
            clearInterval(eggTyper); eggTyper = null;
            clearInterval(eggKeepalive); eggKeepalive = null;
            if (eggScene) { eggScene = 0; sendCommand({ egg: 0 }); }
        }

        function paintEgg() {
            document.querySelectorAll('#egg-scenes .radio-tab').forEach(function (el) {
                el.setAttribute('aria-pressed',
                    Number(el.getAttribute('data-egg')) === eggScene ? 'true' : 'false');
            });
            const note = document.getElementById('egg-note');
            if (note) note.textContent = connectionType
                ? 'The board stops beeping and flashing while this is open — it still detects, it just stops telling you. Turns itself off after 5 minutes.'
                : 'Connect a board and these light it up.';
        }

        function setEggAsk(n) {
            if (!connectionType) { showToast('Connect the device first', '…'); return; }
            eggScene = n;
            paintEgg();
            sendCommand({ egg: n });
        }

        // Wi-Fi bands (XIAO C5 only): 0 both, 1 2.4 GHz, 2 5 GHz -- firmware SweepBand
        // order (selftest pins it). The row stays hidden for a board that never
        // reports a band (the S3 has one), and like the LED mode it paints only from
        // device frames; a tap just asks and marks the button pending.
        let bandId = null;
        function setBandUi(n) {
            bandId = (typeof n === 'number') ? n : null;
            const row = document.getElementById('band-row');
            if (row) row.hidden = bandId === null;
            document.querySelectorAll('#band-modes .radio-tab').forEach(function (el) {
                const on = bandId !== null && Number(el.getAttribute('data-band')) === bandId;
                el.setAttribute('aria-pressed', on ? 'true' : 'false');
                el.classList.remove('pending');
            });
        }
        function setBand(n) {
            if (bandId === null) { showToast('Waiting for the device', '…'); return; }
            if (n === bandId) return;
            const el = document.querySelector('#band-modes .radio-tab[data-band="' + n + '"]');
            if (el) el.classList.add('pending');
            sendCommand({ band: n });
        }

        // The rules the device is actually carrying. Until they arrive the box
        // is not editable and Save is disabled: the editor used to open blank
        // against an unknown board, so saving replaced a rule set nobody had
        // ever seen. Requested on open, never on connect -- the reply is
        // multi-KB and the 1 Hz push is the tightest budget on the device.
        let sigsLoaded = false;

        function setSigUi(rules) {
            const box  = document.getElementById('sig-input');
            const save = document.getElementById('btn-sig-save');
            sigsLoaded = Array.isArray(rules);
            if (box) {
                box.value = sigsLoaded ? JSON.stringify(rules, null, 2) : '';
                box.placeholder = sigsLoaded ? ''
                    : connectionType ? 'Reading rules from the device…'
                                     : 'Connect to a device to see the rules it is carrying.';
                box.readOnly = !sigsLoaded;
            }
            if (save) save.disabled = !sigsLoaded;
            renderSigList(sigsLoaded ? rules : null);
        }

        // The same rules as a list a person can read. The JSON box is for
        // editing; this is for answering "what is it actually looking for",
        // which was previously answerable only by opening a modal and parsing
        // several KB of JSON in your head.
        function renderSigList(rules) {
            const el = document.getElementById('sig-list');
            const n  = document.getElementById('sig-count');
            if (!el) return;
            if (!rules) {
                if (n) n.textContent = '—';
                el.innerHTML = '<div class="scope-empty">' + (connectionType
                    ? 'Reading the rules off the board…'
                    : 'Connect the board to see the rules it is carrying. They live on the device, not in the app.')
                    + '</div>';
                return;
            }
            if (n) n.textContent = rules.length;
            if (!rules.length) {
                el.innerHTML = '<div class="scope-empty">No rules on the board. The protocol detectors above still work; everything else is silent.</div>';
                return;
            }
            // One line per matcher, named the way the firmware matches it, so a
            // rule that never fires can be read against a capture.
            const MATCH = [
                ['oui',          'MAC prefix'],
                ['mfg_id',       'BLE company'],
                ['device_name',  'Name'],
                ['service_uuid', 'Service UUID'],
                ['ssid_prefix',  'SSID starts']
            ];
            el.innerHTML = rules.map(r => {
                const cat = categoryOf(r.category || r.name);
                const on = MATCH.filter(([k]) => r[k] !== undefined && String(r[k]).trim() !== '')
                                .map(([k, lbl]) => lbl + ' <code>' + esc(String(r[k])) + '</code>');
                const strength = ruleStrength(r);
                const strengthNote = ruleStrengthNote(r);
                return '<div class="sig-row">'
                    + '<span class="sig-i">' + ico(cat.icon, cat.color) + '</span>'
                    + '<span class="sig-t">'
                    + '<span class="sig-cat" style="color:' + cat.color + '">' + esc(cat.label) + '</span>'
                    + '<strong>' + esc(r.name || '(unnamed rule)') + '</strong>'
                    + '<em>' + (on.length ? on.join(' &middot; ') : 'matches nothing — every field is empty')
                    + (on.length ? ' &middot; strength ' + esc(String(strength)) + strengthNote : '')
                    + '</em>'
                    + '</span></div>';
            }).join('');
        }

        // Effective strength of a rule for display only -- the device is the
        // one that actually scores a match. Mirrors the firmware's per-signal
        // weights (mode_watchers_watch.cpp's W_OUI/W_MFG/W_NAME/W_UUID); keep
        // both in sync if either changes.
        const SIG_STRENGTH_WEIGHTS = { oui: 30, mfg_id: 45, device_name: 70, service_uuid: 70 };
        // What the strength means for the operator. "Hacking gear" rules only
        // match while Attack-gear detection is on (firmware ruleGatedOff), so
        // a bare "(beeps)" would read as active when the toggle is off.
        function ruleStrengthNote(r) {
            const s = ruleStrength(r);
            const note = s >= 70 ? 'beeps' : s >= 60 ? 'listed, no beep' : 'label only';
            return r.category === 'Hacking gear'
                ? ' (' + note + ', only while Attack-gear detection is on)'
                : ' (' + note + ')';
        }
        function ruleStrength(r) {
            if (r.weight) return r.weight;
            if (r.ssid_prefix) return 80;
            let sum = 0;
            for (const k in SIG_STRENGTH_WEIGHTS) {
                if (r[k] !== undefined && String(r[k]).trim() !== '') sum += SIG_STRENGTH_WEIGHTS[k];
            }
            return Math.min(sum, 100);
        }

        function requestSignatures() {
            setSigUi(null);
            sendCommand({ raw: 'CMD:SIGS' });
        }

        function openSignatures() {
            document.getElementById('sig-modal').classList.add('active');
            requestSignatures();
        }
        function saveSignatures() {
            if (!sigsLoaded) { showToast('Device rules not loaded yet', '…'); return; }
            const txt = document.getElementById('sig-input').value.trim();
            if (!txt) { showToast('Nothing to send', 'info'); return; }
            let arr;
            try { arr = JSON.parse(txt); } catch (e) { showToast('Invalid JSON', '✕'); return; }
            if (!Array.isArray(arr)) { showToast('Expected a JSON array of rules', '✕'); return; }
            sendCommand({ signatures: arr });
            showToast('Signature rules sent', '✓');
            document.getElementById('sig-modal').classList.remove('active');
        }
        function resetSignatures() {
            if (!confirm('Restore the built-in signature rules on the device?')) return;
            sendCommand({ raw: 'CMD:SIGS:RESET' });
            showToast('Reset to defaults', '✓');
            // Repaint from the device rather than assuming what the defaults are.
            setTimeout(requestSignatures, 300);
        }

        // =====================================================================
        //  BLE / Serial transport  (preserved from the original app)
        // =====================================================================
        let bleDevice = null;
        let gattServer = null;
        let rxCharacteristic = null;
        let txCharacteristic = null;
        let serialPort = null;
        let serialReader = null;
        let serialWriter = null;
        // The pipeTo() promises: the port's streams stay locked until both
        // settle, and port.close() on a locked port throws.
        let serialPipes = [];
        let rxBuffer = '';

        // What to do when this browser has no Web Bluetooth. Only ever called
        // once the API is known to be missing, so a wrong guess about the
        // browser costs a wrong tip, never a working button. A browser that has
        // the API (Bluefy on iPhone says it does) never gets here.
        function noBluetoothHelp(nav, secure) {
            const ua = nav.userAgent || '';
            const usb = 'serial' in nav;
            const orUsb = usb ? ' Or connect with a USB cable instead.' : '';
            // An iPad calls itself a Mac; the touch screen gives it away.
            if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1))
                return "Web pages in this browser can't reach the board: Safari and Chrome on iPhone and iPad have no Bluetooth or USB for web pages. Use a computer or an Android phone. The board still beeps on its own without the app.";
            if (secure === false)
                return 'Browsers only allow Bluetooth and USB on a secure page. Open the https:// address instead.';
            const android = /Android/.test(ua);
            const linux = /Linux/.test(ua) && !android;
            if (/Firefox\//.test(ua))
                return "Firefox has no Bluetooth for web pages. " + (android ? 'Use Chrome, or the SignalSweep Android app.'
                    : usb ? 'Connect with a USB cable instead, or open this page in Chrome or Edge.'
                    : 'Open this page in Chrome or Edge. Firefox 151 and newer can also connect with a USB cable.');
            if (nav.brave)
                return 'Brave turns Bluetooth off for web pages. Open brave://flags, search for "bluetooth", turn on Web Bluetooth and restart Brave.'
                    + (linux ? ' On Linux, turn on "Experimental Web Platform features" there too.' : '') + orUsb;
            if (linux && /Chrome\//.test(ua))
                return 'On Linux, Bluetooth for web pages is switched off by default. Open chrome://flags, turn on "Experimental Web Platform features" and restart the browser.' + orUsb;
            return "This browser has no Bluetooth for web pages. Use Chrome, Edge or Opera on a computer, or Chrome on Android." + orUsb;
        }

        function checkApiSupport() {
            // Said before anyone taps the button that can't work. The Android app
            // has its own Bluetooth and no Web Bluetooth, so never there.
            if (!isNativeApp() && !('bluetooth' in navigator)) {
                const help = document.getElementById('connHelp');
                if (help) { help.textContent = noBluetoothHelp(navigator, window.isSecureContext); help.hidden = false; }
            }
            // Two transports reach the same cable: WebSerial in a desktop
            // browser, the Android USB host stack through the plugin. No button
            // where neither exists.
            const serialBtn = document.getElementById('btnConnSerial');
            if (serialBtn) serialBtn.hidden = !(nativeUsbAvailable() || 'serial' in navigator);
            const note = document.getElementById('connApiNote');
            if (note) note.hidden = isNativeApp();
        }

        // Backdrop click and Escape close whatever modal is open. Settings is
        // tall enough to scroll on a phone, which can push the x off the top of
        // the screen -- a modal you can scroll must have a way out that does not
        // depend on scrolling back up. The PIN gate is included deliberately:
        // dismissing it just leaves the store locked.
        document.addEventListener('click', (e) => {
            if (e.target.classList && e.target.classList.contains('modal-overlay')) {
                // The egg has a keepalive and a lit bar to put back.
                if (e.target.id === 'egg-modal') { closeEgg(); return; }
                e.target.classList.remove('active');
            }
        });
        // Back, in the order a person means it: dismiss what is on top, then
        // leave the sub-page, then leave the tab, and only then the app. It
        // used to minimize from anywhere, so backing out of Settings > Recording
        // put you on the home screen. Returns false when there is nothing left
        // to go back to, which is the only case the caller may background on.
        function handleBack() {
            const open = document.querySelector('.modal-overlay.active');
            if (open) {
                if (open.id === 'egg-modal') closeEgg();
                else open.classList.remove('active');
                return true;
            }
            if (currentSetting) { showSetting(null); return true; }
            if (currentTab !== 'sweep') { showTab('sweep'); return true; }
            return false;
        }
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            handleBack();
        });

        function openConnModal()  { document.getElementById('connModal').classList.add('active'); }
        function closeConnModal() { document.getElementById('connModal').classList.remove('active'); }

        function updateConnectionUI(isConnected, type = '') {
            if (isConnected) {
                connectionType = type;
                closeConnModal();
                renderStatusStrip();
                paintIgnoreList();   // flips "connect the board" note now that one is
                showToast(`Connected via ${type}`, '✓');
                // Ask the device what it is, and what it was already doing.
                // Done here rather than at each of the five connect sites.
                // requestConfig() owns its own delay and retries -- the first
                // attempt waits for the NUS notify subscription to come up.
                requestConfig();
                capArmResume();   // a card capture we lost the link to: wait for its frames
                setHostKeepalive(type === 'USB' || type === 'SERIAL');
            } else {
                setHostKeepalive(false);
                connectionType = null;
                // Stop showing the last board's settings as if they were this
                // one's -- with two boards around that is how you mute the
                // wrong device.
                setBuzzerUi(null);
                setLedUi(null);
                setBriUi(null);
                setThemeUi(null);
                setVolUi(null);
                setBandUi(null);
                // Same reason: the category mask is per-board too, and it used
                // to survive a disconnect as five checkboxes still showing the
                // last device's settings.
                setBeepUi(null);
                setSigUi(null);
                devName = ''; bootAt = null; alertCount = null;
                batFit = false; batMv = null; setBatUi(null);
                const clk = document.getElementById('cfg-clock');
                if (clk) clk.textContent = 'Not connected';
                sdState = null; sdFree = null;
                const sdEl = document.getElementById('sd-status');
                if (sdEl) sdEl.textContent = 'Not connected';
                // Fail any in-flight download's own promise (clears its timer
                // and nulls sdRx itself via the st===sdRx guard) rather than
                // just dropping the reference here, which would leave the
                // timer to fire later and reject a promise nothing awaits.
                if (sdRx) sdRx.fail('disconnected');
                sdFiles = []; sdRx = null; sdListed = false; cardCapsAll = false;
                capsNote('');
                renderFinds();
                const sdBox = document.getElementById('sd-files');
                if (sdBox) sdBox.innerHTML = '';
                renderStatusStrip();
                paintIgnoreList();   // connectionType just went null -- repaint the note
                showToast('Device disconnected', '✕');
            }
            syncKeepAlive();
        }

        // Subscribe to TX notifications for a native BLE device (shared by
        // connect and by reconcileConnection after a resume).
        async function subscribeNative(deviceId) {
            const t0 = Date.now();
            try {
                await window.BleClient.startNotifications(
                    deviceId, NUS_SERVICE_UUID, NUS_TX_UUID,
                    (value) => {
                        const chunk = new TextDecoder('utf-8').decode(value.buffer);
                        processIncomingChunk(chunk, true);
                    }
                );
            } catch (e) {
                // Runs right after connect(). Android hangs up at once when the
                // board has forgotten a paired phone, so no locked frame ever
                // arrives. Losing range takes seconds.
                const forgot = Date.now() - t0 < 1000 && await boardForgotUs(deviceId);
                // Let go, or every retry gets the same dead session back
                // ("Already connected") until the board restarts.
                try { await window.BleClient.disconnect(deviceId); } catch (x) {}
                if (forgot) throw new Error('cancelled: ' + e.message);
                throw e;
            }
        }

        // Plugin and browser errors are written for developers ("Connection
        // failed with GATT_ERROR.", "IO_ERROR"). Each known one becomes what to
        // do next; anything unknown keeps its raw text so it can still be
        // reported. `what` names the step for that fallback.
        const FRIENDLY_ERRORS = [
            [/Connection attempt failed/i,   // a browser; often an old pairing the board no longer has
                "The board didn't answer. If this computer was paired with it before, remove it in your computer's Bluetooth settings, then try again."],
            [/timeout|Connection failed|GATT|Service discovery/i,
                "The board didn't answer. Move closer and try again; if it keeps failing, unplug the board for a few seconds."],
            [/Not connected|disconnected|DEVICE_DISCONNECTED|NO_DEVICE/i,
                "Can't reach the board. Check it has power and is close by, then tap Connect."],
            [/not initialized/i, "Bluetooth wasn't ready yet. Tap Connect again."],
            [/BLE is not (available|supported)|Bluetooth is not supported/i,
                "This phone doesn't support Bluetooth LE. Use the USB cable instead."],
            [/PERMISSION_DENIED|NEEDS_PERMISSION/,
                'USB access was refused. Unplug the cable, plug it back in and tap OK when Android asks.'],
            [/IO_ERROR|PORT_NOT_OPEN|INVALID_STATE/,
                'The cable link failed. Unplug the board, plug it back in and tap Connect.'],
            [/already open|Failed to open/i,
                'The port is busy. Close anything else using it (a serial monitor, another tab), then try again.'],
        ];
        function friendlyError(what, err) {
            // A browser's code is a bare number (19), which tells nobody anything.
            const raw = String((err && ((typeof err.code === 'string' && err.code) || err.message)) || err);
            const full = raw + ' ' + String((err && err.message) || '');
            const hit = FRIENDLY_ERRORS.find(([re]) => re.test(full));
            return hit ? hit[1] : `${what} failed: ${raw}`;
        }

        async function connectNativeBluetooth() {
            const wasTrying = wantConnection;
            let picked = false;
            cancelReconnect();
            setConnState('warn', 'Connecting…');
            try {
                await window.BleClient.initialize({ androidNeverForLocation: true });
                // With the radio off the picker just scans nothing and shows an
                // empty list, with no hint why. Ask Android to turn it on (its
                // own one-tap dialog); if that is refused or unavailable, open
                // the Bluetooth settings page and stop here.
                if (!(await window.BleClient.isEnabled())) {
                    try { await window.BleClient.requestEnable(); } catch (e) { /* declined */ }
                    if (!(await window.BleClient.isEnabled())) {
                        showToast('Bluetooth is off. Turn it on, then tap Connect.', 'alert');
                        try { await window.BleClient.openBluetoothSettings(); } catch (e) {}
                        updateConnectionUI(false);
                        return;
                    }
                }
                // Always show the picker. This used to adopt whatever
                // getConnectedDevices() returned first, which meant Android's
                // still-alive GATT link to the last board silently won and the
                // picker never opened -- there was no way to reach a second
                // device. An explicit Connect tap means "let me choose"; the
                // silent path that still exists is auto-reconnect after a drop
                // (tryReconnect) and reconcileConnection on resume.
                // The filter is the NUS service UUID, not the name, so a
                // renamed board still appears.
                const device = await window.BleClient.requestDevice({
                    services: [NUS_SERVICE_UUID], optionalServices: [NUS_SERVICE_UUID]
                });
                picked = true;
                await reconnectTry;
                // Picking a board the OS is already connected to throws; that
                // is success, not failure.
                try { await window.BleClient.connect(device.deviceId, () => onDeviceDisconnected('ble link dropped')); } catch (e) { /* already connected */ }
                bleDevice = device;
                await subscribeNative(device.deviceId);
                rememberDevice(device.deviceId);
                setWant(true);
                reconnectDelay = 0;
                updateConnectionUI(true, 'BLE');
            } catch (err) {
                console.error('Native BLE Connect Failed:', err);
                const msg = String((err && err.message) || err);
                // Closing the picker is a choice, not a failure: undo the
                // "connecting" dot without the "Device disconnected" toast.
                if (/cancelled/i.test(msg)) {
                    renderStatusStrip();
                    if (wasTrying && !picked && !connectionType) { setWant(true); scheduleReconnect(); }
                    return;
                }
                updateConnectionUI(false);
                // After one refusal Android stops asking for Nearby devices, so
                // every Connect failed with a raw "Permission denied." The only
                // way back is the app's own settings page.
                if (/permission/i.test(msg)) {
                    showToast('SignalSweep needs the Nearby devices permission. Allow it, then tap Connect.', 'alert');
                    try { await window.BleClient.openAppSettings(); } catch (e) {}
                    return;
                }
                showToast(friendlyError('Bluetooth connect', err), '✕');
            }
        }

        // Re-adopt a link the OS still holds. Android can destroy and recreate
        // the Activity (low memory, a theme switch) while the process and its
        // GATT link live on: the page came back "disconnected", the board had
        // stopped advertising because it was still connected, so the picker
        // found nothing -- stuck until the link dropped or a force stop.
        let reconciling = false;
        async function reconcileConnection() {
            if (!(window.Capacitor && window.Capacitor.isNativePlatform() && window.BleClient)) return;
            if (reconciling || connectionType === 'USB' || connectionType === 'SERIAL') return;
            // initialize() raises the Nearby-devices prompt on a phone that has
            // never connected over BLE -- never on launch. A phone that has
            // connected before has granted it already.
            let last = null;
            try { last = localStorage.getItem(LAST_DEVICE_KEY); } catch (e) {}
            if (!last && connectionType !== 'BLE') return;
            reconciling = true;
            try {
                // Without this, the connected-devices query throws "Bluetooth LE not
                // initialized" on every fresh page, which is how the bug hid.
                await window.BleClient.initialize({ androidNeverForLocation: true });
                const connected = await window.BleClient.getConnectedDevices([NUS_SERVICE_UUID]);
                const device = connected && connected[0];
                if (device) {
                    if (connectionType !== 'BLE' || !bleDevice) {
                        // A recreated page gets a fresh plugin with no GATT client
                        // of its own; connect() first (already-connected is success).
                        try { await window.BleClient.connect(device.deviceId, () => onDeviceDisconnected('ble link dropped')); } catch (e) {}
                        bleDevice = device;
                        await subscribeNative(device.deviceId);
                        setWant(true);
                        reconnectDelay = 0;
                        updateConnectionUI(true, 'BLE');
                    }
                } else if (connectionType === 'BLE') {
                    onDeviceDisconnected('ble gone on resume');
                }
            } catch (e) {
                console.warn('reconcileConnection error:', e);
            } finally {
                reconciling = false;
            }
        }

        async function connectWebBluetooth() {
            if (window.Capacitor && window.Capacitor.isNativePlatform()) {
                await connectNativeBluetooth();
                return;
            }
            if (!('bluetooth' in navigator)) {
                alert(noBluetoothHelp(navigator, window.isSecureContext));
                return;
            }
            setConnState('warn', 'Connecting…');
            let device;   // bleDevice is already cleared by the time a hang-up lands in catch
            try {
                try {
                    device = await navigator.bluetooth.requestDevice({
                        filters: [
                            { services: [NUS_SERVICE_UUID] },
                            { namePrefix: 'SignalSweep' },
                            { namePrefix: 'ESP32' }
                        ],
                        optionalServices: [NUS_SERVICE_UUID]
                    });
                } catch (filterErr) {
                    device = await navigator.bluetooth.requestDevice({
                        acceptAllDevices: true, optionalServices: [NUS_SERVICE_UUID]
                    });
                }
                bleDevice = device;
                bleDevice.addEventListener('gattserverdisconnected', onDeviceDisconnected);
                gattServer = await bleDevice.gatt.connect();
                const service = await gattServer.getPrimaryService(NUS_SERVICE_UUID);
                rxCharacteristic = await service.getCharacteristic(NUS_RX_UUID);
                txCharacteristic = await service.getCharacteristic(NUS_TX_UUID);
                await txCharacteristic.startNotifications();
                txCharacteristic.addEventListener('characteristicvaluechanged', handleBleNotification);
                updateConnectionUI(true, 'BLE');
            } catch (err) {
                console.error('Web Bluetooth connection failed:', err);
                // Connected, then hung up on before we could ask for anything: the
                // board has forgotten a computer that still holds the old pairing.
                if (device && webPaired().includes(device.name) && /GATT Server is disconnected/.test(err.message)) { showLockInfo('webStale'); return; }
                updateConnectionUI(false);
                if (err.name !== 'NotFoundError') {
                    showToast(friendlyError('Bluetooth connect', err), '✕');
                }
            }
        }

        function handleBleNotification(event) {
            const chunk = new TextDecoder('utf-8').decode(event.target.value);
            processIncomingChunk(chunk, true);
        }

        // =====================================================================
        //  Native USB serial (Android)
        // =====================================================================
        // Android has no WebSerial at all -- the API is absent from the
        // platform -- so a phone can only reach the device over a cable
        // through the USB host stack directly. That matters because
        // receive-only deliberately severs the BLE link: without this, going
        // quiet from the phone left the phone with no way back to the device
        // it had just silenced.
        //
        // The board is a CDC/ACM device (ARDUINO_USB_CDC_ON_BOOT=1, Espressif
        // VID 0x303A), which usb-serial-for-android identifies by interface
        // class, so no custom prober is needed.
        const USB_VID_ESPRESSIF = 0x303A;
        let usbPortId = null;
        let usbListeners = [];
        // Kept across events: a UTF-8 sequence can straddle two data callbacks,
        // and a fresh decoder per chunk would turn a split character into
        // replacement bytes. Device names and SSIDs are chosen by whatever
        // hardware is being observed, so assuming ASCII is not safe.
        const usbDecoder = new TextDecoder('utf-8');

        // A capture floods the USB link with data events. Decoding and parsing
        // each one synchronously in the listener saturated the main thread and
        // OOM-crashed the WebView renderer mid-capture (the "capture didn't save"
        // bug). Instead the listener does O(1) work -- just queue the raw base64
        // -- and one requestAnimationFrame drain per frame decodes the whole
        // batch at once. Paced to the display, so the thread breathes, the screen
        // keeps painting, and allocations batch instead of thrashing the GC.
        let usbRawQueue = [];
        let usbDrainScheduled = false;
        function scheduleUsbDrain() {
            if (usbDrainScheduled) return;
            usbDrainScheduled = true;
            // rAF never fires on a hidden page: with the screen off on a cable
            // the queue grew unread (340 chunks in a short doze on the bench)
            // and then decoded all at once on wake. Hidden pages get a timer,
            // which the WebView throttles, so batches stay bounded.
            if (document.hidden || offScreen) setTimeout(drainUsbQueue, 50);
            else requestAnimationFrame(drainUsbQueue);
        }
        function drainUsbQueue() {
            usbDrainScheduled = false;
            if (!usbRawQueue.length) return;
            const batch = usbRawQueue;
            usbRawQueue = [];
            let text = '';
            for (let i = 0; i < batch.length; i++) {
                try { text += usbDecoder.decode(b64ToBytes(batch[i]), { stream: true }); } catch (e) {}
            }
            if (text) processIncomingChunk(text);
            if (usbRawQueue.length) scheduleUsbDrain();   // more arrived while draining
        }

        function nativeUsbAvailable() {
            return !!(window.Capacitor && window.Capacitor.isNativePlatform() && window.UsbSerial);
        }

        function b64ToBytes(b64) {
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return bytes;
        }
        function bytesToB64(bytes) {
            let bin = '';
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            return btoa(bin);
        }

        // The modal button. Same shape as connectWebBluetooth forking to
        // connectNativeBluetooth: one control, the platform picks the path.
        async function connectUsb() {
            cancelReconnect();
            if (nativeUsbAvailable()) return connectNativeUsb();
            return connectWebSerial();
        }

        async function connectNativeUsb() {
            setConnState('warn', 'Connecting…');
            try {
                const { devices } = await window.UsbSerial.listDevices();
                if (!devices || devices.length === 0) {
                    updateConnectionUI(false);
                    showToast('No USB device found — check the cable supports data', '✕');
                    return;
                }
                // Prefer the board over whatever else is on the bus (a hub, a
                // charger's control chip); fall back to the first device so an
                // unusual build is still reachable.
                const dev = devices.find(d => d.vendorId === USB_VID_ESPRESSIF) || devices[0];

                if (!dev.hasPermission) {
                    // Android's own dialog. A decline resolves granted:false
                    // rather than throwing, so this is a branch, not a catch.
                    // The plugin's `granted` is always false on Android 12+: its
                    // PendingIntent is FLAG_IMMUTABLE, which strips the
                    // EXTRA_PERMISSION_GRANTED extra it reads. Tapping OK then
                    // read as "denied" and the connect silently stopped (bench,
                    // OnePlus API 36: granted:false, hasPermission true right
                    // after). Ask the USB manager instead.
                    await window.UsbSerial.requestPermission({ deviceId: dev.deviceId });
                    const { granted } = await window.UsbSerial.hasPermission({ deviceId: dev.deviceId });
                    if (!granted) {
                        updateConnectionUI(false);
                        showToast('USB access was refused. Unplug the cable, plug it back in and tap OK when Android asks.', '✕');
                        return;
                    }
                }

                const { portId } = await window.UsbSerial.open({ deviceId: dev.deviceId });
                usbPortId = portId;
                await window.UsbSerial.setParameters({
                    portId, baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none'
                });

                usbListeners.push(await window.UsbSerial.addListener('data', (ev) => {
                    if (ev.portId !== usbPortId) return;
                    // O(1): queue the raw base64 and let the rAF drain decode the
                    // batch. The decoded text still feeds the same line reassembler
                    // BLE and WebSerial use -- one parser, three transports.
                    usbRawQueue.push(ev.data);
                    scheduleUsbDrain();
                }));
                usbListeners.push(await window.UsbSerial.addListener('detached', () => {
                    showToast('USB device unplugged', '✕');
                    onDeviceDisconnected('usb detached');
                }));
                // The plugin discards its reader on a stream error, so no more
                // data will ever arrive. Only warning here left the app showing
                // "connected" to a dead link -- and a capture waiting forever.
                usbListeners.push(await window.UsbSerial.addListener('error', (ev) => {
                    console.warn('USB stream error:', ev && ev.message);
                    showToast('USB link lost — reconnect', '✕');
                    onDeviceDisconnected('usb stream error: ' + (ev && ev.message));
                    setTimeout(reopenUsbQuietly, 1500);
                }));

                // The plugin's send queue throws when full (4096 by default); an
                // update keeps up to OTA_WINDOW on the way, plus any small command (selftest).
                // readTimeout: with 0 the library sends GET_STATUS on every empty packet,
                // and the ESP32 writes its checksum (b6 f4) over bytes 8-9 of whatever
                // packet is coming in. 14 of 26,000 in one update (OnePlus + C5).
                await window.UsbSerial.startReading({ portId, writeBufferSize: OTA_WINDOW * 2, readTimeout: 200 });
                updateConnectionUI(true, 'USB');
                offerReceiveOnlyOnCable();
            } catch (err) {
                console.error('USB connect failed:', err);
                usbPortId = null;
                updateConnectionUI(false);
                showToast(friendlyError('USB connect', err), '✕');
            }
        }

        // 2026-12-01: a drop was ONE USB transaction error (kernel EPROTO -71,
        // screen on, app in front) with the board still enumerated. Reopen
        // once if it is still there; an unplug lists nothing and stays quiet.
        // ponytail: one retry; loop with backoff if blips come in runs.
        async function reopenUsbQuietly(ask) {
            if (usbPortId || connectionType || (updRestart && !ask)) return;   // reopenAfterUpdate has it
            try {
                const { devices } = await window.UsbSerial.listDevices();
                if ((devices || []).some(d => d.vendorId === USB_VID_ESPRESSIF && (d.hasPermission || ask))) {
                    const want = wantConnection;
                    // Android won't restart the helper with the screen off,
                    // so it stays up through this pause.
                    keepAwakeHold = true;
                    try {
                        cancelReconnect();   // not both links at once
                        await connectNativeUsb();
                    } finally {
                        keepAwakeHold = false;
                        setWant(want);
                    }
                    if (!connectionType) scheduleReconnect();
                    return true;
                }
            } catch (e) {}
        }

        async function teardownUsb() {
            // Chunks still queued belong to the port being closed. Draining them
            // after the disconnect painted a stale push over the cleared strip
            // (Alerts since boot kept its number on a disconnected screen).
            usbRawQueue = [];
            for (const sub of usbListeners) { try { await sub.remove(); } catch (e) {} }
            usbListeners = [];
            if (usbPortId && window.UsbSerial) {
                try { await window.UsbSerial.stopReading({ portId: usbPortId }); } catch (e) {}
                try { await window.UsbSerial.close({ portId: usbPortId }); } catch (e) {}
            }
            usbPortId = null;
        }

        // A hint, deliberately NOT a dialog. This used to be a confirm() fired
        // the instant the port opened -- which on Android put it in the same
        // screen region as the system USB-permission dialog, milliseconds
        // after it, so the tap that granted permission carried straight
        // through onto its OK and silenced the device nobody had asked to
        // silence. Measured on the bench: {"rx_only":true} went out 100 ms
        // after connect with no human input. Silencing the detector is a
        // deliberate act and it lives behind a deliberate control.
        function offerReceiveOnlyOnCable() {
            showToast('On the cable — Settings can stop the radio advertising', '✓');
        }

        async function connectWebSerial() {
            if (!('serial' in navigator)) {
                alert('This browser can\'t use the USB cable. Use Chrome, Edge, Opera, or Firefox 151 and newer, on a computer.');
                return;
            }
            setConnState('warn', 'Connecting…');
            try {
                serialPort = await navigator.serial.requestPort();
                await serialPort.open({ baudRate: 115200 });
                serialPort.addEventListener('disconnect', onDeviceDisconnected);
                const textDecoder = new TextDecoderStream();
                const textEncoder = new TextEncoderStream();
                serialPipes = [
                    serialPort.readable.pipeTo(textDecoder.writable).catch(() => {}),
                    textEncoder.readable.pipeTo(serialPort.writable).catch(() => {}),
                ];
                serialReader = textDecoder.readable.getReader();
                serialWriter = textEncoder.writable.getWriter();
                updateConnectionUI(true, 'SERIAL');
                readSerialLoop();
                offerReceiveOnlyOnCable();
            } catch (err) {
                console.error('WebSerial connection failed:', err);
                updateConnectionUI(false);
                if (err.name !== 'NotFoundError') {
                    showToast(friendlyError('Serial connect', err), '✕');
                }
            }
        }

        async function readSerialLoop() {
            try {
                while (serialReader) {
                    const { value, done } = await serialReader.read();
                    if (done) break;
                    if (value) processIncomingChunk(value);
                }
            } catch (err) {
                console.error('Serial read loop error:', err);
            } finally {
                onDeviceDisconnected('serial read ended');
            }
        }

        // BLE only: every message the firmware sends starts on a fresh
        // notification (sendBleSerial chunks each one from its first byte). So a
        // notification that opens a known message while a partial line is still
        // pending means the partial lost its tail -- drop it, or it glues onto
        // this message and both are discarded (bench: a torn push ate the sdls
        // reply after it). Never on USB/serial: a byte stream splits anywhere.
        const RX_MSG_START = /^(\{"(status|cfg|sdls|sdget|sdrm|cap|logrd|ring|hunt|signatures|locked|pair|pinerr|ota)"|SDF:|LOG:|CAP:)/;
        function processIncomingChunk(chunk, isBle) {
            if (isBle && rxBuffer && RX_MSG_START.test(chunk)) {
                rxDropped++;
                console.warn('Torn message dropped on resync (dropped ' + rxDropped + ' of ' + (rxDropped + rxOk) + ')');
                rxBuffer = '';
            }
            rxBuffer += chunk;
            let lines = rxBuffer.split('\n');
            rxBuffer = lines.pop();
            for (const line of lines) {
                const trimmed = line.trim();
                if (trimmed) processIncomingData(trimmed);
            }
        }

        // GATT permits exactly one write in flight per connection. A second
        // issued while the first is outstanding is rejected outright
        // (InvalidStateError / "GATT operation already in progress"), and since
        // nothing awaits sendCommand the command is simply lost -- with a
        // "BLE Transmit Error" toast as the only trace. That was reachable from
        // ordinary use: the five sound toggles each fired their own command, so
        // muting three categories quickly raced three writes against each other.
        // One chain serializes every device command on every transport. Callers
        // stay fire-and-forget; this is a queue, not an awaited API.
        let txChain = Promise.resolve();
        // Cable host session. The firmware can't tell an open port from a cable
        // that is merely plugged in, so the app announces itself: CMD:HOST every
        // 2 s while it holds a USB/serial port (first one chirps "connected"),
        // CMD:HOST:BYE on a deliberate disconnect. If they just stop -- cable
        // yanked, app killed -- the board chirps "gone" after 6 s. See loop() in
        // firmware/src/main.cpp. BLE needs none of this: GATT has real events.
        const HOST_KEEPALIVE_MS = 2000;
        let hostTimer = null;
        function setHostKeepalive(on) {
            if (hostTimer) { clearInterval(hostTimer); hostTimer = null; }
            cableWake = on;
            if (on) capAcquireWake(); else capReleaseWake();
            if (!on) return;
            sendCommand({ raw: 'CMD:HOST' });
            hostTimer = setInterval(function () { sendCommand({ raw: 'CMD:HOST' }); }, HOST_KEEPALIVE_MS);
        }

        function sendCommand(cmdObj) {
            // Same handler on both arms: a failed write must not break the chain
            // and strand every command after it.
            const run = () => sendCommandNow(cmdObj);
            txChain = txChain.then(run, run);
            return txChain;
        }

        async function sendCommandNow(cmdObj) {
            // Mid-update every byte on the link is firmware: anything else would
            // land inside the file (CMD:HOST rides the cable every 2 s).
            if (updOn && !cmdObj.ota) {
                if (!cmdObj.raw && !cmdObj.time) showToast('Your board is updating. Try again after.', '✕');
                return false;
            }
            const jsonStr = (cmdObj.raw || JSON.stringify(cmdObj)) + '\n';
            if (connectionType === 'BLE') {
                try {
                    // One write carries at most one 512 B attribute, so a long
                    // command (a rule-set push is ~11 KB) goes as several
                    // acknowledged writes; the board reassembles up to the '\n'.
                    // 180 fits one packet at any MTU >= 183.
                    const data = new TextEncoder().encode(jsonStr);
                    const multi = data.length > BLE_WRITE_CHUNK;
                    for (let i = 0; i < data.length; i += BLE_WRITE_CHUNK) {
                        const part = data.slice(i, i + BLE_WRITE_CHUNK);
                        if (window.Capacitor && window.Capacitor.isNativePlatform()) {
                            await window.BleClient.write(bleDevice.deviceId, NUS_SERVICE_UUID, NUS_RX_UUID, new DataView(part.buffer));
                        } else if (rxCharacteristic) {
                            if (rxCharacteristic.writeValueWithoutResponse && !multi) {
                                await rxCharacteristic.writeValueWithoutResponse(part);
                            } else {
                                await rxCharacteristic.writeValueWithResponse(part);
                            }
                        }
                    }
                    return true;
                } catch (err) {
                    console.error('BLE write error:', err);
                    showToast(friendlyError('Sending to the board', err), '✕');
                    return false;
                }
            } else if (connectionType === 'USB' && usbPortId) {
                try {
                    await window.UsbSerial.write({
                        portId: usbPortId,
                        data: bytesToB64(new TextEncoder().encode(jsonStr))
                    });
                    return true;
                } catch (err) {
                    console.error('USB write error:', err);
                    showToast(friendlyError('Sending to the board', err), '\u2715');
                    return false;
                }
            } else if (connectionType === 'SERIAL' && serialWriter) {
                try { await serialWriter.write(jsonStr); return true; }
                catch (err) {
                    console.error('Serial write error:', err);
                    showToast(friendlyError('Sending to the board', err), '✕');
                    return false;
                }
            } else {
                openConnModal();
                showToast('Please connect to device first', '✕');
                return false;
            }
        }

        async function disconnectDevice() {
            cancelReconnect();
            if (bleDevice) {
                if (bleDevice.gatt && bleDevice.gatt.connected) {
                    bleDevice.gatt.disconnect();
                } else if (window.BleClient && bleDevice.deviceId) {
                    try { await window.BleClient.disconnect(bleDevice.deviceId); } catch (e) { console.error(e); }
                }
            } else if (window.BleClient) {
                // The UI can say "disconnected" while Android still holds the
                // GATT link -- after an app restart, bleDevice is null but the
                // OS link survived. Without this, Disconnect is a no-op on that
                // zombie and it keeps taking the reconnect path.
                try {
                    const stale = await window.BleClient.getConnectedDevices([NUS_SERVICE_UUID]);
                    for (const d of (stale || [])) await window.BleClient.disconnect(d.deviceId);
                } catch (e) { /* BLE unavailable or nothing connected */ }
            }
            // Say goodbye while the port is still open, so the board chirps now
            // rather than after its 6 s timeout.
            if (connectionType === 'USB' || connectionType === 'SERIAL') {
                setHostKeepalive(false);
                try { await sendCommand({ raw: 'CMD:HOST:BYE' }); } catch (e) {}
            }
            await teardownUsb();
            // Take locals first: cancelling the reader ends readSerialLoop, whose
            // finally nulls serialPort -- that race is how Disconnect left the
            // port open until the tab closed. Close only once both pipes have
            // settled and unlocked the port's streams.
            const port = serialPort, reader = serialReader, writer = serialWriter, pipes = serialPipes;
            serialReader = null; serialWriter = null; serialPipes = [];
            if (reader) { try { await reader.cancel(); } catch (e) {} }
            if (writer) { try { await writer.close(); } catch (e) {} }
            await Promise.all(pipes);
            // The browser opens the port with DTR+RTS asserted and the OS drops
            // them one at a time on close; the in-between RTS-high/DTR-low state
            // is the USB-Serial-JTAG reset, so Disconnect rebooted the board.
            // Drop RTS first, then DTR, so the close changes no lines.
            if (port && port.setSignals) {
                try { await port.setSignals({ requestToSend: false }); } catch (e) {}
                try { await port.setSignals({ dataTerminalReady: false }); } catch (e) {}
            }
            if (port) { try { await port.close(); } catch (e) { console.warn('serial close failed', e); } }
            serialPort = null;
            onDeviceDisconnected('user disconnect');
        }

        // ---- Auto-reconnect (BLE only) ----
        const LAST_DEVICE_KEY = 'lastBleDeviceId';
        let wantConnection = false;
        let reconnectTimer = null;
        let reconnectDelay = 0;
        let reconnectTry = null;     // the attempt in flight; a manual pick waits for it

        // ---- Pocket link (KeepAlive.java) ----
        // Android freezes a background app in ~20 s. While we hold or want a
        // board, a small service keeps this page running, behind a permanent
        // notification. The text never says which board or what it found.
        let keepAwake = null, keepAwakeHold = false;
        let offScreen = false;   // from Android; document.hidden stays false while the helper runs
        function setWant(v) { wantConnection = v; syncKeepAlive(); }
        function syncKeepAlive() {
            if (!isNativeApp() || !window.KeepAlive || keepAwakeHold) return;
            const text = !wantConnection ? '' : connectionType ? 'SignalSweep connected' : 'Looking for your SignalSweep';
            // The board Android watches for while the phone sleeps. None on the
            // cable: it would open a Bluetooth link beside it.
            let addr = '';
            if (connectionType !== 'USB') try { addr = (bleDevice && bleDevice.deviceId) || localStorage.getItem(LAST_DEVICE_KEY) || ''; } catch (e) {}
            const key = text && text + addr + phoneAlerts;
            if (key === keepAwake) return;
            keepAwake = key;
            (text ? window.KeepAlive.start({ text, addr, lost: phoneAlerts }) : window.KeepAlive.stop()).catch(e => {
                console.warn('keep-alive:', e);
                keepAwake = null;   // refused off screen; tried again when the app is back
            });
        }
        // Our timers don't run while the phone sleeps (two tries in 15 minutes,
        // measured), so Android's own Bluetooth watches and says when it's back.
        let nearBusy = false;
        async function boardNear() {
            if (!wantConnection || connectionType || nearBusy) return;
            nearBusy = true;
            try {
                await reconnectTry;   // one already under way joins the same link
                if (!wantConnection || connectionType) return;
                if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
                reconnectDelay = 0;
                reconnectTry = tryReconnect();
                if (!(await reconnectTry)) scheduleReconnect();
            } finally { nearBusy = false; }
        }
        // ---- Phone alerts ----
        // The board's own verdict, passed on: a row it sounded for carries
        // `al`, muted or not. Nothing here decides what deserves an alert.
        const ALERT_AGAIN_MS = 120000;   // quiet until unheard this long
        const ALERT_WORDS = {   // one, several
            alpr: ['Camera nearby', 'cameras nearby'], bodycam: ['Body cam nearby', 'body cams nearby'],
            drone: ['Drone nearby', 'drones nearby'], tracker: ['Tracker nearby', 'trackers nearby'],
            generic: ['Match nearby', 'matches nearby'], follow: ['A tracker is following you', 'trackers are following you'],
        };
        let phoneAlerts = false, boardMarksAlerts = null;
        try { phoneAlerts = localStorage.getItem('phoneAlerts') === '1'; } catch (e) {}
        const alertHeard = new Map();   // mac -> last heard; memory only
        function alertType(m) {
            const c = categoryOf(m.type || m.rule);
            return c.label === 'Following you' ? 'follow' : c.key === 'other' ? 'generic' : c.key;
        }
        function checkPhoneAlerts() {
            if (!phoneAlerts || !isNativeApp() || !window.KeepAlive) return;
            const now = Date.now(), live = {}, fresh = new Set();
            for (const [mac, t] of alertHeard) if (now - t > ALERT_AGAIN_MS) alertHeard.delete(mac);
            for (const m of Object.values(liveMatches)) {
                const type = alertType(m);
                if (!m.al || now - m.ts > LIVE_STALE_MS || !BEEP_BITS[type]) continue;
                // Muted or ignored since the board marked it.
                if (deviceBeepMask !== null && !(deviceBeepMask & BEEP_BITS[type])) continue;
                if (ignoredMacs.has(m.mac.toUpperCase())) continue;
                (live[type] = live[type] || []).push(m);
                if (!alertHeard.has(m.mac)) fresh.add(type);
                alertHeard.set(m.mac, m.ts);
            }
            if (!offScreen) return;   // the list is showing it; only remember it was seen
            for (const type of fresh) {
                const rows = live[type].sort((a, b) => b.rssi - a.rssi), m = rows[0], r = m.rssi;
                const near = r >= -55 ? 'very close' : r >= -70 ? 'close' : r >= -85 ? 'near' : 'far';
                const name = m.name || m.ssid || m.rule;   // never the address
                window.KeepAlive.alert({
                    type, title: rows.length > 1 ? rows.length + ' ' + ALERT_WORDS[type][1] : ALERT_WORDS[type][0],
                    text: name ? name.slice(0, 40) + ', ' + near : near[0].toUpperCase() + near.slice(1),
                    color: cssColor(categoryOf(m.type || m.rule).color),
                }).catch(e => console.warn('phone alert:', e));
            }
        }
        function setPhoneAlerts(on) {
            phoneAlerts = on;
            try { localStorage.setItem('phoneAlerts', on ? '1' : '0'); } catch (e) {}
            paintPhoneAlerts();
            paintAlertRows();
            setSoundsSummary();
            syncKeepAlive();
        }
        async function togglePhoneAlerts() {
            if (phoneAlerts) { setPhoneAlerts(false); return; }
            const r = await window.KeepAlive.askNotify().catch(() => null);
            if (!r || !r.granted) { showToast('Allow notifications for SignalSweep in Android settings first.', 'alert'); return; }
            try { localStorage.setItem('notifyAsked', '1'); } catch (e) {}
            setPhoneAlerts(true);
        }
        function paintPhoneAlerts() {
            const row = document.getElementById('phone-alerts-row'), btn = document.getElementById('btn-phone-alerts');
            if (!row || !btn) return;
            row.hidden = !isNativeApp();
            btn.textContent = phoneAlerts ? 'On' : 'Off';
            btn.classList.toggle('on', phoneAlerts);
            btn.classList.toggle('off', !phoneAlerts);
            document.getElementById('phone-alerts-old').hidden = boardMarksAlerts !== false;
        }
        // Android 13+. Once per phone; a refusal only hides the notification.
        function askNotify() {
            const popup = document.getElementById('lock-info-modal');
            if (!isNativeApp() || !window.KeepAlive || connectionType !== 'BLE' || offScreen ||
                (popup && popup.classList.contains('active'))) return;
            try {
                if (localStorage.getItem('notifyAsked')) return;
                localStorage.setItem('notifyAsked', '1');
            } catch (e) { return; }
            window.KeepAlive.askNotify().catch(() => {});
        }

        function rememberDevice(deviceId) {
            if (!deviceId) return;
            try { localStorage.setItem(LAST_DEVICE_KEY, deviceId); } catch (e) {}
        }
        function cancelReconnect() {
            setWant(false);
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            reconnectDelay = 0;
        }
        function scheduleReconnect() {
            if (!wantConnection || reconnectTimer) return;
            reconnectDelay = Math.min(reconnectDelay ? reconnectDelay * 2 : 2000, 30000);
            const secs = Math.round(reconnectDelay / 1000);
            setConnState('warn', 'Reconnecting in ' + secs + 's…');
            reconnectTimer = setTimeout(async () => {
                reconnectTimer = null;
                if (!wantConnection) return;
                reconnectTry = tryReconnect();
                if (!(await reconnectTry)) scheduleReconnect();
            }, reconnectDelay);
        }
        // Launch: straight to the board used last. False = show the connect
        // screen; the retries go on behind it, so a board switched on later
        // connects by itself. A manual pick stops them (cancelReconnect).
        async function connectLastBoard() {
            let last = null;
            try { last = localStorage.getItem(LAST_DEVICE_KEY); } catch (e) {}
            if (!last || !isNativeApp()) return false;
            setWant(true);
            reconnectDelay = 0;
            setConnState('warn', 'Connecting…');
            reconnectTry = tryReconnect();
            if (await reconnectTry) return true;
            if (!wantConnection) return true;   // locked message up, or the owner chose another way in
            scheduleReconnect();
            return false;
        }
        async function tryReconnect() {
            try {
                if (window.Capacitor && window.Capacitor.isNativePlatform() && window.BleClient) {
                    let id = null;
                    try {
                        const existing = await window.BleClient.getConnectedDevices([NUS_SERVICE_UUID]);
                        if (existing && existing[0]) id = existing[0].deviceId;
                    } catch (e) {}
                    if (!id) { try { id = localStorage.getItem(LAST_DEVICE_KEY); } catch (e) {} }
                    if (!id) return false;
                    await window.BleClient.connect(id, () => onDeviceDisconnected('ble link dropped'));
                    // Called off while connecting: let go, or this board stays
                    // held by a link nobody can see.
                    if (!wantConnection) { await window.BleClient.disconnect(id); return false; }
                    await subscribeNative(id);
                    bleDevice = { deviceId: id };
                    updateConnectionUI(true, 'BLE');
                    reconnectDelay = 0;
                    showToast('Reconnected', '✓');
                    return true;
                }
            } catch (e) {
                console.warn('reconnect attempt failed', e);
            }
            return false;
        }
        // Why the link went, kept across reloads: a field drive dropped the
        // link over and over with the cable attached and the board alive, and
        // nothing said which path fired (2026-12-01). Read it back over CDP:
        // localStorage.getItem('ssDisc'). Reasons and times only, no device data.
        function noteDisconnect(why) {
            try {
                const a = JSON.parse(localStorage.getItem('ssDisc') || '[]');
                a.push([new Date().toISOString(), connectionType || '-', why || '?']);
                localStorage.setItem('ssDisc', JSON.stringify(a.slice(-40)));
            } catch (e) {}
        }
        function onDeviceDisconnected(why) {
            noteDisconnect(why);
            endLogSessionOnDrop();
            linkGen++;
            bleDevice = null; gattServer = null; rxCharacteristic = null; txCharacteristic = null;
            serialPort = null; serialReader = null; serialWriter = null;
            // Fire and forget: the cable may already be gone, in which case
            // every call inside throws and none of it matters. wantConnection
            // is only ever set on the native BLE path, so a yanked cable does
            // not start a BLE backoff loop.
            if (usbPortId || usbListeners.length) teardownUsb();
            // capturing used to survive the link, leaving the page stuck on a
            // countdown no frame would ever move.
            // A card capture carries on without the link: the board is writing
            // it, not the phone. capAbort's card branch ends only the app's view.
            // The app tells you to walk away from a card capture, so keep its
            // view (and tables) and resume when the board's frames come back.
            if (capturing && capToSd) {
                capLinkLost = true;
                clearTimeout(capAckTimer); capAckTimer = null;   // no stall alarm while away
                capPaintLive(true);
            } else if (capturing) capAbort('Board disconnected — capture stopped, partial file kept', false);
            clearLiveState();
            dropSightingFixes();
            updateConnectionUI(false);
            if (wantConnection) scheduleReconnect();
        }

        // Drop everything the device told us. This is the "no passive trail"
        // property actually being enforced rather than merely described: rows
        // aged out of the VIEW after LIVE_STALE_MS, but liveMatches itself kept
        // every MAC, name and RSSI of the whole session in memory -- and now it
        // would also hold decoded drone and operator coordinates. Nothing here
        // was ever written to disk, but a session-long list in a live tab is
        // still a list, so it goes when the link does.
        //
        // Deliberately NOT cleared: handledMacs (what this recording already
        // pinned), because a flapping BLE link would otherwise pin the same
        // device again on every reconnect.
        function clearLiveState() {
            const ras = document.getElementById('row-act-modal');
            if (ras) ras.classList.remove('active');   // its row is gone with liveMatches
            lockCh = 0; paintLock();
            setPinUi(null);
            if (updOn) onOta({ ota: 'fail', why: 'lost' });
            devFw = null; fwBarDismissed = false; paintVersion();   // per board, like the ignore list
            // A readback in flight will never complete once the link is gone --
            // fail it now rather than leave the promise hanging and lock out the
            // next attempt on "a readback is already running".
            if (logRx) logRx.fail('disconnected');
            clearLogView();
            liveMatches = {};
            rankAt = {};
            mapFix = null;
            huntMac = '';
            huntTrace = [];
            expandedGroups = new Set();
            expandedRows = new Set();
            expandedNets = new Set();
            // Per link, not per app session: a bad stretch on the last board
            // must not paint "updates lost" over the next one.
            rxOk = 0; rxDropped = 0;
            // Nothing to send -- the link is gone and the board expires the
            // scene itself. Just stop the keepalive writing into a dead socket.
            clearInterval(eggKeepalive); eggKeepalive = null;
            eggScene = 0;
            paintEgg();
            // A crash report belongs to one board, like the ignore list below.
            lastCrash = null;
            paintCrash();
            // Unlike beep_mask/led/theme (which ride every 1 Hz push and so
            // self-heal within a second on the next board), the ignore list
            // is CMD:CFG-only and may be legitimately OMITTED on a lock
            // timeout -- so it does NOT self-correct on reconnect. Left set,
            // a board swap would paint board A's ignored devices onto board B
            // the instant B's first CFG reply happened to omit the key.
            ignoredMacs = new Map();
            paintIgnoreList();
            if (liveLayer) liveLayer.clearLayers();
            if (meLayer) meLayer.clearLayers();
            renderScope();
        }

        function showToast(msg, icon = '✓') {
            const toast = document.getElementById('toast');
            const toastMsg = document.getElementById('toast-msg');
            const toastIcon = document.getElementById('toast-icon');
            if (toast && toastMsg && toastIcon) {
                toastMsg.textContent = msg;
                if (/^[a-z-]+$/.test(icon)) toastIcon.innerHTML = ico(icon); else toastIcon.textContent = icon;
                toast.classList.add('show');
                setTimeout(() => toast.classList.remove('show'), 3000);
            }
        }

        if (isNativeApp() && window.KeepAlive) window.KeepAlive.addListener('near', boardNear);
        // Re-sync on foreground so a background/resume can't strand the UI.
        if (window.App) {
            window.App.addListener('appStateChange', (state) => {
                offScreen = !(state && state.isActive);
                if (!offScreen) { reconcileConnection(); syncKeepAlive(); }
                if (!offScreen && phoneAlerts && window.KeepAlive) window.KeepAlive.clearAlerts().catch(() => {});
            });
        }
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') reconcileConnection();
        });

        document.addEventListener('DOMContentLoaded', () => {
            // An open log session is a bookmark, not a trail: two integers saying
            // where to start reading. Android kills the app behind the camera and
            // in the background, and losing the mark would silently turn Stop into
            // "give me everything".
            try {
                const raw = localStorage.getItem(LOG_SESSION_KEY);
                if (raw) logSession = JSON.parse(raw);
            } catch (e) { logSession = null; }
            // Relaunched without a link (Android killed the app, or an update):
            // same as a drop -- end it, read back on the next connect.
            endLogSessionOnDrop();
            paintLogSession();

            checkApiSupport();
            paintPhoneAlerts();
            paintRadioChips();
            renderScope();
            setTimeout(async () => {
                await reconcileConnection();
                if (!connectionType && !(await connectLastBoard())) openConnModal();
            }, 600);

            setTimeout(() => {
                if (window.App) {
                    // Back walks the UI out first (see handleBack) and only
                    // backgrounds once there is nowhere left to go. It still
                    // never exitApp()s: that killed the page but not the
                    // process, so the BLE link and the USB port outlived the UI
                    // that owned them. Disconnect is the way to let go of the
                    // board.
                    window.App.addListener('backButton', () => {
                        if (!handleBack()) window.App.minimizeApp();
                    });
                }
            }, 1000);
        });

        // ---- Self-test hook (see selftest.js) ----
        // Exposed so node can exercise the crypto round-trip and category map
        // without a browser. Guarded because window === global under node.
        if (typeof window !== 'undefined') {
            // Capture internals for selftest.js (the live-capture checks live there).
            window.__signalsweepDisconnect = why => onDeviceDisconnected(why);
            window.__capT = () => ({ capClock, capHold: v => { capHoldAt = v === true ? Date.now() : (typeof v === 'number' ? v : 0); }, setSend: f => { const o = sendCommand; sendCommand = f; return o; }, capLockChannels, capSetTarget, capTarget: () => capTarget, capAckArmed: () => capAckTimer !== null,
                                     capClearAck: () => { clearTimeout(capAckTimer); capAckTimer = null; }, capOnFrame, capArmResume, capturing: () => capturing, capSdFile: () => capSdFile,
                                     capLinkLost: () => capLinkLost, setLinkLost: v => { capLinkLost = v; },
                                     setCap: (c, sd) => { capturing = c; capToSd = sd; if (!c) liveCap = null; },
                                     capResentSet: v => { capResent = v; }, cardCapRows, handleSdList, setConn: v => { connectionType = v; },
                                     capSetFocus, capSummarize, CAP_KINDS, CAP_MIX, capMixBucket, liveCapReset, capIngest,
                                     capIngestUsbLine, capApplyCardFrame, capRate, capPaintLive, liveCap: () => liveCap });
            window.__lockT = () => ({ checkPhoneAlerts, setPhoneAlerts, setBeepUi, boardNear, setOffScreen: v => { offScreen = v; }, setWant, syncKeepAlive, askNotify, updateConnectionUI, ingestTargets, clearLiveState, setHunt: m => { huntMac = m; }, known: m => !!liveMatches[m], lockPlan, onBoardLocked, pinOk, suggestPin, setPinUi, showTab, connectLastBoard, cancelReconnect, pairThisPhone, reopenUsbQuietly, connectWebBluetooth, friendlyError, setGatt: g => { gattServer = g; }, gotCfg: () => { cfgSeen = true; }, gotPair: p => { lastPair = p; }, currentSetting: () => currentSetting, tryReconnect, cfgSeen: () => cfgSeen, wantConnection: () => wantConnection,
                                      setLink: (d, want) => { bleDevice = d; connectionType = d ? 'BLE' : null; wantConnection = want; } });
            window.sendCommandNowT = c => sendCommandNow(c);
            window.__appUpdT = () => ({ checkForUpdate, startAppUpdate, setApp: v => { APP_VERSION = v; }, busyWith: b => { capturing = b; } });
            window.__updT = () => ({ verNum, boardUpdateState, sendBoardUpdate, cancelBoardUpdate, dismissFwBar, onOta, OTA_WHY, updText: () => updSay,
                                     cfg: applyConfigToSettings, judge: (fw, name) => { devFw = fw; judgeUpdate(name); return updSay; },
                                     setUpd: o => { devName = 'SignalSweep'; boardChip = o.chip; fwInfo = o.info; devFw = o.fw; capturing = !!o.busy; updWrite = o.write; } });
            window.__signalsweepSelfTest = async function () {
                const results = {};
                // Firmware nudge: major.minor only, never for alpha, no fw = old.
                results.fwBehindMinor   = fwBehind('v0.15.0', 'v0.14.3') === true;
                results.fwBehindPatch   = fwBehind('v0.15.2', 'v0.15.0') === false;
                results.fwBehindAhead   = fwBehind('v0.15.0', 'v0.16.0') === false;
                results.fwBehindMajor   = fwBehind('v1.0.0', 'v0.99.9') === true;
                results.fwBehindNoFw    = fwBehind('v0.15.0', '') === true;
                results.fwBehindOffline = fwBehind('v0.15.0', null) === false;
                results.fwBehindAppAlpha = fwBehind('v0.15.0 alpha 3-gabc1234', '') === false;
                results.fwBehindFwAlpha = fwBehind('v0.15.0', 'v0.13.0 alpha dirty') === false;
                results.newerReleasePatch = newerRelease('v0.15.1', 'v0.15.0') === true;
                results.newerReleaseSame  = newerRelease('v0.15.0', 'v0.15.0') === false;
                results.newerReleaseAlpha = newerRelease('v0.15.0', 'v0.15.0 alpha 2-gabc') === false;
                results.newerReleaseJunk  = newerRelease('nightly', 'v0.15.0') === false;
                // Signatures page: effective strength shown for every rule,
                // not just ones with an explicit weight.
                results.ruleStrengthOui      = ruleStrength({ oui: 'x' }) === 30;
                results.ruleStrengthSsid     = ruleStrength({ ssid_prefix: 'AB3-' }) === 80;
                results.ruleStrengthWeightOui = ruleStrength({ oui: 'x', weight: 60 }) === 60;
                results.ruleStrengthWeightMfg = ruleStrength({ mfg_id: '0x0D53', weight: 70 }) === 70;
                // Attack-gear rules only match while Attack is on: the note
                // must say so, not a bare "(beeps)" that reads as active.
                results.ruleNoteAttackGated = ruleStrengthNote({ category: 'Hacking gear', service_uuid: '3081', weight: 80 })
                                                  .indexOf('Attack') >= 0;
                results.ruleNotePlain = ruleStrengthNote({ oui: 'x', weight: 60 }) === ' (listed, no beep)';

                // Category routing
                {
                    const h = (ua, more, sec) => noBluetoothHelp(Object.assign({ userAgent: ua }, more), sec !== false);
                    const X = 'Mozilla/5.0 (X11; Linux x86_64) ', C = 'Chrome/148.0 Safari/537.36';
                    results.helpIphone  = /iPhone and iPad/.test(h('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0) CriOS/148', { brave: {} }));
                    results.helpIpad    = /iPhone and iPad/.test(h('Mozilla/5.0 (Macintosh) Safari/605', { maxTouchPoints: 5 }));
                    results.helpMac     = /Chrome, Edge or Opera/.test(h('Mozilla/5.0 (Macintosh) Safari/605', { maxTouchPoints: 0 }));
                    results.helpLinux   = /chrome:\/\/flags/.test(h(X + C, { serial: {} })) && /USB cable/.test(h(X + C, { serial: {} }));
                    results.helpBrave   = /brave:\/\/flags/.test(h('Mozilla/5.0 (Windows NT 10.0) ' + C, { brave: {} }))
                                        && /Experimental/.test(h(X + C, { brave: {} }));
                    results.helpFirefox = /USB cable instead/.test(h(X + 'Firefox/152.0', { serial: {} }))
                                        && /Open this page in Chrome/.test(h(X + 'Firefox/140.0'))
                                        && /Android app/.test(h('Mozilla/5.0 (Android 16; Mobile) Firefox/152.0'));
                    // Android's UA says Linux too; the desktop flag tip must not reach it.
                    results.helpAndroid = !/flags/.test(h('Mozilla/5.0 (Linux; Android 16) ' + C));
                    results.helpHttp    = /https/.test(h(X + C, {}, false));
                }
                results.catDrone   = categoryOf('Remote ID Drone').key === 'drone';
                results.catTracker = categoryOf('Apple Find My Tracker').key === 'tracker';
                results.catBodycam = categoryOf('Axon').key === 'bodycam';
                results.catAlpr    = categoryOf('Flock Safety').key === 'alpr';
                results.catSoundThinking = categoryOf('SoundThinking').key === 'alpr';
                const glasses = categoryOf('Smart glasses');
                results.catGlasses = glasses.key === 'bodycam' && glasses.label === 'Smart glasses';

                // Lens filtering. The lens must never be able to hide a match
                // from its own tab, and 'all' must never hide anything -- the
                // detector sees everything, so the UI has to be able to show
                // everything. Also checks that the drone block survives ingest.
                liveMatches = {};
                ingestTargets([
                    { mac: 'AA:00:01', type: 'Flock Safety',           rssi: -50, confidence: 80 },
                    { mac: 'AA:00:02', type: 'Axon',                   rssi: -60, confidence: 80 },
                    { mac: 'AA:00:03', type: 'Tracker',                rssi: -70, confidence: 80 },
                    { mac: 'AA:00:04', type: 'Drone', uas_id: 'X7',    rssi: -80, confidence: 90,
                      lat: 30.2, lng: -92.0, op_lat: 30.1, op_lng: -92.1, alt: 120, speed: 4.5 },
                    { mac: 'AA:00:05', type: 'Fleet / Infrastructure', rssi: -90, confidence: 80 }
                ]);
                results.lensAll     = liveRows('all').length === 5;
                results.lensDrone   = liveRows('drone').length === 1;
                results.lensTracker = liveRows('tracker').length === 1;
                // Surveillance is the umbrella over ALPR + body cam.
                // Strictly: a fleet router (category 'other') stays out.
                results.lensAlpr    = liveRows('alpr').length === 2;
                // Strongest-first ordering is what the list relies on.
                results.lensSorted  = liveRows('all')[0].mac === 'AA:00:01';
                const drone = liveMatches['AA:00:04'];
                results.droneFields = drone.uasId === 'X7' && drone.lat === 30.2 &&
                                      drone.opLat === 30.1 && drone.alt === 120;
                // Detail line renders the decoded values, escaped.
                results.droneMaker = droneMaker({ uasId: '1581F67QC235D014J1ZZ' }) === 'DJI' &&
                    droneMaker({ uasId: '1581F67QC' }) === '' &&
                    droneMaker({ uasId: 'X7' }) === '' &&
                    (function () { const sv = ouiNames; ouiNames = new Map([['60601F', 'SZ DJI TECHNOLOGY']]);
                        const ok = droneMaker({ mac: '60:60:1F:0B:0C:26', protocol: 'WiFi' }) === 'DJI';
                        ouiNames = sv; return ok; })();
                // Closed: the essentials only. Open: serial and the rest.
                const dd = Object.assign({}, drone, { agl: 20, href: 0, ridStatus: 3, uaType: 2 });
                const shut = detailLine(dd, categoryOf('Drone'), false), wide = detailLine(dd, categoryOf('Drone'), true);
                results.droneDetail = shut.indexOf('X7') < 0 && wide.indexOf('X7') > 0 &&
                    /EMERGENCY/.test(shut) && /Rotorcraft/.test(shut) && /20 m<\/b> up/.test(shut) && !/AGL/.test(shut);
                // A device-chosen name must never reach the DOM as markup.
                results.escapesName = esc('<img src=x onerror=1>').indexOf('<') === -1;
                // Known plugin errors say what to do; unknown ones keep their text.
                results.friendlyErrors =
                    /didn't answer/.test(friendlyError('x', new Error('Connection failed with GATT_ERROR.'))) &&
                    /reach the board/.test(friendlyError('x', new Error('Not connected to device.'))) &&
                    /cable link/.test(friendlyError('x', { code: 'IO_ERROR', message: 'Broken pipe' })) &&
                    friendlyError('USB connect', new Error('weird')) === 'USB connect failed: weird';
                // Location badge states. "Off" and "no fix" mean opposite
                // things -- one is resting, one is a problem -- and a vague fix
                // has to be called out rather than shown as a good one.
                setGpsState('off');       results.gpsOff      = gpsDisplay().dot === 'off';
                setGpsState('locating');  results.gpsLocating = gpsDisplay().dot === 'warn';
                setGpsState('denied');    results.gpsDenied   = gpsDisplay().dot === 'bad';
                setGpsState('fix', 12);   results.gpsGood     = gpsDisplay().dot === 'ok';
                setGpsState('fix', 250);
                results.gpsVague = gpsDisplay().dot === 'warn' &&
                                   gpsDisplay().text.indexOf('too vague') > 0;
                setGpsState('off');

                // Meter scaling: clamped at both ends, monotonic in between.
                results.meterScale = rssiFrac(-999) === 0 && rssiFrac(0) === 1 &&
                                     rssiFrac(-40) > rssiFrac(-80);

                // With the filter off, an unmatched device must be listed but
                // never dressed up as a detection, and must never trigger a
                // request to pin it.
                foxhuntMode = true;
                const recSess = (cats) => ({ boot: 1, secs: 0, at: Date.now(), alerts0: 0, pins0: 0, cats: cats, skipped: 0 });
                const allCats = REC_CATS.map(c => c[0]);
                const realFix0 = getFix;
                getFix = () => Promise.resolve({ lat: 1, lng: 2, acc: 5 });
                sightFix = null; logSession = recSess(allCats);
                handledMacs.clear();
                liveMatches = {};
                ingestTargets([
                    { mac: 'BB:00:01', rssi: -55, confidence: 0 },              // unmatched
                    { mac: 'BB:00:02', rssi: -60, confidence: 80, type: 'Tracker' }
                ]);
                results.pinsOnlyMatches = handledMacs.size === 1 && handledMacs.has('BB:00:02');
                // A tag flood: the flood row is never pinned, and while it
                // is live no tracker is (the board has muted them; 170 fakes must
                // not become 170 pins).
                {
                    const savedLive = liveMatches;
                    liveMatches = {};
                    ingestTargets([
                        { mac: 'Tag flood: Tile', rssi: -50, confidence: 90, type: 'Tracker' },
                        { mac: 'BB:00:03', rssi: -60, confidence: 80, type: 'Tracker' }
                    ]);
                    results.noPinsInTagFlood = handledMacs.size === 1 && !handledMacs.has('BB:00:03');
                    liveMatches = savedLive;
                    handledMacs.clear(); handledMacs.add('BB:00:02');
                }
                // An unmatched device is its own state: no category, no icon,
                // and above all not counted as a camera.
                results.noMatchIsOwnBand = categoryOf('').key === 'none' &&
                                           categoryOf('').icon === '' &&
                                           liveRows('alpr').length === 0 &&
                                           liveRows('all').length === 2;
                // Hunt is offered on anything while the filter is off.
                results.huntAnyInFoxhunt =
                    actionRow(liveMatches['BB:00:01'], categoryOf('')).indexOf('data-act="hunt"') > 0;
                foxhuntMode = false;
                results.huntTrackersOnly =
                    actionRow(liveMatches['BB:00:01'], categoryOf('')) === '';
                // Filter on hides the unmatched row at once, not 8 s later
                // when it goes stale.
                results.filterOnHidesUnmatched = liveRows('all').length === 1 &&
                                                 liveRows('all')[0].mac === 'BB:00:02';

                // Tabs are view only: a tap sends nothing to the board, and
                // a device mask that equals a preset does not move the tab.
                {
                    const sent = []; const sc = sendCommand;
                    sendCommand = c => { sent.push(c); };
                    setLens('tracker');
                    setBeepUi(BEEP_BITS.drone);
                    results.tabsViewOnly = sent.length === 0 && lens === 'tracker';
                    setLens('tracker');
                    results.tabsViewOnly = results.tabsViewOnly && lens === 'all';
                    setBeepUi(null);
                    sendCommand = sc;
                }

                logSession = null; getFix = realFix0; sightFix = null;
                handledMacs.clear();

                // Radio filter, SSID display, and the weak-hint band.
                foxhuntMode = true;
                liveMatches = {};
                ingestTargets([
                    { mac: 'CC:00:01', type: 'Flock Safety', matched_rule: 'Flock Safety MAC',
                      rssi: -50, protocol: 'BLE', confidence: 85, tier: 'Confirmed' },
                    // The real-world case: a consumer camera on Lite-On silicon.
                    // It matched a rule, but the firmware deliberately declines
                    // to name a vendor, so it must NOT land under Cameras.
                    { mac: 'CC:00:02', matched_rule: 'Lite-On Vendor IE (weak)',
                      rssi: -60, protocol: 'WiFi', ssid: 'NestCam_5G', confidence: 30 },
                    { mac: 'CC:00:03', rssi: -70, protocol: 'WiFi', ssid: 'HomeNet' },
                    { mac: 'CC:00:04', type: 'Tracker', matched_rule: 'Apple Find My Tracker',
                      rssi: -80, protocol: 'BLE', confidence: 80, tier: 'Confirmed' }
                ]);
                results.labelIsNotAHint = bandOf({ rule: 'Google Fast Pair accessory', confidence: 0 }) === 'none' &&
                    catOf({ rule: 'Google: Android / Google device' }).key === 'none' &&
                    catOf({ rule: 'Lite-On Vendor IE (weak)', confidence: 30 }).key !== 'none';
                results.weakIsNotACamera = bandOf(liveMatches['CC:00:02']) === 'weak' &&
                                           liveRows('alpr').length === 1;
                // A shared-module Flock OUI (30) is a hint, not an ALPR.
                results.lowTypedIsWeak = bandOf({ type: 'Flock Safety', rule: 'Flock Safety MAC', confidence: 30 }) === 'weak' &&
                                         bandOf({ type: 'Flock Safety', confidence: 60 }) === 'alpr';
                results.ssidCarried = liveMatches['CC:00:02'].ssid === 'NestCam_5G';
                {   // Wi-Fi view groups by network; unnamed last; closed until tapped.
                    const u = function (mac, o) { return { key: mac, members: [Object.assign({ mac: mac }, o)] }; };
                    const multi = { key: 'N5', members: [{ mac: 'N5', ap: 1, ssid: 'DaVinci' }, { mac: 'N6', ap: 1, ssid: 'Frida' }] };
                    const units = [u('N1', { ap: 0 }), u('N2', { ap: 1, ssid: 'Frida' }), multi,
                                   u('N3', { ap: 0, net: 'Frida' }), u('N4', { ap: 0, net: 'Frida' })];
                    const stub = function (x) { return '[' + x.key + ']'; };
                    const shut = networksHtml(units, stub);
                    expandedNets.add('Frida');
                    const opened = networksHtml(units, stub);
                    expandedNets = new Set();
                    results.networksGroup = shut.indexOf('[') === -1 &&
                        shut.indexOf('Frida') < shut.indexOf('No network name') &&
                        shut.indexOf('2 APs · 2 clients') > 0 && shut.indexOf('DaVinci') > 0 &&
                        opened.indexOf('[N2][N5][N3][N4]') > 0 && opened.indexOf('[N1]') === -1;
                }

                setRadio('WiFi');
                results.radioWifi = liveRows('all').length === 2;
                setRadio('BLE');
                results.radioBle = liveRows('all').length === 2;
                setRadio('any');
                results.radioAny = liveRows('all').length === 4;

                // AP / client split inside the Wi-Fi tab, and nowhere else.
                liveMatches['CC:00:02'].ap = 1;
                liveMatches['CC:00:03'].ap = 0;
                setRadio('WiFi');
                setWifiRole('ap');
                const apRows = liveRows('all');
                setWifiRole('client');
                const clientRows = liveRows('all');
                setRadio('any');   // role still 'client': must not hide anything here
                results.wifiRoleFilter = apRows.length === 1 && apRows[0].mac === 'CC:00:02' &&
                                         clientRows.length === 1 && clientRows[0].mac === 'CC:00:03' &&
                                         liveRows('all').length === 4;
                setWifiRole('any');

                // The badge is how you tell the two apart in a wall of rows.
                results.radioBadges =
                    radioBadges('WiFi').indexOf('wifi') > 0 &&
                    radioBadges('WiFi').indexOf('ble') === -1 &&
                    radioBadges('BLE').indexOf('ble') > 0 &&
                    radioBadges('BLE+WiFi').indexOf('ble') > 0 &&
                    radioBadges('BLE+WiFi').indexOf('wifi') > 0 &&
                    radioBadges('') === '';
                // AP vs client, and plain Wi-Fi when the firmware doesn't say.
                results.wifiRoleBadges =
                    radioBadges('WiFi', 1).indexOf('AP') > 0 &&
                    radioBadges('WiFi', 0).indexOf('Client') > 0 &&
                    radioBadges('WiFi').indexOf('AP') === -1 &&
                    radioBadges('WiFi').indexOf('Client') === -1;

                // Band chip from the firmware's per-target channel, and a push
                // that omits it (older firmware, a BLE sighting) must not blank
                // a badge the last WiFi push already set.
                results.bandOfChannel = bandOfChannel(1) === '2.4' && bandOfChannel(14) === '2.4' &&
                    bandOfChannel(36) === '5' && bandOfChannel(165) === '5' &&
                    bandOfChannel(0) === null && bandOfChannel(undefined) === null && bandOfChannel(20) === null;
                ingestTargets([{ mac: 'CC:00:00:00:00:01', rssi: -50, protocol: 'WiFi', ch: 36 }]);
                ingestTargets([{ mac: 'CC:00:00:00:00:01', rssi: -51, protocol: 'WiFi' }]);   // push without ch
                results.chKeptWhenMissing = liveMatches['CC:00:00:00:00:01'].ch === 36 &&
                    bandChip(36) === '<span class="radio-badge chan">5G · ch 36</span>' && bandChip(0) === '';
                delete liveMatches['CC:00:00:00:00:01'];

                // Same-box grouping: near-MAC Wi-Fi siblings join, a gap over
                // SIBLING_SPAN splits, SSID never joins, BLE never joins.
                const w = function (mac, rssi, extra) { return Object.assign({ mac: mac, rssi: rssi, protocol: 'WiFi' }, extra || {}); };
                const g1 = groupSiblings([w('AA:BB:CC:DD:EE:10', -40), w('aa:bb:cc:dd:ee:14', -60), w('AA:BB:CC:DD:EE:19', -70)]);
                results.siblingSpan = g1.length === 2 && g1[0].members.length === 2 && g1[1].members.length === 1;   // +4 joins, +5 does not
                // Both groups above share the first-5-octet prefix
                // 'AA:BB:CC:DD:EE' -- a key of just the prefix would collide
                // and merge their expansion state. Keying on the group's own
                // lowest last octet keeps them apart.
                results.siblingKeysUnique = g1[0].key !== g1[1].key &&
                    g1[0].key === 'AA:BB:CC:DD:EE:10' && g1[1].key === 'AA:BB:CC:DD:EE:19';
                const g2 = groupSiblings([w('AA:BB:CC:DD:EE:08', -50), w('AA:BB:CC:DD:EE:00', -40), w('AA:BB:CC:DD:EE:04', -45)]);
                results.siblingChain = g2.length === 1 && g2[0].members.length === 3 && g2[0].members[0].mac === 'AA:BB:CC:DD:EE:08';
                const g3 = groupSiblings([w('11:11:11:11:11:01', -40, { ssid: 'Home' }), w('22:22:22:22:22:01', -41, { ssid: 'Home' }),
                                          { mac: 'AA:BB:CC:DD:EE:11', rssi: -42, protocol: 'BLE' }, w('AA:BB:CC:DD:EE:12', -43)]);
                results.siblingNeverSsidOrBle = g3.length === 4;
                // Virtual networks on one router: last 5 octets equal, first
                // octet differs with the locally-administered bit set, same
                // channel when both are known (field drives, 2026-09-16).
                const g4 = groupSiblings([w('60:22:32:EE:AC:17', -60, { ch: 161 }), w('66:22:32:EE:AC:17', -61, { ch: 161 }),
                                          w('6A:22:32:EE:AC:17', -62, { ch: 161 }), w('6E:22:32:EE:AC:17', -63)]);
                results.virtualBssidJoins = g4.length === 1 && g4[0].members.length === 4 && g4[0].key === '60:22:32:EE:AC:17';
                results.virtualBssidChannelMismatch = groupSiblings([w('60:22:32:EE:AC:17', -60, { ch: 161 }), w('66:22:32:EE:AC:17', -61, { ch: 157 })]).length === 2;
                results.virtualBssidNeedsLocalBit = groupSiblings([w('04:22:32:EE:AC:17', -60, { ch: 6 }), w('08:22:32:EE:AC:17', -61, { ch: 6 })]).length === 2;
                const g5 = groupSiblings([w('84:BB:69:CC:78:42', -50, { ch: 157 }), w('8A:BB:69:CC:78:42', -52, { ch: 157 }), w('84:BB:69:CC:78:41', -55, { ch: 1 })]);
                results.siblingRulesChain = g5.length === 1 && g5[0].members.length === 3 && g5[0].key === '84:BB:69:CC:78:41';
                results.unitLeadCategory = unitLead([w('AA:BB:CC:DD:EE:01', -40), w('AA:BB:CC:DD:EE:02', -70, { type: 'Flock Safety' })]).mac === 'AA:BB:CC:DD:EE:02' &&
                    unitLead([w('AA:BB:CC:DD:EE:01', -40), w('AA:BB:CC:DD:EE:02', -70)]).mac === 'AA:BB:CC:DD:EE:01';

                // Vendor: company ID wins, a public MAC falls back to its OUI,
                // a randomized address names nobody.
                const savedOui = ouiNames, savedBt = btNames;
                ouiNames = new Map([['001A11', 'Google'], ['021A11', 'WRONG'], ['98173C', 'Private']]);
                btNames = new Map([[76, 'Apple'], [1, 'Nokia']]);
                results.vendorLookup =
                    vendorOf({ mac: '00:1A:11:00:00:01', protocol: 'WiFi' }) === 'Google' &&
                    vendorOf({ mac: '02:1A:11:00:00:01', protocol: 'WiFi' }) === '' &&
                    vendorOf({ mac: '00:1A:11:00:00:01', protocol: 'BLE' }) === '' &&
                    vendorOf({ mac: '00:1A:11:00:00:01', protocol: 'BLE', pub: true }) === 'Google' &&
                    vendorOf({ mac: 'F2:00:00:00:00:01', protocol: 'BLE', cid: 76 }) === 'Apple' &&
                    vendorOf({ mac: 'F2:00:00:00:00:01', protocol: 'BLE', cid: 9999 }) === '' &&
                    // A registered OUI beats a self-declared (junk) company ID...
                    vendorOf({ mac: '00:1A:11:00:00:01', protocol: 'BLE', pub: true, cid: 1 }) === 'Google' &&
                    // ...but a "Private" registration names nobody, so fall back.
                    vendorOf({ mac: '98:17:3C:00:00:01', protocol: 'BLE', pub: true, cid: 76 }) === 'Apple';
                // Brands: a registry name shortens to the maker, a chip maker
                // titles the row with what the gadget probably is, and a
                // prefix only matches on a word boundary.
                btNames = new Map([[1494, 'Zhuhai Jieli technology'], [117, 'Samsung Electronics'], [9, 'Intelligent Thing'], [158, 'Bose']]);
                const bf = cid => brandOf({ mac: 'F2:00:00:00:00:01', protocol: 'BLE', cid });
                results.brandLookup =
                    bf(117).brand === 'Samsung' && guessTitle(bf(117)) === 'Samsung device' &&
                    bf(1494).chip && guessTitle(bf(1494)) === 'Cheap earbuds, watch or speaker' &&
                    bf(9).brand === 'Intelligent Thing' &&
                    guessTitle(bf(158)) === 'Bose headphones or speaker' &&
                    bf(9999) === null && guessTitle(null) === '';
                ouiNames = savedOui; btNames = savedBt;

                results.themeNote =
                    themeNote(4, 3).startsWith('Party') &&
                    themeNote(4, 2).startsWith('Party') &&
                    themeNote(4, 1).startsWith('One LED') &&
                    themeNote(4, 0) === '' &&
                    themeNote(2, 1).startsWith('One LED') &&
                    themeNote(0, 1) === '' &&
                    themeNote(2, 3) === '' &&
                    themeNote(null, 1) === '';
                // Third argument is the reported `bri` level: Low (0) is
                // reported too, only null / undefined means no `bri`.
                results.themeNoteNightOps =
                    themeNote(1, 2, 0) === 'Night Ops holds the bar at Low.' &&
                    themeNote(1, 3, 2) === 'Night Ops holds the bar at Low.' &&
                    themeNote(1, 3, 1) === 'Night Ops holds the bar at Low.' &&
                    themeNote(1, 2, null) === 'Night Ops holds the bar at Dim.' &&
                    themeNote(1, 3, undefined) === 'Night Ops holds the bar at Dim.' &&
                    themeNote(1, 3) === 'Night Ops holds the bar at Dim.' &&
                    themeNote(1, 1, 0).startsWith('One LED') &&
                    themeNote(1, 1, null).startsWith('One LED') &&
                    themeNote(1, 0, 0) === '' &&
                    themeNote(1, 0, null) === '' &&
                    themeNote(1, null, 2) === '' &&
                    themeNote(null, 2, 0) === '' &&
                    themeNote(0, 3, 2) === '' &&
                    themeNote(2, 3, 0) === '' &&
                    themeNote(4, 3, 2).startsWith('Party');
                // Lights description follows the buttons shown: Bar when `bri`
                // is reported (any level, Low included), Dim / Full when not.
                results.ledNote =
                    ledNote(0).indexOf('Bar lights') > 0 && ledNote(0).indexOf('Dim') === -1 &&
                    ledNote(2) === ledNote(0) &&
                    ledNote(null).indexOf('Full lights') > 0 && ledNote(null).indexOf('Dim does') > 0 &&
                    ledNote(null).indexOf('Bar') === -1 &&
                    ledNote(undefined) === ledNote(null);
                // Lights: with `bri` reported, Bar paints for led 2 and 3 and
                // the legacy Dim / Full hide; without it, Bar hides and they show.
                results.ledBarOnForDimAndFull =
                    ledButtonState(4, 2, true).on && ledButtonState(4, 3, true).on &&
                    !ledButtonState(4, 1, true).on && !ledButtonState(4, 0, true).on &&
                    !ledButtonState(4, null, true).on;
                results.ledLegacyHiddenWithBri =
                    ledButtonState(2, 2, true).hidden && ledButtonState(3, 3, true).hidden &&
                    !ledButtonState(4, 3, true).hidden;
                results.ledLegacyShownWithoutBri =
                    !ledButtonState(2, 2, false).hidden && ledButtonState(2, 2, false).on &&
                    !ledButtonState(3, 3, false).hidden && ledButtonState(3, 3, false).on &&
                    ledButtonState(4, 3, false).hidden;
                results.ledBarTapNoop =
                    ledTapIsNoop(4, 2) && ledTapIsNoop(4, 3) &&
                    !ledTapIsNoop(4, 0) && !ledTapIsNoop(4, 1) && !ledTapIsNoop(1, 3);

                // Ring only where the firmware heard Immediate Alert / Link Loss
                // advertised: never on Wi-Fi, never on an AirTag.
                const wifiOnly = actionRow(liveMatches['CC:00:03'], categoryOf(''));
                const airtag = actionRow(liveMatches['CC:00:04'], categoryOf('Tracker'));
                const fob = actionRow({ mac: 'CC:00:09', protocol: 'BLE', ring: true }, categoryOf('Tracker'));
                results.noRingOnWifi = wifiOnly.indexOf('data-act="ring"') === -1 &&
                                       wifiOnly.indexOf('data-act="hunt"') > 0;
                results.noRingOnAirtag = airtag.indexOf('data-act="ring"') === -1 &&
                                         airtag.indexOf('data-act="hunt"') > 0;
                results.ringOnFob = fob.indexOf('data-act="ring"') > 0;
                // A sentinel row ("Tag flood: Tile", "BLE popup spam") has no address:
                // Hunt/Ring/Ignore would send a MAC the board can never match.
                results.noActionsOnSentinel = actionRow({ mac: 'Tag flood: Tile', protocol: 'BLE' }, categoryOf('Tracker')) === '';
                // ...and it sorts above the fakes it summarises, however weak it is.
                {
                    const keep = liveMatches;
                    liveMatches = {};
                    ingestTargets([
                        { mac: 'C0:C0:6F:7A:00:01', type: 'Tracker', rssi: -40, confidence: 80 },
                        { mac: 'C0:C0:6F:7A:00:02', type: 'Tracker', rssi: -41, confidence: 80 },
                        { mac: 'Tag flood: Tile',   type: 'Tracker', rssi: -55, confidence: 80 }
                    ]);
                    const r = liveRows('tracker');
                    results.sentinelSortsFirst = r.length === 3 && r[0].mac === 'Tag flood: Tile';
                    liveMatches = keep;
                }

                // Ignore: offered on stable addresses only, painted from the device.
                const savedIg = ignoredMacs;
                ignoredMacs = new Map([['A8:BB:CC:00:00:01', 1]]);
                const pubRow    = { mac: 'A8:BB:CC:00:00:01', type: 'Axon',    protocol: 'WiFi', rssi: -60, confidence: 80 };
                const rotRow    = { mac: '4A:11:22:33:44:55', type: 'Tracker', protocol: 'BLE',  rssi: -60, confidence: 80 };
                const staticRow = { mac: 'D5:95:0B:0A:22:E1', type: 'Tracker', protocol: 'BLE',  rssi: -60, confidence: 80 };
                results.ignoreShownIgnored  = actionRow(pubRow, categoryOf('Axon')).indexOf('data-act="unignore"') > 0;
                results.noIgnoreOnRotating  = actionRow(rotRow, categoryOf('Tracker')).indexOf('ignore"') === -1;
                results.ignoreOnStaticBle   = actionRow(staticRow, categoryOf('Tracker')).indexOf('data-act="ignore"') > 0;
                results.noIgnoreUnmatched   = actionRow(pubRow, categoryOf('')).indexOf('ignore"') === -1;
                // Hunt: any stable address with the filter on, not just trackers.
                {
                    const fm = foxhuntMode; foxhuntMode = false;
                    const camRot = { mac: '4A:11:22:33:44:55', type: 'Axon', protocol: 'BLE', rssi: -60, confidence: 70 };
                    results.huntOnStableNonTracker = actionRow(pubRow, categoryOf('Axon')).indexOf('data-act="hunt"') > 0;
                    results.noHuntOnRotatingCam    = actionRow(camRot, categoryOf('Axon')).indexOf('data-act="hunt"') === -1;
                    foxhuntMode = fm;
                }
                ignoredMacs = savedIg;

                // The hunted row is pinned to the top of the list even when it
                // is the weakest thing on screen -- the instrument is up there
                // and you should not have to scroll to the card it describes.
                huntMac = 'CC:00:04';
                results.huntPinnedTop = liveRows('all')[0].mac === 'CC:00:04' &&
                                        liveRows('all').length === 4;
                // The 4 Hz hunt frame feeds the trace without disturbing the
                // list: no new rows, no re-render of the thing under your thumb.
                huntTrace = [];
                const beforeKeys = Object.keys(liveMatches).length;
                processIncomingData('{"hunt":"CC:00:04","hunt_rssi":-52}');
                results.huntFrameFeedsTrace = huntTrace.length === 1 &&
                                              huntTrace[0].rssi === -52 &&
                                              liveMatches['CC:00:04'].rssi === -52 &&
                                              Object.keys(liveMatches).length === beforeKeys;
                huntMac = ''; huntTrace = [];

                // Same-box siblings render as one row with a "N radios" chip
                // and an expand control, not two separate rows. Proven
                // against real captured HTML -- the selftest.js stub makes
                // document.getElementById always return null, which would
                // let this assertion pass even if renderScope() were
                // completely broken, so swap in a capturing stand-in for
                // 'targets-list' only, for the duration of this block.
                foxhuntMode = true;
                // Isolate from every earlier test's leftover liveMatches --
                // foxhuntMode true means they'd all render too and inflate
                // the row count this block checks.
                const savedLiveMatches = liveMatches;
                liveMatches = {};
                // :20 carries a real category (rank 2) so it is unambiguously
                // the lead by unitLead's rule regardless of list order; :22
                // matches nothing (rank 0), which is what lets the hunted-
                // non-lead case below be constructed on purpose rather than
                // by the accident of hunt-pinning reordering the group.
                ingestTargets([
                    { mac: 'DD:EE:FF:00:11:20', rssi: -45, protocol: 'WiFi', ch: 6, type: 'Flock Safety', confidence: 90 },
                    { mac: 'DD:EE:FF:00:11:22', rssi: -60, protocol: 'WiFi', ch: 36 }
                ]);
                const groupKey = 'DD:EE:FF:00:11:20';   // prefix + the group's own lowest last octet
                const units = groupSiblings(liveRows('all')).filter(function (u) { return u.key === groupKey; });
                const origGetElementById = document.getElementById;
                const captured = { innerHTML: '' };
                const capturedCount = { textContent: '' };
                const capturedNAll = { textContent: '' };
                document.getElementById = function (id) {
                    if (id === 'targets-list') return captured;
                    if (id === 'scope-count') return capturedCount;
                    if (id === 'n-all') return capturedNAll;
                    return origGetElementById(id);
                };
                try {
                    renderScope();
                    const html1 = captured.innerHTML;
                    const pairRowCount = (html1.match(/class="scope-row/g) || []).length;
                    results.groupRendersOnce = units.length === 1 && units[0].members.length === 2 &&
                        html1.indexOf('<span class="radio-badge nradios">2 radios</span>') >= 0 &&
                        html1.indexOf('data-group="' + groupKey + '"') >= 0 &&
                        pairRowCount === 1;
                    // Header/band counts count units, not radios -- a two-
                    // radio box is one thing on screen, not two, through the
                    // same 'scope-count'/'n-all' elements renderScope() paints.
                    results.groupCountsUnits = capturedCount.textContent === 1 && capturedNAll.textContent === 1;

                    // Expanding shows both members with their own actions.
                    expandedGroups.add(groupKey);
                    renderScope();
                    const html2 = captured.innerHTML;
                    results.groupExpands = html2.indexOf('group-members') >= 0 &&
                        html2.indexOf('DD:EE:FF:00:11:20') >= 0 &&
                        html2.indexOf('DD:EE:FF:00:11:22') >= 0;
                    expandedGroups.delete(groupKey);

                    // A hunted member that is NOT the group's lead still
                    // pins the outline to the row -- the lead here is the
                    // Flock-typed, matched ':20' (a real category beats no
                    // match regardless of signal), so hunting ':22' exercises
                    // the non-lead path.
                    huntMac = 'DD:EE:FF:00:11:22';
                    renderScope();
                    results.groupHuntedOutline = /class="scope-row[^"]*\bhunted\b/.test(captured.innerHTML);
                    // While a hunt holds the group open, the expand toggle
                    // (which would do nothing) must not be offered.
                    results.groupHuntNoToggle = captured.innerHTML.indexOf('data-act="expand"') === -1;
                    huntMac = '';

                    // The group row's title borrows an SSID from any member
                    // that has one -- the lead is picked for category, and
                    // 44% of 5 GHz-only transmitters never send an SSID of
                    // their own, so a lead with none must not title the row
                    // by bare MAC when a sibling can name it.
                    liveMatches = {};
                    ingestTargets([
                        { mac: 'DD:EE:FF:00:12:30', rssi: -45, protocol: 'WiFi', ch: 6, type: 'Flock Safety', confidence: 90 },
                        { mac: 'DD:EE:FF:00:12:32', rssi: -60, protocol: 'WiFi', ch: 36, ssid: 'GuestNet' }
                    ]);
                    captured.innerHTML = '';
                    renderScope();
                    results.groupSsidFromMember = captured.innerHTML.indexOf('GuestNet') >= 0;

                    // The group row's signal is the strongest member's, not
                    // the lead's -- the lead can be the weaker radio of the
                    // pair (chosen for category, not signal).
                    liveMatches = {};
                    ingestTargets([
                        { mac: 'DD:EE:FF:00:13:30', rssi: -70, protocol: 'WiFi', ch: 6, type: 'Flock Safety', confidence: 90 },
                        { mac: 'DD:EE:FF:00:13:32', rssi: -30, protocol: 'WiFi', ch: 36 }
                    ]);
                    captured.innerHTML = '';
                    renderScope();
                    results.groupRssiStrongest = captured.innerHTML.indexOf('-30 dBm') >= 0 &&
                        captured.innerHTML.indexOf('-70 dBm') === -1;
                } finally {
                    document.getElementById = origGetElementById;
                }
                liveMatches = savedLiveMatches;
                foxhuntMode = false;

                // Ordering is bucketed to 5 dB so multipath jitter cannot swap
                // two rows under a thumb that is already reaching for one.
                liveMatches = {};
                ingestTargets([
                    { mac: 'DD:00:02', rssi: -60, confidence: 80, type: 'Tracker' },
                    { mac: 'DD:00:01', rssi: -62, confidence: 80, type: 'Tracker' }
                ]);
                const order1 = liveRows('all').map(function (m) { return m.mac; }).join();
                liveMatches['DD:00:02'].rssi = -63;   // jitter, same bucket
                results.orderStableUnderJitter =
                    order1 === 'DD:00:01,DD:00:02' &&
                    liveRows('all').map(function (m) { return m.mac; }).join() === order1;

                foxhuntMode = false;

                // Disconnect drops the whole live set, not just the view. The
                // ignore list rides only CMD:CFG (never the push) and may be
                // legitimately omitted on a lock timeout, so unlike beep_mask/
                // led/theme it cannot self-heal on the next board's first
                // reply -- it must be dropped here or a board swap paints the
                // old board's ignored devices onto the new one.
                ignoredMacs = new Map([['A8:BB:CC:00:00:01', 1]]);
                clearLiveState();
                results.clearsOnDisconnect = Object.keys(liveMatches).length === 0 &&
                                             huntTrace.length === 0 && huntMac === '' &&
                                             ignoredMacs.size === 0;

                // Store round-trip: plaintext v3, pins + finds + labels.
                pinsCache = [{ mac: 'AA:BB', category: 'ALPR / Camera', lat: 30.2, lng: -92.0, acc: 5, ts: 1 }];
                findsCache = [{ id: 'f1', category: 'ALPR / Camera', signature: { label: 'Flock IE', sampleMac: 'aa:bb' }, photo: null, capture: 'c.sscap', lat: null, lng: null, acc: null, ts: 1 }];
                labelsCache = { 'AA:BB:CC:00:00:01': { name: 'Kitchen plug', icon: 'plug' } };
                await savePins();
                pinsCache = []; findsCache = []; labelsCache = {};
                loadStore();
                results.storeRoundTrip = pinsCache.length === 1 && pinsCache[0].mac === 'AA:BB' &&
                    findsCache[0].signature.label === 'Flock IE' &&
                    labelsCache['AA:BB:CC:00:00:01'].icon === 'plug' &&
                    JSON.parse(localStorage.getItem(STORE_KEY)).v === 3;
                // A real camera photo is megabytes; the old spread-based b64()
                // overflowed the call stack at ~0.5 MB.
                {
                    const big = new Uint8Array(3 * 1048576).map((_, i) => (i * 131) & 0xff);
                    const back = unb64(b64(big));
                    results.b64Chunked = back.length === big.length && back.every((b, i) => b === big[i]);
                }
                // The one-shot convert from the old PIN store.
                {
                    const legacyBlob = async (obj) => {
                        const salt = crypto.getRandomValues(new Uint8Array(16));
                        const key = await deriveKey('1234', salt);
                        const iv = crypto.getRandomValues(new Uint8Array(12));
                        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
                        localStorage.setItem(LEGACY_STORE_KEY, JSON.stringify({ v: 2, salt: b64(salt), iv: b64(iv), ct: b64(ct) }));
                    };
                    await legacyBlob({ pins: [{ mac: 'OLD', lat: 1, lng: 2, acc: 3, ts: 1, category: 'x' }], finds: [{ id: 'fo', photo: null }] });
                    pinsCache = [{ mac: 'NEW', lat: 1, lng: 2, acc: 3, ts: 2, category: 'x' }]; findsCache = []; await savePins();
                    let threw = false;
                    try { await migrateLegacyStore('9999'); } catch (e) { threw = true; }
                    results.legacyWrongPin = threw && legacyStoreExists() && pinsCache.length === 1 && findsCache.length === 0;
                    const n = await migrateLegacyStore('1234');
                    results.legacyMergeKeepsNew = n === 2 && pinsCache.map(p => p.mac).join() === 'NEW,OLD' &&
                        findsCache.length === 1 && !legacyStoreExists() &&
                        JSON.parse(localStorage.getItem(STORE_KEY)).pins.length === 2;
                    await legacyBlob([{ mac: 'V1', lat: 1, lng: 2, acc: 3, ts: 1, category: 'x' }]);
                    pinsCache = []; findsCache = [];
                    await migrateLegacyStore('1234');
                    results.legacyV1 = pinsCache.length === 1 && pinsCache[0].mac === 'V1' && findsCache.length === 0;
                }
                // Device labels: stable addresses only, title first, escaped, and
                // a name never changes what the device is.
                {
                    labelsCache = { '00:11:22:33:44:55': { name: 'Kitchen <b>plug</b>', icon: 'plug' },
                                    '02:11:22:33:44:55': { name: 'Rotating', icon: 'plug' } };
                    const pub = { mac: '00:11:22:33:44:55', protocol: 'WiFi', rssi: -50, name: 'esp32' };
                    const rnd = { mac: '02:11:22:33:44:55', protocol: 'WiFi', rssi: -50 };
                    results.labelStableOnly = !!labelOf(pub) && labelOf(rnd) === null && rowTitle(rnd) !== 'Rotating';
                    // A label sits beside the device's own name, never over it.
                    results.labelTitle = rowTitle(pub) === 'esp32' &&
                        rowCopyText(pub).indexOf('Kitchen <b>plug</b> · esp32') === 0 &&
                        labelChip(rnd) === '';
                    results.labelEscaped = labelChip(pub).indexOf('Kitchen &lt;b&gt;plug&lt;/b&gt;') > 0 &&
                        labelChip(pub).indexOf('<b>') < 0;
                    results.labelNoCategoryChange = catOf(pub).key === 'none';
                    results.labelIcons = LABEL_ICONS.length === 12 && labelIcon('router') === 'antenna' &&
                        labelIcon('other') === 'tag' && labelIcon('plug') === 'plug';
                    // Save / remove: trimmed, capped, persisted; blank never saves.
                    labelsCache = {};
                    const okSave = saveLabelFor('aa:bb:cc:dd:ee:01', '  Den TV  ', 'tv') &&
                        !saveLabelFor('aa:bb:cc:dd:ee:02', '   ', 'tv');
                    loadStore();
                    const persisted = labelsCache['AA:BB:CC:DD:EE:01'] && labelsCache['AA:BB:CC:DD:EE:01'].name === 'Den TV' &&
                        !labelsCache['AA:BB:CC:DD:EE:02'];
                    saveLabelFor('aa:bb:cc:dd:ee:03', 'x'.repeat(80), 'nope');
                    const capped = labelsCache['AA:BB:CC:DD:EE:03'].name.length === 32 && labelsCache['AA:BB:CC:DD:EE:03'].icon === 'other';
                    removeLabelFor('aa:bb:cc:dd:ee:01'); loadStore();
                    results.labelSaveRemove = okSave && persisted && capped && !labelsCache['AA:BB:CC:DD:EE:01'];
                    labelsCache = {};
                }
                // Delete all takes the labels too.
                labelsCache = { X: { name: 'a', icon: 'plug' } }; await savePins();
                wipePins();
                results.wipeClearsLabels = Object.keys(labelsCache).length === 0 && !localStorage.getItem(STORE_KEY);

                // Pins: only while recording, only the ticked categories, no prompt,
                // the fix from first sighting, and a vague fix counted, not saved.
                {
                    const realFix = getFix, wait = () => new Promise(r => setTimeout(r, 30));
                    const flock = (n) => ({ mac: 'EE:00:' + n, type: 'Flock Safety', rssi: -50, confidence: 80 });
                    const tag = (n) => ({ mac: 'EE:00:' + n, type: 'Tracker', rssi: -60, confidence: 80 });
                    getFix = () => Promise.resolve({ lat: 11, lng: 20, acc: 5 });
                    handledMacs.clear(); sightFix = null; pinsCache = [];
                    logSession = null;
                    ingestTargets([flock('01')]); await wait();
                    const noneIdle = pinsCache.length === 0;
                    logSession = recSess(['alpr']);
                    ingestTargets([flock('01'), tag('02')]); await wait();
                    ingestTargets([flock('01')]); await wait();
                    results.pinOnlyChosen = noneIdle && pinsCache.length === 1 && pinsCache[0].mac === 'EE:00:01' && pinsCache[0].lat === 11;
                    logSession = recSess([]);
                    ingestTargets([flock('03')]); await wait();
                    results.pinNoneChosen = pinsCache.length === 1;
                    logSession = recSess(['alpr']); sightFix = null;
                    getFix = () => Promise.resolve({ lat: 1, lng: 2, acc: 500 });
                    ingestTargets([flock('04')]); await wait();
                    results.pinVagueSkipped = pinsCache.length === 1 && logSession.skipped === 1;
                    // Stop while the fix is still coming: nothing is saved.
                    sightFix = null; let land; getFix = () => new Promise(r => { land = r; });
                    ingestTargets([flock('09')]); logSession = null;
                    land({ lat: 1, lng: 2, acc: 5 }); await wait();
                    results.pinStopsWithRecording = pinsCache.length === 1 && !handledMacs.has('EE:00:09');
                    // Weak hints and label-only rows never pin, whatever is ticked.
                    sightFix = null; getFix = () => Promise.resolve({ lat: 1, lng: 2, acc: 5 });
                    logSession = recSess(allCats.concat('none'));
                    ingestTargets([{ mac: 'EE:00:05', type: 'Flock Safety', matched_rule: 'Flock Safety MAC', rssi: -90, confidence: 30 },
                                   { mac: 'EE:00:06', matched_rule: 'Apple: iPhone/iPad/Mac', rssi: -70 },
                                   { mac: 'EE:00:07', matched_rule: 'Lite-On Vendor IE (weak)', rssi: -70, confidence: 30 },
                                   { mac: 'EE:00:08', type: 'Flock Safety', matched_rule: 'Flock wildcard probe', rssi: -90, confidence: 60 }]);
                    await wait();
                    results.noPinForHints = pinsCache.length === 1;
                    getFix = realFix; sightFix = null; logSession = null; pinsCache = []; handledMacs.clear();
                }
                // Record asks first: the popup opens, and nothing starts until Start.
                {
                    const ct = connectionType, sc = sendCommand, gf = getFix, rcs = recCats, dl = deviceLog;
                    const lsKey = localStorage.getItem(LOG_SESSION_KEY); let asked = 0;
                    connectionType = 'BLE'; sendCommand = () => {}; getFix = () => { asked++; return Promise.reject(new Error('x')); };
                    logSession = null; recCats = new Set(['alpr']);
                    toggleLogSession();
                    const waits = logSession === null;
                    startLogSession();
                    const started = !!logSession && logSession.cats.join() === 'alpr' && asked === 1;
                    logSession = null; recCats = new Set();
                    startLogSession();
                    results.recordAsksFirst = waits && started && !!logSession && !logSession.cats.length && asked === 1;
                    if (lsKey === null) localStorage.removeItem(LOG_SESSION_KEY); else localStorage.setItem(LOG_SESSION_KEY, lsKey);
                    connectionType = ct; sendCommand = sc; getFix = gf; recCats = rcs; logSession = null; setLogUi(dl);
                }
                // A dropped link ends the recording and parks it for readback.
                {
                    const lsKey = localStorage.getItem(LOG_SESSION_KEY);
                    logSession = Object.assign(recSess(['drone']), { boot: 3, secs: 9 });
                    endLogSessionOnDrop();
                    const parked = JSON.parse(localStorage.getItem(LOG_PENDING_KEY) || 'null');
                    results.recEndsOnDrop = logSession === null && !!parked && parked.boot === 3 && parked.secs === 9;
                    // ...and a reconnect within a minute carries it on, with its choices.
                    readPendingLog('');
                    results.recResumesOnBlip = !!logSession && logSession.boot === 3 && logSession.cats.join() === 'drone' && !localStorage.getItem(LOG_PENDING_KEY);
                    localStorage.removeItem(LOG_PENDING_KEY);
                    if (lsKey === null) localStorage.removeItem(LOG_SESSION_KEY); else localStorage.setItem(LOG_SESSION_KEY, lsKey);
                    logSession = null;
                }
                // Long-press copy: one line, no repeated words, no empty fields.
                results.rowCopy = rowCopyText({ mac: '02:00:00:00:00:01', name: 'Cam', rule: 'Cam', rssi: -60, ch: 6 })
                    === 'Cam · 02:00:00:00:00:01 · -60 dBm · ch 6';
                // Rank RSSI moves only on an 8 dB change.
                {
                    const m = { mac: 'RK:00', rssi: -60 };
                    const a = rankRssi(m); m.rssi = -66; const b = rankRssi(m); m.rssi = -69; const c = rankRssi(m);
                    delete rankAt['RK:00'];
                    results.stableRank = a === -60 && b === -60 && c === -69;
                }
                // Only confirmed cameras with a fix become OSM nodes.
                results.findOsmTags =
                    findOsmNode({ category: 'ALPR / Camera', lat: 1, lng: 2 }, 0, 's', '').indexOf('surveillance:type" v="ALPR"') > 0 &&
                    findOsmNode({ category: 'Surveillance Camera', lat: 1, lng: 2 }, 0, 's', '').indexOf('surveillance:type" v="camera"') > 0 &&
                    findOsmNode({ category: 'Unconfirmed', lat: 1, lng: 2 }, 0, 's', '') === '' &&
                    findOsmNode({ category: 'ALPR / Camera', lat: null, lng: null }, 0, 's', '') === '' &&
                    categoryOf('ALPR / Camera').key === 'alpr' && categoryOf('Surveillance Camera').key === 'alpr';

                // Alert log: a hand-built 16-byte record, laid out exactly as
                // firmware/src/alert_log.h packs it, must decode to the values
                // that went in. A byte off here is the Remote ID offset bug all
                // over again -- every field wrong, nothing visibly broken.
                {
                    const rec = new Uint8Array(16);
                    rec[0] = 0x07; rec[1] = 0x00;                       // boot 7
                    rec[2] = 0x2C; rec[3] = 0x01; rec[4] = 0; rec[5] = 0; // secs 300
                    [0xA4, 0x11, 0x22, 0x33, 0x44, 0x55].forEach((b, i) => { rec[6 + i] = b; });
                    rec[12] = 0;      // ALERT_ALPR
                    rec[13] = 1;      // second name in the table
                    rec[14] = 0xBD;   // -67 as int8
                    const got = parseLogRecords([rec], ['other rule', 'Flock probe + IE']);
                    const r = got[0];
                    results.logRecordDecode = got.length === 1 && r.boot === 7 && r.secs === 300 &&
                        r.mac === 'A4:11:22:33:44:55' && r.cat === 0 &&
                        r.rule === 'Flock probe + IE' && r.rssi === -67;

                    // Two records in one chunk, and a rule index past the end of
                    // the table (a log written before a name was recorded) must
                    // degrade to an empty name rather than throw.
                    const two = new Uint8Array(32);
                    two.set(rec, 0); two.set(rec, 16); two[16 + 13] = 255;
                    const pair = parseLogRecords([two], ['only one']);
                    results.logRecordChunking = pair.length === 2 && pair[1].rule === '';

                    // The summary is the payoff of a session: counts by category
                    // and distinct devices, not total beeps.
                    const sum = logSummary([
                        { mac: 'AA', cat: 0 }, { mac: 'AA', cat: 0 },
                        { mac: 'BB', cat: 3 }, { mac: 'CC', cat: 2 }
                    ]);
                    results.logSummaryCounts = sum.total === 4 && sum.devices === 3 &&
                        sum.by['ALPR / Camera'] === 2 && sum.by['Tracker'] === 1 &&
                        sum.by['Drone'] === 1;

                    // A boot this phone never saw has no wall clock -- the board
                    // has no clock. Say where in that boot it was; never invent a date.
                    const saved = logBootEpochs;
                    logBootEpochs = {};
                    const undated = logLine(r);
                    logBootEpochs = { 7: Date.parse('2026-09-19T12:00:00') };
                    const dated = logLine(r);
                    logBootEpochs = saved;
                    results.logLineUndatedBoot = undated.indexOf('boot 7 +300s') === 0 &&
                        undated.indexOf('A4:11:22:33:44:55') > 0 && undated.indexOf('-67') > 0;
                    results.logLineDatedBoot = dated.indexOf('2026-09-19 12:05:00') === 0;

                    // The view: one row per device, newest first; a hostile rule
                    // name is escaped; a disconnect empties it.
                    const R = (boot, secs, mac, cat, rssi, rule) => ({ boot, secs, mac, cat, rssi, rule: rule || '' });
                    const devs = logDevices([R(1, 1, 'AA', 0, -80), R(1, 2, 'BB', 3, -70), R(1, 3, 'AA', 0, -60)]);
                    results.logDevicesGrouped = devs.length === 2 && devs[0].mac === 'AA' && devs[0].recs.length === 2 && devs[0].best === -60;
                    const savedE = lastReadEpochs, now = Date.parse('2026-12-21T12:00:00'), H = 3600000;
                    lastReadEpochs = { 5: now - 5 * H, 7: now - H / 2 }; logBootEpochs = {};
                    const hour = logLastHour([R(4, 1, 'undated, before an old start', 0, 0), R(5, 1, 'old', 0, 0),
                        R(6, 1, 'undated, maybe', 0, 0), R(7, 1, 'earlier start', 0, 0), R(8, 1, 'this start', 0, 0)], 8, 600, now);
                    results.logLastHour = hour.map(r => r.boot).join() === '6,7,8' &&
                        logLastHour([R(8, 100, 'x', 0, 0), R(8, 5000, 'y', 0, 0)], 8, 7200, now).length === 1;
                    // Another board's boot 41 must not date this board's.
                    logBootEpochs = { 41: now }; lastReadEpochs = {}; lastReadDated = true;
                    results.logNoBorrowedDate = logWallClock(R(41, 1, 'AA', 0, 0)) === null;
                    lastReadDated = false;
                    lastReadEpochs = savedE; logBootEpochs = saved;
                    results.logRowEscaped = logDeviceRow(logDevices([R(1, 1, 'AA', 0, -80, '<img src=x>')])[0]).indexOf('<img') < 0;
                    showLogView([R(1, 1, 'AA', 0, -80)], 'x', '');
                    clearLiveState();
                    results.logViewClearedOnDrop = logView === null;
                }

                // The on-phone analyzer finds the exact Flock fingerprint in a
                // hand-built probe-request record (same wire format as the board).
                // Flags only under the detector's rule: the same wildcard probe +
                // IE is a Flock match from a listed OUI, and nothing from the China
                // Dragon module that tripped the bench.
                {
                    const probe = (mac) => {
                        const frame = [0x40, 0x00, 0, 0].concat([0xff,0xff,0xff,0xff,0xff,0xff])
                            .concat(mac).concat([0xff,0xff,0xff,0xff,0xff,0xff])
                            .concat([0, 0, 0, 0])   // seq + wildcard SSID IE (id0 len0)
                            .concat([221, 7, 0x50, 0x6f, 0x9a, 0x16, 0x03, 0x01, 0x03]);
                        const hdr = [0, 1,0,0,0, 0,0,0,0, 6, (-30)&0xff, frame.length & 0xff, (frame.length>>8)&0xff, frame.length & 0xff, (frame.length>>8)&0xff];
                        return analyzeCaptureText('#SSCAP\n' + b64(new Uint8Array(hdr.concat(frame))) + '\n');
                    };
                    const flock = probe([0xb4, 0x1e, 0x52, 0x53, 0x53, 0x01]);
                    const chinaDragon = probe([0x1c, 0x79, 0x2d, 0xe5, 0x93, 0x25]);
                    const randomMac = probe([0x6a, 0x03, 0xca, 0x5b, 0x77, 0x77]);
                    results.analyzerFlock = flock.flockDetected && flock.flockMacs === 1 && flock.signature.type === 'flock-ie' &&
                                            !chinaDragon.flockDetected && !randomMac.flockDetected;
                }

                // Crash line: shown only when CMD:CFG carries `crash`.
                results.crashLine = crashText({ reset: 4, task: 'btController', pc: '0x4200abcd', bt: ['0x42001234'],
                                                up: 20880, heap: 96256, tgt: 41, dump: true, same: true })
                                    .indexOf('btController after 5.8 h, 94 KB free') >= 0;
                results.crashOlderFw = crashText({ reset: 6, task: 'x', pc: '0x0', bt: [], up: 60, heap: 1024, tgt: 0, dump: true, same: false })
                                    .indexOf('older firmware') >= 0;
                // No breadcrumb (e.g. an RTC-watchdog reset, or a crash before
                // the first 1 Hz tick): say "no details", never NaN/undefined.
                results.crashNoCrumb = crashText({ reset: 7, task: '', pc: '0x00000000', bt: [], dump: false }).indexOf('no details') >= 0
                                    && crashText({ reset: 7, task: '', pc: '0x00000000', bt: [], dump: false }).indexOf('NaN') < 0;
                // Reset label: the watchdog codes (5/6/7) each say "watchdog"
                // so a task/interrupt/RTC watchdog reads as one at a glance.
                results.crashResetLabel = crashText({ reset: 6, task: '', pc: '0x0', bt: [], dump: false })
                                    .toLowerCase().indexOf('watchdog') >= 0;
                // An uptime under a minute must not read "0 min".
                results.crashUnderMinute = crashText({ reset: 4, task: 'x', pc: '0x0', bt: [], up: 5, heap: 1024, dump: true, same: true })
                                    .indexOf('<1 min') >= 0;
                // C5 panic reason: shown when present, the whole point of it on an abort().
                results.crashReason = crashText({ reset: 4, task: 'btController', pc: '0x0', bt: [], dump: true, same: true,
                                                  reason: 'assert failed: osi_assert_wrapper bt.c:562 (0)' })
                                    .indexOf('bt.c:562') >= 0;
                return results;
            };
        }
