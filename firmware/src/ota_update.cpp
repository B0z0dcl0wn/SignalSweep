// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
#include "ota_update.h"
#include <esp_ota_ops.h>
#include <esp_timer.h>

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
