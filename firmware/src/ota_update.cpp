// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
#include "ota_update.h"
#include "ble_serial.h"
#include "fw_version.h"
#include "mode_capture.h"
#include "ota_header.h"
#include "ota_key.h"
#include <esp_ota_ops.h>
#include <esp_timer.h>
#include <freertos/stream_buffer.h>
#include <mbedtls/base64.h>
#include <mbedtls/md.h>
#include <mbedtls/pk.h>

#define TRIAL_OK_MS    30000
#define TRIAL_STUCK_US 60000000ULL

// The Arduino core accepts a new image before setup() unless this says no.
extern "C" bool verifyRollbackLater() { return true; }

static esp_timer_handle_t trialTimer = NULL;   // set only while on trial

bool otaSupported() {
    const esp_partition_t* p = esp_ota_get_next_update_partition(NULL);
    return p && p != esp_ota_get_running_partition();
}

static void trialStuck(void*) { esp_ota_mark_app_invalid_rollback_and_reboot(); }

void otaTrialBegin() {
    esp_ota_img_states_t st;
    if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &st) != ESP_OK ||
        st != ESP_OTA_IMG_PENDING_VERIFY) return;
    // A crash rolls back on its own. A hang does not on the S3, which has no
    // loop watchdog, so a timer that needs no loop() does it.
    esp_timer_create_args_t a = {};
    a.callback = trialStuck;
    a.name = "trial";
    if (esp_timer_create(&a, &trialTimer) == ESP_OK) esp_timer_start_once(trialTimer, TRIAL_STUCK_US);
}

void otaTrialKeep() {
    if (!trialTimer) return;
    esp_timer_stop(trialTimer);
    esp_timer_delete(trialTimer);
    trialTimer = NULL;
    esp_ota_mark_app_valid_cancel_rollback();
    Serial.println("[OTA] new version kept");
}

void otaTrialTick() {
    if (trialTimer && millis() > TRIAL_OK_MS) otaTrialKeep();
}

// ---- The transfer ----------------------------------------------------------
// The app keeps at most OTA_WINDOW bytes unconfirmed, so nothing overflows
// while a flash erase holds loop() up. Over the cable an unpaced sender lost
// 2-4% on the bench: USB drops bytes silently when the queue is full.
#define OTA_WINDOW   8192
#define OTA_BUF      (OTA_WINDOW + 512)
#define OTA_ACK      4096
#define OTA_QUIET_MS 5000   // per whole block: stray bytes must not keep it alive
#define OTA_REPEAT_MS 500
#define USB_RX_IDLE  256    // the core's default, restored afterwards

#if CONFIG_IDF_TARGET_ESP32C5
#define MY_CHIP 2
#else
#define MY_CHIP 1
#endif

enum { OTA_IDLE, OTA_ASKED, OTA_RUN, OTA_DRAIN };
static volatile uint8_t  otaState = OTA_IDLE;
static volatile bool     otaBle = false, otaLost = false, otaOver = false;
static volatile uint32_t otaLastMs = 0;
static uint8_t           otaHeadBuf[OTA_HEAD_LEN];
static size_t            otaHeadLen = 0;
static StreamBufferHandle_t otaBuf = NULL;
static OtaHead           otaHd;
static uint32_t          otaGot = 0;
static uint32_t          otaSaidMs = 0;    // last repeat of "got"
static uint32_t          otaBlockMs = 0;   // last whole block, or the start of a drain
static esp_ota_handle_t  otaH = 0;
static const esp_partition_t* otaPart = NULL;
static mbedtls_md_context_t   otaMd;

bool otaOnBle()   { return otaBle  && (otaState == OTA_RUN || otaState == OTA_DRAIN); }
bool otaOnCable() { return !otaBle && (otaState == OTA_RUN || otaState == OTA_DRAIN); }
void otaLinkLost() { if (otaOnBle()) otaLost = true; }

void otaFeed(const uint8_t* data, size_t n) {
    otaLastMs = millis();
    if (otaState == OTA_RUN && xStreamBufferSend(otaBuf, data, n, 0) != n) otaOver = true;
}

void otaRequest(const char* b64, bool viaBle) {
    if (otaState != OTA_IDLE) { otaReply("{\"ota\":\"no\",\"why\":\"busy\"}"); return; }
    if (mbedtls_base64_decode(otaHeadBuf, sizeof otaHeadBuf, &otaHeadLen, (const uint8_t*)b64, strlen(b64)) != 0) otaHeadLen = 0;
    otaBle = viaBle;
    otaState = OTA_ASKED;   // checked in otaTick(): too much stack for the BLE task
}

static bool keyOk(const char* pem, const uint8_t* hash, const uint8_t* sig, size_t sigLen) {
    if (!pem[0]) return false;
    mbedtls_pk_context pk;
    mbedtls_pk_init(&pk);
    const bool ok = mbedtls_pk_parse_public_key(&pk, (const uint8_t*)pem, strlen(pem) + 1) == 0 &&
                    mbedtls_pk_verify(&pk, MBEDTLS_MD_SHA256, hash, 32, sig, sigLen) == 0;
    mbedtls_pk_free(&pk);
    return ok;
}

static bool sigOk(const uint8_t* h) {
    uint8_t hash[32];
    const uint8_t* sig = h + OTA_HEAD_SIGNED;
    const size_t n = (size_t)sig[1] + 2;   // DER: 0x30, length, body
    if (sig[0] != 0x30 || n > OTA_HEAD_LEN - OTA_HEAD_SIGNED) return false;
    if (mbedtls_md(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), h, OTA_HEAD_SIGNED, hash) != 0) return false;
#ifdef SWEEP_DEV_KEY
    if (keyOk(SWEEP_DEV_KEY, hash, sig, n)) return true;
#endif
    return keyOk(OTA_RELEASE_KEY, hash, sig, n);
}

static void otaRelease() {
    mbedtls_md_free(&otaMd);
    if (otaBuf) { StreamBufferHandle_t b = otaBuf; otaBuf = NULL; vStreamBufferDelete(b); }
}

// Bytes already on their way must not be read as commands: swallow until quiet.
static void otaFail(const char* why) {
    otaLastMs = otaBlockMs = millis();
    otaState = OTA_DRAIN;
    esp_ota_abort(otaH);
    vTaskDelay(pdMS_TO_TICKS(20));   // let an otaFeed() in progress leave the buffer
    otaRelease();
    otaReply(String("{\"ota\":\"fail\",\"why\":\"") + why + "\"}");
}

static size_t otaRead(uint8_t* b, size_t n) {
    if (otaBle) return xStreamBufferReceive(otaBuf, b, n, pdMS_TO_TICKS(20));
    int have = Serial.available();
    if (have <= 0) { vTaskDelay(1); return 0; }
    size_t got = Serial.read(b, min((size_t)have, n));
    if (got) otaLastMs = millis();
    return got;
}

void otaTick() {
    if (otaState == OTA_IDLE) return;

    if (otaState == OTA_ASKED) {
        otaPart = esp_ota_get_next_update_partition(NULL);
        const char* why = !otaSupported() ? "size"
            : otaHeadCheck(otaHeadBuf, otaHeadLen, MY_CHIP, SWEEP_FW_NUM, otaPart->size, otaHd);
        if (!why && !sigOk(otaHeadBuf)) why = "sig";
        if (!why && isCapturing()) why = "busy";
        if (!why && esp_ota_begin(otaPart, OTA_WITH_SEQUENTIAL_WRITES, &otaH) != ESP_OK) why = "busy";
        if (!why) {
            mbedtls_md_init(&otaMd);
            mbedtls_md_setup(&otaMd, mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), 0);
            mbedtls_md_starts(&otaMd);
            bool room = otaBle ? (otaBuf = xStreamBufferCreate(OTA_BUF, 1)) != NULL
                               : Serial.setRxBufferSize(OTA_BUF) != 0;
            if (!room) {
                if (!otaBle) Serial.setRxBufferSize(USB_RX_IDLE);
                esp_ota_abort(otaH); otaRelease(); why = "busy";
            }
        }
        if (why) {
            otaState = OTA_IDLE;
            otaReply(String("{\"ota\":\"no\",\"why\":\"") + why + "\"}");
            return;
        }
        otaGot = 0; otaLost = otaOver = false; otaBlockMs = millis();
        otaState = OTA_RUN;
        otaReply("{\"ota\":\"ready\"}");
        return;
    }

    if (otaState == OTA_DRAIN) {
        if (!otaBle) while (Serial.available() > 0) { Serial.read(); otaLastMs = millis(); }
        if (!otaLost && millis() - otaLastMs < 500 && millis() - otaBlockMs < 2000) return;
        if (!otaBle) Serial.setRxBufferSize(USB_RX_IDLE);
        otaState = OTA_IDLE;
        return;
    }

    static uint8_t b[1024];
    const uint32_t t0 = millis();
    while (millis() - t0 < 100) {   // then let loop() do its other work
        if (otaLost || millis() - otaBlockMs > OTA_QUIET_MS) { otaFail("stopped"); return; }
        if (otaOver) { otaFail("flash"); return; }
        // Say again how far we are: the USB driver can hold or drop a line, and
        // with both sides waiting for the other the update died (bench).
        if (millis() - otaLastMs > OTA_REPEAT_MS && millis() - otaSaidMs > OTA_REPEAT_MS) {
            otaSaidMs = millis();
            otaReply(String("{\"ota\":\"got\",\"n\":") + otaGot + "}");
        }
        const size_t n = otaRead(b, min((size_t)(otaHd.size - otaGot), sizeof b));
        if (!n) continue;
        if (esp_ota_write(otaH, b, n) != ESP_OK) { otaFail("flash"); return; }
        mbedtls_md_update(&otaMd, b, n);
        const uint32_t before = otaGot / OTA_ACK;
        otaGot += n;
        if (otaGot / OTA_ACK != before || otaGot == otaHd.size) {
            otaBlockMs = millis();
            otaReply(String("{\"ota\":\"got\",\"n\":") + otaGot + "}");
        }
        if (otaGot < otaHd.size) continue;

        uint8_t sum[32];
        mbedtls_md_finish(&otaMd, sum);
        if (memcmp(sum, otaHd.sha, 32) != 0) { otaFail("sum"); return; }
        if (esp_ota_end(otaH) != ESP_OK) { otaH = 0; otaFail("sum"); return; }
        if (esp_ota_set_boot_partition(otaPart) != ESP_OK) { otaH = 0; otaFail("flash"); return; }
        otaReply("{\"ota\":\"done\"}");
        Serial.printf("[OTA] %s saved, restarting\n", otaHd.ver);
        otaLastMs = otaBlockMs = millis();
        otaState = OTA_DRAIN;
        otaRelease();
        requestReboot();
        return;
    }
}
