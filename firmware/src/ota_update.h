// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

// Board updates sent by the app (Bluetooth or cable) into the spare slot.
#ifndef OTA_UPDATE_H
#define OTA_UPDATE_H

#include <Arduino.h>

bool otaSupported();     // false on a board still on the old one-slot layout

// A new version is on trial for its first 30 s. A crash, a hang or a power cut
// before otaTrialTick() accepts it brings the old version back.
void otaTrialBegin();    // first thing in setup()
void otaTrialTick();     // loop()
void otaTrialKeep();     // a restart the owner asked for is not a crash

// The transfer: {"ota":"<base64 head>"} -> ready, then raw file bytes on that
// same transport until the size is reached, 5 s pass without a whole 4096-byte
// block, or it drops.
void otaRequest(const char* headB64, bool viaBle);   // any task
bool otaOnBle();                                     // these bytes are the file,
bool otaOnCable();                                   // not commands
void otaFeed(const uint8_t* data, size_t n);         // BLE bytes, from onWrite
void otaLinkLost();                                  // BLE disconnected
void otaTick();                                      // loop(): the only flash writer

#endif
