// Host-side tests for follow detection (follow_detect.h): the AP odometer and
// the per-tracker trip rule. Plain g++, no ESP headers.
#include "../src/follow_detect.h"
#include <cassert>
#include <cstdio>

static ApOdometer o;   // ~4 KB, keep it off the stack

static void bssid(uint32_t n, uint8_t* b) {
    b[0] = 0x00; b[1] = 0x11; b[2] = (uint8_t)(n >> 16); b[3] = (uint8_t)(n >> 8); b[4] = (uint8_t)n; b[5] = 0x42;
}
static void hear(uint32_t n, uint32_t now) { uint8_t b[6]; bssid(n, b); odoNote(o, b, now); }

// Counted on the second hearing, once, never on the first.
static void test_second_hearing_counts_once() {
    odoInit(o, 0);
    uint32_t t = FOLLOW_WARMUP_MS;
    hear(1, t);          assert(o.count == 0);
    hear(1, t + 100);    assert(o.count == 1);
    hear(1, t + 200);    assert(o.count == 1);
}

// Damaged frames: a thousand one-off BSSIDs move nothing.
static void test_one_offs_do_not_count() {
    odoInit(o, 0);
    for (uint32_t i = 0; i < 1000; i++) hear(100000 + i, FOLLOW_WARMUP_MS + i);
    assert(o.count == 0);
}

// Power-on: every AP is new. Warm-up learns them without counting, and they
// never count later either.
static void test_warmup_learns_home() {
    odoInit(o, 0);
    for (int r = 0; r < 3; r++) for (uint32_t i = 0; i < 40; i++) hear(i, 1000 + r * 1000);
    assert(o.count == 0);
    for (int r = 0; r < 50; r++) for (uint32_t i = 0; i < 40; i++) hear(i, FOLLOW_WARMUP_MS + r * 60000);
    assert(o.count == 0);
}

// A drive: thousands of APs roll through the two generations while the 40 home
// APs, heard all along, are never forgotten (no re-count when you get home).
static void test_drive_rolls_home_survives() {
    odoInit(o, 0);
    for (uint32_t i = 0; i < 40; i++) { hear(i, 0); hear(i, 10); }
    uint32_t t = FOLLOW_WARMUP_MS;
    for (uint32_t i = 0; i < 5000; i++) {
        hear(1000 + i, t); hear(1000 + i, t + 1);
        if (i % 50 == 0) for (uint32_t h = 0; h < 40; h++) hear(h, t);
        t += 100;
    }
    assert(o.count == 5000);
    for (uint32_t h = 0; h < 40; h++) hear(h, t);
    assert(o.count == 5000);
}

// Sitting still with a tracker for an hour: no trip.
static void test_stationary_never_trips() {
    FollowTrack f = {};
    for (uint32_t t = 0; t < 3600000; t += 20000) assert(!followNote(f, t, 3));
}

// Driving with a tracker: trips once after 15 min, not before.
static void test_follower_trips_once() {
    FollowTrack f = {};
    uint32_t odo = 0; int trips = 0; uint32_t at = 0;
    for (uint32_t t = 0; t < 3600000; t += 20000) {
        odo += 10;   // 30 APs/min
        if (followNote(f, t, odo)) { trips++; at = t; }
    }
    assert(trips == 1 && at >= FOLLOW_MIN_MS && at < FOLLOW_MIN_MS + 20000);
}

// Traffic: a stranger's AirTag beside you for 5 min, then gone.
static void test_traffic_tag_no_trip() {
    FollowTrack f = {};
    for (uint32_t t = 0; t < 300000; t += 20000) assert(!followNote(f, t, t / 1000));
}

// A silence longer than the gap starts over: two 10-min stretches don't add up.
static void test_gap_restarts() {
    FollowTrack f = {};
    uint32_t odo = 0;
    for (uint32_t t = 0; t < 600000; t += 20000) assert(!followNote(f, t, odo += 10));
    for (uint32_t t = 600000 + FOLLOW_GAP_MS + 1000; t < 1200000 + FOLLOW_GAP_MS; t += 20000)
        assert(!followNote(f, t, odo += 10));
}

// Long enough but not moving enough (slow crawl / few APs): no trip, and the
// stillness means a later nudge past the AP count does not trip either.
static void test_time_without_movement() {
    FollowTrack f = {};
    assert(!followNote(f, 0, 0));
    uint32_t t = 60000;
    for (; t <= FOLLOW_MIN_MS + 60000; t += 60000) assert(!followNote(f, t, FOLLOW_MIN_APS - 1));
    assert(!followNote(f, t, FOLLOW_MIN_APS));
}

// Drive a tag that sat with you for an hour first (parked at home, or a
// stranger's beside you in a garage): the clock starts when you move, so it
// trips 15 min into the drive, never in the first minute.
static uint32_t driveAfterParked(uint32_t parkedMs) {
    FollowTrack f = {};
    uint32_t t = 0, odo = 100;
    for (; t < parkedMs; t += 20000) assert(!followNote(f, t, odo));
    uint32_t start = t;
    for (; t < start + 3600000; t += 20000) {
        odo += 10;   // 30 APs/min
        if (followNote(f, t, odo)) return t - start;
    }
    return 0xFFFFFFFFu;
}
static void test_parked_then_drive() {
    uint32_t a = driveAfterParked(3600000);
    assert(a >= FOLLOW_MIN_MS - 60000 && a <= FOLLOW_MIN_MS + 60000);
    a = driveAfterParked(840000);   // 14 min beside a stranger, then the same road
    assert(a >= FOLLOW_MIN_MS - 60000);
}

// A red light (2 still minutes) mid-drive does not restart a real follower.
static void test_red_light_keeps_clock() {
    FollowTrack f = {};
    uint32_t odo = 0, t = 0, tripAt = 0;
    for (; t < 3600000 && !tripAt; t += 20000) {
        bool stopped = t >= 300000 && t < 420000;   // minutes 5-7 stopped
        if (!stopped) odo += 10;
        if (followNote(f, t, odo)) tripAt = t;
    }
    assert(tripAt >= FOLLOW_MIN_MS && tripAt <= FOLLOW_MIN_MS + 60000);
}

// A long stop (5 min, a garage queue) does restart it.
static void test_long_stop_restarts() {
    FollowTrack f = {};
    uint32_t odo = 0, t = 0, tripAt = 0;
    for (; t < 3600000 && !tripAt; t += 20000) {
        bool stopped = t >= 600000 && t < 900000;   // minutes 10-15 stopped
        if (!stopped) odo += 10;
        if (followNote(f, t, odo)) tripAt = t;
    }
    assert(tripAt >= 900000 + FOLLOW_MIN_MS - 180000);
}

// millis() wrap mid-follow.
static void test_wrap() {
    FollowTrack f = {};
    uint32_t t0 = 0xFFFFFFFFu - 300000, odo = 0; int trips = 0;
    for (uint32_t k = 0; k < 120; k++) if (followNote(f, t0 + k * 20000, odo += 10)) trips++;
    assert(trips == 1);
}

int main() {
    test_second_hearing_counts_once();
    test_one_offs_do_not_count();
    test_warmup_learns_home();
    test_drive_rolls_home_survives();
    test_stationary_never_trips();
    test_follower_trips_once();
    test_traffic_tag_no_trip();
    test_gap_restarts();
    test_time_without_movement();
    test_parked_then_drive();
    test_red_light_keeps_clock();
    test_long_stop_restarts();
    test_wrap();
    puts("follow_detect_test: ok");
    return 0;
}
