// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
//
// Tracker checks (signatures v26), pure functions so firmware/test/ can prove
// them on the host. No ESP / Arduino headers.
//
// DULT (IETF Detecting Unwanted Location Trackers) service data 0xFCB2.
//
// Source: ietf-wg-dult/accessory-protocol 7cfda78,
// draft-ietf-dult-accessory-protocol.md (payload table, "Near-owner bit").
// A tag MUST send fcb2 when separated from its owner and MAY send it near the
// owner, with the near-owner bit set. After the UUID: byte 0 = network ID,
// byte 1 bit 0 = near owner (1) / separated (0). No field capture yet.
#pragma once
#include <stdint.h>
#include <stddef.h>

enum DultState { DULT_SHORT, DULT_SEPARATED, DULT_NEAR_OWNER };

// sd: service data after the 16-bit UUID, n: its length.
static inline DultState dultState(const uint8_t* sd, size_t n) {
    if (!sd || n < 2) return DULT_SHORT;
    return (sd[1] & 0x01) ? DULT_NEAR_OWNER : DULT_SEPARATED;
}

// Samsung SmartTag, service data 0xFD5A: byte 0 bits 0-2 are the tag's state.
// 1 = just lost its owner, 2 = offline, 3 = offline a long time; anything else
// is connected to the owner's phone. Only 2 and 3 are "away from its owner".
// Source: seemoo-lab/AirGuard SamsungTracker.getConnectionState (Apache-2.0,
// facts only). No field capture yet.
static inline bool smartTagAway(const uint8_t* sd, size_t n) {
    return sd && n >= 1 && ((sd[0] & 0x07) == 2 || (sd[0] & 0x07) == 3);
}

// Google Find My (FMDN), service data 0xFEAA. Frame 0x41 = the tag has been away
// from its owner (AirGuard: more than 4 hours), 0x40 = not yet. Android phones
// send the same frames; the Flags AD tells them apart: 0x02 a phone, 0x06 a tag.
// Missing or other flags count as a tag, so a real one is never hushed by them.
// Source: seemoo-lab/AirGuard GoogleFindMyNetwork.kt (Apache-2.0, facts only).
static inline bool fmdnPhone(uint8_t advFlags) { return advFlags == 0x02; }
static inline bool fmdnAway(uint8_t frame, uint8_t advFlags) {
    return frame == 0x41 && !fmdnPhone(advFlags);
}

// Invoxia GPS tracker (LTE-M / LoRa, cars and bikes): BLE name "LWT" + three
// digits + "_", then the end of its own address, e.g. "LWT100_E7:24". It sends
// no Find My / FMDN frame, so the name is all there is. Anchored: "MyLWT100_"
// is not one. Source: CIS-C0/RFSentinel f96565a (field capture 2026-11-22).
static inline bool invoxiaName(const char* name) {
    if (!name || name[0] != 'L' || name[1] != 'W' || name[2] != 'T') return false;
    for (int i = 3; i < 6; i++) if (name[i] < '0' || name[i] > '9') return false;
    return name[6] == '_';
}
