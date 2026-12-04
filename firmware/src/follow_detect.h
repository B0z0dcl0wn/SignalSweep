// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
//
// Follow detection without location. Access points do not move, so the count
// of never-before-heard AP BSSIDs is an odometer: flat while you sit still,
// dozens a minute while you drive. A separated tracker that stays with you
// while that count climbs is following you. No coordinate exists anywhere.
//
// Pure functions, <stdint.h> only, so firmware/test/ proves the exact code the
// boards link. All state is caller-owned. The odometer is touched only from the
// Wi-Fi promiscuous callback (single writer, no lock); FollowTrack lives on a
// target and is touched under watchersMutex like the rest of the target.
//
// Thresholds come from replaying 230 captures (2026-12-03): stationary gains
// 0-4 APs/min after warm-up, drives 7-83/min; strangers' AirTags in traffic
// rode along for at most 5 min.
#pragma once
#include <stdint.h>

#ifndef FOLLOW_ODO_SLOTS
#define FOLLOW_ODO_SLOTS   512        // per generation, power of two
#endif
#ifndef FOLLOW_WARMUP_MS
#define FOLLOW_WARMUP_MS   180000UL   // learn, don't count, after power-on
#endif
#ifndef FOLLOW_MIN_MS
#define FOLLOW_MIN_MS      900000UL   // 15 min with you (traffic tops out ~5)
#endif
#ifndef FOLLOW_MIN_APS
#define FOLLOW_MIN_APS     40         // while passing this many new APs
#endif
#ifndef FOLLOW_GAP_MS
#define FOLLOW_GAP_MS      120000UL   // a longer silence starts over
#endif
// Standing still restarts the clock: FOLLOW_STILL_MINS minutes in a row each
// gaining fewer than FOLLOW_STILL_APS new APs. Without it a stranger's tag
// parked beside you (a garage queue after an event) had its 15 min before you
// moved, and tripped after one minute on the same road. Three minutes, so a red
// light does not reset a real follower (drive minutes dip to 2-7).
#define FOLLOW_STILL_APS   2
#define FOLLOW_STILL_MINS  3

static_assert((FOLLOW_ODO_SLOTS & (FOLLOW_ODO_SLOTS - 1)) == 0, "slots must be a power of two");

// Two generations of a BSSID hash set. When the current one is 3/4 full it
// becomes the previous one and a fresh one starts; a hit in the previous one is
// copied forward, so APs you keep hearing (home) are never forgotten while a
// drive's thousands roll off. Entry: hash with bit 0 = "already counted".
struct ApOdometer {
    uint32_t cur[FOLLOW_ODO_SLOTS];
    uint32_t prev[FOLLOW_ODO_SLOTS];
    uint16_t curUsed;
    uint32_t count;      // the odometer
    uint32_t startMs;
};

static inline void odoInit(ApOdometer& o, uint32_t now) {
    for (int i = 0; i < FOLLOW_ODO_SLOTS; i++) { o.cur[i] = 0; o.prev[i] = 0; }
    o.curUsed = 0; o.count = 0; o.startMs = now;
}

static inline uint32_t odoHash(const uint8_t* bssid) {
    uint32_t h = 2166136261u;
    for (int i = 0; i < 6; i++) { h ^= bssid[i]; h *= 16777619u; }
    return (h | 2u) & ~1u;   // never 0 (empty), bit 0 free for the flag
}

// Slot holding key in t, or the empty slot where it would go.
static inline int odoFind(const uint32_t* t, uint32_t key) {
    uint32_t i = key >> 2;
    for (int n = 0; n < FOLLOW_ODO_SLOTS; n++, i++) {
        uint32_t e = t[i & (FOLLOW_ODO_SLOTS - 1)];
        if (e == 0 || (e & ~1u) == key) return (int)(i & (FOLLOW_ODO_SLOTS - 1));
    }
    return -1;   // full; cannot happen below 3/4 load
}

// One beacon / probe response. Skip locally-administered BSSIDs before calling.
// Counts an AP the SECOND time it is heard: a damaged frame makes a one-off
// garbage BSSID, a real AP is heard again within seconds.
static inline void odoNote(ApOdometer& o, const uint8_t* bssid, uint32_t now) {
    uint32_t key = odoHash(bssid);
    int s = odoFind(o.cur, key);
    if (o.cur[s] == 0) {
        int p = odoFind(o.prev, key);
        uint32_t carried = (p >= 0) ? o.prev[p] : 0;
        if (o.curUsed >= FOLLOW_ODO_SLOTS * 3 / 4) {
            for (int i = 0; i < FOLLOW_ODO_SLOTS; i++) { o.prev[i] = o.cur[i]; o.cur[i] = 0; }
            o.curUsed = 0;
            s = odoFind(o.cur, key);
        }
        o.cur[s] = carried ? carried : key;
        o.curUsed++;
        if (!carried) return;                 // first hearing: not counted yet
    }
    if (o.cur[s] & 1u) return;                // already counted
    o.cur[s] |= 1u;
    if ((uint32_t)(now - o.startMs) >= FOLLOW_WARMUP_MS) o.count++;
}

// Per separated tracker. Zero-initialise.
struct FollowTrack {
    uint32_t firstMs, lastMs, odoAtFirst;   // the clock: since the last stillness
    uint32_t checkMs, checkOdo;             // once-a-minute stillness sample
    uint8_t still;                          // still minutes in a row
    bool active, tripped;
};

// Call each time the tracker is heard. Returns true once, when it trips.
static inline bool followNote(FollowTrack& f, uint32_t now, uint32_t odo) {
    if (!f.active || (uint32_t)(now - f.lastMs) > FOLLOW_GAP_MS) {
        f.active = true; f.tripped = false;
        f.firstMs = now; f.odoAtFirst = odo;
        f.checkMs = now; f.checkOdo = odo; f.still = 0;
    }
    f.lastMs = now;
    if ((uint32_t)(now - f.checkMs) >= 60000UL) {
        if (odo - f.checkOdo < FOLLOW_STILL_APS) {
            if (f.still < 255) f.still++;
            if (f.still >= FOLLOW_STILL_MINS) { f.firstMs = now; f.odoAtFirst = odo; }
        } else {
            f.still = 0;
        }
        f.checkMs = now; f.checkOdo = odo;
    }
    if (f.tripped) return false;
    if ((uint32_t)(now - f.firstMs) >= FOLLOW_MIN_MS && odo - f.odoAtFirst >= FOLLOW_MIN_APS) {
        f.tripped = true;
        return true;
    }
    return false;
}
