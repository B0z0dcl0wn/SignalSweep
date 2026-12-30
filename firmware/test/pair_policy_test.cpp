// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
#include <cstdio>
#include "../src/pair_policy.h"
static int fails = 0;
#define CHECK(c) do { if (!(c)) { printf("FAIL line %d: %s\n", __LINE__, #c); fails++; } } while (0)
int main() {
    CHECK(pinValid("482913") && pinValid("012345"));
    CHECK(!pinValid("123456") && !pinValid("000000") && !pinValid("777777"));
    CHECK(!pinValid("") && !pinValid("12345") && !pinValid("1234567") && !pinValid("12a456") && !pinValid(nullptr));

    PairWindow w;
    CHECK(!pairIsOpen(w, 0));                              // power-up never opens it
    pairOpen(w, 1000);
    CHECK(pairIsOpen(w, 120999) && !pairIsOpen(w, 121000));
    CHECK(!pairIsOpen(w, 1000));                           // expired stays shut
    pairOpen(w, 0xFFFFFF00u);                              // millis() wrap
    CHECK(pairIsOpen(w, 0x100) && !pairIsOpen(w, 0xFFFFFF00u + 120000u));

    pairOpen(w, 0);
    for (int i = 0; i < 4; i++) pairFail(w);
    CHECK(pairIsOpen(w, 1));
    pairFail(w);
    CHECK(!pairIsOpen(w, 1));                              // the 5th wrong PIN shuts it
    pairOpen(w, 0);
    pairFail(w);
    CHECK(pairIsOpen(w, 1));                               // reopening forgets old failures
    pairDone(w);
    CHECK(!pairIsOpen(w, 1));                              // one phone per opening

    CHECK(!untrustedExpired(1000, 40999) && untrustedExpired(1000, 41000));
    CHECK(untrustedExpired(0xFFFFFFF0u, 0xFFFFFFF0u + 40000u));
    if (!fails) printf("pair_policy: ok\n");
    return fails ? 1 : 0;
}
