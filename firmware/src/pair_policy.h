// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

// Bluetooth pairing rules: which PINs are allowed and when a new phone may
// pair. No ESP headers, so firmware/test/pair_policy_test.cpp runs it on a PC.
//
// Pairing checks a PIN piece by piece, so every failed try can leak part of a
// fixed one and ~20 tries can recover all of it. A lockout timer only slows
// that down. A window that only the owner can open stops it.
#ifndef PAIR_POLICY_H
#define PAIR_POLICY_H

#include <stdint.h>

static const uint32_t PAIR_WINDOW_MS    = 120000;
static const uint8_t  PAIR_MAX_FAILS    = 5;
static const uint32_t UNTRUSTED_DROP_MS = 40000;   // outlasts Android's 30 s PIN prompt

struct PairWindow {
    bool     open     = false;
    uint32_t openedAt = 0;
    uint8_t  fails    = 0;
};

// Six digits. 123456 is NimBLE's "no passkey set" value, so it can't be used.
inline bool pinValid(const char* s) {
    if (!s) return false;
    bool same = true, seq = true;
    int n = 0;
    for (; s[n]; n++) {
        if (n >= 6 || s[n] < '0' || s[n] > '9') return false;
        if (s[n] != s[0]) same = false;
        if (s[n] != '1' + n) seq = false;
    }
    return n == 6 && !same && !seq;
}

inline void pairOpen(PairWindow& w, uint32_t now) {
    w.open = true;
    w.openedAt = now;
    w.fails = 0;
}

inline bool pairIsOpen(PairWindow& w, uint32_t now) {
    if (w.open && now - w.openedAt >= PAIR_WINDOW_MS) w.open = false;
    return w.open;
}

inline void pairFail(PairWindow& w) {
    if (w.open && ++w.fails >= PAIR_MAX_FAILS) w.open = false;
}

inline void pairDone(PairWindow& w) { w.open = false; }

inline bool untrustedExpired(uint32_t connectedAt, uint32_t now) {
    return now - connectedAt >= UNTRUSTED_DROP_MS;
}

#endif
