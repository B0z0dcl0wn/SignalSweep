// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

#include "mode_watchers_watch.h"
#include "ble_serial.h"
#include <NimBLEDevice.h>
#include <NimBLEScan.h>
#include <NimBLEAdvertisedDevice.h>
#include <WiFi.h>
#include <esp_wifi.h>
// The S3 ROM exports tinfl_decompress (esp32s3.rom.ld), so we gunzip a compressed
// pwngrid advertisement for free. The C5 ROM (IDF 5.x) dropped miniz, so there is
// no rom/miniz.h there.
#if defined(CONFIG_IDF_TARGET_ESP32C5)
  // Vendor the MIT tinfl (inflate only) -- one-way compatible into GPL-3.0,
  // header intact. Same symbols the S3 gets from ROM, so the gzip code below
  // is identical on both boards.
  #include "vendor/miniz_tinfl.h"
  #define PWN_HAS_GUNZIP 1
#else
  #include "rom/miniz.h"
  #define PWN_HAS_GUNZIP 1
#endif
#include "alert_log.h"
#include "sd_log.h"
#include "crash_report.h"
#include <ArduinoJson.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <esp_log.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <vector>
#include "attack_detectors.h"
#include "axon_checks.h"
#include "tracker_checks.h"
#include "follow_detect.h"
#include <algorithm>
#include "hardware_manager.h"
#include "battery.h"
#include "capabilities.h"
#include "mode_manager.h"
#include "c5_radio.h"
extern "C" {
#include "opendroneid.h"
#include "odid_wifi.h"
}

#if CONFIG_IDF_TARGET_ESP32C5
// NimBLE-Arduino 2.x hands scan results out as const; 1.x (the S3) does not.
// A macro rather than a typedef so the S3's preprocessed source stays
// token-identical (the S3 byte-identical gate).
#define SWEEP_ADV const NimBLEAdvertisedDevice
#else
#define SWEEP_ADV NimBLEAdvertisedDevice
#endif

static const char *TAG = "WatchersWatch";
static const char *SIG_FILE_PATH = "/data/signatures.json";

// Bump whenever the DEFAULT rule set changes meaningfully. The file lives on
// LittleFS and survives a firmware flash, so without this an already-deployed
// device keeps its old rules for ever — which is how the purged Espressif /
// unassigned / locally-administered OUIs would have quietly stayed in service
// on every board that had already booted once.
//   v2: removed a4:cf:12 + 3c:71:bf (Espressif, i.e. this very board's vendor
//       block), cc:cc:cc (unassigned), 82:6b:f2 (locally-administered).
//   v3: removed mfg_id 0x01 ("Flock XUNTONG"). 0x0001 is Nokia's assigned
//       Bluetooth Company ID; on the bench it matched Govee bulbs.
//   v4: added Tracker category (Tile / Samsung SmartTag service UUIDs). AirTag
//       "offline finding" is matched in code, not here (needs a payload type
//       byte the rule schema can't express). Feeds the Tracker buzzer word.
//   v5: removed the Raven rules — device names "raven"/"penguin" and service
//       UUIDs 3100/3200/3300/3400/3500. Both scored at or above CONF_ALERT_MIN
//       (W_NAME/W_UUID = 70), so a single one could fire the buzzer on its own,
//       and both are far too generic to carry that: "raven" and "penguin" are
//       ordinary product words matched as substrings, and a four-hex-digit UUID
//       is substring-matched against every UUID a device advertises. Same
//       failure shape as the mfg 0x01 rule that labelled Govee bulbs "Flock".
//   v6: added 14:b5:cd (upstream's 2026-07-16 addition) and removed f8:a2:d6,
//       which @NitekryDPaul field-demoted in that same revision — it hits a Sony
//       Media Player, not a Flock device. Same class of false positive as the
//       Espressif prefixes purged at v2 and the mfg 0x01 rule purged at v3.
//   v7: removed the standalone mfg 0x09C8 (XUNTONG) rule. At W_MFG it did not
//       beep alone, but it listed any 0x09C8 device as Flock. The Flock battery
//       ("Penguin") is now matched in code (blePenguin), which demands 0x09C8
//       PLUS a serial, or the full "Penguin-<10 digits>" name.
//   v8: label-only OUI hints for Genetec (AutoVu/Sharp ALPR) and Ubicquia
//       (streetlight camera/sensor nodes). OUI-only, so they never beep.
//   v9: SquachWatch-CYD extraction (registry-checked). Registered-maker OUIs
//       (b4:1e:52 Flock, d4:11:d6 ShotSpotter, 00:25:df Axon) list at 60
//       without beeping; Axon body-cam pairing SSIDs; smart glasses route to
//       body cam -- Ray-Ban/Oakley Meta requires Luxottica 0x0D53 AND fd5f
//       together (either alone also appears on other hardware), Snap 0x03C2
//       alone is fine; label-only
//       Motorola Solutions / Verkada / Avigilon Alta / Axis; the three
//       "Sierra" OUIs were Fiberblaze, Bitworks and unregistered -- replaced
//       with the six blocks the IEEE gives Sierra Wireless.
//   v10: Attack gear (SquachWatch-CYD values, registry-checked): Flipper Zero
//        service UUIDs 3081/3082/3083 (80), Flipper Devices company ID
//        0x0E29 and OUI 0c:fa:22 (70), a "flipper" name (60, listed only),
//        the STM32WB-derived 80:e1:26/27 addresses a Flipper Zero uses (60),
//        Pineapple_ management AP SSID (70) and the ESP deauther's "pwned"
//        SSID (60). All "Hacking gear", matched only while Attack is on.
//   v11: Flock's solar battery GATT services as exact 128-bit UUIDs (80):
//        auth e8ccbb38-... and safety 20c944c1-..., from the Flock firmware
//        dump. The first 128-bit UUID rules in the defaults.
//   v12: OUI-Spy's mode-selector AP, SSID prefix "oui-spy" (70, Hacking
//        gear). Its MAC is random per boot, so the default name is the only
//        handle; a renamed board is not caught.
//   v13: OUI-Spy's mode APs: "snoopuntothem" (Detector), "foxhunter"
//        (Foxhunter), "ouispy-" (PCAP + BLE Sniff), all 70, Hacking gear.
//   v14: Axon OUI 00:25:df raised 60 -> 70, so it beeps alone. Axon gear is
//        police gear; two of its 5 GHz APs at a traffic stop stayed silent.
//   v15: same rule for Flock's registered block b4:1e:52 and SoundThinking
//        d4:11:d6 (60 -> 70): no consumer owns either company's hardware.
//   v16: same test for the registry hints. Beep (70): Genetec (now "Genetec
//        ALPR"), Neology, WatchGuard Video, Digital Ally. List only (60):
//        Motorola Solutions (+2 prefixes), Verkada, Avigilon Alta, Axis
//        (+2), Ubicquia. Fleet routers stay at 30.
//   v17: attack-firmware default SSIDs, each read from the tool's own source
//        (70, Hacking gear): Bruce "BruceNet", GhostESP "GhostNet", Marauder's
//        updater "MarauderOTA", and the beacon-spam lists "01 Never gonna give
//        you up" (Marauder + Bruce Rick Roll) and "Yell BRUCE for Password".
//   v18: upstream review 2026-10-19 (SquachWatch-CYD, OUI-Spy AXEOFF,
//        Fieldwatch; every ID registry-checked). Removed Flipper Devices
//        0x0E29 + 0c:fa:22: they are the BUSY Bar desk sign's, and real
//        Zeros send neither. Added: Axon company 0x034D + UUIDs fc81/fe6b,
//        BodyWorn / Wolfcom / Reveal Media / FirstVu body-cam names, Flock's
//        "Flock Camera" hotspot SSID and "FS Ext Battery" name, Iteris
//        (BlueTOAD) + BLIP Systems roadside Bluetooth sensors, Tile fd84,
//        Chipolo, the DULT unwanted-tracker UUID fcb2, Meta glasses 0x01AB
//        AND fd5f, Meta feb7/feb8 (listed only), Snap fe45, Vuzix 0x060C,
//        PorkChop's "PORKCHOP" web-remote AP. UUID rules now also match
//        service data.
//   v19: second pass, 14 more upstreams (alpr_detector, all-cameras-are-beacons,
//        FlipDeFlock, Bruce, GhostESP...), every prefix checked against the
//        IEEE MA-L/MA-M/MA-S/IAB files and every 16-bit UUID against the SIG.
//        Removed: fe6d (the SIG gives it to the University of Tokyo, not
//        Axon), and the feed / fd5a UUID-list tracker rules (Skullcandy
//        headsets advertise FEED; bleTrackerNetwork already scores Tile and
//        SmartTag service data at 80). Added police vendors: body cams
//        (Utility, VIEVU, Digital Barriers, Zepcam, PRO-VISION, L-3
//        Mobile-Vision), plate readers (Redflex, ELSAG, Perceptics, Ekin,
//        Genetec IAB) and radar / lightbars (Applied Concepts-Stalker, Kustom,
//        Decatur, Federal Signal) at 70; Jenoptik, Kapsch, Elsag Datamat,
//        Selex ES, Havis, Gamber-Johnson, public-safety radio makers, police
//        drone makers and Motorola Solutions' BLE IDs at 60. Raven 3100-3500
//        back, exact-match, at 60. Glasses names + the HeyCyan UUID at 60.
//        Bruce and GhostESP default SSIDs / BLE names (Attack only).
//   v20: "Flock BLE Name" no longer beeps alone: "flock" and "pigvision"
//        drop to 60, and "fs_" is gone (any name containing it, the BLE
//        twin of "Chiefs_Guest"; bleFlockFsName covers FS-<hex> properly).
//   v21: speed / red-light camera makers from wardrive-go, IEEE-checked:
//        Sensys Traffic 00:22:9f and Gatsometer 00:18:29 at 70, filed like
//        Redflex. (Sensys Traffic AB, now Sensys Gatso -- not Sensys
//        Networks, the US road-sensor company.) Flipper Zero UUID rules
//        name the case colour: 3081 black, 3082 white, 3083 transparent.
//   v22: IEEE-checked. Fusus (Axon's real-time crime center hubs) MA-M blocks
//        84:b3:86:5 and 7c:83:34:4 at 70, filed so they route to the Cameras
//        tab (from OVERWATCH). Cradlepoint's second block 00:e0:1c, same weight
//        as 00:30:44. Luxottica Tristar 80:aa:1c and 38:47:12, the maker of
//        Ray-Ban / Oakley Meta glasses, listed at 60 (from ouispy-detector).
//   v23: upstream scan 2026-11-09. Fixes: 0x034D no longer flags IDO /
//        VeryFit watches that put their own address in the payload
//        (bleTaserIdSquatter, from RF Sentinel, GPL-3.0); a bare fe6c lists
//        at 60 and only fe6c service data with a serial beeps (bleAxonSignal),
//        AxonCadabra's X87002FP4 excluded (OVERWATCH, BSD-3); Wi-Fi Remote ID
//        on Parrot's 90:3A:E6 requires vendor type 0x0D. Added Raven
//        3101/3102 (60). RF Sentinel's ~110 registry-only prefixes were
//        reviewed and NOT added: no field sighting, and most of that gear
//        never transmits Wi-Fi or BLE.
//   v24: upstream scan 2026-11-23. PRO-VISION 9c:83:bf drops to 60, All tab
//        only (school-bus false positives, datafx/le_detector_c5). Axon's
//        second advert tag METROPOLISDEVICE joins BWCDEVICE in bleAxonBwc
//        (two field captures, soyboitech/beacons). PorkChop BACON beacons
//        (vendor IE 50:52:4B type 0x01) are a built-in Attack detector.
//   v25: upstream scans 2026-11-09 and 11-16, including the three v24 had
//        promised. Built-in beacon detectors, neither decoded: the DJI
//        DroneID vendor IE 26:37:12 (60, Drone; Fieldwatch, Kismet) and the
//        French drone beacon IE 6A:5C:35 type 0x01 (W_DRONE; RF Sentinel).
//        Find My adverts are named from the status byte (AirGuard): AirTag
//        and third-party tags stay trackers, AirPods and other Apple devices
//        list at 60. Attack gear: Flipper 3080, the GhostLink bridge UUID
//        (60), nyanBOX's UUID, eaphammer / WiFi-Pumpkin 3 default BSSIDs,
//        the blackmagic / O.MG / Nugget AP / wifiduck / Evil Crow RF v2 /
//        NEMO Free WiFi APs (OVERWATCH, BSD-3, values only), GhostESP's
//        unnumbered Rick Roll lines (60). Snap 98:a4:0e lists at 60.
//   v26: upstream scan 2026-12-07. The DULT fcb2 UUID rule is gone: the IETF
//        draft lets a tag send fcb2 next to its owner with a near-owner bit
//        set. bleDultState() reads it: clear = "Unwanted-tracker alert
//        (DULT)" at W_TRACKER, set or too short = listed at 60.
//   v27: upstream scan 2026-11-30. Invoxia GPS trackers by name (LWT + 3
//        digits + _, 60, built in; RF Sentinel field capture). fe04 renamed
//        "Motorola Solutions device (Openpath door access?)". FA:0B:BC Remote
//        ID is decoded only for vendor type 0x0D (China's 0xF0 lists).
//   v28: upstream scan 2026-12-28. Dropped Samsung 48:27:ea from flockOuis[]
//        and Genetec 00:0a:b1 (GENETEC Corp of Japan, not Genetec Inc); renamed
//        the 00:14:7b rule "Iteris roadside sensor" (BlueTOAD is TrafficCast's).
#define SIG_SCHEMA_VERSION 28

static SemaphoreHandle_t watchersMutex = NULL;
static bool watchersRunning = false;
static std::vector<WatcherSignature> loadedSignatures;
static std::vector<WatcherTargetInfo> trackedTargets;
static TaskHandle_t watchersTaskHandle = NULL;

// Hunt: the one opt-in behaviour change on an otherwise always-on detector.
// While a MAC is hunted, its RSSI drives the Geiger clicker so you can walk a
// planted tracker down by ear. Everything else keeps detecting and beeping
// normally — this is a single variable, not a mode: no queue, no NVS, no
// selector, none of the state machine the last pass deleted.
// Persisted. The whole point of hunting is to unplug the board from the laptop,
// put it on a USB battery, and walk away from the phone — which is a power
// cycle. A lock that evaporated on reboot could only ever be used while
// tethered to the thing you were trying to walk away from.
static String huntMac = "";
// Ring is requested from the BLE write callback but performed on the 1 Hz task:
// a GATT connect must not run on the NimBLE callback stack, and it has to stop
// the scan first.
static String pendingRingMac = "";

// Foxhunt / "filter off": report every tracked device, not just signature
// matches. This is the old Beacon Bandit behaviour — turn the filter off, find
// something interesting, lock it, walk it down — and it is the one case where
// the reported list deliberately ignores CONF_LIST_MIN.
//
// It must never touch the ALERT gate. CONF_ALERT_MIN still governs the buzzer,
// so foxhunting shows you every phone in the room without beeping at any of
// them. Reporting everything is cheap; beeping at everything is the failure
// mode this whole design exists to avoid.
//
// Persisted, like everything else the operator sets. The extra payload only
// costs anything while a phone is subscribed — sendBleSerial() returns early
// with no client — so the earlier "always boot quiet" argument was protecting
// a budget that isn't being spent when nobody is listening.
static bool scanAll = false;
// Attack-gear detection (pwnagotchi, and later deauth/karma). Off by default:
// it is attack-adjacent and, unlike a signature match, some of its detectors
// are rate-based and prone to false alarms in busy places. Persisted, echoed.
static bool attackDetect = false;

// Rules filed under this category (Flipper, Pineapple, deauther SSIDs) are
// matched only while Attack is on; the pwnagotchi detector uses it too.
#define HACKING_GEAR_CATEGORY "Hacking gear"

// True while a rule must be skipped: it is attack gear and the operator has
// Attack off. Read live on every advert/frame, so flipping the toggle takes
// effect immediately. A plain bool read: safe in the radio callbacks.
static inline bool ruleGatedOff(const WatcherSignature& sig) {
    return !attackDetect && sig.category == HACKING_GEAR_CATEGORY;
}

// Per-device Ignore (idea from SquachWatch-CYD). MAC + the AlertCategory it
// sounded as, so the list still says what it was after the device is gone.
// Guarded by watchersMutex: read from noteAlertForTarget() (always called with
// it held), written by the command handlers on the NimBLE host task.
struct IgnoreEntry { uint8_t mac[6]; uint8_t cat; };
static_assert(sizeof(IgnoreEntry) == 7, "IgnoreEntry must be 7 bytes -- the NVS blob length check in restoreWatchersState() depends on it");
static IgnoreEntry ignoreList[IGNORE_MAX];
static uint8_t ignoreCount = 0;

// Caller holds watchersMutex. Bytes already parsed -- no re-parse per check.
static bool isIgnoredBytesLocked(const uint8_t m[6]) {
    for (uint8_t i = 0; i < ignoreCount; i++)
        if (memcmp(ignoreList[i].mac, m, 6) == 0) return true;
    return false;
}

// Caller holds watchersMutex.
static bool isIgnoredLocked(const String& mac) {
    if (ignoreCount == 0) return false;
    uint8_t m[6];
    if (!alertLogParseMac(mac.c_str(), m)) return false;
    return isIgnoredBytesLocked(m);
}

// Whether the clicker is currently sounding. Tracked separately from huntMac so
// the hunt can stay armed while the target is out of earshot.
static bool huntAudible = false;

// Hunting a Wi-Fi device needs two things the BLE path gets for free.
//
// First, the RSSI cannot be handed to the clicker from the promiscuous
// callback: updateGeigerRssi() takes the hardware mutex, and that callback must
// never block. So the sample is parked in a volatile here and the 1 Hz task
// applies it.
//
// Second, and more importantly, the channel hopper means we only hear a given
// access point while parked on its channel -- roughly one dwell in thirteen.
// That is fine for sweeping and useless for walking a signal down, so while a
// Wi-Fi target is being hunted the hopper stops and stays on its channel.
static volatile int huntWifiRssi = 0;
static volatile uint32_t huntWifiRssiMs = 0;
static volatile int huntChannel = 0;
// A Wi-Fi hunt holds the BLE scan off (see the 1 Hz task). Only that task
// writes it; performRing() reads it so a ring does not restart the scan.
static bool huntPausedBle = false;
// Operator's channel lock ({"chan":N}, 0 = sweep). Parks the hopper like a
// Wi-Fi hunt does, so every frame on that channel is heard -- an idle camera's
// keepalives in seconds instead of one dwell in twenty-odd. TRANSIENT on
// purpose: a board wired into a car that booted locked would be deaf to every
// other channel with nothing on it to say so. Echoed as "lock" in the push so
// the app's banner paints from the device. A hunt with a known channel wins.
static volatile uint8_t lockChannel = 0;
#if CONFIG_IDF_TARGET_ESP32C5
// Which Wi-Fi band(s) the hopper covers (SweepBand). Written by setBand() on the
// command path, read by the hop task each dwell -- a byte, so volatile suffices.
static volatile uint8_t sweepBand = BAND_BOTH;
uint8_t getBand() { return sweepBand; }
#endif
// Set by the promiscuous callback on any Remote ID frame; the hopper reads and
// clears it to grant that channel one extra dwell.
static volatile bool odidHeard = false;

// Freshest RSSI for the hunted target, from whichever radio heard it. Written
// from both callbacks (volatile only -- the promiscuous handler must not take a
// mutex) and read by the 4 Hz hunt frame, which is what keeps the phone's meter
// in step with the clicker instead of a second behind it.
static volatile int      huntLastRssi = 0;
static volatile uint32_t huntLastRssiMs = 0;
/**
 * @brief Ensure /data/signatures.json exists on LittleFS, creating default rules if missing
 */
static void ensureSignaturesFileExists() {
    // Regenerate a file written by an older default rule set.
    if (LittleFS.exists(SIG_FILE_PATH)) {
        int fileVersion = 0;
        File existing = LittleFS.open(SIG_FILE_PATH, "r");
        if (existing) {
            // Filtered: only "version" is kept, so the probe never holds a
            // second copy of the whole rule set (C5 internal heap, see below).
            JsonDocument filter, probe;
            filter["version"] = true;
            if (!deserializeJson(probe, existing, DeserializationOption::Filter(filter))) {
                fileVersion = probe["version"] | 0;
            }
            existing.close();
        }
        if (fileVersion < SIG_SCHEMA_VERSION) {
            ESP_LOGW(TAG, "signatures.json is v%d, defaults are v%d — regenerating.",
                     fileVersion, SIG_SCHEMA_VERSION);
            LittleFS.remove(SIG_FILE_PATH);
        }
    }

    if (!LittleFS.exists(SIG_FILE_PATH)) {
        ESP_LOGI(TAG, "%s not found. Creating default signatures file...", SIG_FILE_PATH);
        if (!LittleFS.exists("/data")) {
            LittleFS.mkdir("/data");
        }
        File file = LittleFS.open(SIG_FILE_PATH, "w");
        if (file) {
            JsonDocument doc;
            doc["version"] = SIG_SCHEMA_VERSION;
            JsonArray sigs = doc["signatures"].to<JsonArray>();

            auto addRule = [&](const char* name, const char* cat, const char* oui, const char* mfg,
                               const char* dev, const char* uuid, int weight = 0, const char* ssid = "") {
                JsonObject s = sigs.add<JsonObject>();
                s["name"] = name;
                s["category"] = cat;
                // Matchers are written only when set (the loader and the app
                // read a missing one as empty): six empty strings per rule were
                // half the CMD:SIGS reply, which holds the BLE link while it sends.
                if (oui[0]) s["oui"] = oui;
                if (mfg[0]) s["mfg_id"] = mfg;
                if (dev[0]) s["device_name"] = dev;
                if (uuid[0]) s["service_uuid"] = uuid;
                if (weight > 0) s["weight"] = weight;
                if (ssid[0]) s["ssid_prefix"] = ssid;
            };

            // Flock Safety OUI prefixes.
            //
            // This list is not ours. It is the promiscuous-mode set compiled by
            // OrdoOuroborous / @NitekryDPaul (https://github.com/nitekry) and
            // circulated as the "GoFlockYourself" extended OUIs. Compiling it
            // meant physically finding cameras and confirming their prefixes.
            // Everything this detector knows about Flock hardware, it knows
            // because of that work. See CREDITS.md.
            //
            // Four entries from that original list are deliberately absent
            // here, because they cannot mean "Flock" and only generate false
            // positives:
            //   a4:cf:12, 3c:71:bf  Espressif — this board's own vendor block,
            //                       so every ESP32 in range matched. Upstream
            //                       itself flags a4:cf:12 as low confidence.
            //   cc:cc:cc            not an assigned OUI at all.
            //   82:6b:f2            locally-administered bit set (0x02) — that
            //                       is a randomized-MAC prefix, i.e. phones.
            //                       Upstream keeps it deliberately (it is
            //                       DeFlockJoplin's 12th camera) and warns
            //                       against filtering it; we cannot, because
            //                       loadWatchersSignatures() rejects
            //                       locally-administered prefixes at load time
            //                       so a pushed rule set can't reintroduce
            //                       them. Accepted cost: we miss that camera.
            //
            // f8:a2:d6 was dropped at v6 — upstream field-demoted it in the
            // 2026-07-16 revision after it was observed hitting a Sony Media
            // Player. 14:b5:cd was added in that same revision.
            // b8:35:32 stays, annotated (it is the community's published
            // list): not in the IEEE registry. 48:27:ea (Samsung TVs/phones)
            // was dropped 2026-12-28 -- upstream removed it 2026-12-24 and it is
            // not among the 803 published Flock networks.
            const char* flockOuis[] = {
                "70:c9:4e", "3c:91:80", "d8:f3:bc", "80:30:49", "b8:35:32",
                "14:5a:fc", "74:4c:a1", "08:3a:88", "9c:2f:9d", "c0:35:32", "94:08:53",
                "e4:aa:ea", "f4:6a:dd", "24:b2:b9", "00:f4:8d", "d0:39:57",
                "e8:d0:fc", "e0:4f:43", "b8:1e:a4", "70:08:94", "58:8e:81", "ec:1b:bd",
                "58:00:e3", "90:35:ea", "5c:93:a2", "64:6e:69", "14:b5:cd",
                "04:0d:84", "1c:34:f1", "38:5b:44", "94:34:69",
                "b4:e3:f9", "f0:82:c0", "e0:0a:f6"
            };
            for (const char* oui : flockOuis) {
                addRule("Flock Safety MAC", "Flock Safety", oui, "", "", "");
            }
            // The one block the IEEE registers to Flock Safety itself. Beeps on
            // its own (70, v15): no consumer owns Flock hardware, so the address
            // alone is enough. The category keeps flockOui true, so the probe
            // path still sees it. (The flockOuis[] loop above stays at W_OUI:
            // those prefixes are shared with consumer Wi-Fi modules.)
            addRule("Flock Safety MAC (registered block)", "Flock Safety", "b4:1e:52", "", "", "", 70);

            // SoundThinking / ShotSpotter: sells only to police and cities, so
            // its registered address beeps alone (70, v15).
            addRule("SoundThinking", "SoundThinking", "d4:11:d6", "", "", "", 70);

            // Fusus: real-time crime center hubs, sold to police and the
            // businesses feeding them. No consumer owns one, so it beeps alone
            // (70, v22). MA-M sub-blocks, checked in the IEEE file by hand.
            addRule("Fusus device", "Fusus", "84:b3:86:5", "", "", "", 70);
            addRule("Fusus device", "Fusus", "7c:83:34:4", "", "", "", 70);

            // NOTE: the Raven service-UUID rules (3100/3200/3300/3400/3500)
            // were removed at v5, when service_uuid was substring-matched
            // against every UUID a device advertises, so a four-hex-digit
            // needle hit constantly — and at W_UUID (70) a single hit was
            // enough to beep. service_uuid is exact-matched now (uuidMatches),
            // but a UUID rule still has to be specific enough to stand alone,
            // because that is exactly what CONF_ALERT_MIN lets it do.

            // Flock's solar battery ("Penguin") GATT services, from the Flock
            // camera firmware dump (the Flock-You project, MIT; also in
            // SquachWatch-CYD). Full 128-bit, Flock's own -- exact-matched, so
            // nothing else carries them. The battery only shows these if its
            // link to the camera has dropped (the camera holds it open): 0 in
            // 173 captures so far. A sighting is a Flock pole, so it beeps.
            // v19: back, at 60 (listed, never beeps alone). Exact match fixed
            // the v5 problem; the values are field captures of Raven units
            // (all-cameras-are-beacons, Flock-You), not a registry.
            // v23: 3101 and 3102 (both GPS, like 3100), from RF Sentinel
            // (CIS-C0/RFSentinel 843c738, SignatureEngine.kt:73, GPL-3.0), which
            // credits an all-cameras-are-beacons field capture.
            for (const char* u : {"3100", "3101", "3102", "3200", "3300", "3400", "3500"})
                addRule("Flock Raven service UUID", "Flock Safety", "", "", "", u, 60);

            addRule("Flock battery (auth service)", "Flock Safety", "", "", "",
                    "e8ccbb38-9532-46a8-9fe5-1814df172e6f", 80);
            addRule("Flock battery (safety service)", "Flock Safety", "", "", "",
                    "20c944c1-add2-42d7-a638-967ee9a26ff6", 80);

            // Device Name Keywords. "raven" and "penguin" were dropped at v5:
            // ordinary words, matched as substrings, scoring W_NAME (70) — i.e.
            // self-sufficient to sound the alarm on someone's bluetooth speaker.
            // v20: substrings anyone can type, so listed, not beeped; "fs_"
            // dropped (bleFlockFsName matches the real FS-<hex> form).
            addRule("Flock BLE Name", "Flock Safety", "", "", "flock", "", 60);
            addRule("Flock BLE Name", "Flock Safety", "", "", "pigvision", "", 60);
            // Flock's external battery by name, and a camera's own hotspot,
            // "Flock Camera net." (Flock-You issue #43), which the 12-char
            // "Flock-XXXXXX" check misses. "FS-<hex>" names are matched in
            // code (bleFlockFsName).
            addRule("Flock external battery", "Flock Safety", "", "", "fs ext battery", "");
            addRule("Flock camera hotspot", "Flock Safety", "", "", "", "", 0, "Flock Camera");
            
            // NOTE: a rule matching manufacturer ID 0x01 was removed here.
            // Bluetooth Company ID 0x0001 is Nokia's, not Flock's, and once the
            // signature file actually started loading it immediately labelled
            // Govee smart bulbs as "Flock Safety / Likely" on the bench. Same
            // class of junk as the Espressif OUIs above.

            // Pre-existing SignalSweep Rules
            // 00:25:df is registered to Axon Enterprise. Axon makes more than
            // body cams (Tasers, docks, in-car Fleet, Signal units), so the
            // name says "device" -- but nearly all of it is police gear, so it
            // beeps on the OUI alone (70, v14). Field 2026-10-12: two Axon
            // 5 GHz APs at a traffic stop listed at 60 and stayed silent.
            addRule("Axon Enterprise device", "Axon", "00:25:df", "", "", "", 70);
            // Body cams broadcast these while pairing (Axon's own admin docs).
            // Vendor-documented, so they beep at the default W_WIFI_SSID (80).
            addRule("Axon Body 2 camera (pairing)", "Axon", "", "", "", "", 0, "AB2-");
            addRule("Axon Body 3 camera (pairing)", "Axon", "", "", "", "", 0, "AB3-");
            addRule("Axon Body 4 camera (pairing)", "Axon", "", "", "", "", 0, "AB4-");
            addRule("Axon device hotspot", "Axon", "", "", "", "", 0, "AXON-");
            // fe6c is TASER International's member UUID. Until v23 it beeped
            // as "Axon Signal System" on the bare UUID, which any replay tool
            // or phone app can advertise. Now the bare UUID lists (60) and
            // names only what it proves; fe6c service data carrying a serial
            // (the Signal trigger layout) beeps in code (bleAxonSignal), and
            // AxonCadabra's replayed serial X87002FP4 is excluded there and
            // in the matcher (OVERWATCH, BSD-3).
            addRule("Axon service UUID (fe6c)", "Axon", "", "", "", "fe6c", 60);
            // fe6d was here too until v19: the SIG registers it to the
            // University of Tokyo.
            // TASER International (= Axon) company ID and Axon's other two
            // SIG UUIDs (OUI-Spy AXEOFF 2026-10-09, SquachWatch-CYD). The
            // "BWCDEVICE" advert tag is matched in code (bleAxonBwc).
            // v23: IDO / VeryFit smartwatches squat on 0x034D; the matcher
            // drops those (bleTaserIdSquatter, from RF Sentinel), so the
            // rule keeps its 70 for everything else.
            addRule("Axon (TASER company ID)", "Axon", "", "0x034D", "", "", 70);
            addRule("Axon service UUID", "Axon", "", "", "", "fc81");
            addRule("Axon service UUID", "Axon", "", "", "", "fe6b");
            // Other police body cams, by the names their gear advertises
            // (Fieldwatch catalog; BodyWorn is Utility Inc.'s activation remote,
            // field-captured). Specific product names, so they beep (W_NAME).
            addRule("Utility BodyWorn body cam", "BodyWorn body cam", "", "", "bodyworn", "");
            addRule("Wolfcom body cam", "Wolfcom body cam", "", "", "wolfcom", "");
            addRule("Reveal Media body cam", "Reveal Media body cam", "", "", "reveal media", "");
            addRule("Digital Ally FirstVu body cam", "Digital Ally body cam", "", "", "firstvu", "");
            addRule("Cradlepoint Router", "Fleet / Infrastructure", "00:30:44", "", "", "");
            addRule("Cradlepoint Router", "Fleet / Infrastructure", "00:e0:1c", "", "", "");
            addRule("Peplink Router", "Fleet / Infrastructure", "00:1a:dd", "", "", "");
            // The six MA-L blocks the IEEE registers to "Sierra Wireless, ULC".
            // The old three were Fiberblaze (00:21:b2), Bitworks (00:07:e2) and
            // an unregistered prefix (00:f0:8a).
            addRule("Sierra Wireless Infrastructure", "Fleet / Infrastructure", "00:a0:d5", "", "", "");
            addRule("Sierra Wireless Infrastructure", "Fleet / Infrastructure", "28:a3:31", "", "", "");
            addRule("Sierra Wireless Infrastructure", "Fleet / Infrastructure", "50:13:9d", "", "", "");
            addRule("Sierra Wireless Infrastructure", "Fleet / Infrastructure", "64:ce:6e", "", "", "");
            addRule("Sierra Wireless Infrastructure", "Fleet / Infrastructure", "84:db:2f", "", "", "");
            addRule("Sierra Wireless Infrastructure", "Fleet / Infrastructure", "cc:93:4a", "", "", "");

            // Surveillance vendors from the IEEE registry, mostly NOT yet heard
            // on the air (much of this gear is wired). The test since v16 is
            // "could an ordinary person own this?" (user decision 2026-10-12):
            //   - police/ALPR-only makers beep on the address alone (70);
            //   - business security makers whose beep would also mean a hotel
            //     radio or an office door reader list without beeping (60).
            // A registered prefix costs nothing if it is never heard.
            // Genetec AutoVu/Sharp are plate readers: "ALPR" routes the row to
            // the Cameras tab and the ALPR beep.
            // 00:0a:b1 dropped 2026-12-28: it is GENETEC Corporation (Japan),
            // unrelated to Genetec Inc; two upstreams exclude it (open since 12-14).
            addRule("Genetec (AutoVu / Sharp)", "Genetec ALPR", "00:bf:15", "", "", "", 70);
            addRule("Genetec (AutoVu / Sharp)", "Genetec ALPR", "0c:bf:15", "", "", "", 70);
            // Neology: plate readers and toll/registration RFID readers.
            addRule("Neology (ALPR / tolling)", "Neology ALPR", "00:17:3d", "", "", "", 70);
            // Police in-car and body cameras. WatchGuard *Video* (now Motorola),
            // never WatchGuard Technologies (00:01:21, 00:90:7f) -- that is the
            // firewall company.
            addRule("WatchGuard Video camera", "WatchGuard body cam", "00:1d:96", "", "", "", 70);
            addRule("Digital Ally camera", "Digital Ally body cam", "00:23:bd", "", "", "", 70);
            // Roadside Bluetooth travel-time sensors: they log passing phones
            // and cars by address. Road agencies own them, consumers do not.
            addRule("Iteris roadside sensor", "Roadside surveillance", "00:14:7b", "", "", "", 70);
            addRule("BLIP Systems (BlipTrack sensor)", "Roadside surveillance", "00:0e:a5", "", "", "", 70);
            // v19, from datafx/alpr_detector's police-vendor table (GPL-3.0),
            // re-checked against the IEEE files. A prefix may be a sub-block
            // (MA-M 7 hex digits, MA-S/IAB 9): the matcher compares hex digits,
            // so "1c:82:59:d" matches only that /28.
            // Police body / in-car cameras (no consumer line): beep.
            addRule("Utility Inc. (BodyWorn) camera", "Utility body cam", "00:09:bc", "", "", "", 70);
            addRule("Utility Inc. (BodyWorn) camera", "Utility body cam", "00:16:ed", "", "", "", 70);
            addRule("VIEVU camera", "VIEVU body cam", "fc:01:9e", "", "", "", 70);
            addRule("Digital Barriers camera", "Digital Barriers body cam", "00:24:39", "", "", "", 70);
            addRule("Zepcam camera", "Zepcam body cam", "48:46:8d", "", "", "", 70);
            // v24: PRO-VISION also sells school-bus and fleet video, so it lists
            // (All only) instead of beeping. datafx/le_detector_c5 dropped it
            // after it fired on school buses in road tests (29d6c50).
            addRule("PRO-VISION device", "PRO-VISION Video Systems", "9c:83:bf", "", "", "", 60);
            addRule("L-3 Mobile-Vision camera", "Mobile-Vision body cam", "38:73:ea:0", "", "", "", 70);
            // Plate-reader makers whose registered block is the ALPR business.
            addRule("Redflex (traffic enforcement)", "Redflex ALPR", "00:30:7e", "", "", "", 70);
            addRule("Sensys Traffic (traffic enforcement)", "Sensys ALPR", "00:22:9f", "", "", "", 70);
            addRule("Gatsometer (traffic enforcement)", "Gatso ALPR", "00:18:29", "", "", "", 70);
            addRule("ELSAG (plate reader)", "ELSAG ALPR", "70:b3:d5:1c:5", "", "", "", 70);
            addRule("Perceptics (plate reader)", "Perceptics ALPR", "70:b3:d5:88:a", "", "", "", 70);
            addRule("Ekin (plate reader / traffic)", "Ekin ALPR", "04:c3:e6:9", "", "", "", 70);
            addRule("Genetec (AutoVu / Sharp)", "Genetec ALPR", "00:50:c2:be:7", "", "", "", 70);
            // Police traffic radar and lightbars. All tab, generic beep.
            addRule("Stalker radar (Applied Concepts)", "Police radar", "1c:82:59:d", "", "", "", 70);
            addRule("Kustom Signals radar", "Police radar", "58:e8:76:c", "", "", "", 70);
            addRule("Decatur Electronics radar", "Police radar", "6c:18:11", "", "", "", 70);
            addRule("Federal Signal (lightbar / siren)", "Police lightbar", "08:3c:03:0", "", "", "", 70);

            // Listed, never beeping (60). The categories avoid every routing
            // keyword ("cam" would file Verkada under body cams), so these sit
            // under All only. Motorola Solutions owns Vigilant ALPR and makes
            // police radios, but also sells two-way radios to every hotel and
            // security firm; consumer "Motorola" phones are Motorola Mobility
            // (Lenovo), a different registrant.
            addRule("Ubicquia (streetlight node)", "Ubicquia", "94:7b:be", "", "", "", 60);
            addRule("Motorola Solutions device", "Motorola Solutions", "00:04:7d", "", "", "", 60);
            addRule("Motorola Solutions device", "Motorola Solutions", "00:18:85", "", "", "", 60);
            addRule("Motorola Solutions device", "Motorola Solutions", "00:1f:92", "", "", "", 60);
            addRule("Motorola Solutions device", "Motorola Solutions", "4c:cc:34", "", "", "", 60);
            addRule("Motorola Solutions device", "Motorola Solutions", "b8:e2:8c", "", "", "", 60);
            addRule("Motorola Solutions device", "Motorola Solutions", "10:74:6f", "", "", "", 60);
            addRule("Motorola Solutions device", "Motorola Solutions", "9c:86:2b", "", "", "", 60);
            addRule("Verkada camera", "Verkada", "e0:a7:00", "", "", "", 60);
            addRule("Avigilon Alta device", "Avigilon Alta", "70:1a:d5", "", "", "", 60);
            addRule("Axis Communications camera", "Axis Communications", "00:40:8c", "", "", "", 60);
            addRule("Axis Communications camera", "Axis Communications", "b8:a4:4f", "", "", "", 60);
            addRule("Axis Communications camera", "Axis Communications", "ac:cc:8e", "", "", "", 60);
            addRule("Axis Communications camera", "Axis Communications", "e8:27:25", "", "", "", 60);
            // v19. Traffic-tech makers whose blocks also cover industrial,
            // telecom or defence products: a hit names the maker, not an ALPR.
            addRule("Jenoptik device", "Jenoptik", "00:04:4c", "", "", "", 60);
            addRule("Jenoptik device", "Jenoptik", "48:e3:c3", "", "", "", 60);
            addRule("Kapsch device", "Kapsch", "00:e0:6a", "", "", "", 60);
            addRule("Elsag Datamat device", "Elsag Datamat", "00:40:de", "", "", "", 60);
            addRule("Selex ES device", "Selex ES", "70:b3:d5:52:1", "", "", "", 60);
            addRule("Selex ES device", "Selex ES", "70:b3:d5:f5:e", "", "", "", 60);
            // Patrol-car mounts and docks; also in utility and delivery fleets.
            addRule("Havis (vehicle dock)", "Police vehicle gear", "00:1f:9c", "", "", "", 60);
            addRule("Gamber-Johnson (vehicle dock)", "Police vehicle gear", "68:da:73:b", "", "", "", 60);
            // Public-safety radio makers; taxis, utilities and security firms
            // buy the same radios.
            addRule("Harris radio", "Two-way radio", "00:00:c3", "", "", "", 60);
            addRule("Harris radio", "Two-way radio", "00:06:ec", "", "", "", 60);
            addRule("Harris radio", "Two-way radio", "00:17:f3", "", "", "", 60);
            addRule("EF Johnson radio", "Two-way radio", "00:08:b8", "", "", "", 60);
            addRule("Tait radio", "Two-way radio", "00:0d:ca", "", "", "", 60);
            addRule("Sepura radio", "Two-way radio", "00:1e:96", "", "", "", 60);
            addRule("Hytera radio", "Two-way radio", "64:69:bc", "", "", "", 60);
            addRule("Hytera radio", "Two-way radio", "9c:06:6e", "", "", "", 60);
            addRule("Codan radio", "Two-way radio", "00:12:e0", "", "", "", 60);
            addRule("Codan (Daniels) radio", "Two-way radio", "00:14:91", "", "", "", 60);
            // Motorola Solutions over Bluetooth (company ID + its two SIG UUIDs).
            addRule("Motorola Solutions device", "Motorola Solutions", "", "0x04EC", "", "", 60);
            addRule("Motorola Solutions device", "Motorola Solutions", "", "", "", "fd8e", 60);
            // fe04: Openpath (now Motorola's Avigilon Alta) door readers, per
            // Fieldwatch 1.2.3; named so it doesn't read as police gear (v27).
            addRule("Motorola Solutions device (Openpath door access?)", "Motorola Solutions", "", "", "", "fe04", 60);
            // Police / first-responder drone makers. Remote ID still does the
            // real work; this names the maker when a unit is heard without it.
            addRule("Skydio drone", "Drone maker", "38:1d:14", "", "", "", 60);
            addRule("Teal drone", "Drone maker", "b0:30:c8", "", "", "", 60);
            addRule("AeroVironment drone", "Drone maker", "00:1a:f9", "", "", "", 60);
            addRule("AeroVironment drone", "Drone maker", "8c:1f:64:b0:7", "", "", "", 60);
            addRule("Shield AI drone", "Drone maker", "14:dd:48", "", "", "", 60);
            // IEEE says "Private"; field-attributed to Axon body cams (9 MACs,
            // 8 also carrying BWCDEVICE, all-cameras-are-beacons). Unverified,
            // so listed only and named for what it proves.
            addRule("Private block seen on Axon cams", "Axon", "d8:1f:65", "", "", "", 60);

            // Smart glasses: a camera on someone's face, counted like a body
            // cam (category keyword "glasses" routes to it on both sides).
            // Meta Platforms' own company IDs are deliberately absent: Quest
            // headsets carry them too. (Don't write their hex values here:
            // selftest.js fails on them anywhere in this block.)
            // Ray-Ban/Oakley Meta requires BOTH signals, not either alone: an
            // upstream detector found each one is a false-positive magnet on
            // its own (Meta's fd5f service UUID is plausibly on Quest headsets
            // too; the Luxottica company ID alone is weak). A rule ANDs every
            // condition it states, so this scores W_MFG+W_UUID (capped) then
            // the rule's own weight 70 -- only when both are present.
            addRule("Ray-Ban / Oakley Meta glasses", "Smart glasses", "", "0x0D53", "", "fd5f", 70);
            addRule("Snap Spectacles", "Smart glasses", "", "0x03C2", "", "", 70);
            // v18: two independent captures (SquachWatch-CYD) show real Ray-Ban
            // Meta sending Meta Platforms' ID WITH fd5f; Quest headsets send a
            // different Meta ID (still never a rule). Both required, as above.
            addRule("Ray-Ban / Oakley Meta glasses (Meta ID)", "Smart glasses", "", "0x01AB", "", "fd5f", 70);
            // Meta's other two UUIDs could be on any Meta hardware: listed only,
            // All tab only (v19: a Quest 2 headset matched them on the bench).
            addRule("Meta device (glasses or headset)", "Meta device", "", "", "", "feb7", 60);
            addRule("Meta device (glasses or headset)", "Meta device", "", "", "", "feb8", 60);
            // Snap's and Vuzix's only hardware is glasses.
            addRule("Snap Spectacles", "Smart glasses", "", "", "", "fe45", 70);
            addRule("Vuzix smart glasses", "Smart glasses", "", "0x060C", "", "", 70);
            // v25: Snap's MA-L. The address proves Snap made it, not which
            // product, so it lists (the fe45 / 0x03C2 rules above beep).
            addRule("Snap device", "Smart glasses", "98:a4:0e", "", "", "", 60);
            // v22: the factory behind Ray-Ban / Oakley Meta. The address proves
            // the maker, not the product, so it lists and the name says so.
            addRule("Luxottica Tristar device", "Smart glasses", "80:aa:1c", "", "", "", 60);
            addRule("Luxottica Tristar device", "Smart glasses", "38:47:12", "", "", "", 60);
            // v19: product names (OVERWATCH, NearbyGlasses) and the HeyCyan
            // SDK service (Nilox and other rebrands; shares Apple ANCS's base,
            // so exact 128-bit only). Names can be typed by anyone: listed.
            for (const char* n : {"ray-ban", "rayneo", "rokid", "spectacles"})
                addRule("Smart glasses (by name)", "Smart glasses", "", "", n, "", 60);
            addRule("HeyCyan smart glasses", "Smart glasses", "", "", "",
                    "7905fff0-b5ce-4e99-a40f-4b1e122d00d0", 60);

            // Attack gear. Category HACKING_GEAR_CATEGORY: matched only while
            // Attack is on (ruleGatedOff), All tab only, generic beep.
            // Flipper Zero advertises one 16-bit service UUID per case colour
            // (its firmware's own constants -- there is no registry for them).
            addRule("Flipper Zero (black)", HACKING_GEAR_CATEGORY, "", "", "", "3081", 80);
            addRule("Flipper Zero (white)", HACKING_GEAR_CATEGORY, "", "", "", "3082", 80);
            addRule("Flipper Zero (transparent)", HACKING_GEAR_CATEGORY, "", "", "", "3083", 80);
            // v25: 0x3080 with no colour bits: dev units and some firmware
            // builds (ouispy-detector).
            addRule("Flipper Zero", HACKING_GEAR_CATEGORY, "", "", "", "3080", 80);
            // Flipper Devices' own company ID and MAC block were removed at
            // v18: they are what the BUSY Bar (Flipper's desk sign) sends, and
            // three real Zeros on SquachWatch-CYD's bench sent neither. A Zero
            // builds its BLE address from ST's STM32WB derivation
            // (80:E1:26/27...), which is shared with other STM32WB hardware --
            // so those two are listed-only (60) hints named for what they
            // prove, not "Flipper". In no IEEE registry (selftest allowlists
            // them). Marauder's "Flipper" company ID 0x0FBA is a headset maker.
            addRule("STM32WB address (Flipper Zero uses this)", HACKING_GEAR_CATEGORY, "80:e1:26", "", "", "", 60);
            addRule("STM32WB address (Flipper Zero uses this)", HACKING_GEAR_CATEGORY, "80:e1:27", "", "", "", 60);
            // The default name, but anyone can type it: listed, never beeps
            // alone (a real Flipper also carries the UUID and beeps from that).
            addRule("Name contains Flipper", HACKING_GEAR_CATEGORY, "", "", "flipper", "", 60);
            // Vendor-default control APs. Pineapple_XXXX is specific; "pwned"
            // is also a common joke network name, so it lists without beeping.
            addRule("Pineapple management AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "Pineapple_");
            // OUI-Spy (Colonel Panic) boot selector. Default SSID, bench-proven
            // 2026-10-06; the board randomizes its AP MAC every boot.
            addRule("OUI-Spy selector AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "oui-spy");
            // Its modes' default APs. Flock-You WiFi and Sky Spy are passive (no
            // AP, no BLE advertising) and cannot be heard at all.
            addRule("OUI-Spy Detector AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "snoopuntothem");
            addRule("OUI-Spy Foxhunter AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "foxhunter");
            addRule("OUI-Spy capture AP (PCAP / BLE Sniff)", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "ouispy-");
            addRule("'pwned' SSID (ESP deauther default)", HACKING_GEAR_CATEGORY, "", "", "", "", 60, "pwned");
            // Attack-firmware factory SSIDs, from each project's source. Only
            // the defaults: a renamed AP is not caught. The joke-SSID spam
            // lists are skipped except one line no home router carries.
            addRule("Bruce default AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "BruceNet");
            addRule("GhostESP default AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "GhostNet");
            addRule("Marauder OTA updater AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "MarauderOTA");
            addRule("Rick Roll beacon spam (Marauder / Bruce)", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "01 Never gonna give you up");
            addRule("Bruce joke-SSID beacon spam", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "Yell BRUCE for Password");
            // PorkChop (M5PORKCHOP and its CYD port): the web-remote AP default.
            addRule("PorkChop web-remote AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "PORKCHOP");
            // v19: Bruce's other fixed APs and BLE names, GhostESP's portals.
            addRule("Bruce attack-mode AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "BruceKarma");
            addRule("Bruce attack-mode AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "BruceShell");
            addRule("Bruce attack-mode AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "BRUCE-UDP");
            addRule("Bruce attack-mode AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "BruceSniffer");
            addRule("Bruce BLE attack mode", HACKING_GEAR_CATEGORY, "", "", "brucesniffer", "", 70);
            addRule("Bruce BLE attack mode", HACKING_GEAR_CATEGORY, "", "", "bruce-spammer", "", 70);
            addRule("Bruce BLE attack mode", HACKING_GEAR_CATEGORY, "", "", "bruce-flooder", "", 70);
            addRule("Bruce BLE attack mode", HACKING_GEAR_CATEGORY, "", "", "bruce-pn532-ble", "", 70);
            addRule("GhostESP evil portal AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "EvilPortal");
            addRule("GhostESP evil portal AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "EvilAP");
            // v25, from OVERWATCH's HackerTargets.kt (BSD-3, values only),
            // each read from the tool's own source or docs. Default APs:
            addRule("Flipper Wi-Fi dev board AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "blackmagic");
            addRule("O.MG cable AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "O.MG");
            addRule("USB Nugget AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "Nugget AP");
            addRule("WiFi Duck AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "wifiduck");
            addRule("Evil Crow RF AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "Evil Crow RF v2");
            addRule("NEMO evil portal AP", HACKING_GEAR_CATEGORY, "", "", "", "", 70, "NEMO Free WiFi");
            // Rogue-AP frameworks' shipped BSSIDs (eaphammer hostapd.ini,
            // wifipumpkin3 config.ini). Spoofed on purpose, so the IEEE owner
            // (CIMSYS, D-Link) is meaningless; the whole address must match.
            addRule("eaphammer rogue AP (default BSSID)", HACKING_GEAR_CATEGORY, "00:11:22:33:44:00", "", "", "", 70);
            addRule("WiFi-Pumpkin 3 rogue AP (default BSSID)", HACKING_GEAR_CATEGORY, "bc:f6:85:03:36:5b", "", "", "", 70);
            // nyanBOX announces itself with "nyanBOX-service!" as a UUID.
            addRule("nyanBOX", HACKING_GEAR_CATEGORY, "", "", "", "6e79616e-424f-582d-7365-727669636521", 70);
            // GhostLink / WarDriveGo phone bridge ("GhostESPBridgeSv"), on by
            // default in the PorkChop CYD port (piggyblues_bridge_protocol.h).
            // It proves a wardrive bridge, not an attack: listed.
            addRule("WarDriveGo BLE bridge (PorkChop CYD / WardriveESP)", HACKING_GEAR_CATEGORY, "", "", "",
                    "47686f73-7445-5350-4272-696467655376", 60);
            // GhostESP's Rick Roll list has no "01 " numbering. One lyric is
            // also a joke home-network name, so these list without beeping.
            addRule("Rick Roll lyric SSID (GhostESP beacon spam)", HACKING_GEAR_CATEGORY, "", "", "", "", 60, "Never gonna ");

            // Trackers (planted-on-you category). Keyed on service UUID, which
            // the matcher already handles. AirTag is matched in code (its Find
            // My advert carries no service UUID — just Apple mfr data + a type
            // byte the rule schema can't express). Headless can only say "a
            // tracker is near", not "it's following you" — that needed the
            // geospatial history removed for opsec. Still worth the beep.
            // feed (Tile) and fd5a (SmartTag) were rules here until v19:
            // Skullcandy headsets list FEED, and bleTrackerNetwork already
            // scores both as service data (W_TRACKER).
            addRule("Tile Tracker", "Tracker", "", "", "", "feec");
            // v18 (SquachWatch-CYD / AirGuard, SIG-assigned): Tile's third
            // UUID; Chipolo, who make only trackers; and DULT fcb2, the
            // cross-maker "unwanted tracker" UUID a tag announces when it is
            // away from its owner.
            addRule("Tile Tracker", "Tracker", "", "", "", "fd84");
            addRule("Chipolo Tracker", "Tracker", "", "", "", "fe33");
            addRule("Chipolo Tracker", "Tracker", "", "", "", "fe65");
            addRule("Chipolo Tracker", "Tracker", "", "0x08C3", "", "", 70);
            // fcb2 (DULT) left the rules at v26: bleDultState() reads its near-owner bit.

            serializeJsonPretty(doc, file);
            file.close();
            ESP_LOGI(TAG, "Default signatures created successfully.");
        } else {
            ESP_LOGE(TAG, "Failed to open %s for writing!", SIG_FILE_PATH);
        }
    }
}

/**
 * @brief Confidence weights per signal type. An OUI prefix is weak (shared
 * across a vendor's whole catalogue and easily randomized); a matching mfg ID
 * is medium; a device-name substring or service UUID is strong. WiFi vendor-IE
 * and SSID weights live in the promiscuous callback.
 * ponytail: tune these against field false-positive rates.
 */
#define W_OUI    30
#define W_MFG    45
#define W_NAME   70
#define W_UUID   70
#define W_WIFI_OUI 30
// ponytail: Lite-On vendor IE (50:6F:9A) is only a weak hint — 50:6F:9A is
// Lite-On Technology's general OUI, present in many consumer WiFi chips, not
// Flock-specific. Bench testing flagged 3 random nearby devices as "Confirmed"
// when this was 80. Keep it weak; real confidence needs the SSID or corroboration.
#define W_WIFI_IE  30
#define W_WIFI_SSID 80
// A wildcard probe request (SSID IE tag 0, length 0) is worthless on its own --
// every phone in range sends them constantly, which is exactly why this is
// gated on the OUI having matched a *Flock* rule. The two together are two
// independent facts at once, and it is the only signal a current camera still
// emits: the management AP was deactivated ~Dec 2025 (taking W_WIFI_SSID with
// it) and BLE stopped working in spring 2026 (taking the name and mfg rules).
// Before this, a camera scored W_WIFI_OUI alone = 30 -- under CONF_LIST_MIN, so
// not even listed, let alone sounded. At 70 it clears CONF_ALERT_MIN on its
// own, which is the whole point: anything lower and the detector stays silent
// in front of the hardware it is named after.
// Research: DeFlockJoplin, via colonelpanichacks/flock-you. Drive-tested in
// Joplin at 11 of 12 cameras caught with 2 false positives.
// DEMOTED to 60 (2026-11-14): listed, never beeps alone. 22 of the 35 listed
// prefixes are Lite-On's general blocks (9 Silicon Labs, 2 USI, 1 Samsung), so
// with every client sending wildcard probes this was "any Lite-On Wi-Fi client".
// One such device (e0:0a:f6, -86..-92) beeped ALPR four times in a parking lot
// with no camera in it, and a deployed Falcon keeps Wi-Fi off anyway. The IE
// tightener is 60 too: it is the MBO attribute, which consumer modules send.
// selftest pins both at >= CONF_LIST_MIN and < CONF_ALERT_MIN.
#define W_WIFI_PROBE   60
// The same, plus the exact vendor IE payload (221, len 7, 50:6f:9a:16:03:01:03).
// Only ever a tightener on that path, never standalone: consumer WiFi sends it
// too (see the scoring block). This is the discriminating core of
// upstream's FLOCK_PROBE_IE_SIG_PRIMARY; their full ~200-line fingerprint
// builder (TLV resync, phantom-overflow recovery, a signature string compared
// against one hardcoded allowlist entry) buys very little over these 7 bytes
// and is tied to a single camera firmware revision.
#define W_WIFI_IE_SIG  60
#define W_CORROBORATION 15   // same MAC seen on both BLE and WiFi
// Protocol matches are unambiguous: an ASTM Remote-ID beacon IS a drone, an
// Apple Find My "offline finding" advert IS a tracker. Presence alone is the
// detection — no need to decode operator GPS just to sound the buzzer.
#define W_DRONE      90
#define W_TRACKER    80
// Flock's solar battery pack. Two facts at once (0x09C8 + a serial, or the full
// "Penguin-<10 digits>" name), so it identifies on its own. See blePenguin().
#define W_PENGUIN    80
// Axon's "BWCDEVICE" advert tag (bleAxonBwc): police-only, so it beeps.
#define W_AXON_BWC   80
// v23: fe6c service data carrying an ASCII serial, the Axon Signal trigger
// layout (bleAxonSignal). Police-only, so it beeps; the bare fe6c UUID lists.
#define W_AXON_SIGNAL 70
// v23: AxonCadabra's replay of one captured trigger (serial X87002FP4).
// Hacking gear, reported only while Attack is on, like the attack-SSID rules.
#define W_AXONCADABRA 70
// Flock "FS-<hex>" accessory name (bleFlockFsName): one source, lists only.
#define W_FLOCK_FS   60
// Pwnagotchi (pwngrid) presence: a beacon from the fixed source MAC
// de:ad:be:ef:de:ad carrying JSON in vendor IE id 222. The JSON fields
// (pwnd_tot/pwnd_run/grid_version) are the real tell — the MAC is trivially
// editable, so it is only corroboration. Strong: it identifies on its own.
#define W_PWNGRID    90
#define W_BACON      70   // PorkChop BACON vendor IE (v24), Attack only
#define W_DJI_DRONEID 60  // DJI DroneID vendor IE (v25): proves a DJI stack, not a flight
#define W_FINDMY_DEVICE 60 // Find My from an iPhone/AirPods away from its owner (v25)
#define W_TAG_NEAR   60   // SmartTag / Google tag not away from its owner, or a phone
#define W_DULT_NEAR  60   // DULT fcb2 with the near-owner bit set, or too short to read (v26)
#define W_INVOXIA    60   // Invoxia GPS tracker by name: the product, not a follow (v27)
#define W_ATTACK 90   // attack-detector rows: above CONF_ALERT_MIN, generic beep
// A single weak, non-Flock-specific signal (a broad OUI prefix, or the Lite-On
// vendor IE that rides countless consumer WiFi chips) is noise on its own. Only
// list a device that clears 60 — i.e. one specific signal (SSID/UUID/name at
// 70-80) or two corroborating weak ones (OUI 30 + IE 30, or +15 cross-protocol).
// ponytail: this is the noise floor; lower it if real devices are being missed.
// Overridable at build time (-D CONF_LIST_MIN=0) so a bench test can see the
// full unfiltered harvest -- e.g. comparing antennas across two boards.
#ifndef CONF_LIST_MIN
#define CONF_LIST_MIN   60
#endif

// Listing and alerting are different questions and must not share a threshold.
// Confidence is a SUM, so two individually-meaningless hints add up to a
// specific-looking score: a consumer device on a listed OUI (30) that also
// carries the Lite-On vendor IE (30) lands on exactly 60 and used to sound the
// buzzer. Field-confirmed: the alarm fired repeatedly on a route with no ALPR
// anywhere near it. So the buzzer now tests the STRONGEST SINGLE signal
// (`bestWeight`), not the sum — it must be one signal that identifies something
// on its own (SSID 80, device name 70, service UUID 70), never a pile of
// generic ones. The sum still drives the list and the tier, where being
// generous is free.
#define CONF_ALERT_MIN  70

// Now that the mode harvests everything rather than only signature hits, the
// target list needs the same lifecycle every other mode already had.
#define WATCHERS_STALE_MS    120000  // drop devices unheard for 2 min
// Stop REPORTING a device unheard this long. It stays tracked to the 2 min
// above (so a drive-by still beeps once), but listing it was the phone showing
// a camera half a mile back at the RSSI it had beside it.
#define WATCHERS_REPORT_FRESH_MS 30000

// Hard cap on the tracked list. Every device heard is held until it has been
// silent for WATCHERS_STALE_MS, and each one costs ~50 B of INTERNAL heap (its
// Strings; the vector itself is in PSRAM past 4 KB on the C5). A C5 on a busy
// road ran out of internal heap ~2 min into a boot (2026-10-16: abort in the
// alert-log fopen lock); the bench flood took it from 58 KB free to 0.2 KB at
// ~1,900 devices. 400 bounds that at ~20 KB, far above a quiet street (~100).
#ifndef WATCHERS_MAX_TARGETS
#define WATCHERS_MAX_TARGETS 400
#endif

// Caller holds watchersMutex and is about to push_back one target. Evicts the
// least-recently-heard UNMATCHED target; never the hunted one, never one with
// an unwritten log record. ponytail: a full list of 400 matches evicts the
// oldest match instead -- not a real case; add a skip-the-newcomer path at the
// four call sites if one ever is.
static void makeRoomLocked() {
    if (trackedTargets.size() < WATCHERS_MAX_TARGETS) return;
    uint32_t now = millis();
    int victim = -1, victimMatched = 2;
    uint32_t victimAge = 0;
    for (size_t i = 0; i < trackedTargets.size(); i++) {
        const WatcherTargetInfo& t = trackedTargets[i];
        if (t.logPending || (huntMac.length() > 0 && t.mac.equalsIgnoreCase(huntMac))) continue;
        int matched = t.confidence >= CONF_LIST_MIN ? 1 : 0;
        uint32_t age = now - t.lastSeenMs;
        if (matched < victimMatched || (matched == victimMatched && age > victimAge)) {
            victim = (int)i; victimMatched = matched; victimAge = age;
        }
    }
    if (victim >= 0) trackedTargets.erase(trackedTargets.begin() + victim);
}

// How long the hunted target may go unheard before the clicker falls silent.
// Long enough to survive a few missed advertising intervals while you turn a
// corner; short enough that walking out of range stops the noise promptly.
#define HUNT_SILENCE_MS 8000
#define WATCHERS_MAX_REPORT  40      // per-push cap; selection is round-robin
#define WATCHERS_MAX_REPORT_ALL 18   // per-push cap while the filter is off

static String tierForConfidence(int confidence) {
    if (confidence >= 75) return "Confirmed";
    if (confidence >= 45) return "Likely";
    return "Possible";
}

// Headless alerting.
//
// With no phone connected the buzzer is the entire user interface, so it has to
// work off both radios — the strongest Flock signal there is (an SSID match,
// weight 80) exists only on the Wi-Fi side, and used to make no sound at all
// because the only triggerAlarm() calls lived in the BLE callback.
//
// Detections record the alert here instead of buzzing directly, and the 1 Hz
// task acts on it. Two reasons: the Wi-Fi promiscuous callback must never block
// (triggerAlarm takes a 10 ms mutex), and draining it once per tick naturally
// rate-limits a dense area to one alert per second instead of a continuous
// scream. Highest confidence seen in the interval wins.
//
// NOTE: this is inherently a *signature* alarm. The geospatial "is it bolted
// down" test needs GPS, which lives in the phone until Tier 3, so headless can
// only ever shout about brands it already knows. That's the deal, and it's
// still worth having.
static volatile int pendingAlertConf = 0;
// Buzzer alerts sounded since boot. Read back via CMD:CFG so the headless path
// can be verified after the fact -- see the comment in getAlertCount().
static volatile uint32_t alertsFired = 0;
// Which buzzer "word" the winning signal earns. The strongest single signal in
// the interval sets both the confidence and the category, so the sound matches
// what actually tripped the alarm.
static volatile AlertCategory pendingAlertCat = ALERT_GENERIC;

// Which categories are allowed to make a noise, one bit per AlertCategory
// (1<<ALERT_ALPR .. 1<<ALERT_GENERIC). Default: all of them. Every AirTag in
// traffic tripping the tracker pattern is correct behaviour and still useless to
// listen to, so the operator picks the words worth hearing. A muted category is
// fully silent — no beep, no LED flash, and it does not count in getAlertCount()
// — but it is still tracked and still reported to the app.
// Persisted (sweep-st/beepmask): headless means a power cycle must not undo it.
static uint8_t beepMask = BEEP_MASK_DEFAULT;

// Follow detection's location-free odometer (follow_detect.h): count of
// never-before-heard AP BSSIDs. ~4 KB, PSRAM when there is any, allocated once by
// startWatchersWatch(); null = no PSRAM, feature off. Written only by the
// single-threaded promiscuous callback, no lock); `count` is read by the BLE
// callback and the 1 Hz task, a single aligned word.
static ApOdometer* apOdo = nullptr;
static uint32_t apOdoCount() { return apOdo ? *(volatile uint32_t*)&apOdo->count : 0; }

// Write every sounded alert to flash (alert_log.h). On by default, so a board
// with no card still keeps a record, and persisted (sweep-st/log) -- headless
// means a power cycle must not undo it.
static bool alertLogOn = true;

// Returns true if the alert was recorded (i.e. it will actually sound).
static bool noteAlert(int weight, const char* category) {
    if (weight < CONF_ALERT_MIN) return false;
    // Hunting: the clicker and the hunt meter are the only sound and light. A
    // category jingle would stomp the clicker and its animation would cover the
    // meter, on the one walk where you are listening to a single device. Not
    // recorded, so the target's alerted flag stays clear and it sounds once the
    // hunt ends if it is still around.
    if (huntMac.length() > 0) return false;
    // Easter egg: the bar is a flashlight or a party trick and nobody holding
    // it is looking for anything. Same contract as hunting -- not recorded, so
    // nothing is logged that you did not hear, the alerted flag stays clear,
    // and a device still around when the egg closes sounds then.
    if (getEggScene() != EGG_OFF) return false;
    AlertCategory cat = alertCategoryFromName(category);
    if (!(beepMask & (1 << cat))) return false;
    if (weight > pendingAlertConf) {
        pendingAlertConf = weight;
        pendingAlertCat = cat;
    }
    return true;
}

// Sound for a target the first time it proves itself, whether or not we had
// already started tracking it.
//
// This used to live only on the "new target" path, which silently lost real
// detections: a BLE device usually splits its data across the advertisement and
// the scan response, and the name — the strongest signal most rules have — often
// arrives only in the second one. The target was therefore created unmatched by
// the first packet, and the packet that actually identified it took the
// "already tracking" path, which never alerted. Drive past a camera, watch it
// appear in the list, hear nothing. Same for any device matched by a rule
// pushed after it was first seen.
//
// The flag lives on the target, so a device beeps once per appearance rather
// than once per advert; it clears naturally when the target goes stale and is
// pruned (WATCHERS_STALE_MS), so something you drive past twice beeps twice.
static void noteAlertForTarget(WatcherTargetInfo& t, int bestWeight, const String& category) {
    if (t.alerted) return;
    if (bestWeight < CONF_ALERT_MIN) return;
    // Ignored: stay quiet, and leave alerted clear so un-ignoring a device that
    // is still here sounds it (the beep-mask contract). Checked after the
    // weight threshold so a sub-threshold advert never pays the parse.
    if (isIgnoredLocked(t.mac)) return;
    // Only burn the once-per-appearance flag if the alert really sounded. A
    // muted category must stay un-flagged, or un-muting it mid-appearance would
    // be silent until the target went stale — the AirTag in your hand would
    // never beep.
    if (noteAlert(bestWeight, category.c_str())) {
        t.alerted = true;
        // The log follows the buzzer exactly: noteAlert() has already said no
        // for a muted category and during a hunt, so what reaches flash is what
        // you actually heard. Only the flag is set here -- this runs on both
        // radio callbacks, and a LittleFS write is tens of milliseconds. The
        // 1 Hz task does the I/O. Always flagged: a fitted card logs every
        // alert (user decision 2026-10-14); `log` gates only the flash ring.
        t.logPending = true;
    }
}

// Reminder chirp: once a device has alerted, a short chirp + glow in its
// category's colour every REMIND_INTERVAL_MS (15 s) while any alerted device of that
// category is still heard -- when the chirps stop, you have left its range.
// One clock per CATEGORY, not per device. Never through noteAlert(): no alert
// count, no [ALERT] line, no log record (the log is one record per appearance).
// Every silencer is re-checked here at chirp time, because `alerted` was set
// before any later mute, hunt, egg or ignore.
#define REMIND_INTERVAL_MS 15000   // 30 s felt too sparse on the bench (user, 2026-12-03)
#define REMIND_HEARD_MS    10000
static uint32_t lastRemindMs[ALERT_COUNT];

// Called from watchersPeriodicTask() under watchersMutex. Returns the category
// to chirp, or -1. Categories with nothing alerted-and-heard have their clock
// restarted, so the first chirp lands a full interval after the alert.
static int dueReminderLocked(uint32_t now) {
    uint8_t heard = 0;
    if (getRemind() && huntMac.length() == 0 && getEggScene() == EGG_OFF) {
        for (const auto& t : trackedTargets) {
            if (!t.alerted || now - t.lastSeenMs > REMIND_HEARD_MS) continue;
            AlertCategory cat = alertCategoryFromName(t.type.c_str());
            if (!(beepMask & (1 << cat)) || (heard & (1 << cat))) continue;
            if (isIgnoredLocked(t.mac)) continue;
            heard |= 1 << cat;
        }
    }
    int due = -1;
    for (int c = 0; c < ALERT_COUNT; c++) {
        if (!(heard & (1 << c))) lastRemindMs[c] = now;
        else if (due < 0 && now - lastRemindMs[c] >= REMIND_INTERVAL_MS) due = c;
    }
    return due;
}

// Exact service-UUID match. A 4-hex-digit rule is a 16-bit SIG UUID: it
// matches that 16-bit UUID, or its 128-bit expansion on the Bluetooth base
// (0000xxxx-0000-1000-8000-00805f9b34fb), and nothing else. A longer rule must
// equal the whole UUID. Never a substring: that is how "3100" once matched
// every UUID with those digits in it and beeped (v5, the Raven rules).
static bool uuidMatches(const NimBLEUUID& u, const String& ruleUuid) {
    String want = ruleUuid;
    want.trim();
    want.toLowerCase();
    if (want.startsWith("0x")) want = want.substring(2);
    if (want.length() == 4) {
        uint16_t v = (uint16_t)strtoul(want.c_str(), NULL, 16);
        if (u.bitSize() == 16) return u == NimBLEUUID(v);
        String full = String(u.toString().c_str());
        full.toLowerCase();
        return full == ("0000" + want + "-0000-1000-8000-00805f9b34fb");
    }
    String have = String(u.toString().c_str());
    have.toLowerCase();
    return have == want;
}

// Axon payload checks (v23), defined beside bleAxonBwc().
static bool bleTaserIdSquatter(SWEEP_ADV* dev);
static AxonSignalKind bleAxonSignal(SWEEP_ADV* dev);

/**
 * @brief Match a device against one signature rule. Returns an accumulated
 * confidence weight (0 = no match). A rule ANDs its non-empty conditions; the
 * returned weight is the sum of the matched conditions' weights (capped 100).
 * A rule's own `weight`, when set, replaces that sum outright.
 */
static int matchDeviceAgainstRule(SWEEP_ADV* dev, const WatcherSignature& sig, String& outMatchedRule, String& outCategory) {
    // SSID rules are Wi-Fi-only; the promiscuous callback scores them.
    if (sig.ssidPrefix.length() > 0) return 0;
    if (ruleGatedOff(sig)) return 0;   // attack gear, Attack off

    int weight = 0;

    // 1. Check OUI (MAC Prefix). Public addresses only: a random BLE address
    // can start with any vendor's prefix by chance (a driveway "Iteris" on
    // 2026-10-21), the same reason the app's vendorOf() skips random ones.
    if (sig.oui.length() > 0) {
        if (dev->getAddress().getType() != BLE_ADDR_PUBLIC) return 0;
        String mac = String(dev->getAddress().toString().c_str());
        String cleanMac = "";
        for (size_t i = 0; i < mac.length(); i++) {
            char c = mac[i];
            if (c != ':' && c != '-') cleanMac += (char)toupper(c);
        }
        String cleanOui = "";
        for (size_t i = 0; i < sig.oui.length(); i++) {
            char c = sig.oui[i];
            if (c != ':' && c != '-') cleanOui += (char)toupper(c);
        }

        if (!cleanMac.startsWith(cleanOui)) {
            return 0;
        }
        weight += W_OUI;
    }

    // 2. Check Manufacturer ID
    if (sig.mfgId.length() > 0) {
        if (!dev->haveManufacturerData()) {
            return 0;
        }
        std::string mfg = dev->getManufacturerData();
        if (mfg.length() < 2) {
            return 0;
        }
        uint16_t devMfgId = static_cast<uint8_t>(mfg[0]) | (static_cast<uint8_t>(mfg[1]) << 8);

        String mfgStr = sig.mfgId;
        mfgStr.trim();
        uint16_t targetMfgId = 0;
        if (mfgStr.startsWith("0x") || mfgStr.startsWith("0X")) {
            targetMfgId = static_cast<uint16_t>(strtoul(mfgStr.c_str(), NULL, 16));
        } else {
            targetMfgId = static_cast<uint16_t>(strtoul(mfgStr.c_str(), NULL, 0));
        }

        if (devMfgId != targetMfgId) {
            return 0;
        }
        // v23: an IDO / VeryFit watch borrowing TASER's ID is not Axon. Checked
        // here, not per rule, so a pushed 0x034D rule is covered too.
        if (targetMfgId == TASER_COMPANY_ID && bleTaserIdSquatter(dev)) {
            return 0;
        }
        weight += W_MFG;
    }

    // 3. Check Device Name Substring
    if (sig.deviceName.length() > 0) {
        if (!dev->haveName()) {
            return 0;
        }
        String devName = String(dev->getName().c_str());
        devName.toLowerCase();
        String targetName = sig.deviceName;
        targetName.toLowerCase();

        if (devName.indexOf(targetName) < 0) {
            return 0;
        }
        weight += W_NAME;
    }

    // 4. Check Service UUID
    // A UUID counts in the UUID list OR as the key of a service-data AD
    // (0x16/0x20/0x21): most trackers advertise only the latter, so a rule
    // that read the list alone never fired on them (v18, after SquachWatch-CYD).
    if (sig.serviceUuid.length() > 0) {
        bool uuidMatched = false;
        size_t count = dev->haveServiceUUID() ? dev->getServiceUUIDCount() : 0;
        for (size_t i = 0; i < count && !uuidMatched; i++)
            uuidMatched = uuidMatches(dev->getServiceUUID(i), sig.serviceUuid);
        size_t sdCount = dev->getServiceDataCount();
        for (size_t i = 0; i < sdCount && !uuidMatched; i++)
            uuidMatched = uuidMatches(dev->getServiceDataUUID(i), sig.serviceUuid);
        if (!uuidMatched) {
            return 0;
        }
        // v23: AxonCadabra's replayed trigger is the tool, not Axon gear, so no
        // fe6c rule names it (the Attack detector reports it instead).
        if (uuidMatches(NimBLEUUID((uint16_t)0xFE6C), sig.serviceUuid) &&
            bleAxonSignal(dev) == AXON_SIG_CADABRA) {
            return 0;
        }
        weight += W_UUID;
    }

    if (weight == 0) {
        return 0;  // rule had no conditions
    }
    // A rule that states its own strength replaces the per-condition sum.
    if (sig.weight > 0) weight = sig.weight;

    outMatchedRule = sig.name.length() > 0 ? sig.name : "Matched Signature";
    outCategory = sig.category.length() > 0 ? sig.category : "Surveillance";
    return weight > 100 ? 100 : weight;
}

// Protocol detectors. The tracker check is presence-only (an AirTag's payload
// is a rotating public key; there is nothing to decode). The drone check is a
// full ASTM F3411 decode via the stock opendroneid reference implementation —
// Remote ID is a broadcast standard whose whole point is to be readable, so a
// drone hands us its serial, its position and the operator's position for free.
//
// ODID_UAS_Data is ~1 KB. Both callbacks run on tight stacks (the NimBLE scan
// task and the Wi-Fi promiscuous callback), so these are file-static rather
// than locals. bleUas is only touched inside the watchersMutex block; wifiUas
// only from the single-threaded promiscuous callback. Do not cross them.
static ODID_UAS_Data bleUas;
static ODID_UAS_Data wifiUas;
// Pwnagotchi IE-222 reassembly buffer. File-static for the same reason as
// wifiUas: touched only from the single-threaded promiscuous callback, and
// too big to want on that tight callback stack.
static char pwngridBuf[513];
// gunzip scratch for a compressed pwngrid advertisement (S3 only). The
// decompressor state is ~11 KB, far too big for the promiscuous callback stack;
// both are file-static and touched only from that single-threaded callback, like
// wifiUas/pwngridBuf.
#ifdef PWN_HAS_GUNZIP
static tinfl_decompressor pwnInflator;
static char pwnJson[1024];
#endif

// True if a decode produced anything worth reporting.
static bool odidUseful(const ODID_UAS_Data& d) {
    return d.BasicIDValid[0] || d.LocationValid || d.SystemValid ||
           d.OperatorIDValid || d.SelfIDValid;
}

// Feed one ODID payload to the decoder, picking packed vs single message.
static void odidDecodeInto(ODID_UAS_Data& out, const uint8_t* data, size_t len) {
    if (len == 0) return;
    if ((data[0] & 0xF0) == (ODID_MESSAGETYPE_PACKED << 4)) {
        odid_message_process_pack(&out, (uint8_t*)data, len);
    } else {
        decodeOpenDroneID(&out, (uint8_t*)data);
    }
}

// Which Basic ID to keep when a drone sends more than one (see applyDroneData).
// 0 (none stored yet) ranks below everything.
static uint8_t basicIdRank(uint8_t idType) {
    if (idType == ODID_IDTYPE_SERIAL_NUMBER) return 3;
    if (idType == ODID_IDTYPE_CAA_REGISTRATION_ID) return 2;
    return idType == ODID_IDTYPE_NONE ? 0 : 1;
}

// Copy a decoded frame onto a target. Fields are only overwritten when this
// frame actually carried them — Remote ID arrives as a stream of different
// message types, so a Location-only frame must not blank the serial we learned
// from an earlier Basic ID frame.
static void applyDroneData(WatcherTargetInfo& t, const ODID_UAS_Data& d) {
    t.hasDrone = true;
    // ASTM allows several Basic IDs, and EU drones commonly alternate the
    // serial with a CAA registration. The decode buffer is cleared per frame,
    // so taking whichever arrived last flipped uas_id (and droneMaker()'s
    // brand, which reads the serial) on every other frame. Keep the best
    // kind heard: serial > CAA registration > anything else.
    for (int i = 0; i < ODID_BASIC_ID_MAX_MESSAGES; i++) {
        if (!d.BasicIDValid[i] || !d.BasicID[i].UASID[0]) continue;
        uint8_t ty = (uint8_t)d.BasicID[i].IDType;
        if (basicIdRank(ty) < basicIdRank(t.uasIdType)) continue;
        t.uasId = String(d.BasicID[i].UASID);
        t.uasIdType = ty;
        if (d.BasicID[i].UAType) t.uaType = d.BasicID[i].UAType;
    }
    if (d.OperatorIDValid && d.OperatorID.OperatorId[0])  t.operatorId = String(d.OperatorID.OperatorId);
    if (d.SelfIDValid && d.SelfID.Desc[0])                t.selfId = String(d.SelfID.Desc);
    if (d.LocationValid) {
        t.droneLat  = d.Location.Latitude;
        t.droneLng  = d.Location.Longitude;
        t.altMsl    = d.Location.AltitudeGeo;
        t.heightAgl = d.Location.Height;
        t.heightRef = d.Location.HeightType;
        t.speed     = d.Location.SpeedHorizontal;
        t.vSpeed    = d.Location.SpeedVertical;
        t.heading   = d.Location.Direction;
        t.ridStatus = d.Location.Status;
    }
    if (d.SystemValid) {
        t.opLat = d.System.OperatorLatitude;
        t.opLng = d.System.OperatorLongitude;
        t.opLocType = d.System.OperatorLocationType;
        if (d.System.ClassificationType == ODID_CLASSIFICATION_TYPE_EU) {
            t.euCat   = d.System.CategoryEU;
            t.euClass = d.System.ClassEU;
        }
    }
}

// Decode ASTM Remote ID out of a BLE advert (UUID 0xFFFA in AD type 0x16,
// Service Data - 16-bit UUID). Returns true and fills `out` on a useful decode.
static bool bleDecodeRemoteId(SWEEP_ADV* dev, ODID_UAS_Data& out) {
#if CONFIG_IDF_TARGET_ESP32C5
    const std::vector<uint8_t>& raw = dev->getPayload();   // NimBLE 2.x: a reference, no copy
    const uint8_t* payload = raw.data();
    size_t len = raw.size();
#else
    uint8_t* payload = dev->getPayload();
    size_t len = dev->getPayloadLength();
#endif
    if (!payload || len < 4) return false;
    size_t offset = 0;
    while (offset + 1 < len) {
        uint8_t adLen = payload[offset];
        if (adLen == 0 || offset + 1 + adLen > len) break;
        uint8_t adType = payload[offset + 1];
        if (adType == 0x16 && adLen >= 3) {
            uint16_t uuid = payload[offset + 2] | (payload[offset + 3] << 8);
            if (uuid == 0xFFFA) {
                // ASTM F3411 BT4 framing: UUID, app code 0x0D, a 1-byte message
                // counter, THEN the 25-byte message (1+2+1+1+25 = adLen 30).
                // This used to skip the app code and decode from the counter,
                // shifting every field by a byte; the bench emitter sent no
                // app code or counter at all, so the bench never showed it.
                memset(&out, 0, sizeof(out));
                if (adLen >= 5 + ODID_MESSAGE_SIZE && payload[offset + 4] == 0x0D) {
                    odidDecodeInto(out, &payload[offset + 6], adLen - 5);
                }
                // A malformed or unsupported frame still means "a drone is
                // broadcasting Remote ID here", which is the alert-worthy fact.
                // Report presence either way; the decoded detail is a bonus.
                return true;
            }
        }
        offset += (adLen + 1);
    }
    return false;
}

// True if a BLE advert is an Apple "Find My" offline-finding beacon (an AirTag
// or other Find My tracker). Apple manufacturer data (company 0x004C) with
// message type 0x12. Deliberately NOT a bare 0x004C match — that is every
// iPhone/AirPod in range.
// The message LENGTH is the discriminator, and it is load-bearing. Apple sends
// type 0x12 in two shapes: a 2-byte status ping (`4c 00 12 02 00 02`) that every
// iPhone, iPad and Mac emits constantly, and the 25-byte offline-finding payload
// that carries the rotating public key — i.e. an item that is findable while
// SEPARATED from its owner. Measured across 18 bench/field captures: 1095
// distinct MACs sent the short form, 64 sent the long one. Matching on the type
// byte alone called all 1155 of them trackers, which is how a rural convenience
// store reported 22 AirTags (they were the customers' phones). A category that
// fires on every phone in the room is worse than no category at all.
//
// Tradeoff, accepted: an AirTag still beside its owner advertises the short form
// and is not flagged — but that is the case where the owner is standing next to
// you anyway. A planted tracker is separated by definition, so it sends 0x19.
static bool bleIsAirtag(SWEEP_ADV* dev) {
    if (!dev->haveManufacturerData()) return false;
    std::string mfg = dev->getManufacturerData();
    if (mfg.length() < 4) return false;
    uint16_t company = static_cast<uint8_t>(mfg[0]) | (static_cast<uint8_t>(mfg[1]) << 8);
    return company == 0x004C && static_cast<uint8_t>(mfg[2]) == 0x12
                             && static_cast<uint8_t>(mfg[3]) == 0x19;
}

// v25: the status byte after 0x19 says who sent the Find My advert. Bits 4-5,
// from seemoo-lab/AirGuard DeviceManager.kt (Apache-2.0, facts only): 0 an
// Apple device (iPhone, iPad, Mac), 1 AirTag, 2 a third-party Find My tag,
// 3 AirPods. Only the two tags are trackers; the rest list at 60.
// ouispy-detector masks 0x18 and puts the third-party tag at 0x08; AirGuard's
// study says 0x20. AirTag is 0x10 in both.
static const char* const FINDMY_NAMES[4] = {
    "Apple device away from its owner", "AirTag",
    "Find My tag (non-Apple)", "AirPods away from their owner" };
static uint8_t findMyKind(SWEEP_ADV* dev) {
    std::string mfg = dev->getManufacturerData();
    return mfg.length() > 4 ? (static_cast<uint8_t>(mfg[4]) >> 4) & 3 : 1;
}

// Flock's solar battery pack, codename "Penguin" (Nordic; the camera's own app
// calls it ExternalBattery). A Falcon itself never advertises BLE and keeps its
// Wi-Fi off on LTE, so this battery is the only radio on the pole -- and the
// camera holds a permanent link to it, so a healthy install is usually silent.
// It advertises when that link is down (camera rebooting, dead, or unpaired).
// Source: a published Falcon firmware dump (2026-09-21) for the codename and
// the held link; upstream oui-spy notes for the advert (facts only, no code):
//   before ~March 2025  name "Penguin-" + 10-digit serial
//   after               name is the bare 10-digit serial, mfg 0x09C8 (XUNTONG),
//                       "TN<digits>" in the manufacturer payload
// A bare 10-digit name is NOT enough: Apple Nearby Info adverts carry the
// placeholder name "0102000000" (two in our own captures). Nor is 0x09C8 alone.
static bool isTenDigits(const std::string& s, size_t from) {
    if (s.length() != from + 10) return false;
    for (size_t i = from; i < s.length(); i++) if (s[i] < '0' || s[i] > '9') return false;
    return true;
}

static bool blePenguin(SWEEP_ADV* dev) {
    std::string name = dev->haveName() ? dev->getName() : std::string();
    if (isTenDigits(name, 8) && strncasecmp(name.c_str(), "penguin-", 8) == 0) return true;
    if (!dev->haveManufacturerData()) return false;
    std::string mfg = dev->getManufacturerData();
    if (mfg.length() < 2 || static_cast<uint8_t>(mfg[0]) != 0xC8 || static_cast<uint8_t>(mfg[1]) != 0x09) return false;
    if (isTenDigits(name, 0)) return true;
    for (size_t i = 2; i + 2 < mfg.length(); i++)
        if (mfg[i] == 'T' && mfg[i + 1] == 'N' && mfg[i + 2] >= '0' && mfg[i + 2] <= '9') return true;
    return false;
}

// An Axon body cam puts ASCII "BWCDEVICE" in its advert, usually inside a
// 128-bit UUID (little-endian on air, so it reads "ECIVEDCWB"). It survives
// address rotation, so it is the BLE tell that does not need Axon's OUI.
// Five owner-confirmed field captures (all-cameras-are-beacons, via
// SquachWatch-CYD 2026-10-14). Searched in the raw payload, both orders.
// v24: Axon's second tag, METROPOLISDEVICE, the same layout (AD 0x21, reversed
// ASCII), two field captures on 00:25:df (soyboitech/beacons, Apache-2.0).
// Product unknown, probably in-car. Returns the rule name, or nullptr.
static bool payloadHasTag(const uint8_t* p, size_t len, const char* F, size_t n) {
    for (size_t i = 0; i + n <= len; i++) {
        bool fw = true, bw = true;
        for (size_t k = 0; k < n && (fw || bw); k++) {
            if (p[i + k] != (uint8_t)F[k]) fw = false;
            if (p[i + k] != (uint8_t)F[n - 1 - k]) bw = false;
        }
        if (fw || bw) return true;
    }
    return false;
}
static const char* bleAxonBwc(SWEEP_ADV* dev) {
#if CONFIG_IDF_TARGET_ESP32C5
    const std::vector<uint8_t>& raw = dev->getPayload();
    const uint8_t* p = raw.data();
    size_t len = raw.size();
#else
    const uint8_t* p = dev->getPayload();
    size_t len = dev->getPayloadLength();
#endif
    if (!p) return nullptr;
    if (payloadHasTag(p, len, "BWCDEVICE", 9)) return "Axon body cam (BWCDEVICE)";
    if (payloadHasTag(p, len, "METROPOLISDEVICE", 16)) return "Axon device (METROPOLISDEVICE)";
    return nullptr;
}

// v23: an IDO / VeryFit smartwatch (IDW26, ID205...) sends TASER's company ID
// 0x034D with its own address as the first 6 payload bytes, plus service
// 0x0AF0 or an "ID<digits>" model name. Axon gear never repeats its address.
// Ported from RF Sentinel's isTaserIdSquatter() (CIS-C0/RFSentinel 843c738,
// SignatureEngine.kt:195-229, GPL-3.0); the byte test is taserIdSquatter() in
// axon_checks.h, host-tested in firmware/test/axon_checks_test.cpp.
static bool bleTaserIdSquatter(SWEEP_ADV* dev) {
    if (!dev->haveManufacturerData()) return false;
    std::string mfg = dev->getManufacturerData();
    if (mfg.length() < 8) return false;
    // The address in display order (the order it prints). Parsed from the
    // string so it reads the same on NimBLE 1.x (S3) and 2.x (C5).
    std::string a = dev->getAddress().toString();
    if (a.length() < 17) return false;
    uint8_t addr[6];
    for (int i = 0; i < 6; i++) {
        char hex[3] = {a[i * 3], a[i * 3 + 1], 0};
        addr[i] = (uint8_t)strtoul(hex, NULL, 16);
    }
    const NimBLEUUID ido((uint16_t)IDO_WATCH_SERVICE);
    bool hasIdo = false;
    size_t count = dev->haveServiceUUID() ? dev->getServiceUUIDCount() : 0;
    for (size_t i = 0; i < count && !hasIdo; i++) hasIdo = dev->getServiceUUID(i) == ido;
    size_t sdCount = dev->getServiceDataCount();
    for (size_t i = 0; i < sdCount && !hasIdo; i++) hasIdo = dev->getServiceDataUUID(i) == ido;
    std::string name = dev->haveName() ? dev->getName() : std::string();
    return taserIdSquatter((const uint8_t*)mfg.data(), mfg.length(), addr, hasIdo, name.c_str());
}

// v23: what the fe6c service data says. A serial-shaped payload is the Axon
// Signal trigger layout and beeps (W_AXON_SIGNAL); AxonCadabra's replayed
// serial X87002FP4 is the tool and is told apart. KaraZajac/OVERWATCH
// (BSD-3), AxonSignatures.kt + HackerTargets.kt; the byte test is
// axonSignalKind() in axon_checks.h.
static AxonSignalKind bleAxonSignal(SWEEP_ADV* dev) {
    if (dev->getServiceDataCount() == 0) return AXON_SIG_NONE;
    std::string d = dev->getServiceData(NimBLEUUID((uint16_t)0xFE6C));
    return axonSignalKind((const uint8_t*)d.data(), d.length());
}

// "FS-" plus 4-12 hex digits and nothing else (e.g. FS-BEC46A): a Flock
// accessory name seen at real Flock sites (all-cameras-are-beacons, 2026-06).
// One source, and a short hex name is not unthinkable elsewhere, so it lists
// at W_FLOCK_FS (60) without beeping. "FS-Living Room" is not one.
static bool bleFlockFsName(SWEEP_ADV* dev) {
    if (!dev->haveName()) return false;
    std::string name = dev->getName();
    if (name.length() < 7 || name.length() > 15 || name.compare(0, 3, "FS-") != 0) return false;
    for (size_t i = 3; i < name.length(); i++) if (!isxdigit((unsigned char)name[i])) return false;
    return true;
}

// What an Apple device is DOING, from the Continuity message type — or nullptr
// when this is not Apple manufacturer data. Not a category and not a detection:
// it adds no confidence, so these rows stay out of the filtered list and never
// beep. It exists so that the filter-off view says "Apple: iPhone/iPad/Mac (in
// use)" instead of an anonymous random MAC, which is what made the tracker
// category look like it was firing on everything.
//
// Types are Apple's published-by-observation Continuity set; the ones here are
// every type seen across 18 bench/field captures, counted by distinct MAC:
// 0x10 Nearby Info (685), 0x16 (196), 0x02 iBeacon (126), 0x09 AirPlay (110),
// 0x0C Handoff (45), 0x03 AirPrint (16), 0x13 (11), 0x0F Nearby Action (7).
// Which crowd-sourced finding network this advert belongs to, or "" for none.
// Apple is handled separately (bleIsAirtag) because only Apple shares one
// message type between trackers and ordinary phones. Tile and Samsung do not:
// the service UUID alone names them. Google phones do send FMDN frames, and the
// Flags AD tells them from tags (fmdnPhone in tracker_checks.h).
//
//   Tile       0xFEED — the only thing that sends it is a Tile. Verified: 3
//                       distinct Tiles across our own captures.
//   Samsung    0xFD5A registered (enrolled in offline finding, i.e. findable by
//                       any Galaxy nearby) / 0xFD59 unregistered, still in setup.
//                       FD5A says whether the owner is near (smartTagAway in
//                       tracker_checks.h); only a tag away from its owner beeps.
//   Google FMDN 0xFEAA service data, frame byte 0x40 normal / 0x41 "unwanted
//                       tracking protection" — the tracker itself signalling it
//                       may be following someone. Eddystone shares 0xFEAA with
//                       frame types 0x00/0x10/0x20/0x30, so the frame byte is
//                       what separates a finding beacon from a shop beacon.
//
// Spec sources: Google Find Hub / FMDN accessory spec; Samsung offline-finding
// analysis (arXiv 2210.14702). Checked against our own captures: the Tile arm
// fires on the bench Tile keychain (`d5:95:0b:0a:22:e1`, 61 adverts across six
// captures on three days, up to -40 dBm) plus two Tiles in the field, and one
// real FMDN tag turned up at -89 dBm with frame byte 0x40. **Samsung is the one
// arm no capture has exercised** — it is written from the spec and unproven.
// v26: DULT fcb2 service data, split on the near-owner bit (tracker_checks.h,
// host-tested). Only a separated tag is a tracker; near-owner or short = 60.
static DultState bleDultState(SWEEP_ADV* dev, bool* present) {
    *present = false;
    if (dev->getServiceDataCount() == 0) return DULT_SHORT;
    std::string sd = dev->getServiceData(NimBLEUUID((uint16_t)0xFCB2));
    *present = !sd.empty();
    return dultState(reinterpret_cast<const uint8_t*>(sd.data()), sd.length());
}

// v27: Invoxia GPS tracker by name (tracker_checks.h). Lists at 60: the name
// proves the product, not that it is following anyone.
static bool bleInvoxia(SWEEP_ADV* dev) {
    if (!dev->haveName()) return false;
    std::string name = dev->getName();
    return invoxiaName(name.c_str());
}

// `weight`, if given, gets the score: W_TRACKER, or 60 for a SmartTag or Google
// tag that is not away from its owner, and for a phone.
static String bleTrackerNetwork(SWEEP_ADV* dev, int* weight = nullptr) {
    if (weight) *weight = W_TRACKER;
    if (dev->getServiceDataCount() == 0) return String();

    std::string fmdn = dev->getServiceData(NimBLEUUID((uint16_t)0xFEAA));
    if (fmdn.length() >= 1) {
        uint8_t frame = static_cast<uint8_t>(fmdn[0]);
        if (frame != 0x40 && frame != 0x41) return String();   // an ordinary Eddystone beacon
        uint8_t flags = dev->getAdvFlags();
        if (fmdnAway(frame, flags)) return "Google Find My tag (away from its owner)";
        if (weight) *weight = W_TAG_NEAR;
        return fmdnPhone(flags) ? "Google Find My (phone)" : "Google Find My tag (owner nearby)";
    }
    if (dev->getServiceData(NimBLEUUID((uint16_t)0xFEED)).length() > 0) return "Tile Tracker";
    std::string smart = dev->getServiceData(NimBLEUUID((uint16_t)0xFD5A));
    if (smartTagAway(reinterpret_cast<const uint8_t*>(smart.data()), smart.length()))
        return "Samsung SmartTag (away from its owner)";
    bool setup = smart.empty() && dev->getServiceData(NimBLEUUID((uint16_t)0xFD59)).length() > 0;
    if (setup || !smart.empty()) {
        if (weight) *weight = W_TAG_NEAR;
        return setup ? "Samsung SmartTag (setup)" : "Samsung SmartTag (owner nearby)";
    }
    return String();
}

//
// Nearby Info (0x10) carries one more byte worth decoding: high nibble status
// flags, low nibble an activity code. Field meanings are documented by the
// furiousMAC Continuity project (GPL-2.0 — facts used, no code taken; see
// CREDITS.md). Cross-checked against our own captures, where the packed byte
// lands on 0x31 (reporting disabled, 156 frames), 0x32 (idle, 116), 0x37
// (active, 136) and 0x3B (recent interaction, 149) — i.e. the table still
// describes 2026 devices. Deliberately NOT decoded: lid open/closed. macOS
// simply stops advertising when the lid shuts, which is indistinguishable from
// powered off, asleep or out of range, so reporting it would be a guess.
static String appleRole(SWEEP_ADV* dev) {
    if (!dev->haveManufacturerData()) return String();
    std::string mfg = dev->getManufacturerData();
    if (mfg.length() < 3) return String();
    uint16_t company = static_cast<uint8_t>(mfg[0]) | (static_cast<uint8_t>(mfg[1]) << 8);
    if (company != 0x004C) return String();
    switch (static_cast<uint8_t>(mfg[2])) {
        case 0x10: {
            if (mfg.length() < 5) return "Apple: iPhone/iPad/Mac";
            switch (static_cast<uint8_t>(mfg[4]) & 0x0F) {
                case 0x01: return "Apple: iPhone/iPad/Mac (reporting off)";
                case 0x03: return "Apple: iPhone/iPad/Mac (idle)";
                case 0x05: return "Apple: iPhone/iPad/Mac (audio, screen locked)";
                case 0x07: return "Apple: iPhone/iPad/Mac (active, screen on)";
                case 0x09: return "Apple: iPhone/iPad/Mac (video playing)";
                case 0x0A: return "Apple: Watch (on wrist, unlocked)";
                case 0x0B: return "Apple: iPhone/iPad/Mac (just used)";
                case 0x0D: return "Apple: iPhone (driving)";
                case 0x0E: return "Apple: iPhone (on a call)";
                default:   return "Apple: iPhone/iPad/Mac";
            }
        }
        case 0x12: return "Apple: Find My (with owner)";  // short form; the 0x19 form is the tracker
        case 0x02: return "Apple: iBeacon app";
        case 0x03: return "Apple: AirPrint (printer)";
        case 0x05: return "Apple: AirDrop";
        case 0x06: return "Apple: HomeKit accessory";
        case 0x07: return "Apple: AirPods pairing";       // Proximity Pairing, confirmed 0x07
        case 0x08: return "Apple: Hey Siri";
        case 0x09: return "Apple: AirPlay target (TV/HomePod/Mac)";  // confirmed 0x09
        case 0x0A: return "Apple: AirPlay source";
        case 0x0B: return "Apple: Watch (Magic Switch)";
        case 0x0C: return "Apple: Handoff";
        case 0x0D: return "Apple: tethering target";
        case 0x0E: return "Apple: tethering source (hotspot)";
        case 0x0F: return "Apple: Nearby Action";
        // 0x01, 0x13 and 0x16 are live in our captures (120, 11 and 196 distinct
        // MACs) but are not in any published table, so they stay unnamed rather
        // than guessed at.
        default:   return "Apple device";
    }
}

// Label-only names for non-Apple adverts, the same contract as appleRole():
// no confidence, no category, never beeps or lists on its own; a real rule
// always wins. Each UUID was checked against the Bluetooth SIG member list
// (2026-11-23). The registrant is all a UUID proves, so a label names the
// company and adds a use only where a public spec defines it (Fast Pair,
// Eddystone, BTHome, MiBeacon, pvvx thermometers on Environmental Sensing).
// ponytail: linear scan, ~20 entries, only for adverts no rule matched.
static const struct { uint16_t uuid; const char* label; } BLE_UUID_ROLES[] = {
    { 0xFE2C, "Google Fast Pair accessory" },        // earbuds/speakers, Fast Pair spec
    { 0xFEAA, "Eddystone beacon" },                  // Google, Eddystone spec
    { 0xFEF3, "Google: Android / Google device" },
    { 0xFCF1, "Google: Android / Google device" },
    { 0xFE9F, "Google: Android / Google device" },
    { 0xFDF0, "Google: Android / Google device" },
    { 0xFE50, "Google device" },
    { 0xFE26, "Google device" },
    { 0xFCD2, "BTHome sensor (Shelly BLU...)" },     // Allterco, BTHome spec
    { 0xFE95, "Xiaomi device (MiBeacon)" },
    { 0xFD2D, "Xiaomi device" },
    { 0xFDAB, "Xiaomi device" },
    { 0x181A, "Thermometer (pvvx/ATC firmware)" },   // SIG Environmental Sensing service data
    { 0xFD69, "Samsung device" },
    { 0xFE07, "Sonos speaker" },
    { 0xFE03, "Amazon device (Echo/Fire?)" },
    { 0xFE00, "Amazon device (Echo/Fire?)" },
    { 0xFD3D, "SwitchBot device" },                  // Woan Technology
    { 0xFE0F, "Philips Hue light" },                 // Signify
    { 0xFEBE, "Bose audio device" },
    { 0xFD82, "Sony device" },
    { 0xFE61, "Logitech device" },
    { 0xFEB9, "LG device" },
    { 0xFE78, "HP device (printer?)" },
    { 0xFE9A, "Estimote beacon" },
};

static const char* bleUuidRole(const NimBLEUUID& u) {
    if (u.bitSize() != 16) return nullptr;
    for (const auto& r : BLE_UUID_ROLES)
        if (u == NimBLEUUID(r.uuid)) return r.label;
    return nullptr;
}

static const char* bleRole(SWEEP_ADV* dev) {
    if (dev->haveManufacturerData()) {
        std::string mfg = dev->getManufacturerData();
        uint16_t company = mfg.length() >= 2
            ? (uint16_t)(static_cast<uint8_t>(mfg[0]) | (static_cast<uint8_t>(mfg[1]) << 8)) : 0;
        // Microsoft beacons (Swift Pair docs; MS-CDP 2.2.2.2.1): byte 2 is the
        // beacon / scenario type, and a CDP beacon's next byte carries the
        // device type in its low 5 bits.
        if (company == 0x0006 && mfg.length() >= 3) {
            uint8_t kind = static_cast<uint8_t>(mfg[2]);
            if (kind == 0x03) return "Microsoft Swift Pair accessory";
            if (kind == 0x01 && mfg.length() >= 4) {
                switch (static_cast<uint8_t>(mfg[3]) & 0x1F) {
                    case 1:  return "Microsoft: Xbox";
                    case 9: case 15: case 16: return "Microsoft: Windows PC";
                    default: return "Microsoft: Connected Devices beacon";
                }
            }
        }
    }
    size_t sd = dev->getServiceDataCount();
    for (size_t i = 0; i < sd; i++)
        if (const char* r = bleUuidRole(dev->getServiceDataUUID(i))) return r;
    size_t n = dev->haveServiceUUID() ? dev->getServiceUUIDCount() : 0;
    for (size_t i = 0; i < n; i++)
        if (const char* r = bleUuidRole(dev->getServiceUUID(i))) return r;
    return nullptr;
}

// Bluetooth SIG company ID from the manufacturer data, or -1 if this advert
// carries none. The app names the vendor from it -- the one vendor hint that
// survives a randomized address, which is most of BLE.
static int32_t bleCompanyId(SWEEP_ADV* dev) {
    if (!dev->haveManufacturerData()) return -1;
    std::string mfg = dev->getManufacturerData();
    if (mfg.length() < 2) return -1;
    return static_cast<uint8_t>(mfg[0]) | (static_cast<uint8_t>(mfg[1]) << 8);
}

// Forward declaration: upsertAttackTarget is defined later in this file (used
// today only from the WiFi promiscuous callback, below its own definition),
// but the BLE-spam detector inside WatchersScanCallbacks::onResult needs it
// too, and that class is defined earlier in the file.
static void upsertAttackTarget(const String& mac, int rssi, const char* proto,
                                const String& title, uint8_t ch = 0,
                                const char* category = HACKING_GEAR_CATEGORY);

// BLE popup-spam state: distinct RANDOM MACs blasting Apple Proximity Pairing
// (0x07) / Nearby Action (0x0F) adverts. BLE scan callback only, no lock. A
// room of real AirPods (public/static addresses) must never trip this -- only
// rapidly-rotating random MACs do, which is why the gate is `!pubAddr`.
static BleSpamState bleSpamState;

// Tag-flood state, one per tracker type. BLE scan callback only, no lock.
static TagFloodState tagFloodState[TAGFLOOD_TYPES];
static const char* const TAGFLOOD_NAMES[TAGFLOOD_TYPES] = { "Apple Find My", "Google Find My", "Samsung SmartTag", "Tile" };
static int tagFloodType(SWEEP_ADV* dev) {
    if (bleIsAirtag(dev)) return 0;
    String n = bleTrackerNetwork(dev);
    if (n.startsWith("Google")) return 1;
    if (n.startsWith("Samsung")) return 2;
    if (n.startsWith("Tile")) return 3;
    return -1;
}

/**
 * @brief NimBLE Scan Callbacks for Watcher's Watch
 */
#if CONFIG_IDF_TARGET_ESP32C5
class WatchersScanCallbacks : public NimBLEScanCallbacks {
    void onResult(const NimBLEAdvertisedDevice* advertisedDevice) override {
#else
class WatchersScanCallbacks : public NimBLEAdvertisedDeviceCallbacks {
    void onResult(NimBLEAdvertisedDevice* advertisedDevice) override {
#endif
        if (!watchersRunning) return;

        if (watchersMutex == NULL) return;

        String mac = String(advertisedDevice->getAddress().toString().c_str());
        mac.toUpperCase();
        int rssi = advertisedDevice->getRSSI();
        uint32_t now = millis();
        String devName = advertisedDevice->haveName() ? String(advertisedDevice->getName().c_str()) : "";
        bool pubAddr = advertisedDevice->getAddress().getType() == BLE_ADDR_PUBLIC;
        int32_t company = bleCompanyId(advertisedDevice);
        // ponytail: advertised UUIDs only; a tag that hides 0x1802 in GATT gets no Ring button.
        bool ringable = advertisedDevice->isAdvertisingService(NimBLEUUID((uint16_t)0x1802)) ||
                        advertisedDevice->isAdvertisingService(NimBLEUUID((uint16_t)0x1803));

        // BLE popup spam (Flipper "BLE spam" and friends): floods of Apple
        // Proximity-Pairing / Nearby-Action adverts from rotating random MACs
        // that make nearby iPhones throw pairing popups. Count DISTINCT random
        // MACs sending 0x07/0x0F in the window; public/static Apple gear is
        // real traffic and excluded by !pubAddr. Attack toggle only. Keys on
        // a hash of the MAC STRING (not raw address bytes) -- the distinct-set
        // only needs a stable per-MAC key, same technique karma uses for
        // SSIDs, and it sidesteps any NimBLE 1.4-vs-2.x address-byte-order
        // difference between the S3 and C5 cores. No mutex here (matches
        // deauth/karma); upsertAttackTarget takes watchersMutex itself.
        if (attackDetect && !pubAddr && advertisedDevice->haveManufacturerData()) {
            std::string mfgd = advertisedDevice->getManufacturerData();
            if (mfgd.length() >= 3 &&
                (uint8_t)mfgd[0] == 0x4C && (uint8_t)mfgd[1] == 0x00 &&
                ((uint8_t)mfgd[2] == 0x07 || (uint8_t)mfgd[2] == 0x0F)) {
                uint64_t key = attackHash((const uint8_t*)mac.c_str(), mac.length());
                uint32_t nMacs = bleSpamNote(&bleSpamState, key, rssi, now);
                if (nMacs >= ATTACK_BLESPAM_THRESHOLD) {
                    char title[40];
                    snprintf(title, sizeof(title), "%s \xC2\xB7 %u MACs",
                             ATTACK_TITLE_BLESPAM, (unsigned)nMacs);
                    upsertAttackTarget(String(ATTACK_TITLE_BLESPAM), rssi, "BLE", String(title), 0);
                }
            }
        }

        // Tag flood (always on): a spammer's fake trackers each live for an
        // advert or two, and one Tracker row names the flood. It no longer
        // mutes trackers (2026-10-14): driving past real AirTags trips it too,
        // and a muted real tracker is worse than a noisy fake one.
        int ft = tagFloodType(advertisedDevice);
        if (ft >= 0) {
            TagFloodState* fs = &tagFloodState[ft];
            tagFloodNote(fs, attackHash((const uint8_t*)mac.c_str(), mac.length()), rssi, now);
            if (tagFloodActive(fs, now)) {
                char title[80];
                snprintf(title, sizeof(title), "%s \xC2\xB7 %s \xC2\xB7 %u fake",
                         TAGFLOOD_TITLE, TAGFLOOD_NAMES[ft], (unsigned)fs->total);
                upsertAttackTarget(String(TAGFLOOD_TITLE ": ") + TAGFLOOD_NAMES[ft], rssi, "BLE", String(title), 0, "Tracker");
            }
        }

        // Hunting: every advert from the target refreshes the click rate. Done
        // before the mutex so a busy detector never delays the feedback you are
        // physically walking on.
        if (huntMac.length() > 0 && huntMac.equalsIgnoreCase(mac)) {
            updateGeigerRssi(rssi);
            huntLastRssi = rssi;
            huntLastRssiMs = now;
        }

        if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
            // Accumulate confidence across every rule this device matches, so
            // corroborating signals (e.g. OUI + service UUID) add up. Keep the
            // rule/category from the single strongest match for display.
            int confidence = 0;
            int bestWeight = 0;
            String matchedRule = "";
            String matchedCategory = "";

            for (const auto& sig : loadedSignatures) {
                String r = "", c = "";
                int w = matchDeviceAgainstRule(advertisedDevice, sig, r, c);
                if (w > 0) {
                    confidence += w;
                    if (w > bestWeight) {
                        bestWeight = w;
                        matchedRule = r;
                        matchedCategory = c;
                    }
                }
            }

            // Protocol detectors (not signature rules): presence alone is a
            // strong, unambiguous match, so they set the category directly.
            int trackerW = 0;
            String trackerNet = bleTrackerNetwork(advertisedDevice, &trackerW);
            bool dultPresent = false;
            DultState dult = bleDultState(advertisedDevice, &dultPresent);
            bool droneDecoded = false;
            bool separatedTag = false;
            AxonSignalKind axonSig = AXON_SIG_NONE;
            const char* axonTag = nullptr;
            if (bleDecodeRemoteId(advertisedDevice, bleUas)) {
                droneDecoded = odidUseful(bleUas);
                confidence += W_DRONE;
                if (W_DRONE > bestWeight) {
                    bestWeight = W_DRONE;
                    matchedRule = "Remote ID Drone";
                    matchedCategory = "Drone";
                }
            } else if (bleIsAirtag(advertisedDevice)) {
                uint8_t fm = findMyKind(advertisedDevice);
                // Long form + AirTag / other tag = away from its owner. v1 follows
                // only these: a Tile has no separated flag, so the buyer's own
                // Tile would trip every drive.
                separatedTag = (fm == 1 || fm == 2);
                int fmW = (fm == 1 || fm == 2) ? W_TRACKER : W_FINDMY_DEVICE;
                confidence += fmW;
                if (fmW > bestWeight) {
                    bestWeight = fmW;
                    matchedRule = FINDMY_NAMES[fm];
                    matchedCategory = "Tracker";
                }
            } else if (trackerNet.length() > 0) {
                confidence += trackerW;
                if (trackerW > bestWeight) {
                    bestWeight = trackerW;
                    matchedRule = trackerNet;
                    matchedCategory = "Tracker";
                }
            } else if (dultPresent) {
                // v26: only a separated DULT tag beeps; near-owner lists.
                int dW = (dult == DULT_SEPARATED) ? W_TRACKER : W_DULT_NEAR;
                confidence += dW;
                if (dW > bestWeight) {
                    bestWeight = dW;
                    matchedRule = (dult == DULT_SEPARATED) ? "Unwanted-tracker alert (DULT)"
                                                           : "DULT tracker (owner nearby)";
                    matchedCategory = "Tracker";
                }
            } else if (bleInvoxia(advertisedDevice)) {
                confidence += W_INVOXIA;
                if (W_INVOXIA > bestWeight) {
                    bestWeight = W_INVOXIA;
                    matchedRule = "Invoxia GPS tracker";
                    matchedCategory = "Tracker";
                }
            } else if (blePenguin(advertisedDevice)) {
                confidence += W_PENGUIN;
                if (W_PENGUIN > bestWeight) {
                    bestWeight = W_PENGUIN;
                    matchedRule = "Flock Battery (Penguin)";
                    matchedCategory = "Flock Safety";
                }
            } else if ((axonTag = bleAxonBwc(advertisedDevice)) != nullptr) {
                confidence += W_AXON_BWC;
                if (W_AXON_BWC > bestWeight) {
                    bestWeight = W_AXON_BWC;
                    matchedRule = axonTag;
                    matchedCategory = "Axon";
                }
            } else if ((axonSig = bleAxonSignal(advertisedDevice)) == AXON_SIG_SERIAL) {
                confidence += W_AXON_SIGNAL;
                if (W_AXON_SIGNAL > bestWeight) {
                    bestWeight = W_AXON_SIGNAL;
                    matchedRule = "Axon Signal trigger (fe6c serial)";
                    matchedCategory = "Axon";
                }
            } else if (axonSig == AXON_SIG_CADABRA && attackDetect) {
                confidence += W_AXONCADABRA;
                if (W_AXONCADABRA > bestWeight) {
                    bestWeight = W_AXONCADABRA;
                    matchedRule = "AxonCadabra (replayed Axon Signal)";
                    matchedCategory = HACKING_GEAR_CATEGORY;
                }
            } else if (bleFlockFsName(advertisedDevice)) {
                confidence += W_FLOCK_FS;
                if (W_FLOCK_FS > bestWeight) {
                    bestWeight = W_FLOCK_FS;
                    matchedRule = "Flock accessory name (FS-)";
                    matchedCategory = "Flock Safety";
                }
            } else if (matchedRule.length() == 0) {
                // Label only. No confidence, no category, so it cannot beep, is
                // not listed while the filter is on, and counts under Everything
                // alone. A real signature rule always wins the name.
                String role = appleRole(advertisedDevice);
                if (role.length() == 0) {
                    const char* r = bleRole(advertisedDevice);
                    if (r) role = r;
                }
                if (role.length() > 0) matchedRule = role;
            }

            if (confidence > 100) confidence = 100;

            // The confidence score is an annotation, not a gate: the phone
            // classifies on geospatial persistence (a radio pinned to one place
            // across repeat visits is infrastructure), which only works if it
            // sees everything the radio hears — including vendors not on any
            // list. CONF_LIST_MIN now only decides whether the buzzer fires.
            {
                bool found = false;
                for (auto& target : trackedTargets) {
                    if (target.mac.equalsIgnoreCase(mac)) {
                        target.rssi = rssi;
                        target.lastSeenMs = now;
                        target.count++;
                        // Corroboration: this MAC was previously seen over WiFi.
                        int merged = confidence;
                        if (target.protocol == "WiFi" || target.protocol == "BLE+WiFi") {
                            merged = confidence + W_CORROBORATION;
                            target.protocol = "BLE+WiFi";
                        } else {
                            target.protocol = "BLE";
                        }
                        if (merged > 100) merged = 100;
                        if (merged > target.confidence) target.confidence = merged;
                        target.tier = tierForConfidence(target.confidence);
                        if (devName.length() > 0) target.name = devName;
                        target.blePublic = pubAddr;
                        // A scan response often has no manufacturer data; don't
                        // let it erase the company the advert already gave.
                        if (company >= 0) target.bleCompany = company;
                        if (ringable) target.bleRing = true;
                        // Don't let a later non-matching advert wipe a category
                        // an earlier rule match established -- nor an advert
                        // rename a tripped follower back to "Tracker".
                        if (matchedCategory.length() > 0 && !target.follow.tripped) {
                            target.type = matchedCategory;
                            target.matchedRule = matchedRule;
                        }
                        if (droneDecoded) applyDroneData(target, bleUas);
                        // Follow detection: a fresh alert of its own, through the
                        // normal path (beep mask, hunt, egg, ignore, log).
                        if (separatedTag && followNote(target.follow, now, apOdoCount())) {
                            target.type = FOLLOW_CATEGORY;
                            target.alerted = false;
                        }
                        noteAlertForTarget(target, bestWeight,
                                           target.follow.tripped ? String(FOLLOW_CATEGORY) : matchedCategory);
                        found = true;
                        break;
                    }
                }

                if (!found) {
                    WatcherTargetInfo newTarget;
                    newTarget.mac = mac;
                    newTarget.name = devName;
                    newTarget.type = matchedCategory;
                    newTarget.matchedRule = matchedRule;
                    newTarget.rssi = rssi;
                    newTarget.firstSeenMs = now;
                    newTarget.lastSeenMs = now;
                    newTarget.count = 1;
                    newTarget.protocol = "BLE";
                    newTarget.blePublic = pubAddr;
                    newTarget.bleCompany = company;
                    newTarget.bleRing = ringable;
                    newTarget.confidence = confidence;
                    newTarget.tier = tierForConfidence(confidence);
                    newTarget.lastReportedMs = 0;
                    if (droneDecoded) applyDroneData(newTarget, bleUas);
                    if (separatedTag) followNote(newTarget.follow, now, apOdoCount());
                    makeRoomLocked();
                    trackedTargets.push_back(newTarget);

                    // Log only on a signature hit; everything else is tracked
                    // silently. The buzzer decision is noteAlertForTarget's,
                    // and it tests the strongest single signal, not the sum.
                    if (confidence >= CONF_LIST_MIN) {
                        ESP_LOGI(TAG, "[SURVEILLANCE] MAC: %s, Rule: %s, Cat: %s, Conf: %d (%s), RSSI: %d",
                                 mac.c_str(), matchedRule.c_str(), matchedCategory.c_str(),
                                 confidence, newTarget.tier.c_str(), rssi);
                    }
                    noteAlertForTarget(trackedTargets.back(), bestWeight, matchedCategory);
                }
            }
            xSemaphoreGive(watchersMutex);
        }
    }
};

static WatchersScanCallbacks watchersScanCallbacks;

/**
 * @brief Periodic Task to push targets JSON once per second over BLE Serial & WebSerial
 */

static TaskHandle_t watchersWifiHopTaskHandle = NULL;

static void watchersWifiChannelHopperTask(void *pvParameters) {
    (void)pvParameters;
#if CONFIG_IDF_TARGET_ESP32C5
    // Dual-band: the measured schedule for the selected band (c5_radio.h),
    // rebuilt whenever the band setting changes.
    uint8_t channels[20];
    size_t chCount = 0;
    uint8_t hopBand = 0xFF;
    // Per detector run, not per boot: a detector restart (e.g. after a Site
    // Survey capture) warns again if 5 GHz is still rejected.
    bool warned5GhzRejected = false;
#else
    // Hop all US 2.4 GHz channels so a Flock node beaconing off 1/6/11 isn't
    // missed. (ESP32-S3 is 2.4 GHz only.)
    const uint8_t channels[] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11};
#endif
    int chIndex = 0;
    bool extended = false;
    while (watchersRunning) {
#if CONFIG_IDF_TARGET_ESP32C5
        vTaskDelay(pdMS_TO_TICKS(C5_HOP_DWELL_MS));
        if (hopBand != sweepBand) {
            hopBand = sweepBand;
            chCount = c5BuildHop(hopBand, channels, sizeof(channels));
            chIndex = 0;
        }
#else
        vTaskDelay(pdMS_TO_TICKS(150));
#endif
        if (!watchersRunning) break;
        // A drone beacons on one fixed channel, so a channel that just carried
        // Remote ID earns one extra dwell before moving on -- never two in a
        // row, or a drone overhead would park the hopper and blind the rest.
        bool heard = odidHeard;
        odidHeard = false;
        if (heard && !extended && huntMac.length() == 0) { extended = true; continue; }
        extended = false;
        // Parked while hunting a Wi-Fi device. Sweeping thirteen channels means
        // hearing a given access point about one dwell in thirteen, which is
        // fine for finding things and useless for walking one down: the clicker
        // would go quiet every time the hopper moved on. Detection of everything
        // else pauses for the duration, which is the deal you accept when you
        // lock onto one target.
        int parked = huntMac.length() > 0 ? huntChannel : 0;
        if (parked < 1) parked = lockChannel;
#if CONFIG_IDF_TARGET_ESP32C5
        if (parked >= 1 && parked <= 177) {   // 5 GHz targets park too
            esp_err_t chErr = esp_wifi_set_channel(parked, WIFI_SECOND_CHAN_NONE);
            if (chErr != ESP_OK && parked > 14 && !warned5GhzRejected) {
                warned5GhzRejected = true;
                // ESP_LOGW is compiled out at CORE_DEBUG_LEVEL=0 (see the
                // alert print above), so this is a plain print -- otherwise a
                // rejected 5 GHz channel is silent on a headless board.
                if (Serial) Serial.printf("[C5] esp_wifi_set_channel rejected 5 GHz channel %d: %s -- band mode may not have applied\n",
                          parked, esp_err_to_name(chErr));
            }
        } else {
            uint8_t ch = channels[chIndex];
            esp_err_t chErr = esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE);
            if (chErr != ESP_OK && ch > 14 && !warned5GhzRejected) {
                warned5GhzRejected = true;
                // ESP_LOGW is compiled out at CORE_DEBUG_LEVEL=0 (see the
                // alert print above), so this is a plain print -- otherwise a
                // rejected 5 GHz channel is silent on a headless board.
                if (Serial) Serial.printf("[C5] esp_wifi_set_channel rejected 5 GHz channel %d: %s -- band mode may not have applied\n",
                          ch, esp_err_to_name(chErr));
            }
            chIndex = (chIndex + 1) % (int)chCount;
        }
#else
        if (parked >= 1 && parked <= 14) {
            esp_wifi_set_channel(parked, WIFI_SECOND_CHAN_NONE);
        } else {
            esp_wifi_set_channel(channels[chIndex], WIFI_SECOND_CHAN_NONE);
            chIndex = (chIndex + 1) % (int)(sizeof(channels) / sizeof(channels[0]));
        }
#endif
    }
    watchersWifiHopTaskHandle = NULL;
    vTaskDelete(NULL);
}

// Insert/update a target known only from a Remote ID decode. Used by the Wi-Fi
// NAN action-frame path, which carries no SSID, no vendor IE and no OUI worth
// scoring — the decode itself is the whole identification.
static void upsertDroneTarget(const String& mac, int rssi, const char* proto,
                              const ODID_UAS_Data& d, uint8_t ch = 0) {
    if (watchersMutex == NULL) return;
    if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(10)) != pdTRUE) return;
    uint32_t now = millis();
    bool found = false;
    for (auto& t : trackedTargets) {
        if (t.mac.equalsIgnoreCase(mac)) {
            t.rssi = rssi;
            t.lastSeenMs = now;
            t.count++;
            if (W_DRONE > t.confidence) t.confidence = W_DRONE;
            t.tier = tierForConfidence(t.confidence);
            t.type = "Drone";
            t.matchedRule = "Remote ID Drone";
            if (ch > 0) t.wifiCh = ch;
            applyDroneData(t, d);
            noteAlertForTarget(t, W_DRONE, "Drone");
            found = true;
            break;
        }
    }
    if (!found) {
        WatcherTargetInfo t;
        t.mac = mac;
        t.type = "Drone";
        t.matchedRule = "Remote ID Drone";
        t.rssi = rssi;
        t.firstSeenMs = now;
        t.lastSeenMs = now;
        t.count = 1;
        t.protocol = proto;
        t.confidence = W_DRONE;
        t.tier = tierForConfidence(W_DRONE);
        t.lastReportedMs = 0;
        if (ch > 0) t.wifiCh = ch;
        applyDroneData(t, d);
        makeRoomLocked();
        trackedTargets.push_back(t);
        ESP_LOGI(TAG, "[DRONE - %s] MAC: %s, UAS: %s, RSSI: %d",
                 proto, mac.c_str(), t.uasId.c_str(), rssi);
        noteAlertForTarget(trackedTargets.back(), W_DRONE, "Drone");
    }
    xSemaphoreGive(watchersMutex);
}

// Surface a rate-detector hit (deauth/karma/BLE-spam) as an ordinary "Hacking
// gear" row. Same shape as upsertDroneTarget: keyed by mac, takes watchersMutex
// briefly (bail on miss -- never block a radio callback), leaves the once-per-
// appearance beep to noteAlertForTarget. `mac` may be a sentinel string for a
// detector with no single transmitter (BLE popup spam).
static void upsertAttackTarget(const String& mac, int rssi, const char* proto,
                               const String& title, uint8_t ch, const char* category) {
    if (watchersMutex == NULL) return;
    if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(10)) != pdTRUE) return;
    uint32_t now = millis();
    bool found = false;
    for (auto& t : trackedTargets) {
        if (t.mac.equalsIgnoreCase(mac)) {
            t.rssi = rssi; t.lastSeenMs = now; t.count++;
            if (W_ATTACK > t.confidence) t.confidence = W_ATTACK;
            t.tier = tierForConfidence(t.confidence);
            t.type = category;
            t.matchedRule = title;
            if (ch > 0) t.wifiCh = ch;
            noteAlertForTarget(t, W_ATTACK, category);
            found = true; break;
        }
    }
    if (!found) {
        WatcherTargetInfo t;
        t.mac = mac; t.type = category; t.matchedRule = title;
        t.rssi = rssi; t.firstSeenMs = now; t.lastSeenMs = now; t.count = 1;
        t.protocol = proto; t.confidence = W_ATTACK; t.tier = tierForConfidence(W_ATTACK);
        t.lastReportedMs = 0; if (ch > 0) t.wifiCh = ch;
        makeRoomLocked();
        trackedTargets.push_back(t);
        noteAlertForTarget(trackedTargets.back(), W_ATTACK, category);
    }
    xSemaphoreGive(watchersMutex);
}

// Deauth-burst state: touched ONLY from the single-threaded Wi-Fi promiscuous
// callback, so it needs no lock (same rule as wifiUas/pwngridBuf).
static DeauthState deauthState;

// Karma/PineAP state: one BSSID answering probes for many SSIDs. Promiscuous
// callback only, no lock.
static KarmaState karmaState;

// Associated clients, heard from their own data frames. Filter off only (the
// hardware filter passes DATA only while scanAll is on, see applyWifiFilter),
// list-only: confidence stays 0, so it can never beep or log. Client-sent
// frames only (ToDS=1, FromDS=0): addr2 is the client, addr1 the BSSID, and
// the RSSI is the client's own -- a FromDS frame's RSSI is the AP's, and Hunt
// would walk you to the router. Null / QoS-null keepalives count, which is
// what catches an idle camera on its own VLAN.
// The channel a target really uses. Caller holds watchersMutex. A client's own
// wifiCh comes from data frames, which carry no DS element, so it is whatever
// the radio was tuned to -- 2.4 GHz leakage makes it 5 or 7 for an AP on 6 --
// and its AP's channel (from the AP's DS element) wins when the AP is tracked.
// Hunt parked on that leaked channel (2026-12-01): it heard the target only
// up close, then went silent as if it had switched off, and never recovered.
static int parkChannelLocked(const WatcherTargetInfo& t) {
    if (t.bssid[0] | t.bssid[1] | t.bssid[2] | t.bssid[3] | t.bssid[4] | t.bssid[5]) {
        char b[20];
        snprintf(b, sizeof(b), "%02X:%02X:%02X:%02X:%02X:%02X",
                 t.bssid[0], t.bssid[1], t.bssid[2], t.bssid[3], t.bssid[4], t.bssid[5]);
        for (const auto& ap : trackedTargets)
            if (ap.wifiCh > 0 && ap.mac.equalsIgnoreCase(b)) return ap.wifiCh;
    }
    return t.wifiCh;
}

static void noteDataClient(const uint8_t* payload, const wifi_promiscuous_pkt_t* packet) {
    uint8_t ds = payload[1] & 0x03;
    const uint8_t* bss = payload + 4;
    const uint8_t* sta = payload + 10;
    if (ds != 0x01 || (sta[0] & 0x01) || memcmp(sta, bss, 6) == 0) return;
    if (watchersMutex == NULL) return;
    int rssi = packet->rx_ctrl.rssi;
    char macBuf[20];
    snprintf(macBuf, sizeof(macBuf), "%02X:%02X:%02X:%02X:%02X:%02X",
             sta[0], sta[1], sta[2], sta[3], sta[4], sta[5]);
    if (huntMac.length() > 0 && huntMac.equalsIgnoreCase(macBuf)) {
        huntWifiRssi = rssi;
        huntWifiRssiMs = millis();
        huntLastRssi = rssi;
        huntLastRssiMs = huntWifiRssiMs;
    }
    if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(10)) != pdTRUE) return;
    uint32_t now = millis();
    WatcherTargetInfo* t = nullptr;
    for (auto& target : trackedTargets) {
        if (target.mac.equalsIgnoreCase(macBuf)) { t = &target; break; }
    }
    if (!t) {
        WatcherTargetInfo n;
        n.mac = macBuf;
        n.firstSeenMs = now;
        n.count = 0;
        n.protocol = "WiFi";
        n.confidence = 0;
        n.tier = tierForConfidence(0);
        n.lastReportedMs = 0;
        makeRoomLocked();
        trackedTargets.push_back(n);
        t = &trackedTargets.back();
    }
    t->rssi = rssi;
    t->lastSeenMs = now;
    t->count++;
    if (t->wifiRole == 0) t->wifiRole = 1;          // AP stays sticky
    if (t->protocol == "BLE") t->protocol = "BLE+WiFi";
    t->wifiCh = packet->rx_ctrl.channel;
    memcpy(t->bssid, bss, 6);
    xSemaphoreGive(watchersMutex);
}

static void watchersWifiPromiscuousCallback(void* buf, wifi_promiscuous_pkt_type_t type) {
    if (!watchersRunning) return;
    if (type != WIFI_PKT_MGMT && !(type == WIFI_PKT_DATA && scanAll)) return;
    
    wifi_promiscuous_pkt_t *packet = (wifi_promiscuous_pkt_t *)buf;
#if CONFIG_IDF_TARGET_ESP32C5
    // The C5 driver passes frames that failed reception; the S3's never did.
    // They are random bytes (every type/subtype incl. reserved type 3, thousands of
    // fake transmitters on the bench) and would feed the IE walk and OUI rules junk.
    if (packet->rx_ctrl.rx_state != 0) return;
#endif
    uint8_t *payload = packet->payload;
    int length = packet->rx_ctrl.sig_len;
    int rssi = packet->rx_ctrl.rssi;
    
    if (length < 24) return;
    
    uint8_t fc0 = payload[0];
    uint8_t ftype = (fc0 >> 2) & 0x03;
    uint8_t fsubtype = (fc0 >> 4) & 0x0F;
    
    uint8_t *addr1 = payload + 4;
    uint8_t *addr2 = payload + 10;

    if (type == WIFI_PKT_DATA) { noteDataClient(payload, packet); return; }

    // Beacon / probe response: an AP. BSSID is addr3; a locally-administered
    // one is a phone hotspot or a virtual AP, which moves with somebody.
    if (apOdo && ftype == 0 && (fsubtype == 8 || fsubtype == 5) && !(payload[16] & 0x02))
        odoNote(*apOdo, payload + 16, millis());

    // Remote ID over Wi-Fi NAN: an Action frame addressed to the ASTM NAN
    // cluster 51:6F:9A:01:00:00. The opendroneid helper validates and unpacks
    // the whole frame, including the transmitter MAC (which is inside the
    // service descriptor, not the 802.11 header).
    {
        static const uint8_t nanDest[6] = {0x51, 0x6F, 0x9A, 0x01, 0x00, 0x00};
        if (memcmp(nanDest, addr1, 6) == 0) {
            odidHeard = true;
            memset(&wifiUas, 0, sizeof(wifiUas));
            char nanMacRaw[6] = {0};
            if (odid_wifi_receive_message_pack_nan_action_frame(&wifiUas, nanMacRaw, payload, length) == 0
                && odidUseful(wifiUas)) {
                char nanMacBuf[20];
                snprintf(nanMacBuf, sizeof(nanMacBuf), "%02X:%02X:%02X:%02X:%02X:%02X",
                         (uint8_t)nanMacRaw[0], (uint8_t)nanMacRaw[1], (uint8_t)nanMacRaw[2],
                         (uint8_t)nanMacRaw[3], (uint8_t)nanMacRaw[4], (uint8_t)nanMacRaw[5]);
                upsertDroneTarget(String(nanMacBuf), rssi, "WiFi", wifiUas, packet->rx_ctrl.channel);
            }
            return;
        }
    }

    // Deauthentication (subtype 12) / disassociation (subtype 10) burst: an
    // aircrack/Pineapple signature. These already reach us (mgmt filter) and are
    // dropped by the 4/5/8 test below. Count per transmitter in a sliding window;
    // a broadcast deauth (addr1 = ff:ff:ff:ff:ff:ff) hits every client at once and
    // counts double. Attack toggle only -- roaming APs deauth constantly.
    if (attackDetect && ftype == 0 && (fsubtype == 12 || fsubtype == 10)) {
        // A router re-sends a deauth up to 7 times to a client that is already
        // gone; every retry carries the 802.11 Retry bit (flags byte, 0x08).
        // Counting them turned 7 real frames + 50 retries into a false flood
        // (lookout field capture 2026-12-27). Count first transmissions only.
        if (payload[1] & 0x08) return;
        static const uint8_t bcast[6] = {0xFF,0xFF,0xFF,0xFF,0xFF,0xFF};
        bool isBroadcast = (memcmp(addr1, bcast, 6) == 0);
        uint32_t frames = deauthNote(&deauthState, attackMac48(addr2), isBroadcast, millis());
        if (frames >= ATTACK_DEAUTH_THRESHOLD) {
            char m[18]; snprintf(m, sizeof(m), "%02X:%02X:%02X:%02X:%02X:%02X",
                addr2[0], addr2[1], addr2[2], addr2[3], addr2[4], addr2[5]);
            char title[40]; snprintf(title, sizeof(title), "%s \xC2\xB7 %u frames \xC2\xB7 ch %u",
                ATTACK_TITLE_DEAUTH, (unsigned)frames, (unsigned)packet->rx_ctrl.channel);
            upsertAttackTarget(String(m), rssi, "WiFi", String(title), packet->rx_ctrl.channel);
        }
        return;   // a deauth is never a probe/beacon; done with this frame
    }

    // Probe Request (subtype 4) or Beacon (subtype 8) or Probe Response (subtype 5)
    if (ftype == 0 && (fsubtype == 4 || fsubtype == 5 || fsubtype == 8)) {
        if (watchersMutex == NULL) return;
        
        int wifiConfidence = 0;
        int bestWeight = 0;
        String matchedRule = "";
        String matchedCategory = "";
        bool droneDecoded = false;
        String foundSsid = "";
        // The AP's own channel, from the DS Parameter Set IE (id 3, 1-byte
        // payload) if the frame carries one. 0 = absent (e.g. a probe request,
        // which names no channel of its own). rx_ctrl.channel is the hopper's
        // tuned channel, not the transmitter's -- 2.4 GHz adjacent-channel
        // leakage means an AP on 6 is routinely heard while tuned to 4-8, which
        // made the band/channel chip lie. Prefer dsCh when present.
        int dsCh = 0;
        // Gate for the wildcard-probe signature below. True only when the OUI
        // matched a rule whose category is Flock: a Cradlepoint or Sierra router
        // sending a wildcard probe is not a camera, and scoring it as one would
        // be the bandOf() mistake again — a weak hint naming the wrong vendor is
        // worse than no hint at all.
        bool flockOui = false;
        // Beacons and probe responses come from an AP, probe requests from a client.
        uint8_t role = (fsubtype == 4) ? 1 : 2;

        // 1. Check OUI (weak signal)
        String mac = "";
        char macBuf[20];
        snprintf(macBuf, sizeof(macBuf), "%02X:%02X:%02X:%02X:%02X:%02X", addr2[0], addr2[1], addr2[2], addr2[3], addr2[4], addr2[5]);
        mac = String(macBuf);

        // Hunt hints. Volatile writes only -- no mutex, no buzzer call: this is
        // the promiscuous callback and it must not block. The 1 Hz task applies
        // the RSSI to the clicker and the hopper reads the channel.
        if (huntMac.length() > 0 && huntMac.equalsIgnoreCase(mac)) {
            huntWifiRssi = rssi;
            huntWifiRssiMs = millis();
            huntLastRssi = rssi;
            huntLastRssiMs = huntWifiRssiMs;
        }
        String cleanMac = "";
        for (size_t i = 0; i < mac.length(); i++) {
            char c = mac[i];
            if (c != ':' && c != '-') cleanMac += (char)toupper(c);
        }

        if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
            for (const auto& sig : loadedSignatures) {
                if (sig.oui.length() > 0 && sig.ssidPrefix.length() == 0 && !ruleGatedOff(sig)) {
                    String cleanOui = "";
                    for (size_t i = 0; i < sig.oui.length(); i++) {
                        char c = sig.oui[i];
                        if (c != ':' && c != '-') cleanOui += (char)toupper(c);
                    }
                    if (cleanMac.startsWith(cleanOui)) {
                        // Wi-Fi only ever evaluates the OUI here -- a rule that
                        // also states mfg_id/device_name/service_uuid has
                        // conditions this callback cannot check (those are
                        // BLE-only fields), so its own weight can only replace
                        // the sum when the OUI is the rule's whole condition.
                        // Otherwise this is a partial match and stays at the
                        // generic Wi-Fi OUI weight, same as an unweighted rule.
                        bool ouiOnly = sig.mfgId.length() == 0 && sig.deviceName.length() == 0 && sig.serviceUuid.length() == 0;
                        int w = (ouiOnly && sig.weight > 0) ? sig.weight : W_WIFI_OUI;
                        wifiConfidence += w;
                        if (sig.category == "Flock Safety") flockOui = true;
                        if (w > bestWeight) {
                            bestWeight = w;
                            matchedRule = sig.name.length() > 0 ? sig.name : "WiFi OUI Match";
                            matchedCategory = sig.category;
                        }
                        break;
                    }
                }
            }
            xSemaphoreGive(watchersMutex);
        }

        // 2. Strong signals: Lite-On Flock vendor IE (50:6F:9A) and Flock SSIDs.
        // Scanned unconditionally so they add to (not replace) the OUI weight.
        if (length > 24 + 12) {
            int offset = (fsubtype == 4) ? 24 : 36;
            int body_len = length - offset - 4; // -4 for FCS
            const uint8_t *body = payload + offset;
            bool ieHit = false, ssidHit = false;
            // The wildcard-probe signature, scored after the loop. The FCS is
            // already stripped by body_len above, which is why this needs none
            // of upstream's retry-with-(len-4) dance — do not "simplify" that
            // subtraction away.
            bool wildcardSsid = false, liteonSig = false;
            // Pwnagotchi (pwngrid) beacons carry the advertisement chunked at 0xFF
            // across vendor IE 222 (IDWhisperPayload), and a 1-byte IE 223
            // (IDWhisperCompression = 0x01) iff that payload is gzip-compressed.
            // Confirmed from pwngrid v1.10.3 source (2026-09-20), not a guess.
            // Reassemble the 222 chunks in-frame, then parse after the walk. Only
            // while the attack toggle is on and only on beacons. pwngridBuf is
            // file-static (below) — the promiscuous callback is single-threaded.
            bool pwnScan = attackDetect && fsubtype == 8;
            bool pwnMac  = (addr2[0]==0xDE && addr2[1]==0xAD && addr2[2]==0xBE &&
                            addr2[3]==0xEF && addr2[4]==0xDE && addr2[5]==0xAD);
            int  pwnLen  = 0;
            bool pwnGzip = false;   // IE 223 seen == payload is gzip

            int b = 0;
            while (b < body_len - 1) {
                uint8_t id = body[b];
                uint8_t elen = body[b+1];
                if (b + 2 + elen > body_len) break;

                // The Flock stack's exact Lite-On vendor IE: tag 221, length 7,
                // payload 50:6f:9a:16:03:01:03. Independent of the weak
                // prefix-only check below (which keeps its own !ieHit guard), so
                // the two never double-count.
                // DS Parameter Set: the transmitter's own channel. Present on
                // beacons/probe responses (and some probe requests); a client's
                // probe request typically has none, so it keeps rx_ctrl.channel
                // below (band is still right, "heard while tuned to" this chan).
                if (id == 3 && elen == 1) {
                    dsCh = body[b+2];
                }

                if (id == 221 && elen == 7 &&
                    body[b+2] == 0x50 && body[b+3] == 0x6F && body[b+4] == 0x9A &&
                    body[b+5] == 0x16 && body[b+6] == 0x03 &&
                    body[b+7] == 0x01 && body[b+8] == 0x03) {
                    liteonSig = true;
                }

                if (!ieHit && id == 221 && elen >= 4 && body[b+2] == 0x50 && body[b+3] == 0x6F && body[b+4] == 0x9A) {
                    ieHit = true;
                    wifiConfidence += W_WIFI_IE;
                    // Deliberately does NOT set a category: 50:6F:9A is Lite-On's
                    // general OUI, present in countless consumer WiFi chips. It
                    // is a weak corroborating hint, not a vendor identification.
                    if (W_WIFI_IE > bestWeight) { bestWeight = W_WIFI_IE; matchedRule = "Lite-On Vendor IE (weak)"; }
                }

                // Drone Remote ID over WiFi Beacon, decoded in full. FA:0B:BC is
                // the ASD-STAN / ASTM OUI (odid_wifi.c); 90:3A:E6 is Parrot's
                // MA-L, which early Parrot Remote ID beacons used. Parrot puts
                // other vendor IEs under the same OUI, so that branch must carry
                // the Remote ID vendor type 0x0D or it scored W_DRONE on any
                // Parrot IE (v23; spotted via RF Sentinel's RemoteId.kt).
                if (id == 221 && elen >= 6 &&
                    ((body[b+2] == 0x90 && body[b+3] == 0x3A && body[b+4] == 0xE6 && body[b+5] == 0x0D) ||
                     (body[b+2] == 0xFA && body[b+3] == 0x0B && body[b+4] == 0xBC))) {
                    // v27: only vendor type 0x0D carries ASTM messages. China's
                    // GB 46750 uses FA:0B:BC type 0xF0 with its own layout
                    // (sd1471123/esp32-ChinaRemoteID_Scan_Sim, MIT): still a
                    // drone, never fed to the ODID decoder.
                    bool astmFrame = body[b+5] == 0x0D;
                    odidHeard = true;
                    wifiConfidence += W_DRONE;
                    if (W_DRONE > bestWeight) {
                        bestWeight = W_DRONE;
                        matchedRule = "Remote ID Drone";
                        matchedCategory = "Drone";
                    }
                    // The ODID payload starts after OUI (3) + vendor type (1) +
                    // message counter (1). Length comes from this element's own
                    // elen — Sky Sweeper used "everything to end of frame",
                    // which fed the decoder every subsequent IE plus the FCS as
                    // if it were drone payload.
                    int odidLen = (int)elen - 5;
                    if (astmFrame && odidLen > 0) {
                        memset(&wifiUas, 0, sizeof(wifiUas));
                        odidDecodeInto(wifiUas, body + b + 7, (size_t)odidLen);
                        droneDecoded = odidUseful(wifiUas);
                    }
                }

                // PorkChop's BACON mode (0ct0sec/M5PORKCHOP bacon.cpp, MIT) puts
                // vendor IE 50:52:4B ("PRK", not a registered OUI, so nothing
                // real collides) type 0x01 in its fake beacons. Attack only.
                if (attackDetect && fsubtype == 8 && id == 221 && elen >= 4 &&
                    body[b+2] == 0x50 && body[b+3] == 0x52 && body[b+4] == 0x4B &&
                    body[b+5] == 0x01) {
                    wifiConfidence += W_BACON;
                    if (W_BACON > bestWeight) {
                        bestWeight = W_BACON;
                        matchedRule = "PorkChop BACON beacon";
                        matchedCategory = HACKING_GEAR_CATEGORY;
                    }
                }

                // v25: DJI DroneID, vendor IE 26:37:12 in an older DJI
                // aircraft's beacons (Fieldwatch catalog 99; Kismet's
                // dot11_ie_221_dji_droneid.h). It proves a DJI flight stack,
                // so it lists; the payload's position is not decoded.
                if (fsubtype == 8 && id == 221 && elen >= 3 &&
                    body[b+2] == 0x26 && body[b+3] == 0x37 && body[b+4] == 0x12) {
                    wifiConfidence += W_DJI_DRONEID;
                    if (W_DJI_DRONEID > bestWeight) {
                        bestWeight = W_DJI_DRONEID;
                        matchedRule = "DJI DroneID beacon";
                        matchedCategory = "Drone";
                    }
                }
                // v25: France's "signalement electronique" drone beacon
                // (decree of 27 Dec 2019): vendor IE 6A:5C:35 type 0x01 (RF
                // Sentinel RemoteId.kt; khancyr/droneID_FR). Only a drone sends
                // it, so it scores like Remote ID. Presence only: the TLVs
                // (ID, position) are not decoded.
                if (fsubtype == 8 && id == 221 && elen >= 4 &&
                    body[b+2] == 0x6A && body[b+3] == 0x5C && body[b+4] == 0x35 &&
                    body[b+5] == 0x01) {
                    wifiConfidence += W_DRONE;
                    if (W_DRONE > bestWeight) {
                        bestWeight = W_DRONE;
                        matchedRule = "French drone ID beacon";
                        matchedCategory = "Drone";
                    }
                }

                // A zero-length SSID IE on a probe request is a wildcard probe:
                // "any AP, answer me". Meaningless alone — every phone does it
                // — and the whole signal is that it came from a Flock OUI.
                if (id == 0 && elen == 0 && fsubtype == 4) wildcardSsid = true;

                if (pwnScan && id == 222 && elen > 0 &&
                    pwnLen + (int)elen < (int)sizeof(pwngridBuf)) {
                    memcpy(pwngridBuf + pwnLen, body + b + 2, elen);
                    pwnLen += (int)elen;
                }
                if (pwnScan && id == 223 && elen >= 1 && body[b+2] == 0x01) pwnGzip = true;

                if (id == 0 && elen > 0 && elen <= 32) {
                    char ssid[33] = {0};
                    memcpy(ssid, body + b + 2, elen);
                    // Keep the name as broadcast, for display. Only beacons and
                    // probe responses advertise the sender's own network; a
                    // probe request names the network a client is hunting for,
                    // which says nothing about the device sending it.
                    if (fsubtype == 8 || fsubtype == 5) foundSsid = String(ssid);
                    String ssidStr = String(ssid);
                    ssidStr.toLowerCase();
                    // "flock-" as a PREFIX: the Falcon's own hotspot is "Flock-" +
                    // the MAC's last 6 chars (WifiApService, 2026-09-21 firmware
                    // dump), and a bare substring matched home routers named
                    // "FlockNation" (TP-Link, in our own captures). The six are
                    // plain hex, no colons: all 803 Flock networks in published
                    // drive data (Flock-You-Android 6feee72), so "Flock-family"
                    // is somebody's house. "fs_" / "pigvision" were BLE *name*
                    // patterns, never SSIDs: as substrings they matched
                    // "Chiefs_Guest" and logged a Ubiquiti AP as an ALPR.
                    if (!ssidHit && ssidStr.length() == 12 && ssidStr.startsWith("flock-") &&
                        strspn(ssidStr.c_str() + 6, "0123456789abcdef") == 6) {
                        ssidHit = true;
                        wifiConfidence += W_WIFI_SSID;
                        if (W_WIFI_SSID > bestWeight) {
                            bestWeight = W_WIFI_SSID;
                            matchedRule = "Flock SSID Signature";
                            matchedCategory = "Flock Safety";   // SSID match IS vendor-specific
                        }
                    }
                }

                b += 2 + elen;
            }

            // The IE 50:6f:9a:16:03:01:03 is NOT a Flock camera on its own. It
            // alerted standalone for a while and caught passers-by: 2026-09-12
            // captures found it on AzureWave, China Dragon and Guangzhou Shiyuan
            // consumer modules (public MACs, -83..-92 dBm, one or two probes
            // each). 50:6f:9a is the Wi-Fi Alliance OUI, and 16 / 03 01 03 reads
            // as the MBO "cellular data capability" attribute, which any MBO
            // client may send. So it only tightens the listed-Flock-OUI wildcard
            // probe, the way upstream uses it. Random-MAC cameras need a real
            // tell from a capture at a pole (operator's phone WiFi off) first.
            if (flockOui && wildcardSsid) {
                int w = liteonSig ? W_WIFI_IE_SIG : W_WIFI_PROBE;
                wifiConfidence += w;
                if (w > bestWeight) {
                    bestWeight = w;
                    matchedRule = liteonSig ? "Flock probe + IE" : "Flock wildcard probe";
                    matchedCategory = "Flock Safety";
                }
            }

            // Pwnagotchi: the reassembled IE-222 payload is the advertisement —
            // raw JSON, or gzip when IE 223 = 1. A real advert normally compresses
            // (confirmed from pwngrid v1.10.3 source), so the gzip path is the
            // common one in the field; the raw path is what our bench emitter and
            // the `raw` scapy beacon send. pwngrid-specific fields are the
            // discriminator — the source MAC alone proves nothing (it is
            // editable). A garbage/partial parse just fails and never alerts.
            if (pwnScan && pwnLen > 0) {
                const char* json = nullptr;
                if (pwnGzip) {
#ifdef PWN_HAS_GUNZIP
                    // gzip = 10-byte header (pwngrid's writer sets no optional
                    // fields), raw DEFLATE, 8-byte trailer. Strip the header and
                    // inflate; tinfl stops at the DEFLATE end and ignores the
                    // trailer. NON_WRAPPING output = our buffer holds it all.
                    if (pwnLen > 18 && (uint8_t)pwngridBuf[0] == 0x1F &&
                                        (uint8_t)pwngridBuf[1] == 0x8B) {
                        tinfl_init(&pwnInflator);
                        size_t inSz  = (size_t)(pwnLen - 10);
                        size_t outSz = sizeof(pwnJson) - 1;
                        tinfl_status st = tinfl_decompress(&pwnInflator,
                            (const mz_uint8*)(pwngridBuf + 10), &inSz,
                            (mz_uint8*)pwnJson, (mz_uint8*)pwnJson, &outSz,
                            TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
                        if (st == TINFL_STATUS_DONE) { pwnJson[outSz] = 0; json = pwnJson; }
                    }
#endif
                    // (PWN_HAS_GUNZIP is now defined on both boards -- see the
                    // include block at the top of this file.)
                } else {
                    pwngridBuf[pwnLen] = 0;
                    json = pwngridBuf;
                }
                JsonDocument pdoc;
                if (json && deserializeJson(pdoc, json) == DeserializationError::Ok &&
                    (pdoc["pwnd_tot"].is<long>() || pdoc["pwnd_run"].is<long>() ||
                     !pdoc["grid_version"].isNull())) {
                    long tot = pdoc["pwnd_tot"] | (pdoc["pwnd_run"] | -1L);
                    const char* nm = pdoc["name"] | "";
                    char clean[25]; int ci = 0;
                    for (int i = 0; nm[i] && ci < (int)sizeof(clean) - 1; i++)
                        if (nm[i] >= 0x20 && nm[i] != '"' && nm[i] != '\\' && (uint8_t)nm[i] < 0x7F)
                            clean[ci++] = nm[i];
                    clean[ci] = 0;
                    char rbuf[64];
                    if (tot >= 0) snprintf(rbuf, sizeof(rbuf), "Pwnagotchi '%s' - %ld pwned", clean, tot);
                    else          snprintf(rbuf, sizeof(rbuf), "Pwnagotchi '%s'", clean);
                    int w = pwnMac ? W_PWNGRID + W_CORROBORATION : W_PWNGRID;
                    if (w > 100) w = 100;
                    wifiConfidence += w;
                    if (w > bestWeight) {
                        bestWeight = w;
                        matchedRule = String(rbuf);
                        matchedCategory = HACKING_GEAR_CATEGORY;
                    }
                }
            }
        }

        // Karma / PineAP: one BSSID (addr2) sending PROBE RESPONSES for many
        // distinct SSIDs is "impersonate all networks". A legit multi-SSID AP
        // uses distinct BSSIDs per SSID, so this fans out from one. Attack only.
        if (attackDetect && fsubtype == 5 && foundSsid.length() > 0) {
            uint64_t sh = attackHash((const uint8_t*)foundSsid.c_str(), foundSsid.length());
            uint32_t nSsids = karmaNote(&karmaState, attackMac48(addr2), sh, millis());
            if (nSsids >= ATTACK_KARMA_THRESHOLD) {
                char m[18]; snprintf(m, sizeof(m), "%02X:%02X:%02X:%02X:%02X:%02X",
                    addr2[0], addr2[1], addr2[2], addr2[3], addr2[4], addr2[5]);
                char title[40]; snprintf(title, sizeof(title), "%s \xC2\xB7 %u SSIDs",
                    ATTACK_TITLE_KARMA, (unsigned)nSsids);
                upsertAttackTarget(String(m), rssi, "WiFi", String(title), packet->rx_ctrl.channel);
            }
        }

        // SSID-prefix rules (Axon body cams broadcast AB3-... while pairing).
        // foundSsid is set only for beacons and probe responses: a probe
        // request names the network a client wants, not the sender. Same
        // bounded lock as the OUI loop above; first matching rule wins.
        if (foundSsid.length() > 0 &&
            xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
            for (const auto& sig : loadedSignatures) {
                if (sig.ssidPrefix.length() == 0 || ruleGatedOff(sig) ||
                    !foundSsid.startsWith(sig.ssidPrefix)) continue;
                // A rule with an OUI is still an AND: the SSID prefix alone
                // isn't enough, the frame's own source MAC must also start
                // with it. Reuses the cleanMac built above for the OUI loop.
                if (sig.oui.length() > 0) {
                    String cleanOui = "";
                    for (size_t i = 0; i < sig.oui.length(); i++) {
                        char c = sig.oui[i];
                        if (c != ':' && c != '-') cleanOui += (char)toupper(c);
                    }
                    if (!cleanMac.startsWith(cleanOui)) continue;
                }
                // Same principle as the OUI loop: mfg_id/device_name/
                // service_uuid are BLE-only conditions this callback can't
                // check, so a rule that states any of them can't have its own
                // weight applied here -- fall back to the generic SSID weight.
                bool ouiOnly = sig.mfgId.length() == 0 && sig.deviceName.length() == 0 && sig.serviceUuid.length() == 0;
                int w = (ouiOnly && sig.weight > 0) ? sig.weight : W_WIFI_SSID;
                wifiConfidence += w;
                if (w > bestWeight) {
                    bestWeight = w;
                    matchedRule = sig.name.length() > 0 ? sig.name : "SSID prefix match";
                    matchedCategory = sig.category;
                }
                break;
            }
            xSemaphoreGive(watchersMutex);
        }

        if (wifiConfidence > 100) wifiConfidence = 100;

        // Same as the BLE path: harvest everything, score is an annotation.
        if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
            bool found = false;
            uint32_t now = millis();
            for (auto& target : trackedTargets) {
                if (target.mac.equalsIgnoreCase(mac)) {
                    target.rssi = rssi;
                    target.lastSeenMs = now;
                    target.count++;
                    int merged = wifiConfidence;
                    // Corroboration: this MAC was previously seen over BLE.
                    if (target.protocol == "BLE" || target.protocol == "BLE+WiFi") {
                        merged = wifiConfidence + W_CORROBORATION;
                        target.protocol = "BLE+WiFi";
                    } else {
                        target.protocol = "WiFi";
                    }
                    if (merged > 100) merged = 100;
                    if (merged > target.confidence) target.confidence = merged;
                    target.tier = tierForConfidence(target.confidence);
                    // Label by what actually matched. The old code stamped
                    // "Flock Safety" on every WiFi hit, so a Cradlepoint router
                    // or a stray ESP32 was reported as a Flock camera.
                    if (matchedRule.length() > 0) {
                        target.type = matchedCategory;
                        target.matchedRule = matchedRule;
                    }
                    if (foundSsid.length() > 0) target.ssid = foundSsid;
                    if (role > target.wifiRole) target.wifiRole = role;
                    target.wifiCh = dsCh > 0 ? dsCh : packet->rx_ctrl.channel;
                    if (droneDecoded) applyDroneData(target, wifiUas);
                    noteAlertForTarget(target, bestWeight, matchedCategory);
                    found = true;
                    break;
                }
            }
            if (!found) {
                WatcherTargetInfo newTarget;
                newTarget.mac = mac;
                newTarget.name = "";
                newTarget.type = matchedCategory;
                newTarget.matchedRule = matchedRule;
                newTarget.rssi = rssi;
                newTarget.firstSeenMs = now;
                newTarget.lastSeenMs = now;
                newTarget.count = 1;
                newTarget.protocol = "WiFi";
                newTarget.ssid = foundSsid;
                newTarget.wifiRole = role;
                newTarget.wifiCh = dsCh > 0 ? dsCh : packet->rx_ctrl.channel;
                newTarget.confidence = wifiConfidence;
                newTarget.tier = tierForConfidence(wifiConfidence);
                newTarget.lastReportedMs = 0;
                if (droneDecoded) applyDroneData(newTarget, wifiUas);
                makeRoomLocked();
                trackedTargets.push_back(newTarget);

                if (wifiConfidence >= CONF_LIST_MIN) {
                    ESP_LOGI(TAG, "[SURVEILLANCE - WIFI] MAC: %s, Rule: %s, Conf: %d (%s), RSSI: %d",
                             mac.c_str(), matchedRule.c_str(), wifiConfidence, newTarget.tier.c_str(), rssi);
                }
                noteAlertForTarget(trackedTargets.back(), bestWeight, matchedCategory);
            }
            xSemaphoreGive(watchersMutex);
        }
    }
}

// Operator state lives here so the board comes back exactly as it was left.
// A detector wired into a car loses power every time the engine stops; one on a
// battery pack loses it whenever the pack is swapped. Neither is a reason to
// forget what it was told to do.
#define STATE_NVS_NS "sweep-st"

static void persistState() {
    Preferences prefs;
    if (!prefs.begin(STATE_NVS_NS, false)) {
        ESP_LOGW(TAG, "Could not open %s — state will not survive a reboot", STATE_NVS_NS);
        return;
    }
    if (huntMac.length() > 0) prefs.putString("hunt", huntMac);
    else                      prefs.remove("hunt");
    prefs.putBool("scanall", scanAll);
    prefs.putBool("attack", attackDetect);
    prefs.putUChar("beepmask", beepMask);
    prefs.putUChar("bmv", 1);   // mask knows about ALERT_FOLLOW (restoreWatchersState)
    prefs.putBool("log", alertLogOn);
#if CONFIG_IDF_TARGET_ESP32C5
    prefs.putUChar("band", sweepBand);
#endif
    prefs.end();
}

void restoreWatchersState() {
    Preferences prefs;
    if (!prefs.begin(STATE_NVS_NS, true)) return;
    String mac = prefs.getString("hunt", "");
    bool all = prefs.getBool("scanall", false);
    bool atk = prefs.getBool("attack", false);
    uint8_t mask = prefs.getUChar("beepmask", BEEP_MASK_DEFAULT);
    // A mask stored before Following existed has bit 5 clear, which would ship
    // the new alert muted to every upgraded board. Turn it on once; persistState()
    // writes the marker, so an operator's later mute of Following sticks.
    if (!prefs.isKey("bmv")) mask |= 1 << ALERT_FOLLOW;
    bool logOn = prefs.getBool("log", true);
#if CONFIG_IDF_TARGET_ESP32C5
    uint8_t band = prefs.getUChar("band", BAND_BOTH);
    sweepBand = (band <= BAND_5) ? band : BAND_BOTH;
#endif
    // A blob whose length is not a whole number of entries is from some other
    // format: drop it rather than read garbage MACs into the gate. Read into a
    // local buffer first -- this runs on every startWatchersWatch() (including
    // after a capture), and writing ignoreList/ignoreCount directly here would
    // race a concurrent addIgnore()/removeIgnore() on the NimBLE host task.
    IgnoreEntry igBuf[IGNORE_MAX];
    uint8_t igCount = 0;
    size_t igLen = prefs.getBytesLength("ignore");
    if (igLen > 0 && igLen % sizeof(IgnoreEntry) == 0 && igLen <= sizeof(igBuf)) {
        prefs.getBytes("ignore", igBuf, igLen);
        igCount = (uint8_t)(igLen / sizeof(IgnoreEntry));
    }
    prefs.end();

    beepMask = mask & BEEP_MASK_ALL;
    alertLogOn = logOn;

    scanAll = all;
    attackDetect = atk;
    huntMac = mac;
    huntMac.toUpperCase();
    setHuntArmed(huntMac.length() > 0);
    if (huntMac.length() > 0) {
        // Armed, but silent until the target is actually heard — see the
        // recency check in the 1 Hz task. Clicking on boot for something that
        // may be miles away would be a lie.
        ESP_LOGI(TAG, "Restored hunt target %s", huntMac.c_str());
    }
    if (scanAll) ESP_LOGI(TAG, "Restored report filter: OFF (reporting everything)");
    if (attackDetect) ESP_LOGI(TAG, "Restored attack-gear detection ON");
    if (beepMask != BEEP_MASK_DEFAULT) ESP_LOGI(TAG, "Restored beep mask 0x%02X", beepMask);
    if (alertLogOn) ESP_LOGI(TAG, "Restored alert logging ON (%u records held)",
                             (unsigned)alertLogCount());
    // Copy the restored ignore list in under the mutex. If it can't be taken,
    // skip the copy rather than write ignoreList/ignoreCount unlocked -- memory
    // is already current in that case, since restore only matters at first
    // start (see the create-before-restore order in startWatchersWatch()).
    if (igCount > 0 && watchersMutex != NULL &&
        xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        memcpy(ignoreList, igBuf, igCount * sizeof(IgnoreEntry));
        ignoreCount = igCount;
        xSemaphoreGive(watchersMutex);
    }
    if (ignoreCount) ESP_LOGI(TAG, "Restored %u ignored device(s)", (unsigned)ignoreCount);
}

// Writes a snapshot taken under watchersMutex by the caller -- persistIgnore()
// itself runs after the lock is released (USB commands in loop() and BLE
// commands on the NimBLE host task can otherwise overlap this NVS write).
static void persistIgnore(const IgnoreEntry* list, uint8_t count) {
    Preferences prefs;
    if (!prefs.begin(STATE_NVS_NS, false)) return;
    if (count) prefs.putBytes("ignore", list, count * sizeof(IgnoreEntry));
    else       prefs.remove("ignore");
    prefs.end();
}

int addIgnore(const String& mac) {
    uint8_t m[6];
    if (!alertLogParseMac(mac.c_str(), m)) return -2;
    if (watchersMutex == NULL) return -3;
    int rc = 0;
    IgnoreEntry snap[IGNORE_MAX];
    uint8_t snapCount = 0;
    if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(100)) != pdTRUE) return -3;
    if (isIgnoredBytesLocked(m)) {
        rc = 1;
    } else if (ignoreCount >= IGNORE_MAX) {
        rc = -1;   // refused, never evicted: a device you chose to silence must not start beeping
    } else {
        uint8_t cat = ALERT_GENERIC;
        for (const auto& t : trackedTargets)
            if (t.mac.equalsIgnoreCase(mac)) { cat = (uint8_t)alertCategoryFromName(t.type.c_str()); break; }
        memcpy(ignoreList[ignoreCount].mac, m, 6);
        ignoreList[ignoreCount].cat = cat;
        ignoreCount++;
    }
    if (rc == 0) {
        memcpy(snap, ignoreList, ignoreCount * sizeof(IgnoreEntry));
        snapCount = ignoreCount;
    }
    xSemaphoreGive(watchersMutex);
    if (rc == 0) persistIgnore(snap, snapCount);
    return rc;
}

bool removeIgnore(const String& mac) {
    uint8_t m[6];
    if (!alertLogParseMac(mac.c_str(), m)) return false;
    if (watchersMutex == NULL) return false;
    bool removed = false;
    IgnoreEntry snap[IGNORE_MAX];
    uint8_t snapCount = 0;
    if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(100)) != pdTRUE) return false;
    for (uint8_t i = 0; i < ignoreCount; i++) {
        if (memcmp(ignoreList[i].mac, m, 6) != 0) continue;
        ignoreList[i] = ignoreList[--ignoreCount];
        removed = true;
        break;
    }
    if (removed) {
        memcpy(snap, ignoreList, ignoreCount * sizeof(IgnoreEntry));
        snapCount = ignoreCount;
    }
    xSemaphoreGive(watchersMutex);
    if (removed) persistIgnore(snap, snapCount);
    return removed;
}

// Adds the "ignore" array to doc only when the lock was obtained. On a timeout
// the key is left absent -- CMD:CFG must never carry an authoritative empty
// list it didn't actually read (see the buzzerEnabled/hwMutex trap); the app
// treats an absent field as "unknown" and keeps whatever it last painted,
// which the next successful CMD:CFG (or a retry) corrects.
bool getIgnoreJson(JsonDocument& doc) {
    if (watchersMutex == NULL) return false;
    if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(50)) != pdTRUE) return false;
    JsonArray out = doc["ignore"].to<JsonArray>();
    for (uint8_t i = 0; i < ignoreCount; i++) {
        char buf[18];
        const uint8_t* b = ignoreList[i].mac;
        snprintf(buf, sizeof(buf), "%02X:%02X:%02X:%02X:%02X:%02X", b[0], b[1], b[2], b[3], b[4], b[5]);
        JsonArray e = out.add<JsonArray>();
        e.add(buf);
        e.add(ignoreList[i].cat);
    }
    xSemaphoreGive(watchersMutex);
    return true;
}

void setBeepMask(uint8_t mask) {
    beepMask = mask & BEEP_MASK_ALL;
    persistState();
    ESP_LOGI(TAG, "Beep mask 0x%02X", beepMask);
}

uint8_t getBeepMask() {
    return beepMask;
}

void setAlertLogEnabled(bool enabled) {
    alertLogOn = enabled;
    persistState();
    ESP_LOGI(TAG, "Alert logging %s", enabled ? "ON" : "OFF");
}

bool getAlertLogEnabled() {
    return alertLogOn;
}

#if CONFIG_IDF_TARGET_ESP32C5
void setBand(uint8_t band) {
    // Does not unpark the hopper: a hunt already parked on a channel keeps it
    // until the hunt ends, regardless of the band selected here.
    sweepBand = (band <= BAND_5) ? band : BAND_BOTH;
    persistState();
    ESP_LOGI(TAG, "Wi-Fi band %u (0 both, 1 2.4 GHz, 2 5 GHz)", (unsigned)sweepBand);
}
#endif

// DATA frames only while the filter is off: they are what reveals associated
// clients, and in normal (beeper) mode nothing could use them.
static void applyWifiFilter() {
    wifi_promiscuous_filter_t f = { .filter_mask = WIFI_PROMIS_FILTER_MASK_MGMT |
                                    (scanAll ? WIFI_PROMIS_FILTER_MASK_DATA : 0u) };
    esp_wifi_set_promiscuous_filter(&f);
}

void setScanAll(bool enabled) {
    scanAll = enabled;
    if (watchersRunning) applyWifiFilter();
    persistState();
    ESP_LOGI(TAG, "Report filter %s", enabled ? "OFF (reporting everything)" : "ON (matches only)");
}

bool getScanAll() {
    return scanAll;
}

void setAttackDetect(bool enabled) {
    attackDetect = enabled;
    persistState();
    ESP_LOGI(TAG, "Attack-gear detection %s", enabled ? "ON" : "OFF");
}

bool getAttackDetect() {
    return attackDetect;
}

int getHuntChannel() {
    return huntChannel;
}

// 0 unlocks. Anything the hopper could never tune is refused, so a bad value
// can't leave the board parked on nothing.
void setLockChannel(int ch) {
#if CONFIG_IDF_TARGET_ESP32C5
    bool ok = ch == 0 || (ch >= 1 && ch <= 14) || (ch >= 36 && ch <= 177);
#else
    bool ok = ch >= 0 && ch <= 14;
#endif
    if (ok) lockChannel = (uint8_t)ch;
}

uint32_t getAlertCount() {
    return alertsFired;
}

void setHuntTarget(const String& mac) {
    huntMac = mac;
    huntMac.toUpperCase();
    persistState();
    // Silence now; the 1 Hz task starts the clicker within a second if the
    // target is actually being heard. Turning it on here instead would leave
    // huntAudible false while the clicker ran, and the recency check would then
    // see "no change" and never be able to silence it again.
    huntAudible = false;
    huntChannel = 0;
    huntWifiRssiMs = 0;
    pendingAlertConf = 0;   // an alert queued just before the lock must not sound under it
    setGeigerTargetLock(false);
    setHuntArmed(huntMac.length() > 0);
    ESP_LOGI(TAG, "%s", huntMac.length() > 0
             ? ("Hunting " + huntMac).c_str() : "Hunt cleared");
}

String getHuntTarget() {
    return huntMac;
}

void requestRing(const String& mac) {
    pendingRingMac = mac;
    pendingRingMac.toUpperCase();
}

// Make a suspected tracker announce itself, so you can find the thing that is
// following you. Deliberately not a general GATT write primitive: the MAC is
// the only parameter, and the service (Immediate Alert 0x1802), characteristic
// (Alert Level 0x2A06) and value (0x02 = high alert) are fixed here. The old
// build exposed arbitrary service/char/hex writes plus an advertisement
// spoofer; both are gone and should stay gone.
static void performRing(const String& mac) {
    ESP_LOGI(TAG, "Ringing %s", mac.c_str());
    // A GATT connection needs the radio to itself. pauseBle() is the same hook
    // the NUS server uses; the scan restarts in the same call below whatever
    // happens, so a failed connect can never leave the detector deaf.
    pauseBle(true);

    NimBLEClient* client = NimBLEDevice::createClient();
    bool ok = false;
    if (client) {
        // Bound the attempt. This runs ON the 1 Hz task with the scan paused,
        // so every second spent here is a second of no telemetry and a deaf
        // detector. NimBLE's default is 30 s, and a "tracker" that turns out
        // to have no Immediate Alert service — or has wandered out of range —
        // takes the full timeout. Measured on the bench: a ring at the default
        // stalled the push loop long enough to look like a crash.
#if CONFIG_IDF_TARGET_ESP32C5
        client->setConnectTimeout(5000);   // NimBLE 2.x takes milliseconds; 5 would be 5 ms
#else
        client->setConnectTimeout(5);
#endif
        // Connect with the address type we heard. Hardcoding random made every
        // public-address keyfob fail before the write was even attempted.
        bool pub = false;
        if (watchersMutex != NULL && xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(200)) == pdTRUE) {
            for (auto& t : trackedTargets) if (t.mac.equalsIgnoreCase(mac)) { pub = t.blePublic; break; }
            xSemaphoreGive(watchersMutex);
        }
        NimBLEAddress addr(std::string(mac.c_str()), pub ? BLE_ADDR_PUBLIC : BLE_ADDR_RANDOM);
        if (client->connect(addr, false)) {
            NimBLERemoteService* svc = client->getService(NimBLEUUID((uint16_t)0x1802));
            if (svc) {
                NimBLERemoteCharacteristic* ch = svc->getCharacteristic(NimBLEUUID((uint16_t)0x2A06));
                if (ch) {
                    uint8_t high = 0x02;
                    ok = ch->writeValue(&high, 1, false);
                }
            }
            client->disconnect();
        }
        NimBLEDevice::deleteClient(client);
    }
    ESP_LOGI(TAG, "Ring %s: %s", mac.c_str(), ok ? "sent" : "failed");

    if (!huntPausedBle && getBleScanOn()) pauseBle(false);
    // Tell the phone whether the write landed, so its toast is not a guess.
    sendBleSerial("{\"ring\":\"" + mac + "\",\"ok\":" + (ok ? "true" : "false") + "}");
}

static void watchersPeriodicTask(void *pvParameters) {
    (void)pvParameters;
    uint32_t tick = 0;
    while (watchersRunning) {
        // 250 ms tick, full body every fourth. The three ticks in between exist
        // only for the hunt frame: the clicker is driven straight off the scan
        // callback at advert rate, so a phone fed at 1 Hz reads visibly behind
        // the noise you are walking on. ~40 bytes, three times a second, and
        // only while something is actually being hunted.
        vTaskDelay(pdMS_TO_TICKS(250));
        if (!watchersRunning) break;
        if (++tick % 4 != 0) {
            if (huntMac.length() > 0 && huntLastRssiMs != 0 &&
                millis() - huntLastRssiMs <= HUNT_SILENCE_MS) {
                char buf[64];
                snprintf(buf, sizeof(buf), "{\"hunt\":\"%s\",\"hunt_rssi\":%d}",
                         huntMac.c_str(), huntLastRssi);
                sendBleSerial(buf);   // returns early when nobody is subscribed
                // Same mirror as the 1 Hz push: without it a cable host only
                // saw hunt RSSI once a second. ~40 B, 3/s, only while hunting.
                sendUsbLine(buf);
            }
            continue;
        }

        // Breadcrumb for the crash report: plain word writes, no lock. The
        // target count is read without watchersMutex: size() is (end-begin)/
        // sizeof(T), which can tear if a radio callback reallocates the vector
        // mid-read. Harmless for a breadcrumb (crashReportInit() range-checks
        // it); not worth a lock on the 1 Hz path. Gap: this task is deleted
        // during a capture, so the breadcrumb freezes at the capture start.
        crashBreadcrumbTick((uint32_t)trackedTargets.size());

        // Where the hopper parks for a hunt: never the channel a frame happened
        // to be heard on (see parkChannelLocked), only the target's real one.
        bool wifiHunt = false;
        if (huntMac.length() > 0 && watchersMutex &&
            xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
            for (const auto& t : trackedTargets) {
                if (!t.mac.equalsIgnoreCase(huntMac)) continue;
                int c = parkChannelLocked(t);
                if (c > 0) huntChannel = c;
                wifiHunt = t.protocol == "WiFi";
                break;
            }
            xSemaphoreGive(watchersMutex);
        }
        // A Wi-Fi-only hunt gets the whole radio: the BLE scan took about half
        // the airtime. Bench 2026-12-02 (C5, COM15), hunted row heard <2 s ago:
        // a 1 frame/s Kali client 50% -> 92%, three real clients 29/66/81% ->
        // 49/90/94%. The GATT link to the phone is not the scan; it stays up.
        // A BLE hunt keeps Wi-Fi on: pausing it bought nothing (scan window is
        // fixed). Never resumes a scan the operator switched off.
        if (wifiHunt != huntPausedBle) {
            if (wifiHunt) pauseBle(true);
            else if (getBleScanOn()) pauseBle(false);
            huntPausedBle = wifiHunt;
        }
        bleScanTick();   // S3: restarts a scan round that failed to (mode_manager.cpp)

        // Sound anything the radios flagged since the last tick. Done here, off
        // the detection callbacks, so the Wi-Fi promiscuous handler stays fast
        // and a dense area gets one alert per second rather than a continuous
        // tone. triggerAlarm() itself also refuses to retrigger while an alarm
        // is still sounding.
        int alert = pendingAlertConf;
        AlertCategory alertCat = pendingAlertCat;
        pendingAlertConf = 0;
        // The buzzer pattern is the identification: each category is a distinct
        // "word" you learn by ear. Confidence already gated the alert in
        // noteAlert(); here we just sound whichever category won the interval.
        if (alert >= CONF_ALERT_MIN) {
            triggerCategoryAlert(alertCat);
            alertsFired++;
            lastRemindMs[alertCat] = millis();   // first reminder a full interval after the word
            // The buzzer is the entire interface when nothing is connected, and
            // "did it actually beep?" is otherwise unanswerable without
            // standing next to it. ESP_LOGI is compiled out at
            // CORE_DEBUG_LEVEL=0, so this is a plain print, and it costs
            // nothing when no USB host is attached.
            // Through the USB line lock, like the push: a bare printf here
            // could land inside a bulk SDF:/LOG: line from loop().
            char alertLine[48];
            snprintf(alertLine, sizeof(alertLine), "[ALERT] category=%d weight=%d", (int)alertCat, alert);
            sendUsbLine(alertLine);
        }

        // Ring runs here, on a real task with a real stack, never on the BLE
        // write callback that asked for it.
        if (pendingRingMac.length() > 0) {
            String target = pendingRingMac;
            pendingRingMac = "";
            performRing(target);
        }

        // Keep the log's ordering key moving whether or not anything alerted:
        // it accumulates deltas, so it must be ticked more often than millis()
        // rolls over (49.7 days) on a board wired to a car battery.
        alertLogTick();
        sdLogTick();

        // Alerts waiting to go to flash. Collected under the mutex but WRITTEN
        // outside it: a LittleFS write is tens of milliseconds and the BLE scan
        // callback takes this same mutex, so holding it across the I/O would
        // stall detection for exactly as long as the flash took.
        struct PendingLog { uint8_t mac[6]; uint8_t cat; int8_t rssi; String rule;
                            String name; String ssid; uint8_t ch; uint8_t role;
                            int32_t company; int confidence; };
        std::vector<PendingLog> toLog;
        int remindDue = -1;

        // Prune stale targets. This mode used to be the only one that never
        // expired anything, so trackedTargets grew for the whole session.
        if (watchersMutex != NULL && xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(200)) == pdTRUE) {
            uint32_t now = millis();

            // Before the prune, or a target that alerted and then went stale in
            // the same interval would be erased with its record unwritten.
            for (auto& t : trackedTargets) {
                if (!t.logPending) continue;
                t.logPending = false;
                PendingLog p;
                // Sentinel rows ("Tag flood: Tile", "BLE popup spam") have no
                // address: log them under 02:00:00:00:00:00 (locally administered,
                // so no vendor lookup), named by the row -- the title carries a
                // changing count and would burn a names.txt slot per flood.
                bool sentinel = t.mac.indexOf(' ') >= 0;
                if (sentinel) { memset(p.mac, 0, 6); p.mac[0] = 0x02; }
                else if (!alertLogParseMac(t.mac.c_str(), p.mac)) continue;
                p.cat  = (uint8_t)alertCategoryFromName(t.type.c_str());
                p.rssi = (int8_t)t.rssi;
                p.rule = sentinel ? t.mac : t.matchedRule;
                // The card copy's extra detail (sd_log.h). Deliberately no drone
                // or operator coordinates: that is the user's position.
                p.name = t.name;
                p.ssid = t.ssid;
                p.ch   = t.wifiCh;
                p.role = t.wifiRole;
                p.company = t.bleCompany;
                p.confidence = t.confidence;
                toLog.push_back(p);
            }
            for (size_t i = 0; i < trackedTargets.size(); ) {
                if (now - trackedTargets[i].lastSeenMs > WATCHERS_STALE_MS) {
                    trackedTargets.erase(trackedTargets.begin() + i);
                } else {
                    i++;
                }
            }

            // Click only while the target is actually being heard. The hunt
            // itself stays armed across silence and across reboots; what stops
            // is the noise. Otherwise a board restored from NVS — or one whose
            // target has gone out of range — would tick in your pocket at the
            // "very far away" rate for hours, which reads as "still tracking
            // it" when it means nothing of the sort.
            if (huntMac.length() > 0) {
                bool heard = false;
                for (const auto& t : trackedTargets) {
                    if (t.mac.equalsIgnoreCase(huntMac) &&
                        now - t.lastSeenMs <= HUNT_SILENCE_MS) {
                        heard = true;
                        break;
                    }
                }
                // A Wi-Fi target's RSSI arrives via the volatile above rather
                // than straight into the clicker, so apply the freshest sample
                // here. BLE targets already drove it directly from the scan
                // callback, which is a normal task and may take the mutex.
                if (heard && huntWifiRssiMs != 0 &&
                    now - huntWifiRssiMs <= HUNT_SILENCE_MS) {
                    updateGeigerRssi(huntWifiRssi);
                }
                if (heard != huntAudible) {
                    huntAudible = heard;
                    // Seed with the sample the radio callback just wrote, not
                    // -90: that overwrote it and flashed the gauge red on
                    // every re-lock.
                    uint32_t rssiMs = huntLastRssiMs;
                    int seed = (rssiMs != 0 && now - rssiMs <= HUNT_SILENCE_MS)
                                   ? huntLastRssi : -90;
                    setGeigerTargetLock(heard, seed);
                    ESP_LOGI(TAG, "Hunt %s: %s", huntMac.c_str(),
                             heard ? "target heard, clicking" : "target lost, silent");
                }
            }
            remindDue = dueReminderLocked(now);
            xSemaphoreGive(watchersMutex);
        }

        // Played outside the mutex, like the log I/O. Stamped only if it actually
        // played (a jingle in flight refuses), so a refused chirp retries next tick.
        if (remindDue >= 0 && triggerReminderChirp((AlertCategory)remindDue)) {
            lastRemindMs[remindDue] = millis();
            char line[32];
            snprintf(line, sizeof(line), "[REMIND] category=%d", remindDue);
            sendUsbLine(line);   // bench witness: alerts and the log do not move
        }

        // Follow detection's odometer, once a minute over USB only: the witness
        // for a logging drive and the bench (a trip itself shows as [ALERT]).
        static uint32_t lastOdoLineMs = 0;
        if (apOdo && millis() - lastOdoLineMs >= 60000) {
            lastOdoLineMs = millis();
            char line[40];
            snprintf(line, sizeof(line), "[FOLLOW] odo=%lu", (unsigned long)apOdoCount());
            sendUsbLine(line);
        }

        // Flash, then the optional card, deliberately outside the mutex and off
        // both radio callbacks. Typically zero or one record per second.
        for (const auto& p : toLog) {
            if (alertLogOn) alertLogWrite(p.mac, p.cat, p.rule.c_str(), p.rssi);
            SdLogFields f;
            f.secs = alertLogSecs();
            memcpy(f.mac, p.mac, 6);
            f.cat = p.cat; f.rssi = p.rssi; f.rule = p.rule;
            f.name = p.name; f.ssid = p.ssid; f.ch = p.ch; f.role = p.role;
            f.company = p.company; f.confidence = p.confidence;
            sdLogWrite(f);
        }

        String jsonStr = getWatchersTargetsJson();
        sendBleSerial(jsonStr);
        sendUsbLine(jsonStr);   // skips the USB mirror when no host is attached
    }
    watchersTaskHandle = NULL;
    vTaskDelete(NULL);
}

// One rule from JSON into the struct, shared by the loader and the push path.
// False = reject it. A prefix with the locally-administered bit (0x02) set is
// not a vendor OUI at all -- it is the signature of a *randomized* MAC, so it
// matches random phones. Rejected however it got here, including a rule set
// pushed from the app.
static bool sigFromJson(JsonObjectConst s, WatcherSignature& sig) {
    sig.name = s["name"] | "";
    sig.category = s["category"] | "";
    sig.oui = s["oui"] | "";
    sig.mfgId = s["mfg_id"] | "";
    sig.deviceName = s["device_name"] | "";
    sig.serviceUuid = s["service_uuid"] | "";
    sig.weight = s["weight"] | 0;
    if (sig.weight < 0 || sig.weight > 100) sig.weight = 0;   // pushed junk = default
    sig.ssidPrefix = s["ssid_prefix"] | "";
    if (sig.oui.length() >= 2) {
        char h[3] = { sig.oui[0], sig.oui[1], 0 };
        if (strtol(h, NULL, 16) & 0x02) {
            ESP_LOGW(TAG, "Rejecting locally-administered OUI rule '%s' (%s)",
                     sig.name.c_str(), sig.oui.c_str());
            return false;
        }
    }
    return true;
}

void loadWatchersSignatures() {
    if (watchersMutex == NULL) {
        watchersMutex = xSemaphoreCreateMutex();
    }

    ensureSignaturesFileExists();

    File file = LittleFS.open(SIG_FILE_PATH, "r");
    if (!file) {
        ESP_LOGE(TAG, "Could not open %s for loading signatures", SIG_FILE_PATH);
        return;
    }

    JsonDocument doc;
    DeserializationError error = deserializeJson(doc, file);
    file.close();

    if (error) {
        ESP_LOGE(TAG, "Failed to parse %s: %s", SIG_FILE_PATH, error.c_str());
        return;
    }

    if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
        loadedSignatures.clear();
        JsonArray sigs;
        if (doc["signatures"].is<JsonArray>()) {
            sigs = doc["signatures"].as<JsonArray>();
        } else if (doc.is<JsonArray>()) {
            sigs = doc.as<JsonArray>();
        }

        int rejected = 0;
        for (JsonObjectConst s : sigs) {
            WatcherSignature sig;
            if (sigFromJson(s, sig)) loadedSignatures.push_back(sig);
            else rejected++;
        }
        if (rejected > 0) ESP_LOGW(TAG, "Rejected %d locally-administered OUI rule(s).", rejected);
        xSemaphoreGive(watchersMutex);
        ESP_LOGI(TAG, "Loaded %d Watcher signatures into memory.", (int)loadedSignatures.size());
    }
}

void startWatchersWatch() {
    if (watchersMutex == NULL) {
        watchersMutex = xSemaphoreCreateMutex();
    }
    // Once per boot, never freed: a restart after a capture keeps counting, and
    // the warm-up is measured from power-on.
    if (apOdo == nullptr) {
        apOdo = (ApOdometer*)heap_caps_malloc(sizeof(ApOdometer), MALLOC_CAP_SPIRAM);
        if (!apOdo) apOdo = (ApOdometer*)heap_caps_malloc(sizeof(ApOdometer), MALLOC_CAP_8BIT);   // no PSRAM: 4 KB internal
        if (apOdo) odoInit(*apOdo, millis());
        else ESP_LOGW(TAG, "No memory for the AP odometer: follow detection off");
    }

    if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(200)) == pdTRUE) {
        if (watchersRunning) {
            xSemaphoreGive(watchersMutex);
            ESP_LOGW(TAG, "Watcher's Watch mode already active.");
            return;
        }
        watchersRunning = true;
        trackedTargets.clear();
        xSemaphoreGive(watchersMutex);
    }

    loadWatchersSignatures();
    restoreWatchersState();

    ESP_LOGI(TAG, "Starting NimBLE scanner for Watcher's Watch...");

    NimBLEScan* pScan = NimBLEDevice::getScan();
#if CONFIG_IDF_TARGET_ESP32C5
    pScan->setScanCallbacks(&watchersScanCallbacks, true);
#else
    pScan->setAdvertisedDeviceCallbacks(&watchersScanCallbacks, true);
#endif
    pScan->setActiveScan(true);
#if CONFIG_IDF_TARGET_ESP32C5
    // A scannable advert waits for its scan response, 10.24 s by default and
    // restarted by every new advert: a body cam whose responses got lost
    // alerted after 29 s, or only once it had left. Never 0 (waits for ever).
    pScan->setScanResponseTimeout(100);
    // Bench-measured on the C5 (experiment rounds 3-4): 25 ms slices every 50 ms
    // hear a 2 s AirTag as evenly as the S3 does at 50/100; 40/100 left 3x the
    // silent stretches, 60%+ duty starved Wi-Fi.
    pScan->setInterval(50);
    pScan->setWindow(25);
#else
    pScan->setInterval(100);
    pScan->setWindow(50);
#endif
    // BOTH boards: NimBLE keeps every scan result by default (0xFF) and only
    // clears them when a scan *completes*, which this one never does — it runs
    // continuously. Every rotating random MAC was an entry that was never freed.
    // Soaked: C5 -4.6 KB/h over 5 h, S3 -6.25 KB/h over 17.6 h (187.6 -> 78.1 KB)
    // with the tracked-target count flat at 41-44, so it is not target churn.
    // 0 = callbacks only; a scannable device is still held for its scan response,
    // so name matching is unaffected. 1.4 and 2.x behave the same here.
    // bleScanStart() sets setMaxResults(0) and, on the S3, scans in rounds.
    bleScanStart();
    
    // Start WiFi Promiscuous
    WiFi.mode(WIFI_STA);
    WiFi.disconnect();
#if CONFIG_IDF_TARGET_ESP32C5
    // A failed enable here silently degrades the board to 2.4 GHz-only while it
    // keeps reporting band 0 -- and it's headless, so this is the only witness.
    esp_err_t ccErr = esp_wifi_set_country_code(SWEEP_COUNTRY, true);   // gates the legal 5 GHz channels
    if (ccErr != ESP_OK) {
        // ESP_LOGW is compiled out at CORE_DEBUG_LEVEL=0 (see the alert
        // print elsewhere in this file), so this is a plain print -- a
        // headless board's only witness to a failed 5 GHz enable.
        if (Serial) Serial.printf("[C5] esp_wifi_set_country_code failed: %s\n", esp_err_to_name(ccErr));
    }
    esp_err_t bmErr = esp_wifi_set_band_mode(WIFI_BAND_MODE_AUTO);      // let set_channel cross bands
    if (bmErr != ESP_OK) {
        if (Serial) Serial.printf("[C5] esp_wifi_set_band_mode failed: %s\n", esp_err_to_name(bmErr));
    }
#endif
    // Filter in hardware. The callback only ever handles WIFI_PKT_MGMT, so
    // without this every data/ctrl frame in the air reaches the ISR just to be
    // dropped by the software check.
    applyWifiFilter();
    esp_wifi_set_promiscuous(true);
    esp_wifi_set_promiscuous_rx_cb(&watchersWifiPromiscuousCallback);
    
    if (watchersWifiHopTaskHandle == NULL) {
        xTaskCreatePinnedToCore(
            watchersWifiChannelHopperTask,
            "WatchersWifiHop",
            4096,
            NULL,
            1,
            &watchersWifiHopTaskHandle,
            SWEEP_TASK_CORE
        );
    }

    ESP_LOGI(TAG, "Watcher's Watch continuous BLE scan started successfully.");

    // Start periodic JSON broadcast task
    if (watchersTaskHandle == NULL) {
        xTaskCreatePinnedToCore(
            watchersPeriodicTask,
            "WatchersPushTask",
            4096,
            NULL,
            1,
            &watchersTaskHandle,
            SWEEP_TASK_CORE
        );
    }
}

void stopWatchersWatch() {
    if (watchersMutex != NULL && xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(200)) == pdTRUE) {
        if (!watchersRunning) {
            xSemaphoreGive(watchersMutex);
            return;
        }
        watchersRunning = false;
        xSemaphoreGive(watchersMutex);
    }

    ESP_LOGI(TAG, "Stopping Watcher's Watch BLE scan...");
    NimBLEScan* pScan = NimBLEDevice::getScan();
    if (pScan) bleScanStop();   // clears on the next start, never here (stop race)

    // This mode used to leave promiscuous mode and the rx callback running
    // after a mode switch; only watchersRunning=false kept the callback quiet.
    esp_wifi_set_promiscuous(false);
    esp_wifi_set_promiscuous_rx_cb(NULL);

    ESP_LOGI(TAG, "Watcher's Watch mode stopped.");
}

bool isWatchersWatchActive() {
    bool active = false;
    if (watchersMutex != NULL && xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        active = watchersRunning;
        xSemaphoreGive(watchersMutex);
    }
    return active;
}

String getWatchersTargetsJson() {
    JsonDocument doc;
    doc["status"] = "success";
    doc["mode"] = 2;
    doc["name"] = "MODE_DETECTOR";
    // Carried on every push so flash.py --auto can read the tier back over
    // serial (the old selector heartbeat that used to carry it is gone).
    doc["tier"] = getTier();
    // So the app never implies "match" for a row that is only being listed
    // because the filter is off.
    if (scanAll) doc["scan_all"] = true;
    // Absent = off, like scan_all; the app adopts it. Persisted, so a board
    // that ran headless comes back with attack detection however it was left.
    if (attackDetect) doc["attack"] = true;
    // Absent = off, same as attack. Unlike beep_mask/buzzer there is no
    // ambiguity to protect against: "firmware too old to send it" and "the
    // default" both mean nothing is being logged, so this costs 0 B when off.
    if (alertLogOn) doc["log"] = true;
    if (huntMac.length() > 0) doc["hunt"] = huntMac;
    if (lockChannel) doc["lock"] = lockChannel;   // absent = sweeping
    // Echoed on EVERY push, not just in the CMD:CFG reply, so the app's sound
    // controls reconcile continuously instead of once per connection. They used
    // to live only in that reply, which the app asks for three times and then
    // never again -- so a single dropped write or dropped notification left the
    // phone showing a mask the device did not have, for the rest of the session,
    // with no way back but a factory reset. ~30 B on an ~84 B idle payload;
    // telemetry is the tightest budget on the device, so nothing else joins
    // these three without re-measuring the 60 s push soak. (The LED mode
    // joined for the same reason as the other two, ~8 B. The alert count joined
    // so the header's "alerts since power-on" ticks live, ~12 B. The theme
    // joined like the LED mode, ~10 B. Brightness joined like the LED mode,
    // ~8 B.)
    //
    // Unconditional, unlike scan_all: "absent" must not be ambiguous between
    // "the default" and "firmware too old to send it".
    doc["beep_mask"] = beepMask;
    doc["buzzer"] = isBuzzerEnabled();
    doc["led"] = getLedMode();
    doc["bri"] = getBrightness();
    doc["theme"] = getTheme();
    doc["vol"] = getVolume();
    doc["remind"] = getRemind();
#if CONFIG_IDF_TARGET_ESP32C5
    doc["band"] = getBand();   // C5 only, ~9 B; the device is the authority
#endif
    doc["alerts"] = getAlertCount();
    // Absent = not in battery mode, so a USB-only unit pays nothing.
    int batPct = batteryPct();
    if (batPct >= 0) {
        doc["bat"] = batPct;
        if (batteryOnUsb()) doc["bat_usb"] = true;
        else if (batteryMinutes() >= 0) doc["bat_min"] = batteryMinutes();
    }

    if (watchersMutex != NULL && xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(200)) == pdTRUE) {

        // Report only signature matches. The phone used to classify the full
        // harvest geospatially (a radio pinned to one place across visits =
        // infrastructure), so the device shipped every MAC it heard. That
        // classifier — and its location history — is gone for opsec, so the
        // live scope now shows exactly what tripped the detector: confirmed
        // matches, nothing else. Round-robin by staleness still fairly rotates
        // when matches exceed the per-push cap (rare).
        // scanAll lifts the listing gate only (see setScanAll). Everything is
        // tracked either way; this decides what gets sent.
        std::vector<size_t> order;
        uint32_t freshNow = millis();
        for (size_t i = 0; i < trackedTargets.size(); i++) {
            if (freshNow - trackedTargets[i].lastSeenMs > WATCHERS_REPORT_FRESH_MS) continue;
            if (scanAll || trackedTargets[i].confidence >= CONF_LIST_MIN) order.push_back(i);
        }
        std::sort(order.begin(), order.end(), [](size_t a, size_t b) {
            return trackedTargets[a].lastReportedMs < trackedTargets[b].lastReportedMs;
        });
        doc["count"] = order.size();
        // The cap is lower while the filter is off. Selection stays round-robin
        // by staleness, never by RSSI, so nothing is starved -- every device
        // still comes round, just over a few seconds instead of one. That trade
        // is worth it: an oversized push is not slower, it is *lost*, because
        // one dropped BLE notification discards the entire batch.
        size_t cap = scanAll ? WATCHERS_MAX_REPORT_ALL : WATCHERS_MAX_REPORT;
        if (order.size() > cap) order.resize(cap);

        // The hunted target rides in every push, whatever the round-robin says.
        // Otherwise a crowded room (cap 18 with the filter off) reports it every
        // few seconds and the phone's meter goes stale between appearances --
        // the one row where that is unacceptable. It takes the front slot rather
        // than an extra one, so the payload cap is untouched. Also covers a
        // target below CONF_LIST_MIN that would not otherwise be listed at all.
        if (huntMac.length() > 0) {
            size_t hunted = trackedTargets.size();
            for (size_t i = 0; i < trackedTargets.size(); i++) {
                if (trackedTargets[i].mac.equalsIgnoreCase(huntMac)) { hunted = i; break; }
            }
            if (hunted < trackedTargets.size()) {
                auto at = std::find(order.begin(), order.end(), hunted);
                if (at != order.end()) order.erase(at);
                else if (order.size() >= cap) order.pop_back();
                order.insert(order.begin(), hunted);
            }
        }

        uint32_t nowMs = millis();
        JsonArray targetsArr = doc["targets"].to<JsonArray>();
        for (size_t idx : order) {
            WatcherTargetInfo& t = trackedTargets[idx];
            t.lastReportedMs = nowMs;
            JsonObject obj = targetsArr.add<JsonObject>();
            obj["mac"] = t.mac;
            // Most harvested devices match no rule, so skip the empty strings —
            // at 40 targets/sec those bytes are pure BLE airtime.
            if (t.name.length() > 0)        obj["name"] = t.name;
            if (t.type.length() > 0)        obj["type"] = t.type;
            if (t.matchedRule.length() > 0) obj["matched_rule"] = t.matchedRule;
            obj["rssi"] = t.rssi;
            // Seconds since last heard, only once it is worth saying: the app
            // ages the row from this, not from when the push arrived.
            uint32_t ageS = (nowMs - t.lastSeenMs) / 1000;
            if (ageS >= 2) obj["age"] = ageS;
            // first_seen_ms / last_seen_ms deliberately not sent: the app
            // tracks its own wall-clock timing and ignored these, and at ~40
            // targets they were about a quarter of the payload.
            obj["protocol"] = t.protocol.length() > 0 ? t.protocol : "BLE";
            // Worth its bytes even in a filter-off push: a network name is the
            // one field that lets a person recognise their own hardware.
            if (t.ssid.length() > 0) obj["ssid"] = t.ssid;
            // Vendor and link-role hints, a few bytes each and only when known.
            // The app does the name lookups offline from bundled lists.
            if (t.wifiRole > 0)    obj["ap"]  = t.wifiRole == 2 ? 1 : 0;
            if (t.blePublic)       obj["pub"] = 1;
            if (t.bleCompany >= 0) obj["cid"] = t.bleCompany;
            if (t.bleRing)         obj["ring"] = 1;   // the app offers Ring only here
            if (t.wifiCh > 0)      obj["ch"]  = parkChannelLocked(t);   // ~7-9 B, Wi-Fi rows only
            // An associated client's network: the SSID of the AP it sends to,
            // looked up here because the AP's own row is often not in this push.
            if (t.bssid[0] | t.bssid[1] | t.bssid[2] | t.bssid[3] | t.bssid[4] | t.bssid[5]) {
                char b[20];
                snprintf(b, sizeof(b), "%02X:%02X:%02X:%02X:%02X:%02X",
                         t.bssid[0], t.bssid[1], t.bssid[2], t.bssid[3], t.bssid[4], t.bssid[5]);
                for (const auto& ap : trackedTargets) {
                    if (ap.ssid.length() > 0 && ap.mac.equalsIgnoreCase(b)) {
                        obj["net"] = ap.ssid;
                        break;
                    }
                }
            }

            // A device that matched nothing is only in this list because the
            // filter is off, and the app shows it as an address, a protocol and
            // a signal — it renders no count, no confidence and no tier for it.
            // Sending them anyway tripled the size of the row that dominates a
            // filter-off push.
            //
            // This matters more than the byte count suggests. BLE notifications
            // are unacknowledged and a push is split across many of them, so a
            // single dropped chunk truncates the JSON and the app discards the
            // whole second — which looks exactly like "the device found
            // nothing". Fewer, smaller notifications is the difference between
            // the filter-off view working and appearing empty.
            if (t.confidence > 0) {
                // The phone alerts for exactly what the buzzer did (~7 B, only on rows
                // that alerted). Repeats while listed, so a lost push loses nothing.
                if (t.alerted) obj["al"] = 1;
                obj["count"] = t.count;
                obj["confidence"] = t.confidence;
                obj["tier"] = t.tier.length() > 0 ? t.tier : "Possible";
            }

            // Decoded Remote ID, drones only. Telemetry is the tightest budget
            // on this board, so each field ships once and only when it holds a
            // real value — ODID's sentinels (0/0 for position, -1000 m, 361 deg)
            // mean "unknown" and are dropped rather than sent. Sky Sweeper used
            // to emit every field twice under two names for app compatibility;
            // one name per field here.
            if (t.hasDrone) {
                if (t.uasId.length() > 0)      obj["uas_id"] = t.uasId;
                if (t.operatorId.length() > 0) obj["operator_id"] = t.operatorId;
                if (t.selfId.length() > 0)     obj["self_id"] = t.selfId;
                if (t.droneLat != 0.0 || t.droneLng != 0.0) {
                    obj["lat"] = t.droneLat;
                    obj["lng"] = t.droneLng;
                }
                if (t.altMsl    > -1000) obj["alt"] = t.altMsl;
                // "agl" keeps its name for older apps; href says what it is
                // measured from (0 take-off, 1 ground) -- DJI sends take-off.
                if (t.heightAgl > -1000) {
                    obj["agl"] = t.heightAgl;
                    if (t.heightRef >= 0) obj["href"] = t.heightRef;
                }
                if (t.speed     > 0)     obj["speed"] = t.speed;
                if (t.vSpeed    < 63)    obj["vspeed"] = t.vSpeed;
                if (t.heading   < 361)   obj["heading"] = t.heading;
                // Enums ship as their ODID numbers; the app owns the words.
                if (t.uaType)            obj["ua_type"] = t.uaType;
                if (t.ridStatus)         obj["rid_status"] = t.ridStatus;
                if (t.euCat)             obj["eu_cat"] = t.euCat;
                if (t.euClass)           obj["eu_class"] = t.euClass;
                if (t.opLat != 0.0 || t.opLng != 0.0) {
                    obj["op_lat"] = t.opLat;
                    obj["op_lng"] = t.opLng;
                    if (t.opLocType >= 0) obj["op_loc"] = t.opLocType;
                }
            }
        }
        xSemaphoreGive(watchersMutex);
    } else {
        doc["status"] = "error";
        doc["message"] = "Mutex acquisition timeout";
    }

    String output;
    serializeJson(doc, output);
    return output;
}

String getWatchersSignaturesJson() {
    ensureSignaturesFileExists();

    File file = LittleFS.open(SIG_FILE_PATH, "r");
    if (!file) {
        return "{\"status\":\"error\",\"message\":\"Failed to open signatures file\"}";
    }

    JsonDocument doc;
    DeserializationError error = deserializeJson(doc, file);
    file.close();

    if (error) {
        return "{\"status\":\"error\",\"message\":\"Corrupt signatures JSON file\"}";
    }

    if (doc.is<JsonObject>()) {
        doc["status"] = "success";
        String output;
        serializeJson(doc, output);
        return output;
    } else if (doc.is<JsonArray>()) {
        JsonDocument resDoc;
        resDoc["status"] = "success";
        resDoc["signatures"] = doc;
        String output;
        serializeJson(resDoc, output);
        return output;
    }

    return "{\"status\":\"error\",\"message\":\"Invalid JSON structure\"}";
}

/**
 * @brief Delete /data/signatures.json and reload, regenerating the built-in
 * defaults. The counterpart to updateWatchersSignaturesJson(): once a rule set
 * has been pushed there is otherwise no way back to the defaults short of a
 * full factory reset (BOOT held 5 s), which also wipes the mode and target lock.
 */
void resetWatchersSignaturesToDefaults() {
    LittleFS.remove(SIG_FILE_PATH);
    loadWatchersSignatures();   // ensureSignaturesFileExists() rewrites defaults
    ESP_LOGI(TAG, "Signature rules reset to built-in defaults.");
}

// Takes the array the router already parsed, never the raw text: parsing it
// again here, building a second whole-set document to write, and then
// re-reading the file to reload held the ~16 KB rule set four times over, and
// on the C5 (no PSRAM) that aborted in lock_init_generic with ~58 KB internal
// heap free (2026-12-03, filter off, ~70 targets). Now the file is streamed
// one rule at a time and the in-memory set is built from the same normalized
// rule, then swapped in -- the file and the loaded rules cannot disagree.
bool updateWatchersSignaturesJson(JsonArrayConst sigs) {
    if (watchersMutex == NULL) {
        watchersMutex = xSemaphoreCreateMutex();
    }

    if (!LittleFS.exists("/data")) {
        LittleFS.mkdir("/data");
    }

    File file = LittleFS.open(SIG_FILE_PATH, "w");
    if (!file) {
        ESP_LOGE(TAG, "Failed to open %s for writing", SIG_FILE_PATH);
        return false;
    }

    // Stamp the current schema version. Without it ensureSignaturesFileExists()
    // reads version 0, decides the file predates the current defaults, and
    // deletes it -- which silently threw away every pushed rule set. A rule set
    // pushed by a client running today's protocol is current by definition; it
    // is still regenerated if SIG_SCHEMA_VERSION is bumped later, which is the
    // intended trade (stale poisoned defaults are worse).
    file.printf("{\"version\":%d,\"signatures\":[", SIG_SCHEMA_VERSION);

    std::vector<WatcherSignature> fresh;
    fresh.reserve(sigs.size());
    int rejected = 0;
    bool first = true;
    for (JsonObjectConst s : sigs) {
        JsonDocument ns;   // one rule at a time
        ns["name"] = s["name"] | "Unnamed Rule";
        ns["category"] = s["category"] | "Surveillance";
        // Matchers too, like the defaults: a missing one reads as empty.
        for (const char* k : {"oui", "mfg_id", "device_name", "service_uuid"}) {
            const char* v = s[k] | "";
            if (v[0]) ns[k] = v;
        }
        // Both optional; written only when set so the file stays small.
        if (s["weight"].is<int>() && s["weight"].as<int>() > 0) ns["weight"] = s["weight"].as<int>();
        if (s["ssid_prefix"].is<const char*>() && strlen(s["ssid_prefix"].as<const char*>()) > 0)
            ns["ssid_prefix"] = s["ssid_prefix"].as<const char*>();

        if (!first) file.print(',');
        first = false;
        serializeJson(ns, file);   // the file keeps every rule, as pushed

        WatcherSignature sig;
        if (sigFromJson(ns.as<JsonObjectConst>(), sig)) fresh.push_back(sig);
        else rejected++;
    }
    file.print("]}");
    file.close();
    if (rejected > 0) ESP_LOGW(TAG, "Rejected %d locally-administered OUI rule(s).", rejected);

    // Swap under the lock, free the old set after releasing it (no file I/O
    // or freeing held against the BLE callback, which takes this mutex).
    if (xSemaphoreTake(watchersMutex, pdMS_TO_TICKS(500)) != pdTRUE) {
        ESP_LOGE(TAG, "Signatures written but not applied (lock timeout); they load at next boot");
        return false;
    }
    loadedSignatures.swap(fresh);
    xSemaphoreGive(watchersMutex);
    ESP_LOGI(TAG, "Signatures updated: %d rules in memory", (int)loadedSignatures.size());
    return true;
}
