// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

// The head of a board update file (.ssu), written by firmware/make_update.py.
// No ESP headers, so firmware/test/ota_header_test.cpp runs it on a PC.
//   0 "SSU1"   4 chip (1 S3, 2 C5)   5 zero x3   8 size   12 version number
//   16 sha256 of the firmware   48 version label   80 signature (DER, zero-padded)
// Little-endian. The signature covers bytes 0-79, so nothing here is trusted
// until ota_update.cpp has checked it.
#ifndef OTA_HEADER_H
#define OTA_HEADER_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define OTA_HEAD_SIGNED 80
#define OTA_HEAD_LEN    152

struct OtaHead { uint8_t chip; uint32_t size, num; uint8_t sha[32]; char ver[33]; };

static inline uint32_t otaU32(const uint8_t* p) {
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

// nullptr = acceptable, else the reason the app shows. The same version is
// allowed (a reinstall); an older one is not, or a signed old file with a known
// hole could be pushed back onto a board.
static inline const char* otaHeadCheck(const uint8_t* h, size_t n, uint8_t myChip,
                                       uint32_t myNum, uint32_t slotSize, OtaHead& out) {
    if (n != OTA_HEAD_LEN || memcmp(h, "SSU1", 4) != 0) return "bad";
    out.chip = h[4];
    out.size = otaU32(h + 8);
    out.num  = otaU32(h + 12);
    memcpy(out.sha, h + 16, 32);
    memcpy(out.ver, h + 48, 32);
    out.ver[32] = 0;
    if (out.chip != myChip) return "chip";
    if (out.size == 0 || out.size > slotSize) return "size";
    if (out.num < myNum) return "old";
    return nullptr;
}

#endif
