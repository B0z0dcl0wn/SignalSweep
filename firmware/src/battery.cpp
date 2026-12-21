// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

#include <Arduino.h>
#include <Preferences.h>
#include "battery.h"
#include "ble_serial.h"
#include "hardware_manager.h"

#if CONFIG_IDF_TARGET_ESP32C5
// Written only by loop() (and the switch by the command router); read lock-free
// by the push task and the NimBLE host task, so single words.
static volatile bool fitted = false;
static volatile int mvNow = 0;
static volatile int permilleNow = 0;
static volatile int minutesNow = -1;
static volatile bool onUsb = false;

#ifdef SWEEP_BAT_LOG
// Bench only (PLATFORMIO_BUILD_FLAGS=-DSWEEP_BAT_LOG). Never ships. One line a
// minute to flash, so a rundown survives the cell dying with no cable attached.
#include <LittleFS.h>
static const char *BAT_LOG = "/batlog.csv";
static void batLogLine() {
    File f = LittleFS.open(BAT_LOG, "a");
    if (!f) return;
    f.printf("%lu,%d\n", (unsigned long)(millis() / 1000), mvNow);
    f.close();
}
void batteryLogDump() {
    File f = LittleFS.open(BAT_LOG, "r");
    while (f && f.available()) sendUsbLine("BATLOG:" + f.readStringUntil('\n'));
    sendUsbLine("BATLOG:END");
}
#endif

void batteryInit() {
    // The board's own divider (two 100K, switched by GPIO26). Left on: ~20 uA.
    pinMode(BAT_VOLT_PIN_EN, OUTPUT);
    digitalWrite(BAT_VOLT_PIN_EN, HIGH);
    pinMode(BAT_VOLT_PIN, INPUT);
    Preferences prefs;
    if (prefs.begin("sweep-hw", true)) {
        fitted = prefs.getBool("battery", false);
        prefs.end();
    }
}

void batteryTick() {
    static uint32_t lastMs = 0, minuteMs = 0;
    static float avg = 0;
    static BatLow low;
    static BatRuntime run;
    static bool warn = false, wasFitted = false;
    uint32_t now = millis();
    if (lastMs && now - lastMs < 1000) return;
    lastMs = now;

    uint32_t sum = 0, lo = UINT32_MAX, hi = 0;
    for (int i = 0; i < 16; i++) {
        uint32_t v = analogReadMilliVolts(BAT_VOLT_PIN) * 2;
        sum += v;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
    }
    float mv = sum / 16.0f;
    // ~1 minute average, so an alert's LED load does not read as lost charge.
    avg = avg == 0 ? mv : avg + (mv - avg) / 60;
    mvNow = (int)avg;
    permilleNow = batPermille((uint16_t)avg);
    // A computer only: a wall charger sends no USB frames, so it reads false.
    onUsb = HWCDC::isPlugged();

    bool minute = minuteMs == 0 || now - minuteMs >= 60000;
    if (minute) minuteMs = now;
#ifdef SWEEP_BAT_LOG
    Serial.printf("[BAT] min=%lu mean=%d max=%lu avg=%d usb=%d\n",
                  (unsigned long)lo, (int)mv, (unsigned long)hi, mvNow, (int)onUsb);
    if (minute) batLogLine();
#endif

    if (!fitted) { wasFitted = false; return; }
    if (!wasFitted || onUsb) {
        batRuntimeReset(run);
        low = BatLow();
        warn = false;
        minutesNow = -1;
        wasFitted = true;
        if (onUsb) return;
    }
    if (minute || run.n == 0) {
        batRuntimeMinute(run, permilleNow);
        minutesNow = batMinutesLeft(run);
    }
    if (batLowStep(low, permilleNow)) warn = true;
    // Retried each second: a jingle already playing must not swallow it.
    if (warn && triggerLowBattery()) {
        warn = false;
        Serial.printf("[BAT] low pct=%d mv=%d\n", batteryPct(), mvNow);
    }
}

bool batteryFitted() { return fitted; }

void setBatteryFitted(bool on) {
    fitted = on;
    Preferences prefs;
    if (prefs.begin("sweep-hw", false)) {
        prefs.putBool("battery", on);
        prefs.end();
    }
}

int batteryMv() { return mvNow; }
int batteryPct() { return fitted && mvNow > 0 ? batShownPct(permilleNow) : -1; }
int batteryMinutes() { return fitted ? minutesNow : -1; }
bool batteryOnUsb() { return onUsb; }

#else
// The XIAO S3 wires no pin to its battery pads, so there is nothing to read.
void batteryInit() {}
void batteryTick() {}
bool batteryFitted() { return false; }
void setBatteryFitted(bool) {}
int batteryMv() { return 0; }
int batteryPct() { return -1; }
int batteryMinutes() { return -1; }
bool batteryOnUsb() { return false; }
#endif
