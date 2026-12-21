// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
//
// Battery gauge rules, isolated as pure functions so a host g++ build
// (firmware/test/) can prove them. NO ESP / Arduino headers: <stdint.h> only.
// The ADC and the saved battery-mode switch live in battery.cpp.
#pragma once
#include <stdint.h>

// Cell voltage under our own load -> percent of runtime left. Measured
// 2026-12-20: one 500 mAh cell, C5 detector on battery, 5 h 25 m from full to
// cut-off (cell protection at ~2.7 V). 0 % = 3.0 V, about 5 minutes before it
// died. ponytail: one cell, one rundown; redo with SWEEP_BAT_LOG for a
// different cell or a heavier load (LED bar lit).
struct BatPoint { uint16_t mv; uint8_t pct; };
static const BatPoint BAT_CURVE[] = {
    {3000, 0},  {3445, 10}, {3629, 20}, {3732, 30}, {3780, 40}, {3811, 50},
    {3851, 60}, {3922, 70}, {3961, 80}, {3981, 90}, {4060, 100}};

// Tenths of a percent, 0..1000: the runtime slope needs finer steps than 1 %.
static inline uint16_t batPermille(uint16_t mv) {
    const int n = sizeof(BAT_CURVE) / sizeof(BAT_CURVE[0]);
    if (mv <= BAT_CURVE[0].mv) return 0;
    for (int i = 1; i < n; i++) {
        const BatPoint &a = BAT_CURVE[i - 1], &b = BAT_CURVE[i];
        if (mv < b.mv)
            return a.pct * 10 + (uint32_t)(mv - a.mv) * (b.pct - a.pct) * 10 / (b.mv - a.mv);
    }
    return 1000;
}

// Shown in 5 % steps: voltage is not a better gauge than that.
static inline uint8_t batShownPct(uint16_t permille) {
    return (uint8_t)((permille + 25) / 50 * 5);
}

// Low warning: once at 15 %, once more at 5 %, re-armed only above 25 % so an
// LED-load dip cannot repeat it. Returns true when the warning should sound.
struct BatLow { uint8_t stage = 0; };
static inline bool batLowStep(BatLow &s, uint16_t permille) {
    if (permille > 250) s.stage = 0;
    uint8_t want = permille <= 50 ? 2 : permille <= 150 ? 1 : 0;
    if (want <= s.stage) return false;
    s.stage = want;
    return true;
}

// Minutes left, from how fast the level fell over up to the last hour. One
// sample a minute. A level climbing 3 % off its low means charging: start over.
#define BAT_RING 61
#define BAT_MIN_MINUTES 15
#define BAT_MIN_DROP 20      // permille
#define BAT_RISE_RESET 30    // permille
struct BatRuntime {
    uint16_t ring[BAT_RING];
    uint8_t head = 0, n = 0;
    uint16_t low = 1000;
};
static inline void batRuntimeReset(BatRuntime &r) { r.head = r.n = 0; r.low = 1000; }
static inline void batRuntimeMinute(BatRuntime &r, uint16_t permille) {
    if (r.n && permille >= r.low + BAT_RISE_RESET) batRuntimeReset(r);
    if (permille < r.low) r.low = permille;
    r.ring[r.head] = permille;
    r.head = (r.head + 1) % BAT_RING;
    if (r.n < BAT_RING) r.n++;
}
// -1 = not known yet.
static inline int batMinutesLeft(const BatRuntime &r) {
    if (r.n <= BAT_MIN_MINUTES) return -1;
    int newest = r.ring[(r.head + BAT_RING - 1) % BAT_RING];
    int oldest = r.ring[(r.head + BAT_RING - r.n) % BAT_RING];
    int drop = oldest - newest;
    if (drop < BAT_MIN_DROP) return -1;
    return newest * (r.n - 1) / drop;
}

void batteryInit();
void batteryTick();              // from loop(); samples once a second
bool batteryFitted();            // saved switch, default off
void setBatteryFitted(bool on);
int batteryMv();                 // 0 = this board cannot read one
int batteryPct();                // 0..100 in 5s, -1 = no battery mode / no reading
int batteryMinutes();            // -1 = not known yet
bool batteryOnUsb();             // a computer is attached (not a wall charger)
#ifdef SWEEP_BAT_LOG
void batteryLogDump();
#endif
