// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
#include <cstdio>
#include "../src/battery.h"
static int fails = 0;
#define CHECK(c) do { if (!(c)) { printf("FAIL line %d: %s\n", __LINE__, #c); fails++; } } while (0)
int main() {
    CHECK(batPermille(0) == 0 && batPermille(3000) == 0);
    CHECK(batPermille(3445) == 100 && batPermille(3811) == 500);
    CHECK(batPermille(4060) == 1000 && batPermille(4250) == 1000);
    for (int mv = 2900; mv < 4300; mv++) CHECK(batPermille(mv + 1) >= batPermille(mv));
    CHECK(batShownPct(0) == 0 && batShownPct(874) == 85 && batShownPct(1000) == 100);

    BatLow s;
    CHECK(!batLowStep(s, 160) && batLowStep(s, 150));
    CHECK(!batLowStep(s, 170) && !batLowStep(s, 140));   // a load dip does not repeat it
    CHECK(batLowStep(s, 50) && !batLowStep(s, 40));
    CHECK(!batLowStep(s, 300) && batLowStep(s, 150));    // recharged: armed again

    BatRuntime r;
    CHECK(batMinutesLeft(r) == -1);
    for (int i = 0; i < 15; i++) batRuntimeMinute(r, 900 - 2 * i);
    CHECK(batMinutesLeft(r) == -1);                      // too soon
    for (int i = 15; i < 200; i++) batRuntimeMinute(r, 900 - 2 * i);   // wraps the ring
    CHECK(batMinutesLeft(r) == (900 - 2 * 199) / 2);
    batRuntimeMinute(r, 560);                            // charging
    CHECK(batMinutesLeft(r) == -1 && r.n == 1);
    BatRuntime flat;
    for (int i = 0; i < 100; i++) batRuntimeMinute(flat, 500);
    CHECK(batMinutesLeft(flat) == -1);
    if (!fails) printf("battery_test: ok\n");
    return fails != 0;
}
