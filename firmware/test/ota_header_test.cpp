// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
#include <cstdio>
#include <cstring>
#include "../src/ota_header.h"
static int fails = 0;
#define CHECK(c) do { if (!(c)) { printf("FAIL line %d: %s\n", __LINE__, #c); fails++; } } while (0)
static bool is(const char* got, const char* want) { return got && !strcmp(got, want); }
static void put32(uint8_t* p, uint32_t v) { for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i)); }
int main() {
    const uint32_t SLOT = 0x2F0000;
    uint8_t h[OTA_HEAD_LEN] = {0};
    memcpy(h, "SSU1", 4); h[4] = 2;
    put32(h + 8, 1682880); put32(h + 12, 1401031);
    for (int i = 0; i < 32; i++) h[16 + i] = (uint8_t)(i + 1);
    strcpy((char*)h + 48, "v0.14.1 alpha 31-g92b75e3");
    OtaHead o;
    CHECK(otaHeadCheck(h, sizeof h, 2, 1401030, SLOT, o) == nullptr);
    CHECK(o.chip == 2 && o.size == 1682880 && o.num == 1401031 && o.sha[0] == 1 && o.sha[31] == 32);
    CHECK(!strcmp(o.ver, "v0.14.1 alpha 31-g92b75e3"));
    CHECK(otaHeadCheck(h, sizeof h, 2, 1401031, SLOT, o) == nullptr);          // same version: a reinstall
    CHECK(is(otaHeadCheck(h, sizeof h, 2, 1401032, SLOT, o), "old"));
    CHECK(is(otaHeadCheck(h, sizeof h, 1, 0, SLOT, o), "chip"));
    CHECK(is(otaHeadCheck(h, sizeof h - 1, 2, 0, SLOT, o), "bad"));
    CHECK(is(otaHeadCheck(h, 0, 2, 0, SLOT, o), "bad"));
    put32(h + 8, 0);         CHECK(is(otaHeadCheck(h, sizeof h, 2, 0, SLOT, o), "size"));
    put32(h + 8, SLOT + 1);  CHECK(is(otaHeadCheck(h, sizeof h, 2, 0, SLOT, o), "size"));
    put32(h + 8, SLOT);      CHECK(otaHeadCheck(h, sizeof h, 2, 0, SLOT, o) == nullptr);
    memset(h + 48, 'x', 32);
    CHECK(otaHeadCheck(h, sizeof h, 2, 0, SLOT, o) == nullptr && strlen(o.ver) == 32);
    h[0] = 'X';              CHECK(is(otaHeadCheck(h, sizeof h, 2, 0, SLOT, o), "bad"));
    if (!fails) printf("ota_header_test: ok\n");
    return fails ? 1 : 0;
}
