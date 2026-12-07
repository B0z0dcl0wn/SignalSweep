// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
//
// DULT (IETF Detecting Unwanted Location Trackers) service data 0xFCB2,
// signatures v26. Pure function so firmware/test/ can prove it on the host.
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
