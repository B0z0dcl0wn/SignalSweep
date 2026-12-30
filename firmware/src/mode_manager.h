// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

#ifndef MODE_MANAGER_H
#define MODE_MANAGER_H

#include <Arduino.h>

// SignalSweep is one always-on detector. OperatingMode survives only because
// the hardware manager keys its idle LED colour and jingle defaults off it;
// MODE_WATCHERS_WATCH is the single detection mode. The other values are kept
// so the hardware manager's switch statements still compile with their existing
// cases, and are otherwise unused.
enum OperatingMode {
    MODE_SELECTOR = 0,
    MODE_BEACON_BANDIT = 1,
    MODE_WATCHERS_WATCH = 2,
    MODE_SKY_SWEEPER = 3,
    MODE_SHADOW = 4
};

/**
 * @brief Get human-readable string name for an operating mode
 */
const char* getModeName(OperatingMode mode);

/**
 * @brief Get current active operating mode
 */
OperatingMode getCurrentMode();

/**
 * @brief Request a transition to a new operating mode via FreeRTOS Queue
 * @param newMode The target operating mode
 * @return true if request was queued successfully, false otherwise
 */
bool setOperatingMode(OperatingMode newMode);

/**
 * @brief Persist the hardware tier and start the detector.
 */
void modeManagerInit();

/**
 * @brief Pause/resume BLE scanning globally
 */
void pauseBle(bool pause);

/**
 * @brief The only way to start/stop the BLE scan (see mode_manager.cpp: stop race, S3 scan rounds).
 */
void bleScanStart();
void bleScanStop();
void bleScanTick();   // 1 Hz, from the detector task
void bleScanExpectStop();   // a phone just paired: the C5's library stops the scan to store it
uint32_t getBleScanRestarts();   // self-restarts this boot (CMD:CFG scan_restarts)

/**
 * @brief Pause/resume Wi-Fi scanning globally
 */
void pauseWifi(bool pause);

#endif // MODE_MANAGER_H
