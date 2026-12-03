// Host-side tests for the capture summarizer (firmware/src/capture_summary.h).
// Every row of capture_golden.txt is checked here AND by app/selftest.js
// (capGolden), so the board's summary of a card capture and the app's summary
// of a USB capture cannot drift apart. run.sh cd's into firmware/test.
#include "../src/capture_summary.h"
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>
#include <fstream>

static const char* KIND_NAMES[CK_COUNT] = {
    "BEACON", "PROBE?", "PROBE<-", "DATA->AP", "DATA<-AP", "QOSNULL", "AUTH", "ASSOC",
    "DEAUTH", "DISASSOC", "ACTION", "EAPOL", "CTRL", "MGMT", "DATA", "BLE ADV"};

static std::string trim(const std::string& s) {
    size_t a = s.find_first_not_of(' '), b = s.find_last_not_of(' ');
    return a == std::string::npos ? "" : s.substr(a, b - a + 1);
}

static std::string macStr(const uint8_t* m) {
    bool zero = true;
    for (int i = 0; i < 6; i++) if (m[i]) zero = false;
    if (zero) return "";
    char b[18];
    snprintf(b, sizeof(b), "%02x:%02x:%02x:%02x:%02x:%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
    return b;
}

static void test_golden() {
    std::ifstream f("capture_golden.txt");
    assert(f.good());
    std::string line;
    int rows = 0;
    while (std::getline(f, line)) {
        if (!line.empty() && line.back() == 13) line.pop_back();   // CRLF checkout (autocrlf)
        if (line.empty() || line[0] == '#') continue;
        std::vector<std::string> col;
        size_t start = 0, bar;
        while (col.size() < 6 && (bar = line.find(" | ", start)) != std::string::npos) {
            col.push_back(line.substr(start, bar - start));
            start = bar + 3;
        }
        col.push_back(line.substr(start));   // ssid: may hold anything but " | "
        assert(col.size() == 7);
        std::vector<uint8_t> rec;
        for (size_t i = 0; i + 1 < col[0].size(); i += 2)
            rec.push_back((uint8_t)strtol(col[0].substr(i, 2).c_str(), nullptr, 16));
        std::string kind = trim(col[1]);
        CapSummary s;
        int k = capKind(rec.data(), rec.size());
        bool ok = capSummarize(rec.data(), rec.size(), &s);
        if (kind == "TORN") {
            if (k != -1 || ok) { printf("row %d: expected TORN\n", rows); assert(false); }
        } else {
            if (k < 0 || std::string(KIND_NAMES[k]) != kind || !ok || s.kind != k) {
                printf("row %d: kind %d ok %d, expected %s\n", rows, k, ok, kind.c_str());
                assert(false);
            }
            std::string ssid = col[6];
            if (macStr(s.mac) != trim(col[2]) || macStr(s.bssid) != trim(col[3]) ||
                s.ch != atoi(col[4].c_str()) || s.rssi != atoi(col[5].c_str()) || ssid != s.ssid) {
                printf("row %d (%s): mac %s bssid %s ch %d rssi %d ssid [%s]\n", rows, kind.c_str(),
                       macStr(s.mac).c_str(), macStr(s.bssid).c_str(), s.ch, s.rssi, s.ssid);
                assert(false);
            }
        }
        rows++;
    }
    assert(rows == 18);
}

static void test_json_ssid_escape() {
    char out[64];
    capJsonStr("\"a\\b<img>\x07", out, sizeof(out));
    assert(std::string(out) == "\\\"a\\\\b<img>?");
    char ff[33];
    memset(ff, 0xFF, 32); ff[32] = 0;
    capJsonStr(ff, out, sizeof(out));
    assert(std::string(out) == std::string(32, '?'));
    char small[10];
    memset(small, 'Z', sizeof(small));
    size_t n = capJsonStr("\"\"\"\"\"\"\"\"", small, sizeof(small));
    assert(n < sizeof(small) && small[n] == 0 && strlen(small) == n);
    assert(n % 2 == 0);   // never splits an escape pair
}

static void test_mix_bucket() {
    for (int k = 0; k < CK_COUNT; k++) assert(capMixBucket((uint8_t)k) <= 4);
    assert(capMixBucket(CK_BLE) == 4);
    assert(capMixBucket(CK_EAPOL) == 2);
    assert(capMixBucket(CK_BEACON) == 0);
    assert(capMixBucket(CK_PROBE_RESP) == 1);
    assert(capMixBucket(CK_DEAUTH) == 3);
}

static void test_kind_order() {
    assert(CK_BLE == 15 && CK_COUNT == 16 && CK_EAPOL == 11);
}

// Reservoir sampling: every record of the second has an equal chance of being
// one of the CAP_SAMPLES lines (the old sampler kept the start of each second,
// so a focused AP's beacon burst hid its clients' data frames).
static void test_reservoir() {
    // The first `size` records fill the slots in order.
    for (uint32_t n = 1; n <= 5; n++) assert(capReservoirSlot(n, 12345, 5) == (int)n - 1);
    // After that: slot r % n when it lands inside, else dropped.
    assert(capReservoirSlot(10, 3, 5) == 3);
    assert(capReservoirSlot(10, 7, 5) == -1);
    // Uniform: of 1000 records, the second half should hold about half the slots.
    srand(7);
    long late = 0;
    const int trials = 2000;
    for (int t = 0; t < trials; t++) {
        int slot_from[5] = {0};
        for (uint32_t n = 1; n <= 1000; n++) {
            int j = capReservoirSlot(n, (uint32_t)rand() * 32768u + (uint32_t)rand(), 5);
            if (j >= 0) slot_from[j] = (int)n;
        }
        for (int j = 0; j < 5; j++) if (slot_from[j] > 500) late++;
    }
    double frac = (double)late / (trials * 5);
    if (frac < 0.45 || frac > 0.55) { printf("reservoir: late fraction %.3f\n", frac); assert(false); }
}

int main() {
    test_reservoir();
    test_golden();
    test_json_ssid_escape();
    test_mix_bucket();
    test_kind_order();
    printf("capture_summary_test: all passed\n");
    return 0;
}
