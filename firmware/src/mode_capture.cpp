// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
//
// Stationary diagnostic packet capture.
//
// You stand next to a suspect device, the app sends CMD:CAP:START:<secs>, and
// this logs EVERY WiFi frame (all types) and EVERY BLE advertisement the board
// hears as a base64 "CAP:" line stream over USB, for the phone to save and the
// PC to analyze. It exists because the detector only reports what it already
// decided is interesting -- to find an unknown signature (e.g. a Flock camera on
// a randomized MAC carrying only the Lite-On IE) you need the raw air, not the
// detector's verdict.
//
// It PAUSES the detector for the duration. esp_wifi_set_promiscuous_rx_cb takes a
// single callback, so capture and detection cannot both own the radio; and this
// is run standing still next to a known device, not driving, so the beeper being
// off costs nothing. The detector is restored when the capture ends.
//
// The callbacks obey the same rule as the detector's: no malloc, no lock, no
// Serial -- they only copy bytes into a lock-free single-producer/single-consumer
// ring in PSRAM (8 MB, otherwise unused). A drain task base64-encodes records to
// USB. If the ring fills (USB slower than the air in a dense area) the producer
// increments a drop counter instead of blocking, and every drop is reported, so
// "lose no packets" is honest: nothing is lost silently, and you see the exact
// count if the budget was exceeded.
//
// Record layout (little-endian; ESP32 is LE), base64 of:
//   [0]     radio     0 = WiFi, 1 = BLE
//   [1..4]  seq       per-radio monotonic counter (a gap the drop count explains)
//   [5..8]  ts_us     micros() at capture
//   [9]     channel   WiFi channel (0 for BLE)
//   [10]    rssi      int8 dBm
//   [11..12] orig_len bytes the radio actually saw
//   [13..14] cap_len  bytes included below (<= CAP_MAX_BYTES)
//   [15..]  payload   cap_len bytes. WiFi: the 802.11 frame (from the MAC header,
//                     truncated -- a data frame's encrypted body is useless for
//                     fingerprinting and would blow the USB budget). BLE: 6-byte
//                     MAC (big-endian) + 1 addr-type byte + the advertisement.

#include <Arduino.h>
#include <WiFi.h>
#include <esp_wifi.h>
#include <NimBLEDevice.h>
#include <time.h>
#include "mbedtls/base64.h"
#include "mode_capture.h"
#include "mode_watchers_watch.h"
#include "mode_manager.h"
#include "c5_radio.h"
#include "sd_store.h"
#include "host_time.h"
#include "ble_serial.h"
#include "capture_summary.h"

static const char* TAG = "Capture";

#define CAP_MAX_BYTES   256
#ifndef CAP_FAIL_DRAIN
#define CAP_FAIL_DRAIN  0   // bench only (-DCAP_FAIL_DRAIN=1): act as if the writer task got no memory
#endif
#define CAP_HDR_BYTES   15
#define WIFI_SLOTS      8192   // ~2.2 MB PSRAM: absorbs bursts of dense air
#define BLE_SLOTS       2048   // ~0.55 MB PSRAM

struct CapSlot {
    uint8_t  radio;
    uint32_t seq;
    uint32_t ts;
    uint8_t  ch;
    int8_t   rssi;
    uint16_t origLen;
    uint16_t capLen;
    uint8_t  data[CAP_MAX_BYTES];
};

// Single-producer / single-consumer ring. head is producer-owned, tail
// consumer-owned; both volatile so the two tasks see each other's progress.
struct CapRing {
    CapSlot*          slots;
    uint32_t          n;
    volatile uint32_t head;
    volatile uint32_t tail;
    volatile uint32_t drops;
    volatile uint32_t seq;
};

static CapRing wifiRing = {};
static CapRing bleRing  = {};

static volatile bool capturing          = false;
static volatile bool stopRequested      = false;
static volatile bool needDetectorRestart = false;
static uint32_t      capEndMs           = 0;
static TaskHandle_t  drainTaskHandle    = NULL;
static TaskHandle_t  hopTaskHandle      = NULL;

// Set while startCapture() runs. A START that lands then is the app re-sending
// the one being served; queued, it would run as a second capture after this one.
static volatile bool     capStarting     = false;
// The drain task's last pass. A writer stuck in a card or radio call holds locks
// nobody can take back, so captureTick() reboots the board, which is what a
// person would do -- but without losing the rest of the drive (2026-12-29: a
// board sat "busy" with a 0-byte file and no detection until power was pulled).
static volatile uint32_t drainBeatMs     = 0;
#define CAP_STUCK_MS 30000   // longest legit pass is a few seconds (a blocked BLE send, a slow card)

static volatile bool     capStartPending = false;
static volatile uint32_t capStartSecs    = 0;
static volatile bool     capStartSd      = false;
static portMUX_TYPE capStartMux = portMUX_INITIALIZER_UNLOCKED;   // guards the three above as one unit (m1)
static bool   capToSd = false;          // this capture writes to the card
static const char* capSdError = NULL;   // set when the card fails mid-capture
static uint8_t sdBuf[4096];             // batch lines into card-sized writes
static size_t  sdBufLen = 0;

// ---- Live screen (Site Survey) ----
// Channel lock: 0 = hop. Set by captureSetLock() (router, host task), read by
// the hop task. Transient by design: it ends with the capture, never persisted.
static volatile uint8_t capLockCh = 0;
static uint8_t capHopList[24];          // this capture's legal channels (lock validates against it)
static volatile uint8_t capHopN = 0;
// Focus: steers the card frame's sample to one MAC/BSSID. Written on the host
// task, copied by the drain task, both under focusMux (a torn 6-byte read would
// match the wrong device).
static uint8_t capFocus[6];
static bool    capFocusSet = false;
static portMUX_TYPE focusMux = portMUX_INITIALIZER_UNLOCKED;
// Card captures only (the phone never sees those records raw): per-type counts,
// bytes written, and CAP_SAMPLES summaries sampled uniformly (reservoir) from
// the records since the last frame. All drain-task-only, so no lock.
#define CAP_SAMPLES 5
static char       capSdName[13] = "";
static uint32_t   capSdBytes = 0;
static uint32_t   capMix[5];
static CapSummary capSamp[CAP_SAMPLES];
static uint8_t    capSampN = 0;
static uint32_t   capSampThisSec = 0;   // candidates seen since the last frame

// Status/ack frames: USB as always, and BLE too (small, 1 Hz), so a capture
// started from the phone over Bluetooth can show progress.
static void capReply(const char* s) {
    sendUsbLine(String(s));   // locked: never lands inside a CAP: line
    sendBleSerial(String(s));
}

static void sdFlushBuf() {
    if (!sdBufLen || capSdError) { sdBufLen = 0; return; }
    if (!sdStreamWrite(sdBuf, sdBufLen))
        capSdError = sdState() == SD_FULL ? "card full" : "card lost";
    sdBufLen = 0;
}

static void sdLine(const uint8_t* b64, size_t olen) {
    if (sdBufLen + olen + 1 > sizeof(sdBuf)) sdFlushBuf();
    memcpy(sdBuf + sdBufLen, b64, olen);
    sdBufLen += olen;
    sdBuf[sdBufLen++] = '\n';
    capSdBytes += olen + 1;
}

void requestCapture(uint32_t durationSecs, bool toSd) {
    // A capture is actively running: reject outright rather than queue behind
    // it silently. This runs on the NimBLE host task for a BLE-issued START;
    // capReply() is the same single-small-notification pattern sendConfigReply()
    // already uses from this task throughout the router, so it is safe here.
    if (capturing) { capReply("{\"cap\":{\"error\":\"busy\"}}"); return; }
    portENTER_CRITICAL(&capStartMux);
    if (!capStarting) {
        capStartSecs = durationSecs;
        capStartSd = toSd;
        capStartPending = true;
    }
    portEXIT_CRITICAL(&capStartMux);
}

static bool ringAlloc(CapRing* r, uint32_t n) {
    r->slots = (CapSlot*)ps_malloc((size_t)n * sizeof(CapSlot));
    if (!r->slots) return false;
    r->n = n;
    r->head = r->tail = r->drops = r->seq = 0;
    return true;
}

static void ringFree(CapRing* r) {
    if (r->slots) free(r->slots);
    r->slots = NULL;
    r->n = 0;
}

// Producer side. Callback context: copies only, never blocks. Single producer
// per ring (WiFi promiscuous callback for wifiRing, NimBLE scan callback for
// bleRing), so head is ours alone to advance.
static inline void pushRecord(CapRing* r, uint8_t radio, uint8_t ch, int8_t rssi,
                              const uint8_t* payload, int len) {
    if (!r->slots || len < 0) return;
    uint32_t next = (r->head + 1) % r->n;
    if (next == r->tail) { r->drops++; return; }   // full: drop, don't block
    CapSlot* s = &r->slots[r->head];
    s->radio   = radio;
    s->seq     = r->seq++;
    s->ts      = micros();
    s->ch      = ch;
    s->rssi    = rssi;
    s->origLen = (uint16_t)len;
    int cap = len > CAP_MAX_BYTES ? CAP_MAX_BYTES : len;
    s->capLen = (uint16_t)cap;
    memcpy(s->data, payload, cap);
    r->head = next;
}

#if CONFIG_IDF_TARGET_ESP32C5
// The C5 driver hands promiscuous mode frames that failed reception (rx_state
// != 0). The S3 never delivered them. Captured on the bench they were random
// bytes: every type/subtype including reserved type 3, and ~3300 "unique"
// transmitters at home where the S3 saw 37. Drop them, and count them so the
// stat line shows how much noise was filtered.
static volatile uint32_t wifiBad = 0;
#endif

static void captureWifiCb(void* buf, wifi_promiscuous_pkt_type_t type) {
    if (!capturing) return;
    wifi_promiscuous_pkt_t* pkt = (wifi_promiscuous_pkt_t*)buf;
#if CONFIG_IDF_TARGET_ESP32C5
    if (pkt->rx_ctrl.rx_state != 0) { wifiBad++; return; }
#endif
    pushRecord(&wifiRing, 0, pkt->rx_ctrl.channel, (int8_t)pkt->rx_ctrl.rssi,
               pkt->payload, pkt->rx_ctrl.sig_len);
}

#if CONFIG_IDF_TARGET_ESP32C5
// env:c5 builds against NimBLE-Arduino 2.x, whose scan callback API changed.
class CaptureScanCallbacks : public NimBLEScanCallbacks {
    void onResult(const NimBLEAdvertisedDevice* dev) override {
        if (!capturing) return;
        uint8_t tmp[7 + 62];
        const NimBLEAddress& addr = dev->getAddress();
        const uint8_t* an = addr.getVal();      // 6 bytes, little-endian
        for (int i = 0; i < 6; i++) tmp[i] = an[5 - i];   // store big-endian MAC
        tmp[6] = addr.getType();
        const std::vector<uint8_t>& pd = dev->getPayload();   // reference, no copy
        int copy = (int)pd.size(); if (copy > (int)sizeof(tmp) - 7) copy = sizeof(tmp) - 7;
        for (int i = 0; i < copy; i++) tmp[7 + i] = pd[i];
        pushRecord(&bleRing, 1, 0, (int8_t)dev->getRSSI(), tmp, 7 + copy);
    }
};
#else
class CaptureScanCallbacks : public NimBLEAdvertisedDeviceCallbacks {
    void onResult(NimBLEAdvertisedDevice* dev) override {
        if (!capturing) return;
        uint8_t tmp[7 + 62];
        NimBLEAddress addr = dev->getAddress();
        const uint8_t* an = addr.getNative();   // 6 bytes, little-endian
        for (int i = 0; i < 6; i++) tmp[i] = an[5 - i];   // store big-endian MAC
        tmp[6] = addr.getType();
        int pl = dev->getPayloadLength();
        const uint8_t* pd = dev->getPayload();
        int copy = pl; if (copy > (int)sizeof(tmp) - 7) copy = sizeof(tmp) - 7;
        for (int i = 0; i < copy; i++) tmp[7 + i] = pd[i];
        pushRecord(&bleRing, 1, 0, (int8_t)dev->getRSSI(), tmp, 7 + copy);
    }
};
#endif
static CaptureScanCallbacks captureScanCallbacks;

// Card capture: count every record by type (one frame-control read), and keep
// CAP_SAMPLES summaries chosen uniformly across the second (reservoir), so a
// beacon burst at the start of a second cannot crowd out the data frames.
// Without a focus only the records the reservoir picks are summarized; with a
// focus every record is (the match needs its addresses).
// ponytail: summarize-to-match under focus costs one IE walk per record, about
// what the base64 of the same record costs; an address-only peek if drops rise.
static void capNoteForLive(const uint8_t* rec, int reclen) {
    int k = capKind(rec, (size_t)reclen);
    if (k < 0) return;
    capMix[capMixBucket((uint8_t)k)]++;
    uint8_t f[6]; bool fs;
    portENTER_CRITICAL(&focusMux);
    fs = capFocusSet; memcpy(f, capFocus, 6);
    portEXIT_CRITICAL(&focusMux);
    CapSummary sum;
    if (fs) {
        if (!capSummarize(rec, (size_t)reclen, &sum)) return;
        if (memcmp(sum.mac, f, 6) != 0 && memcmp(sum.bssid, f, 6) != 0) return;
    }
    int j = capReservoirSlot(++capSampThisSec, esp_random(), CAP_SAMPLES);
    if (j < 0) return;
    if (!fs && !capSummarize(rec, (size_t)reclen, &sum)) return;
    capSamp[j] = sum;
    if (j >= capSampN) capSampN = (uint8_t)(j + 1);
}

static void emitSlot(const CapSlot* s) {
    uint8_t rec[CAP_HDR_BYTES + CAP_MAX_BYTES];
    rec[0] = s->radio;
    memcpy(rec + 1,  &s->seq, 4);
    memcpy(rec + 5,  &s->ts,  4);
    rec[9]  = s->ch;
    rec[10] = (uint8_t)s->rssi;
    memcpy(rec + 11, &s->origLen, 2);
    memcpy(rec + 13, &s->capLen,  2);
    memcpy(rec + 15, s->data, s->capLen);
    int reclen = CAP_HDR_BYTES + s->capLen;

    uint8_t b64[((CAP_HDR_BYTES + CAP_MAX_BYTES) * 4) / 3 + 8];
    size_t olen = 0;
    if (mbedtls_base64_encode(b64, sizeof(b64), &olen, rec, reclen) != 0) return;
    if (capToSd) { capNoteForLive(rec, reclen); sdLine(b64, olen); return; }
    sendUsbLine("CAP:", b64, olen);   // one locked line: a status frame can't land inside it
}

static uint32_t drainRing(CapRing* r, uint32_t budget) {
    uint32_t n = 0;
    while (r->tail != r->head && n < budget) {
        drainBeatMs = millis();   // per record: the final flush can be thousands of them
        emitSlot(&r->slots[r->tail]);
        r->tail = (r->tail + 1) % r->n;
        n++;
    }
    return n;
}

static void capMacStr(const uint8_t* m, char* out) {   // "" when all zero
    bool z = true;
    for (int i = 0; i < 6; i++) if (m[i]) z = false;
    if (z) { out[0] = 0; return; }
    snprintf(out, 18, "%02x:%02x:%02x:%02x:%02x:%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
}

static void emitStat(bool done) {
    uint32_t now = millis();
    uint32_t remain = (capEndMs > now) ? (capEndMs - now) / 1000 : 0;
    // Drain task only. Worst case: 5 rows x (2 macs + 64-char escaped SSID +
    // numbers) ~ 600 B on top of ~250 B of fields, so 1024 always fits.
    static char buf[1024];
    size_t o = 0;
#define CAP_PUT(...) do { int w_ = snprintf(buf + o, sizeof(buf) - o, __VA_ARGS__); \
                          if (w_ > 0) o += ((size_t)w_ < sizeof(buf) - o) ? (size_t)w_ : sizeof(buf) - o - 1; } while (0)
    CAP_PUT("{\"cap\":{\"wifi\":%u,\"ble\":%u,\"drops\":%u,",
            (unsigned)wifiRing.seq, (unsigned)bleRing.seq, (unsigned)(wifiRing.drops + bleRing.drops));
#if CONFIG_IDF_TARGET_ESP32C5
    CAP_PUT("\"bad\":%u,", (unsigned)wifiBad);
#endif
    CAP_PUT("\"remain\":%u,\"lock\":%u,", (unsigned)remain, (unsigned)capLockCh);
    if (capToSd) {
        uint8_t f[6]; bool fs;
        portENTER_CRITICAL(&focusMux);
        fs = capFocusSet; memcpy(f, capFocus, 6);
        portEXIT_CRITICAL(&focusMux);
        char fm[18] = "";
        if (fs) capMacStr(f, fm);
        CAP_PUT("\"file\":\"%s\",\"bytes\":%u,\"focus\":\"%s\",\"k\":[%u,%u,%u,%u,%u],\"s\":[",
                capSdName, (unsigned)capSdBytes, fm,
                (unsigned)capMix[0], (unsigned)capMix[1], (unsigned)capMix[2], (unsigned)capMix[3], (unsigned)capMix[4]);
        for (uint8_t i = 0; i < capSampN; i++) {
            const CapSummary& c = capSamp[i];
            char m[18], bs[18], ss[72];
            capMacStr(c.mac, m); capMacStr(c.bssid, bs);
            capJsonStr(c.ssid, ss, sizeof(ss));
            CAP_PUT("%s[%u,\"%s\",\"%s\",%u,%d,\"%s\"]", i ? "," : "", (unsigned)c.kind, m, bs, (unsigned)c.ch, (int)c.rssi, ss);
        }
        CAP_PUT("],");
        capSampN = 0;
        capSampThisSec = 0;
    }
    CAP_PUT("\"done\":%s}}", done ? "true" : "false");
#undef CAP_PUT
    capReply(buf);
}

static void captureHopTask(void*) {
    // Created before the radio is touched; startCapture() releases it. Woken
    // with `capturing` still false means the start failed: fall through and exit.
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    // The list was built by startCapture() (the C5: same schedule as the
    // detector for its band, so a capture hears what the detector hears).
    // A lock parks on one channel until cleared.
    size_t i = 0;
    uint8_t parked = 0;
    while (capturing) {
        uint8_t lock = capLockCh;
        if (lock) {
            if (lock != parked) { esp_wifi_set_channel(lock, WIFI_SECOND_CHAN_NONE); parked = lock; }
            vTaskDelay(pdMS_TO_TICKS(100));
            continue;
        }
        parked = 0;
        esp_wifi_set_channel(capHopList[i], WIFI_SECOND_CHAN_NONE);
        i = (i + 1) % capHopN;
#if CONFIG_IDF_TARGET_ESP32C5
        vTaskDelay(pdMS_TO_TICKS(C5_HOP_DWELL_MS));
#else
        vTaskDelay(pdMS_TO_TICKS(250));   // 250 ms x 11 = ~2.75 s per full sweep
#endif
    }
    hopTaskHandle = NULL;
    vTaskDelete(NULL);
}

static void captureDrainTask(void*) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);   // see captureHopTask()
    uint32_t lastStat = millis();
    while (true) {
        drainBeatMs = millis();
        // Higher WiFi budget than BLE: WiFi is where the volume (and the target)
        // is. Bounded per pass so the stat/timer checks still run under load.
        drainRing(&wifiRing, 300);
        drainRing(&bleRing, 100);

        uint32_t now = millis();
        if (now - lastStat >= 1000) {
            lastStat = now;
            // FatFs writes the file's size to the directory only on sync or
            // close, so an unsynced capture is 0 bytes after a power cut or a
            // pulled card. Once a second costs one directory write; the data
            // itself stays batched in sdBuf between syncs.
            if (capToSd && !capSdError) { sdFlushBuf(); sdStreamSync(); }
            emitStat(false);
        }

        if (stopRequested || capSdError || (capEndMs != 0 && now >= capEndMs)) {
            capturing = false;                       // stop producers
            esp_wifi_set_promiscuous(false);
            esp_wifi_set_promiscuous_rx_cb(NULL);
            NimBLEScan* sc = NimBLEDevice::getScan();
            if (sc) bleScanStop();   // no clearResults() here: stop race, see mode_manager.cpp
            // Flush whatever is still queued before freeing.
            while (wifiRing.tail != wifiRing.head) drainRing(&wifiRing, 512);
            while (bleRing.tail  != bleRing.head)  drainRing(&bleRing, 512);
            if (capToSd) {
                sdFlushBuf();
                sdStreamClose();
                if (capSdError) {
                    char e[64];
                    snprintf(e, sizeof(e), "{\"cap\":{\"error\":\"%s\"}}", capSdError);
                    capReply(e);
                }
            }
            // On a card failure the error frame above already told the story;
            // a trailing done:true with fresh counters reads as "it finished
            // fine" right under the error that says it didn't (I2).
            if (!capSdError) emitStat(true);
            capLockCh = 0;
            ringFree(&wifiRing);
            ringFree(&bleRing);
            needDetectorRestart = true;              // loop() resumes the detector
            drainTaskHandle = NULL;
            vTaskDelete(NULL);
        }
        vTaskDelay(pdMS_TO_TICKS(5));
    }
}

static void startCapture(uint32_t durationSecs, bool toSd) {
    // Defense in depth: captureTick() already holds off calling this while
    // either is true (I1). A capture started on top of a drain task still
    // flushing/closing its SD stream and freeing its rings is a use-after-free.
    if (capturing || drainTaskHandle != NULL) return;

    capToSd = toSd;
    capSdError = NULL;
    capSdBytes = 0;
    sdBufLen = 0;
    char sdName[13] = "";
    if (toSd) {
        // Open the file before stopping the detector, so "no card" costs nothing.
        if (sdState() != SD_OK) sdProbe();
        if (sdState() != SD_OK || !sdNextName("CAP", "SSC", sdName) || !sdStreamOpen(sdName)) {
            uint8_t st = sdState();
            const char* err = st == SD_NONE ? "no card" : st == SD_FULL ? "card full" : "card error";
            char e[48];
            snprintf(e, sizeof(e), "{\"cap\":{\"error\":\"%s\"}}", err);
            capReply(e);
            return;
        }
        // Same header the phone writes, so both analyzers read card captures as-is.
        char hdr[96], t[24] = "-";
        uint32_t now = hostTimeNow();
        if (now) { time_t tt = now; struct tm tmv; gmtime_r(&tt, &tmv); strftime(t, sizeof(t), "%Y-%m-%dT%H:%M:%SZ", &tmv); }
        int n = snprintf(hdr, sizeof(hdr), "#SSCAP v1 secs=%u src=sd t=%s\n", (unsigned)durationSecs, t);
        if (!sdStreamWrite((const uint8_t*)hdr, n)) { sdStreamClose(); capReply("{\"cap\":{\"error\":\"card lost\"}}"); return; }
        capSdBytes = (uint32_t)n;
    }

    // Everything that can fail for memory happens here, before the detector is
    // touched. The tasks used to be created last and unchecked: a drain task that
    // never existed left `capturing` set for good, so every START said busy, STOP
    // did nothing, the file stayed 0 bytes and the detector stayed off.
    // Hop first: a hop task whose drain task failed just exits when woken.
#if CONFIG_IDF_TARGET_ESP32C5
    // Single core: xTaskCreatePinnedToCore(..., 1) asserts at boot. Same value as
    // hardware_manager.h's SWEEP_TASK_CORE -- not included here, since pulling
    // that header into this file adds hardware_manager.h/mode_manager.h tokens to
    // the S3 preprocessed output that the S3 gate rejects.
    const BaseType_t core = tskNO_AFFINITY;
#else
    const BaseType_t core = 1;
#endif
    TaskHandle_t hop = NULL, drain = NULL;
    const char* why = NULL;
    if (!ringAlloc(&wifiRing, WIFI_SLOTS) || !ringAlloc(&bleRing, BLE_SLOTS)) why = "psram alloc failed";
    else if (xTaskCreatePinnedToCore(captureHopTask, "CapHop", 4096, NULL, 1, &hop, core) != pdPASS) why = "out of memory";
    else if (CAP_FAIL_DRAIN || xTaskCreatePinnedToCore(captureDrainTask, "CapDrain", 8192, NULL, 2, &drain, core) != pdPASS) why = "out of memory";
    if (why) {
        if (hop) xTaskNotifyGive(hop);
        ringFree(&wifiRing);
        ringFree(&bleRing);
        if (toSd) { sdStreamClose(); sdRemove(sdName); }   // header only: nothing in it
        char e[48];
        snprintf(e, sizeof(e), "{\"cap\":{\"error\":\"%s\"}}", why);
        capReply(e);
        return;
    }
    hopTaskHandle = hop;
    drainTaskHandle = drain;

    stopWatchersWatch();   // capture owns the single promiscuous callback

    stopRequested = false;
#if CONFIG_IDF_TARGET_ESP32C5
    wifiBad = 0;
#endif
    capEndMs = (durationSecs > 0) ? millis() + durationSecs * 1000UL : 0;
    strncpy(capSdName, sdName, sizeof(capSdName));
    memset(capMix, 0, sizeof(capMix));
    capSampN = 0;
    capSampThisSec = 0;
    capLockCh = 0;
    portENTER_CRITICAL(&focusMux);
    capFocusSet = false;
    portEXIT_CRITICAL(&focusMux);
#if CONFIG_IDF_TARGET_ESP32C5
    capHopN = (uint8_t)c5BuildHop(getBand(), capHopList, sizeof(capHopList));
#else
    for (uint8_t c = 1; c <= 11; c++) capHopList[c - 1] = c;
    capHopN = 11;
#endif
    capturing = true;

    WiFi.mode(WIFI_STA);
    WiFi.disconnect();
#if CONFIG_IDF_TARGET_ESP32C5
    // A failed enable here silently degrades capture to 2.4 GHz-only with no
    // other witness -- this runs USB-only with a human watching, but the log
    // line is what tells them why 5 GHz never shows up.
    esp_err_t ccErr = esp_wifi_set_country_code(SWEEP_COUNTRY, true);   // gates legal 5 GHz channels
    if (ccErr != ESP_OK) {
        // ESP_LOGW is compiled out at CORE_DEBUG_LEVEL=0 (see the alert
        // print in mode_watchers_watch.cpp), so this is a plain print --
        // capture is USB-only with a human watching, and this line is what
        // tells them why 5 GHz never shows up.
        if (Serial) Serial.printf("[C5] esp_wifi_set_country_code failed: %s\n", esp_err_to_name(ccErr));
    }
    esp_err_t bmErr = esp_wifi_set_band_mode(WIFI_BAND_MODE_AUTO);
    if (bmErr != ESP_OK) {
        if (Serial) Serial.printf("[C5] esp_wifi_set_band_mode failed: %s\n", esp_err_to_name(bmErr));
    }
#endif
    wifi_promiscuous_filter_t f = { .filter_mask = WIFI_PROMIS_FILTER_MASK_ALL };
    esp_wifi_set_promiscuous_filter(&f);
    esp_wifi_set_promiscuous(true);
    esp_wifi_set_promiscuous_rx_cb(&captureWifiCb);

    NimBLEScan* sc = NimBLEDevice::getScan();
#if CONFIG_IDF_TARGET_ESP32C5
    sc->setScanCallbacks(&captureScanCallbacks, true);
#else
    sc->setAdvertisedDeviceCallbacks(&captureScanCallbacks, true);
#endif
    sc->setActiveScan(true);
#if CONFIG_IDF_TARGET_ESP32C5
    sc->setInterval(50);   // the detector's measured C5 BLE timing (c5_radio.h rationale)
    sc->setWindow(25);
#else
    // The S3 time-slices ONE radio between BLE and WiFi, so the BLE scan window
    // is stolen straight from WiFi promiscuous. A near-100% window starved WiFi
    // to zero frames on the bench. WiFi is the priority target here, so give BLE
    // only ~40% -- still plenty of adverts, and WiFi actually gets heard.
    sc->setInterval(100);
    sc->setWindow(40);
#endif
    bleScanStart();

    drainBeatMs = millis();
    xTaskNotifyGive(hop);
    xTaskNotifyGive(drain);

    char ack[96];
    if (toSd) snprintf(ack, sizeof(ack), "{\"cap\":{\"started\":true,\"secs\":%u,\"file\":\"%s\"}}", (unsigned)durationSecs, sdName);
    else      snprintf(ack, sizeof(ack), "{\"cap\":{\"started\":true,\"secs\":%u}}", (unsigned)durationSecs);
    capReply(ack);
    ESP_LOGI(TAG, "Capture started for %u s", (unsigned)durationSecs);
}

void stopCapture() {
    if (capturing) stopRequested = true;
    // A START still queued for captureTick() is cancelled too, or a STOP sent
    // straight after it would be followed by a capture nobody wants.
    portENTER_CRITICAL(&capStartMux);
    capStartPending = false;
    portEXIT_CRITICAL(&capStartMux);
}

void captureSetLock(uint8_t ch) {
    // Router (NimBLE host task): validate, store, one small reply. Never an
    // "error" key -- the app reads cap.error as a dead capture.
    if (!capturing) { capReply("{\"cap\":{\"lockerr\":\"not capturing\"}}"); return; }
    if (ch) {
        bool ok = false;
        for (uint8_t i = 0; i < capHopN; i++) if (capHopList[i] == ch) ok = true;
        if (!ok) { capReply("{\"cap\":{\"lockerr\":\"bad channel\"}}"); return; }
    }
    capLockCh = ch;
    char r[32];
    snprintf(r, sizeof(r), "{\"cap\":{\"lock\":%u}}", (unsigned)ch);
    capReply(r);
}

void captureSetFocus(const char* mac) {
    unsigned v[6];
    bool ok = mac && strlen(mac) == 17 &&
              sscanf(mac, "%2x:%2x:%2x:%2x:%2x:%2x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) == 6;
    portENTER_CRITICAL(&focusMux);
    capFocusSet = ok;
    if (ok) for (int i = 0; i < 6; i++) capFocus[i] = (uint8_t)v[i];
    portEXIT_CRITICAL(&focusMux);
}

bool isCapturing() {
    return capturing;
}

bool isCapturingToUsb() {
    return capturing && !capToSd;
}

void captureTick() {
    // Signed: the drain task outranks loop() and can stamp a newer beat between
    // the two reads. The handle, not `capturing`: the final flush can stick too.
    if (drainTaskHandle != NULL && (int32_t)(millis() - drainBeatMs) > CAP_STUCK_MS) {
        // No capReply() here: the stuck task may hold the very lock it needs.
        if (Serial) Serial.println("[CAP] writer stuck; restarting");
        ESP.restart();
    }
    // Resume the detector FIRST. A START that arrived while the previous
    // capture's drain task was still cleaning up must never race a fresh
    // startCapture() against that cleanup (I1) -- processing the restart
    // before the pending start keeps this tick strictly sequential. The drain
    // task sets needDetectorRestart BEFORE it clears drainTaskHandle (see its
    // stop block), so this tick can resume the detector while the handle is
    // still set; the pending-start branch below then sees the handle and waits
    // a tick, which is what keeps a new capture off the old one's teardown.
    if (needDetectorRestart) {
        needDetectorRestart = false;
        startWatchersWatch();
        ESP_LOGI(TAG, "Capture done, detector resumed");
    }
    if (capStartPending) {
        if (capturing || drainTaskHandle != NULL) {
            // Still running, or its drain task hasn't finished flushing/
            // freeing yet -- leave the request queued and retry next tick.
            // This is NOT the same as "busy": that reply already happened (or
            // didn't need to) at requestCapture() time, on the host task.
            return;
        }
        uint32_t secs; bool toSd;
        portENTER_CRITICAL(&capStartMux);
        capStartPending = false;
        secs = capStartSecs;
        toSd = capStartSd;
        capStarting = true;
        portEXIT_CRITICAL(&capStartMux);
        startCapture(secs, toSd);
        capStarting = false;
    }
}
