// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
//
// One-line summaries of capture records, for the Site Survey live screen.
// A card capture never reaches the phone raw, so the board summarizes a sample
// of it (mode_capture.cpp's drain task); a USB capture does reach the phone, and
// app.js's capSummarize() does the same job there. Both are held to
// firmware/test/capture_golden.txt so they cannot drift.
//
// Pure functions, <stdint.h>/<string.h>/<stddef.h> only: the host g++ test
// (firmware/test/capture_summary_test.cpp) runs this exact code.
//
// rec is the whole capture record as emitSlot() builds it: a 15-byte header
// ([0] radio 0 Wi-Fi / 1 BLE, [9] channel, [10] rssi int8, [13..14] capLen LE)
// then capLen payload bytes (an 802.11 frame, or BLE mac(6) + addr type + adv).
#pragma once
#include <stdint.h>
#include <string.h>
#include <stddef.h>

// The order is the wire contract: card frames send the number, and app.js's
// CAP_KINDS indexes by it (selftest pins both).
enum CapKind : uint8_t {
    CK_BEACON, CK_PROBE_REQ, CK_PROBE_RESP, CK_DATA_TO_AP, CK_DATA_FROM_AP, CK_NULL,
    CK_AUTH, CK_ASSOC, CK_DEAUTH, CK_DISASSOC, CK_ACTION, CK_EAPOL, CK_CTRL, CK_MGMT,
    CK_DATA, CK_BLE, CK_COUNT
};

struct CapSummary {
    uint8_t kind;
    uint8_t mac[6];     // the station / transmitter of interest
    uint8_t bssid[6];   // zero when there is none (ctrl, BLE)
    uint8_t ch;
    int8_t  rssi;
    char    ssid[33];   // SSID or BLE name; bytes < 0x20 and 0x7F become '?'
};

#define CAP_HDR 15
#define CAP_MAX 256

// Payload pointer + length of a sane record, or 0 for a torn one.
static inline const uint8_t* capPayload(const uint8_t* rec, size_t len, size_t* plen) {
    if (len < CAP_HDR) return 0;
    size_t capLen = rec[13] | (rec[14] << 8);
    if (capLen > CAP_MAX || CAP_HDR + capLen > len) return 0;
    if (rec[0] == 1) { if (capLen < 7) return 0; }
    else if (rec[0] == 0) { if (rec[9] == 0 || rec[9] > 177 || capLen < 10) return 0; }
    else return 0;
    *plen = capLen;
    return rec + CAP_HDR;
}

// Frame-control kind only (plus the EAPOL check). Cheap: runs on every record.
static inline int capKind(const uint8_t* rec, size_t len) {
    size_t n = 0;
    const uint8_t* p = capPayload(rec, len, &n);
    if (!p) return -1;
    if (rec[0] == 1) return CK_BLE;
    uint8_t type = (p[0] >> 2) & 3, sub = (p[0] >> 4) & 0xF;
    if (type == 1) return CK_CTRL;
    if (n < 24) return -1;
    if (type == 0) {
        switch (sub) {
            case 8:  return CK_BEACON;
            case 4:  return CK_PROBE_REQ;
            case 5:  return CK_PROBE_RESP;
            case 11: return CK_AUTH;
            case 0: case 1: case 2: case 3: return CK_ASSOC;
            case 12: return CK_DEAUTH;
            case 10: return CK_DISASSOC;
            case 13: case 14: return CK_ACTION;
            default: return CK_MGMT;
        }
    }
    if (type != 2) return CK_DATA;   // reserved type 3
    bool toDs = p[1] & 1, fromDs = p[1] & 2, prot = p[1] & 0x40;
    if (sub == 4 || sub == 12) return CK_NULL;
    size_t body = 24 + ((sub & 8) ? 2 : 0) + ((toDs && fromDs) ? 6 : 0);
    static const uint8_t EAPOL_LLC[8] = {0xAA, 0xAA, 0x03, 0x00, 0x00, 0x00, 0x88, 0x8E};
    if (!prot && n >= body + 8 && memcmp(p + body, EAPOL_LLC, 8) == 0) return CK_EAPOL;
    if (toDs && !fromDs) return CK_DATA_TO_AP;
    if (fromDs && !toDs) return CK_DATA_FROM_AP;
    return CK_DATA;
}

static inline void capCopyText(char* dst, const uint8_t* src, size_t n) {
    if (n > 32) n = 32;
    for (size_t i = 0; i < n; i++) dst[i] = (src[i] < 0x20 || src[i] == 0x7F) ? '?' : (char)src[i];
    dst[n] = 0;
}

// Full summary: addresses, channel, rssi, SSID (IE 0) or BLE name (AD 0x09/0x08).
static inline bool capSummarize(const uint8_t* rec, size_t len, CapSummary* out) {
    int k = capKind(rec, len);
    if (k < 0) return false;
    size_t n = 0;
    const uint8_t* p = capPayload(rec, len, &n);
    memset(out, 0, sizeof(*out));
    out->kind = (uint8_t)k;
    out->ch = rec[9];
    out->rssi = (int8_t)rec[10];
    if (k == CK_BLE) {
        memcpy(out->mac, p, 6);
        // Prefer the complete name (0x09) over the shortened one (0x08).
        const uint8_t* name = 0; size_t nameLen = 0;
        for (size_t i = 7; i + 1 < n;) {
            size_t l = p[i];
            if (l == 0 || i + 1 + l > n) break;
            uint8_t t = p[i + 1];
            if (t == 0x09 || (t == 0x08 && !name)) { name = p + i + 2; nameLen = l - 1; }
            i += 1 + l;
        }
        if (name) capCopyText(out->ssid, name, nameLen);
        return true;
    }
    if (k == CK_CTRL) { memcpy(out->mac, p + 4, 6); return true; }
    const uint8_t *a1 = p + 4, *a2 = p + 10, *a3 = p + 16;
    if ((p[0] & 0x0C) == 0x08) {   // data
        bool fromDs = p[1] & 2, toDs = p[1] & 1;
        if (fromDs && !toDs) { memcpy(out->mac, a1, 6); memcpy(out->bssid, a2, 6); }
        else if (toDs && !fromDs) { memcpy(out->mac, a2, 6); memcpy(out->bssid, a1, 6); }
        else { memcpy(out->mac, a2, 6); memcpy(out->bssid, a3, 6); }
        return true;
    }
    memcpy(out->mac, a2, 6);
    memcpy(out->bssid, a3, 6);
    size_t i = k == CK_BEACON || k == CK_PROBE_RESP ? 36 : k == CK_PROBE_REQ ? 24 : n;
    // An AP's channel is its own DS Parameter Set (IE 3), not the tuned one:
    // a 2.4 GHz AP on 6 is heard while tuned to 4-8, and Lock would park wrong.
    bool gotSsid = false;
    while (i + 2 <= n) {
        size_t l = p[i + 1];
        if (i + 2 + l > n) break;
        if (p[i] == 0 && !gotSsid) {
            gotSsid = true;
            bool zero = true;
            for (size_t j = 0; j < l; j++) if (p[i + 2 + j]) zero = false;
            if (!zero) capCopyText(out->ssid, p + i + 2, l);   // all-zero = hidden
        } else if (p[i] == 3 && l == 1 && k != CK_PROBE_REQ && p[i + 2]) {
            out->ch = p[i + 2];
        }
        i += 2 + l;
    }
    return true;
}

// 0 beacon, 1 probe, 2 data, 3 mgmt/ctrl, 4 BLE -- the live screen's mix bar.
static inline uint8_t capMixBucket(uint8_t kind) {
    switch (kind) {
        case CK_BEACON: return 0;
        case CK_PROBE_REQ: case CK_PROBE_RESP: return 1;
        case CK_DATA_TO_AP: case CK_DATA_FROM_AP: case CK_NULL: case CK_EAPOL: case CK_DATA: return 2;
        case CK_BLE: return 4;
        default: return 3;
    }
}

// JSON string body (no quotes) for an SSID / name: '"' and '\' escaped, bytes
// < 0x20 or >= 0x7F become '?' (so UTF-8 SSIDs arrive as '?'s; the app shows the
// real name over USB). Always NUL-terminated; truncates, never splits an escape.
static inline size_t capJsonStr(const char* in, char* out, size_t outSz) {
    size_t o = 0;
    if (!outSz) return 0;
    for (; *in; in++) {
        uint8_t c = (uint8_t)*in;
        bool esc = c == '"' || c == '\\';
        if (o + (esc ? 2 : 1) >= outSz) break;
        if (esc) { out[o++] = '\\'; out[o++] = (char)c; }
        else out[o++] = (c < 0x20 || c >= 0x7F) ? '?' : (char)c;
    }
    out[o] = 0;
    return o;
}

// Reservoir sampling (Algorithm R): the n-th candidate of this second (1-based)
// takes slot n-1 while the slots fill, then slot r % n if that lands inside,
// else it is dropped. Every candidate ends up kept with equal chance size/n.
// r is any uniform 32-bit random number (esp_random() on the board).
static inline int capReservoirSlot(uint32_t n, uint32_t r, int size) {
    if (n == 0) return -1;
    if (n <= (uint32_t)size) return (int)n - 1;
    uint32_t j = r % n;
    return j < (uint32_t)size ? (int)j : -1;
}
