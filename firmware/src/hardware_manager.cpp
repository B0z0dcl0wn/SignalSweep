// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

#include "hardware_manager.h"
#include <Adafruit_NeoPixel.h>
#include <Preferences.h>
#include <esp_log.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/semphr.h>

static const char *TAG = "HardwareManager";

// The buzzer mute is operator state on a headless device, so it lives in NVS
// like the hunt target and the beep mask. It was read here at boot and never
// written, which meant a board muted in the field came back beeping.
// The LED mode lives here too (key "led"): this namespace is the output prefs,
// and a new one would be one more thing a rename could orphan.
#define BUZZER_NVS_NS "sweep-bz"

// Indexed by Brightness (the {"bri"} wire value): Low / Med / High out of 255.
// Low is the old Dim and High the old Full.
// ponytail: 8/255 is a guess for the bench bars; raise it if Low reads as off.
// Med is a first guess between the two.
static const uint8_t BRI_LEVEL[] = {8, 20, 50};
// The egg's "sit next to it" lights keep the old Full level regardless of the
// brightness setting -- the egg's own rules are not the operator's.
#define LED_FULL_BRIGHTNESS 50

static Adafruit_NeoPixel strip(NEOPIXEL_COUNT, NEOPIXEL_PIN, NEO_GRB + NEO_KHZ800);
static SemaphoreHandle_t hwMutex = NULL;
static TaskHandle_t hwTaskHandle = NULL;

static OperatingMode currentHwMode = MODE_SELECTOR;
// Read and written WITHOUT hwMutex, deliberately. It is a single bool, so a
// torn read is impossible on this core; the mutex exists to protect buzzerOff()
// and the tone state, not this flag. Taking it here was actively harmful: both
// accessors gave up after 50 ms, and the audio task takes hwMutex every loop.
// A timed-out isBuzzerEnabled() returned `true` -- so a muted board reported
// itself audible to CMD:CFG and to the 1 Hz push -- and a timed-out
// setBuzzerEnabled() skipped the RAM write while the NVS write below still
// landed, leaving a board that beeps now and boots silent later.
static volatile bool buzzerEnabled = true;
// Same contract as buzzerEnabled: one byte, read by the render loop and written
// by the command handler without hwMutex, so changing it can never fail on a lock.
static volatile uint8_t ledMode = LED_FULL;
// Same contract as ledMode: one byte, no hwMutex. Index into BRI_LEVEL.
static volatile uint8_t brightness = BRI_HIGH;
// Same contract as ledMode: one byte, no hwMutex.
static volatile uint8_t themeId = THEME_CLASSIC;
// Easter-egg scene. Same volatile/no-mutex contract as ledMode, and the same
// reason: it must never fail on a lock. Unlike ledMode and themeId it is NOT
// persisted and NOT reported -- see setEggScene().
static volatile uint8_t eggScene = EGG_OFF;
static volatile uint32_t eggUntil = 0;
// The egg must not be able to strand a board at full white. The app refreshes
// the scene every 60 s while its page is open, so anything that stops the app
// -- force stop, dropped notification, phone in a pocket -- lets this expire.
#define EGG_TIMEOUT_MS 300000
// ponytail: 255 is "as bright as the strip goes", which is the whole point of
// the torch. If the bench measures an unhappy regulator at 8 px full white,
// drop this number -- don't add a brightness slider.
#define EGG_BRIGHTNESS 255
static bool rxOnlyIndicator = false;

// Indexed by ThemeId. Colour is what a mono theme paints every lit pixel;
// pitch scales every buzzer frequency (Classic and Party keep today's notes).
// ponytail: colours and multipliers are first guesses; tune them on the bench bar.
struct Theme { uint8_t r, g, b; float pitch; };
static const Theme THEMES[] = {
    {0,   0,   0,   1.0f},  // Classic  -- colour unused, frame left as drawn
    {255, 0,   0,   0.5f},  // Night Ops
    // Blue must not exceed red here or the hue skews toward teal: it was
    // {20,255,60}, three times as much blue as red, which read blue-green on
    // the bench bar. Balanced channels keep it phosphor green.
    {30,  255, 30,  2.0f},  // Terminal
    {110, 190, 255, 1.5f},  // Glacier
    {0,   0,   0,   1.0f},  // Party    -- hue per pixel, see applyTheme()
};

// Volume is LEDC duty out of 1024 (10-bit): 512 = 50 %, the loudest a square
// wave gets, and exactly what tone() always wrote. Index = the {"vol"} wire
// value (0 Low, 1 Med, 2 High); the app's #vol-modes buttons follow this order.
// ponytail: Low/Med confirmed by ear on both bench boards (2026-09-28): Low
// clearly quieter but audible, Med between. A different piezo may want new numbers.
static const uint16_t VOL_DUTY[] = {20, 90, 512};
#define VOL_HIGH 2
static volatile uint8_t buzzerVol = VOL_HIGH;

// We drive LEDC ourselves instead of Arduino tone()/noTone(). tone() hands each
// note to a task that re-attaches the channel and writes a fixed 50 % duty on
// both cores, so a quieter duty written after it would race that task. Owning
// the channel also retires the old trap: tone() attached lazily, and noTone()
// on a never-attached channel logged an error every call (561 in 4 s on a board
// booted muted). The channel is attached once in hardwareInit(), before the
// audio task exists, so buzzerOff() is always safe.
// Core 2.x (S3) addresses LEDC by channel, core 3.x (C5) by pin.
#if CONFIG_IDF_TARGET_ESP32C5
#define BUZZ_LEDC BUZZER_PIN
#else
#define BUZZ_LEDC 0
#endif
// Every sound passes through here, so the theme's pitch is applied once and a
// rhythm can never change. Classic skips the scaling entirely: byte-for-byte
// today's tones. The clamp is the piezo's usable range (highest note today is
// 2500 Hz, so Terminal's x2 tops out at 5000).
static inline void buzzerTone(uint16_t freq) {
    uint8_t th = themeId;
    if (th != THEME_CLASSIC)
        freq = (uint16_t)constrain((int)(freq * THEMES[th].pitch), 200, 6000);
    ledcWriteTone(BUZZ_LEDC, freq);                  // also writes 50 % duty...
    ledcWrite(BUZZ_LEDC, VOL_DUTY[buzzerVol]);       // ...so the volume goes after it
}
static inline void buzzerOff() { ledcWrite(BUZZ_LEDC, 0); }

struct Note {
    uint16_t freq;       // Hz (0 = rest/silence)
    uint16_t durationMs; // Duration in ms
};

static Note activeJingle[8];
static uint8_t jingleLength = 0;
static uint8_t jingleIndex = 0;
static uint32_t noteStartTime = 0;
static bool jinglePlaying = false;

static bool geigerLocked = false;
static volatile bool huntArmed = false;   // single-word flag, no mutex (buzzerEnabled rule)
static int geigerRssi = -90;
static bool geigerTriggerImmediate = false;
static uint32_t lastGeigerClickTime = 0;
static bool geigerClickActive = false;
static uint32_t geigerClickStartTime = 0;

static bool flashActive = false;
static uint8_t flashR = 0, flashG = 0, flashB = 0;
static uint32_t flashEndTime = 0;

static bool alarmActive = false;
static uint32_t alarmEndTime = 0;

// A category alert plays a short animation across the whole bar. Like the
// buzzer pattern it is the ID: a different shape per category, so it reads
// across a room and with the buzzer muted. Indexed by AlertCategory; ANIM_BOOT
// is the power-on sweep. Durations outlast the jingle a little on purpose.
#define ANIM_BOOT ALERT_COUNT
static const uint16_t ANIM_MS[] = {1600, 900, 1380, 1300, 900, 1500, 1200};
static_assert(sizeof(ANIM_MS) / sizeof(ANIM_MS[0]) == ALERT_COUNT + 1, "one duration per category + boot");
static int8_t animCat = -1;  // -1 = none
static uint32_t animStart = 0;

// Reminder chirp: one short note + a brief dim glow in the category's colour,
// every ~15 s while an alerted device of that category is still heard (the
// detector decides when; this only plays it). Operator switch, default on,
// persisted (sweep-bz/remind). Volatile, read lock-free: CMD:CFG reads it on
// the NimBLE host task (the buzzerEnabled rule).
static volatile bool remindOn = true;
#define REMIND_GLOW_MS 400
static int8_t remindCat = -1;   // -1 = none
static uint32_t remindStart = 0;
static const uint16_t REMIND_FREQ[] = {1200, 900, 1800, 2000, 800, 2400};   // by AlertCategory
static const uint8_t REMIND_RGB[][3] = {{255, 0, 0}, {255, 70, 0}, {0, 60, 255},
                                        {255, 0, 200}, {255, 165, 0}, {0, 220, 255}};
// Low battery: three falling notes and one red pixel blinking, an empty gauge.
// Not triggerWarning(): that sound means "you are holding factory reset".
#define LOWBAT_MS 1500
static bool lowBatActive = false;
static uint32_t lowBatStart = 0;
static_assert(sizeof(REMIND_FREQ) / sizeof(REMIND_FREQ[0]) == ALERT_COUNT, "one note per category");
static_assert(sizeof(REMIND_RGB) / sizeof(REMIND_RGB[0]) == ALERT_COUNT, "one colour per category");

static uint32_t dim(uint32_t c, float k) {
    if (k <= 0) return 0;
    if (k > 1) k = 1;
    return strip.Color(((c >> 16) & 0xFF) * k, ((c >> 8) & 0xFF) * k, (c & 0xFF) * k);
}

// Brightness at distance d from a bright point, reaching 0 at w. Squared so
// tails look soft rather than stepped.
static float falloff(float d, float w) {
    float k = 1 - d / w;
    return k > 0 ? k * k : 0;
}

static void drawAnimation(int cat, uint32_t e) {
    const int N = NEOPIXEL_COUNT;
    const float mid = (N - 1) / 2.0f;
    switch (cat) {
        case ALERT_ALPR: {  // plate-reader sweep: a red comet bounces end to end, twice
            float ph = (e % 800) / 400.0f;
            float x = (ph < 1 ? ph : 2 - ph) * (N - 1);
            for (int i = 0; i < N; i++)
                strip.setPixelColor(i, dim(strip.Color(255, 0, 0), falloff(fabsf(i - x), 2.5f)));
            break;
        }
        case ALERT_BODYCAM: {  // camera flash: three pops (long-short-short) burst
                               // from the centre white-hot, then cool to amber
            static const uint16_t pops[] = {0, 340, 500};  // the jingle's note starts
            uint32_t t = e;
            for (uint16_t p : pops) if (e >= p) t = e - p;
            for (int i = 0; i < N; i++) {
                if (fabsf(i - mid) > t / 30.0f + 0.5f) continue;  // burst grows 1 px / 30 ms
                strip.setPixelColor(i, t < 50 ? strip.Color(255, 255, 255)
                                              : dim(strip.Color(255, 70, 0), 1 - t / 320.0f));
            }
            break;
        }
        case ALERT_DRONE: {  // rising trill: the bar fills upward, then two rotor
                             // blades chase round it and wind down
            if (e < 480) {
                for (int i = 0; i <= (int)(e / 60) && i < N; i++)
                    strip.setPixelColor(i, strip.Color(0, 200 - i * 20, 255));
            } else {
                uint32_t t = e - 480;
                float fade = 1 - t / 900.0f;
                int k = (t / 45) % N;
                for (int i = 0; i < N; i++) {
                    bool blade = i == k || i == (k + N / 2) % N;
                    strip.setPixelColor(i, blade ? dim(strip.Color(200, 230, 255), fade)
                                                 : dim(strip.Color(0, 60, 255), fade * 0.5f));
                }
            }
            break;
        }
        case ALERT_TRACKER: {  // four ticks on alternating pixels, then two sonar
                               // pings ripple out from the centre
            if (e < 400) {
                if (e % 100 < 45)
                    for (int i = (e / 100) % 2; i < N; i += 2)
                        strip.setPixelColor(i, strip.Color(255, 0, 200));
            } else {
                uint32_t t = e - 400;
                float wave = (t % 450) / 450.0f * (mid + 1);
                float fade = 1 - t / 900.0f;
                for (int i = 0; i < N; i++)
                    strip.setPixelColor(i, dim(strip.Color(255, 0, 200),
                                               falloff(fabsf(fabsf(i - mid) - wave), 1.2f) * fade));
            }
            break;
        }
        case ALERT_FOLLOW: {  // something on your tail: a cyan dot runs the bar
                              // with a second one close behind it, three times
            uint32_t t = e % 500;
            float lead = t / 500.0f * (N + 2);
            for (int i = 0; i < N; i++) {
                float k = falloff(fabsf(i - lead), 1.2f) + falloff(fabsf(i - (lead - 2.5f)), 1.2f);
                strip.setPixelColor(i, dim(strip.Color(0, 220, 255), k));
            }
            break;
        }
        case ANIM_BOOT: {  // rainbow wipes on, then fades
            float fade = e < 700 ? 1 : 1 - (e - 700) / 500.0f;
            for (int i = 0; i < N && e >= (uint32_t)i * 70; i++)
                strip.setPixelColor(i, dim(strip.gamma32(strip.ColorHSV((uint16_t)(i * 65536 / N + e * 40))), fade));
            break;
        }
        default: {  // matched, category unknown: one amber breath
            float k = e < 450 ? e / 450.0f : 1 - (e - 450) / 450.0f;
            strip.fill(dim(strip.Color(255, 165, 0), k));
            break;
        }
    }
}

// The easter egg. None of these carry meaning -- they exist because the bar is
// good and the detector only ever shows you 4% of it. Torch is the one with a
// job: a dark car park, a dropped screw, a tent. Same shape as drawAnimation()
// so it gets dim()/falloff() and the dirty-frame push for free.
static void drawEgg(uint8_t s, uint32_t now) {
    const int N = NEOPIXEL_COUNT;
    switch (s) {
        case EGG_TORCH:
            strip.fill(strip.Color(255, 255, 255));
            break;
        case EGG_LANTERN:
            strip.fill(strip.Color(255, 170, 80));  // warm, easy on night vision
            break;
        case EGG_CAMPFIRE: {
            // Each pixel drifts on its own, which is what reads as fire -- one
            // shared flicker just looks like a loose connection. State is
            // file-static because this runs only on the render task.
            static uint8_t heat[NEOPIXEL_COUNT];
            static uint32_t lastStep = 0;
            if (now - lastStep > 60) {
                lastStep = now;
                for (int i = 0; i < N; i++)
                    heat[i] = constrain(heat[i] + (int)random(-40, 41), 90, 255);
            }
            for (int i = 0; i < N; i++)
                strip.setPixelColor(i, strip.Color(heat[i], heat[i] * 45 / 255, 0));
            break;
        }
        case EGG_SOS: {
            // ... --- ... on a loop. Alternating on/off durations starting lit,
            // so the table reads as the morse itself: three dots, three dashes,
            // three dots, then a word gap long enough to be obviously a repeat.
            static const uint16_t SOS[] = {
                150, 150, 150, 150, 150, 450,   // S
                450, 150, 450, 150, 450, 450,   // O
                150, 150, 150, 150, 150, 1400   // S + word gap
            };
            uint32_t total = 0;
            for (unsigned i = 0; i < sizeof(SOS) / sizeof(SOS[0]); i++) total += SOS[i];
            uint32_t t = now % total;
            for (unsigned i = 0; i < sizeof(SOS) / sizeof(SOS[0]); i++) {
                if (t < SOS[i]) {
                    if ((i & 1) == 0) strip.fill(strip.Color(255, 255, 255));
                    break;
                }
                t -= SOS[i];
            }
            break;
        }
        case EGG_MATRIX: {
            // Rain down the bar: every step the trail shifts one pixel along
            // and a new drop may start at the top. Decay makes the tail, so a
            // drop is never just one lit pixel.
            static uint8_t trail[NEOPIXEL_COUNT];
            static uint32_t lastStep = 0;
            if (now - lastStep > 90) {
                lastStep = now;
                for (int i = N - 1; i > 0; i--) trail[i] = trail[i - 1] * 3 / 4;
                trail[0] = random(100) < 35 ? 255 : trail[0] * 3 / 4;
            }
            for (int i = 0; i < N; i++)
                // No blue at all, deliberately: the first version had more
                // blue than red and read teal. This doubles as the test for
                // whether the bar itself is blue-shifted -- if it still looks
                // blue-green with the channel at literal zero, it is the LEDs.
                strip.setPixelColor(i, strip.Color(trail[i] / 8, trail[i], 0));
            break;
        }
        case EGG_STROBE:
            if (now % 100 < 20) strip.fill(strip.Color(255, 255, 255));
            break;
        case EGG_SCANNER: {  // KITT. 1.2 s end to end and back.
            float ph = (now % 1200) / 600.0f;
            float x = (ph < 1 ? ph : 2 - ph) * (N - 1);
            for (int i = 0; i < N; i++)
                strip.setPixelColor(i, dim(strip.Color(255, 0, 0), falloff(fabsf(i - x), 2.5f)));
            break;
        }
        case EGG_RAINBOW:  // ~1 turn every 4 s
            for (int i = 0; i < N; i++)
                strip.setPixelColor(i, strip.gamma32(strip.ColorHSV((uint16_t)(i * 65536 / N + now * 16))));
            break;
    }
}

// Hunting: the bar is a steady signal meter, one pixel per ~8 dB (-95 dBm = 1
// lit, -30 = all 8), on the same scale as the Geiger clicker. Read like a
// phone's signal bars: the count is the strength and the whole meter is one
// colour -- red below ~-71 dBm, yellow to ~-50, green above (roughly within a
// metre of a BLE tag). Colouring by position (green first, red last, a heat
// gauge) painted a weak -76 dBm as four green bars, which reads as "good
// signal". Steady on purpose: it used to flare
// on every Geiger click, which at 2-3 clicks/s was hard to look at, and the ear
// already has the clicks. RSSI jumps several dB between adverts, so the level
// is smoothed (~1 s) and the top pixel lit in proportion -- the bar glides
// instead of hopping a whole LED on every packet.
static void drawHuntMeter(int rssi) {
    static float level = -1;
    float target = (rssi + 95) * NEOPIXEL_COUNT / 65.0f + 1;
    level = level < 0 ? target : level + (target - level) * 0.02f;  // per 15 ms tick
    float fill = constrain(level, 1.0f, (float)NEOPIXEL_COUNT);
    uint32_t c = fill < 4 ? strip.Color(255, 0, 0) : fill < 6.5f ? strip.Color(255, 180, 0) : strip.Color(0, 255, 0);
    for (int i = 0; i < NEOPIXEL_COUNT; i++)
        strip.setPixelColor(i, dim(c, 0.5f * constrain(fill - i, 0.0f, 1.0f)));
}

// Recolour the finished frame: each pixel keeps its brightness (the brightest
// channel) and takes the theme's hue, so an animation's shape and the hunt
// meter's length -- the parts that carry meaning -- survive any theme. Works
// on the raw buffer, which is already brightness-scaled, so the result stays
// in the same space the LED-mode block below expects. NEO_GRB buffer order.
// The egg bails here rather than at the call site: selftest pins the literal
// `if (!flashActive) applyTheme(now)` in the task. Terminal green over a
// flashlight is not a flashlight.
static void applyTheme(uint32_t now) {
    uint8_t th = themeId;
    if (th == THEME_CLASSIC || ledMode == LED_ONE || eggScene) return;
    uint8_t *px = strip.getPixels();
    for (int i = 0; i < NEOPIXEL_COUNT; i++) {
        uint8_t *p = px + i * 3;
        uint16_t v = max(p[0], max(p[1], p[2]));
        if (!v) continue;
        uint8_t r = THEMES[th].r, g = THEMES[th].g, b = THEMES[th].b;
        if (th == THEME_PARTY) {
            uint32_t c = strip.gamma32(strip.ColorHSV((uint16_t)(i * 65536 / NEOPIXEL_COUNT + now * 20)));
            r = c >> 16; g = c >> 8; b = c;
        }
        p[0] = g * v / 255;  // G
        p[1] = r * v / 255;  // R
        p[2] = b * v / 255;  // B
    }
}

// Calculate Geiger click pitch and repetition interval from RSSI (-95 to -30 dBm)
static inline void calculateGeigerParams(int rssi, uint16_t &freqOut, uint32_t &intervalOut) {
    int clampedRssi = rssi;
    if (clampedRssi < -95) clampedRssi = -95;
    if (clampedRssi > -30) clampedRssi = -30;

    float t = (float)(clampedRssi - (-95)) / (float)(-30 - (-95)); // 0.0 (weak) to 1.0 (strong)
    freqOut = 500 + (uint16_t)(t * 2000.0f);     // 500 Hz to 2500 Hz
    intervalOut = 1000 - (uint32_t)(t * 920.0f); // 1000 ms down to 80 ms
}

static void loadJingleNotes(OperatingMode mode) {
    jingleIndex = 0;
    noteStartTime = 0;

    switch (mode) {
        case MODE_SELECTOR:
            activeJingle[0] = {523, 80};  // C5
            activeJingle[1] = {659, 80};  // E5
            activeJingle[2] = {784, 120}; // G5
            jingleLength = 3;
            break;
        case MODE_BEACON_BANDIT:
            activeJingle[0] = {880, 60};   // A5
            activeJingle[1] = {1175, 60};  // D6
            activeJingle[2] = {1760, 120}; // A6
            jingleLength = 3;
            break;
        case MODE_WATCHERS_WATCH:
            if (themeId == THEME_PARTY) {  // victory fanfare
                activeJingle[0] = {523, 90};
                activeJingle[1] = {659, 90};
                activeJingle[2] = {784, 90};
                activeJingle[3] = {1047, 180};
                activeJingle[4] = {0, 60};
                activeJingle[5] = {784, 90};
                activeJingle[6] = {1047, 300};
                jingleLength = 7;
                break;
            }
            activeJingle[0] = {600, 70};
            activeJingle[1] = {900, 70};
            activeJingle[2] = {1200, 120};
            jingleLength = 3;
            break;
        case MODE_SKY_SWEEPER:
            activeJingle[0] = {1000, 50};
            activeJingle[1] = {1400, 50};
            activeJingle[2] = {1800, 50};
            activeJingle[3] = {2400, 100};
            jingleLength = 4;
            break;
        case MODE_SHADOW:
            // Descending, watchful — you're the one being followed.
            activeJingle[0] = {1200, 70};
            activeJingle[1] = {900, 70};
            activeJingle[2] = {600, 140};
            jingleLength = 3;
            break;
        default:
            jingleLength = 0;
            break;
    }
    jinglePlaying = (jingleLength > 0);
}

static void HardwareManagerTask(void *pvParameters) {
    (void)pvParameters;
    static uint8_t lastFrame[NEOPIXEL_COUNT * 3];

    for (;;) {
        if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
            uint32_t now = millis();

            // 1. Process Jingle Audio
            if (jinglePlaying) {
                if (noteStartTime == 0) {
                    noteStartTime = now;
                    if (activeJingle[jingleIndex].freq > 0 && buzzerEnabled) {
                        buzzerTone(activeJingle[jingleIndex].freq);
                    } else {
                        buzzerOff();
                    }
                } else if (now - noteStartTime >= activeJingle[jingleIndex].durationMs) {
                    buzzerOff();
                    jingleIndex++;
                    if (jingleIndex < jingleLength) {
                        noteStartTime = now;
                        if (activeJingle[jingleIndex].freq > 0 && buzzerEnabled) {
                            buzzerTone(activeJingle[jingleIndex].freq);
                        }
                    } else {
                        jinglePlaying = false;
                        jingleIndex = 0;
                        jingleLength = 0;
                        buzzerOff();
                    }
                }
            }

            // 2. Process Geiger Counter Audio (when no jingle is active)
            if (!jinglePlaying) {
                if (geigerClickActive) {
                    if (now - geigerClickStartTime >= 25) { // 25ms Geiger click duration
                        buzzerOff();
                        geigerClickActive = false;
                    }
                }

                if (geigerLocked) {
                    uint16_t gFreq;
                    uint32_t gInterval;
                    calculateGeigerParams(geigerRssi, gFreq, gInterval);

                    if (geigerTriggerImmediate || (now - lastGeigerClickTime >= gInterval)) {
                        geigerTriggerImmediate = false;
                        geigerClickActive = true;
                        geigerClickStartTime = now;
                        lastGeigerClickTime = now;

                        if (buzzerEnabled) {
                            buzzerTone(gFreq);
                        }
                        // The visual click is the hunt meter's flare (drawHuntMeter).
                    }
                } else if (!geigerClickActive && !alarmActive) {
                    buzzerOff();
                }
            }

            // 2.5 Process Alarm Audio (overrides Geiger)
            if (alarmActive) {
                if (now < alarmEndTime) {
                    if (buzzerEnabled) {
                        uint32_t t = now % 300;
                        buzzerTone(t < 150 ? 2500 : 1800); // Police siren style
                    }
                    
                    // Strobe red/blue
                    flashActive = true;
                    uint32_t ft = now % 200;
                    if (ft < 100) {
                        flashR = 255; flashG = 0; flashB = 0;
                    } else {
                        flashR = 0; flashG = 0; flashB = 255;
                    }
                    flashEndTime = now + 10; 
                } else {
                    alarmActive = false;
                    buzzerOff();
                }
            }

            // 3. Render the bar. Priority: a hard flash (siren strobe, manual
            // triggerLedFlash) > a category alert animation > the hunt meter >
            // the idle heartbeat. The frame is redrawn every tick and pushed to
            // the strip only when it changed.
            uint32_t currentPixelColor = strip.Color(0, 0, 0);
            bool onePixel = false;  // idle heartbeat lights LED 0 only
            bool drawn = false;     // an animation or the meter owns the frame
            // The egg is a toy, so it is never allowed to become a state the
            // board is stuck in. Signed compare so millis() rollover expires it
            // rather than pinning it on for 49 days.
            if (eggScene && (int32_t)(now - eggUntil) >= 0) eggScene = EGG_OFF;
            // No-op when unchanged. Its rescale of the stored pixels is lossy,
            // which doesn't matter: the frame is rebuilt from scratch below.
            // Brightness and the Night Ops cap: ledRenderBri() (led_brightness.h).
            // The egg overrides both: a flashlight the theme dimmed is not one.
            // The two "sit next to it" lights are the exception -- a campfire
            // at 255 is a searchlight, which is not what either is for.
            strip.setBrightness(
                eggScene ? ((eggScene == EGG_LANTERN || eggScene == EGG_CAMPFIRE)
                                ? LED_FULL_BRIGHTNESS : EGG_BRIGHTNESS)
                : BRI_LEVEL[ledRenderBri(ledMode, brightness, themeId == THEME_NIGHT)]);
            strip.clear();

            if (flashActive && now >= flashEndTime) flashActive = false;
            if (eggScene) {
                // Outranks everything, flashes included: you opened it on purpose
                // and you are pointing it at something.
                drawEgg(eggScene, now);
                drawn = true;
            } else if (flashActive) {
                currentPixelColor = strip.Color(flashR, flashG, flashB);
            } else if (animCat >= 0 && now - animStart < ANIM_MS[animCat]) {
                drawAnimation(animCat, now - animStart);
                drawn = true;
            } else if (remindCat >= 0 && now - remindStart < REMIND_GLOW_MS) {
                // Plain colour only: applyTheme() and the LED-mode block below
                // recolour / reduce the finished frame like any alert.
                const uint8_t *c = REMIND_RGB[remindCat];
                strip.fill(dim(strip.Color(c[0], c[1], c[2]),
                               0.6f * (1 - (now - remindStart) / (float)REMIND_GLOW_MS)));
                drawn = true;
            } else if (lowBatActive && now - lowBatStart < LOWBAT_MS) {
                if ((now - lowBatStart) % 500 < 250) strip.setPixelColor(0, strip.Color(255, 0, 0));
                drawn = true;
            } else if (geigerLocked) {
                animCat = -1;
                drawHuntMeter(geigerRssi);
                drawn = true;
            } else if (huntArmed) {
                // Hunting, target not heard for HUNT_SILENCE_MS: one dim amber
                // pixel sweeps the bar. The idle heartbeat here read as "the
                // hunt stopped" in the field (2026-12-01).
                animCat = -1;
                uint32_t p = (now / 150) % (2 * NEOPIXEL_COUNT - 2);
                int i = p < NEOPIXEL_COUNT ? p : 2 * NEOPIXEL_COUNT - 2 - p;
                strip.setPixelColor(i, strip.Color(90, 45, 0));
                drawn = true;
            } else {
                animCat = -1;
                switch (currentHwMode) {
                    case MODE_SELECTOR: {
                        uint32_t t = now % 1000;
                        if (t < 200) currentPixelColor = strip.Color(0, 200, 255); // Cyan blink
                        break;
                    }
                    case MODE_BEACON_BANDIT: {
                        uint32_t t = now % 1200;
                        if (geigerLocked) {
                            if (t < 300) currentPixelColor = strip.Color(255, 0, 128); // Magenta lock pulse
                        } else {
                            if (t < 100 || (t >= 220 && t < 320)) {
                                currentPixelColor = strip.Color(255, 165, 0); // Amber double blink
                            }
                        }
                        break;
                    }
                    case MODE_WATCHERS_WATCH: {
                        // Party gives up the quiet heartbeat on purpose: the
                        // whole bar drifts through a dim rainbow. A flat grey
                        // here becomes the rainbow in applyTheme(). LED One
                        // is Classic-only (applyTheme skips it), so under One
                        // this must fall through to the normal heartbeat
                        // instead of leaving a solid grey LED 0.
                        // ponytail: 120 is a guess at "dim but obviously on".
                        if (themeId == THEME_PARTY && ledMode != LED_ONE) {
                            strip.fill(strip.Color(120, 120, 120));
                            drawn = true;
                            break;
                        }
                        // Idle heartbeat: one dim pixel glows up and down once
                        // every 4 s. Enough to tell alive from unpowered, not
                        // enough to notice across a room or through a car
                        // window — the whole bar blinking every 0.8 s was a
                        // beacon. Full-bar colour is reserved for alerts.
                        // Receive-only is invisible by definition, and a device
                        // that looks broken is worse than one that is. Blue
                        // instead of green says "still watching, not talking".
                        uint32_t t = now % 4000;
                        if (t < 800) {
                            uint32_t s = t < 400 ? t : 800 - t;  // 0..400..0
                            currentPixelColor = rxOnlyIndicator
                                ? strip.Color(0, 40 * s / 400, 110 * s / 400)
                                : strip.Color(0, 120 * s / 400, 50 * s / 400);
                            onePixel = true;
                        }
                        break;
                    }
                    case MODE_SKY_SWEEPER: {
                        uint32_t t = now % 600;
                        if (t < 80) currentPixelColor = strip.Color(120, 0, 255); // Violet strobe
                        break;
                    }
                    case MODE_SHADOW: {
                        uint32_t t = now % 2000;
                        // Slow white "sweep" breath — passive, patient watching
                        if (t < 500) {
                            uint8_t v = (uint8_t)((t * 180) / 500);
                            currentPixelColor = strip.Color(v, v, v);
                        } else if (t < 1000) {
                            uint8_t v = (uint8_t)(180 - (((t - 500) * 180) / 500));
                            currentPixelColor = strip.Color(v, v, v);
                        }
                        break;
                    }
                }
            }

            if (!drawn) {
                if (onePixel) strip.setPixelColor(0, currentPixelColor);
                else strip.fill(currentPixelColor);
            }
            // Flashes are warnings (BOOT-hold factory-reset wipe is red on
            // purpose, the siren strobe alternates colours), not ID
            // animations -- never let the theme recolour one.
            if (!flashActive) applyTheme(now);
            // LED mode, applied to the finished frame so nothing above needs
            // to know about it. Off means off -- boot sweep and the BOOT-hold
            // flash included. One LED keeps the frame's brightest colour on
            // pixel 0, so the hunt meter still reads red/yellow/green and an
            // alert still shows its category colour.
            // The egg bypasses it: a flashlight opened on purpose must not be
            // blanked by a setting from last week.
            if (eggScene) {
                // nothing to do
            } else if (ledMode == LED_OFF) {
                strip.clear();
            } else if (ledMode == LED_ONE) {
                uint8_t *px = strip.getPixels();
                int best = 0, bestSum = -1;
                for (int i = 0; i < NEOPIXEL_COUNT; i++) {
                    int s = px[i * 3] + px[i * 3 + 1] + px[i * 3 + 2];
                    if (s > bestSum) { bestSum = s; best = i; }
                }
                memmove(px, px + best * 3, 3);
                memset(px + 3, 0, (NEOPIXEL_COUNT - 1) * 3);
            }
            if (memcmp(lastFrame, strip.getPixels(), sizeof(lastFrame)) != 0) {
                memcpy(lastFrame, strip.getPixels(), sizeof(lastFrame));
                strip.show();
            }

            xSemaphoreGive(hwMutex);
        }

        vTaskDelay(pdMS_TO_TICKS(15));
    }
}

void hardwareInit() {
    if (hwMutex == NULL) {
        hwMutex = xSemaphoreCreateMutex();
    }

#if CONFIG_IDF_TARGET_ESP32C5
    ledcAttach(BUZZER_PIN, 2000, 10);
#else
    ledcSetup(BUZZ_LEDC, 2000, 10);
    ledcAttachPin(BUZZER_PIN, BUZZ_LEDC);
#endif
    buzzerOff();

    strip.begin();
    strip.setBrightness(50);
    strip.show();  // blank; the task plays the boot sweep
    animCat = ANIM_BOOT;
    animStart = millis();

    Preferences prefs;
    if (prefs.begin(BUZZER_NVS_NS, true)) {
        buzzerEnabled = prefs.getBool("on", true);
        // Migration from boards saved before "bri" existed: ledLoadNvs().
        // Read "bri" only when it exists: a missing key logs a NOT_FOUND error.
        bool hasBri = prefs.isKey("bri");
        LedState ls = ledLoadNvs(prefs.getUChar("led", LED_FULL), hasBri,
                                 hasBri ? prefs.getUChar("bri", BRI_HIGH) : (uint8_t)BRI_HIGH);
        ledMode = ls.led;
        brightness = ls.bri;
        uint8_t th = prefs.getUChar("theme", THEME_CLASSIC);
        themeId = th > THEME_PARTY ? THEME_CLASSIC : th;
        uint8_t v = prefs.getUChar("vol", VOL_HIGH);
        buzzerVol = v > VOL_HIGH ? VOL_HIGH : v;
        remindOn = prefs.getBool("remind", true);
        prefs.end();
    } else {
        buzzerEnabled = true;
    }
    ESP_LOGI(TAG, "Hardware Manager initialized. Buzzer %s", buzzerEnabled ? "ENABLED" : "MUTED");

    xTaskCreatePinnedToCore(
        HardwareManagerTask,
        "HardwareTask",
        3072,
        NULL,
        2,
        &hwTaskHandle,
        SWEEP_TASK_CORE
    );
}

void hardwareSetMode(OperatingMode mode) {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        currentHwMode = mode;
        loadJingleNotes(mode);
        if (mode != MODE_BEACON_BANDIT) {
            geigerLocked = false;
        }
        xSemaphoreGive(hwMutex);
        ESP_LOGI(TAG, "Hardware mode updated to: %s", getModeName(mode));
    }
}

void playModeJingle(OperatingMode mode) {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        loadJingleNotes(mode);
        xSemaphoreGive(hwMutex);
    }
}

void playConnectionChirp() {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        jingleIndex = 0;
        noteStartTime = 0;
        if (themeId == THEME_PARTY) {  // arpeggio up
            activeJingle[0] = {1047, 60};
            activeJingle[1] = {1319, 60};
            activeJingle[2] = {1568, 60};
            activeJingle[3] = {2093, 120};
            jingleLength = 4;
        } else {
            activeJingle[0] = {1500, 100};
            activeJingle[1] = {2500, 150};
            jingleLength = 2;
        }
        jinglePlaying = true;
        xSemaphoreGive(hwMutex);
    }
}

void playDisconnectionChirp() {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        jingleIndex = 0;
        noteStartTime = 0;
        if (themeId == THEME_PARTY) {  // arpeggio down
            activeJingle[0] = {2093, 60};
            activeJingle[1] = {1568, 60};
            activeJingle[2] = {1319, 60};
            activeJingle[3] = {1047, 120};
            jingleLength = 4;
        } else {
            activeJingle[0] = {2500, 150};
            activeJingle[1] = {1500, 100};
            jingleLength = 2;
        }
        jinglePlaying = true;
        xSemaphoreGive(hwMutex);
    }
}

void setRxOnlyIndicator(bool quiet) {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(50)) == pdTRUE) {
        rxOnlyIndicator = quiet;
        xSemaphoreGive(hwMutex);
    }
}

void updateGeigerRssi(int rssi) {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
        geigerLocked = true;
        geigerRssi = rssi;
        xSemaphoreGive(hwMutex);
    }
}

void setHuntArmed(bool armed) { huntArmed = armed; }

void setGeigerTargetLock(bool locked, int initialRssi) {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(50)) == pdTRUE) {
        geigerLocked = locked;
        if (locked) {
            geigerRssi = initialRssi;
        } else {
            buzzerOff();
        }
        xSemaphoreGive(hwMutex);
        ESP_LOGI(TAG, "Geiger target lock state: %s (RSSI: %d)", locked ? "LOCKED" : "UNLOCKED", initialRssi);
    }
}

void setBuzzerEnabled(bool enabled) {
    // The flag first and outside the mutex, so the setting takes effect even if
    // the audio task is holding hwMutex right now. Silencing a buzzer must not
    // be able to fail on a lock.
    buzzerEnabled = enabled;
    ESP_LOGI(TAG, "Buzzer set to: %s", enabled ? "ENABLED" : "MUTED");
    // Only the tone hardware needs the mutex. Missing this window costs at most
    // the tail of one in-flight beep -- the flag above already stops the next.
    if (!enabled && hwMutex != NULL &&
        xSemaphoreTake(hwMutex, pdMS_TO_TICKS(50)) == pdTRUE) {
        buzzerOff();
        xSemaphoreGive(hwMutex);
    }
    // Outside the mutex deliberately: an NVS write is slow and must not be held
    // against the audio task, which takes hwMutex every loop.
    Preferences prefs;
    if (prefs.begin(BUZZER_NVS_NS, false)) {
        prefs.putBool("on", enabled);
        prefs.end();
    } else {
        ESP_LOGW(TAG, "Could not open %s — mute will not survive a reboot", BUZZER_NVS_NS);
    }
}

bool isBuzzerEnabled() {
    // No mutex: see the declaration. This is reported by CMD:CFG and by the
    // 1 Hz push, and the app now paints its sound controls from it, so it must
    // never fall back to a cheerful default.
    return buzzerEnabled;
}

void setLedMode(uint8_t mode) {
    // The 2/3/4 mapping and the clamp: ledApplyCommand() (led_brightness.h).
    LedState ls = ledApplyCommand(mode, brightness);
    brightness = ls.bri;
    ledMode = ls.led;   // the render loop picks it up next tick
    // Outside hwMutex, for the same reason as setBuzzerEnabled(): NVS is slow.
    // "bri" is written with "led" every time, so a board migrated from the old
    // Dim keeps Low once it has a "led" that no longer says so.
    Preferences prefs;
    if (prefs.begin(BUZZER_NVS_NS, false)) {
        prefs.putUChar("led", ledMode);
        prefs.putUChar("bri", brightness);
        prefs.end();
    } else {
        ESP_LOGW(TAG, "Could not open %s — LED mode will not survive a reboot", BUZZER_NVS_NS);
    }
}

// Derived, never stored: ledReported() (led_brightness.h).
uint8_t getLedMode() {
    return ledReported(ledMode, brightness);
}

void setBrightness(uint8_t bri) {
    LedState cur = {ledMode, brightness};
    brightness = briApplyCommand(cur, bri).bri;   // the render loop picks it up next tick
    // Outside hwMutex, for the same reason as setLedMode(): NVS is slow.
    Preferences prefs;
    if (prefs.begin(BUZZER_NVS_NS, false)) {
        prefs.putUChar("bri", brightness);
        prefs.end();
    } else {
        ESP_LOGW(TAG, "Could not open %s — brightness will not survive a reboot", BUZZER_NVS_NS);
    }
}

uint8_t getBrightness() {
    return brightness;
}

void setTheme(uint8_t theme) {
    if (theme > THEME_PARTY) theme = THEME_PARTY;
    bool changed = theme != themeId;
    themeId = theme;   // render + audio pick it up next tick
    // Preview: the boot sweep and boot jingle, now in the new theme, so the
    // pick visibly does something. Sound Off and LED Off still apply (both
    // are checked downstream). Never over a hunt: the meter and clicker own
    // the bar and buzzer while hunting.
    if (changed && hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        if (!geigerLocked) {
            animCat = ANIM_BOOT;
            animStart = millis();
            loadJingleNotes(MODE_WATCHERS_WATCH);
        }
        xSemaphoreGive(hwMutex);
    }
    // Outside hwMutex, for the same reason as setLedMode(): NVS is slow.
    Preferences prefs;
    if (prefs.begin(BUZZER_NVS_NS, false)) {
        prefs.putUChar("theme", themeId);
        prefs.end();
    } else {
        ESP_LOGW(TAG, "Could not open %s — theme will not survive a reboot", BUZZER_NVS_NS);
    }
}

uint8_t getTheme() {
    return themeId;
}

void setVolume(uint8_t vol) {
    if (vol > VOL_HIGH) vol = VOL_HIGH;
    bool changed = vol != buzzerVol;
    buzzerVol = vol;   // the next note picks it up
    // Preview at the new level, so the pick is audible. Mute still applies
    // (the audio loop checks buzzerEnabled). Never over a hunt: the clicker
    // owns the buzzer while a target is heard.
    if (changed && hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        bool hunting = geigerLocked;
        xSemaphoreGive(hwMutex);
        if (!hunting) playConnectionChirp();
    }
    // Outside hwMutex, for the same reason as setLedMode(): NVS is slow.
    Preferences prefs;
    if (prefs.begin(BUZZER_NVS_NS, false)) {
        prefs.putUChar("vol", buzzerVol);
        prefs.end();
    } else {
        ESP_LOGW(TAG, "Could not open %s — volume will not survive a reboot", BUZZER_NVS_NS);
    }
}

uint8_t getVolume() {
    return buzzerVol;
}

void setRemind(bool on) {
    remindOn = on;
    // Outside hwMutex, for the same reason as setLedMode(): NVS is slow.
    Preferences prefs;
    if (prefs.begin(BUZZER_NVS_NS, false)) {
        prefs.putBool("remind", on);
        prefs.end();
    } else {
        ESP_LOGW(TAG, "Could not open %s — reminder chirp will not survive a reboot", BUZZER_NVS_NS);
    }
}

bool getRemind() {
    return remindOn;
}

// Never through flashActive: flash frames skip applyTheme(), and a reminder
// must look like the category's alert under every theme and LED mode.
bool triggerReminderChirp(AlertCategory cat) {
    if (hwMutex == NULL || (unsigned)cat >= ALERT_COUNT) return false;
    if (xSemaphoreTake(hwMutex, pdMS_TO_TICKS(10)) != pdTRUE) return false;
    bool ok = !jinglePlaying && !alarmActive;
    if (ok) {
        jingleIndex = 0;
        noteStartTime = 0;
        activeJingle[0] = {REMIND_FREQ[cat], 120};   // 50 ms was easy to miss (bench 2026-12-03)
        jingleLength = 1;
        jinglePlaying = true;   // the player honours the mute and theme pitch
        remindCat = cat;
        remindStart = millis();
    }
    xSemaphoreGive(hwMutex);
    return ok;
}

bool triggerLowBattery() {
    if (hwMutex == NULL || xSemaphoreTake(hwMutex, pdMS_TO_TICKS(10)) != pdTRUE) return false;
    bool ok = !jinglePlaying && !alarmActive;
    if (ok) {
        jingleIndex = 0;
        noteStartTime = 0;
        activeJingle[0] = {1000, 180};
        activeJingle[1] = {700, 180};
        activeJingle[2] = {450, 350};
        jingleLength = 3;
        jinglePlaying = true;   // the player honours the mute
        lowBatActive = true;
        lowBatStart = millis();
    }
    xSemaphoreGive(hwMutex);
    return ok;
}

// Deliberately unlike setLedMode()/setTheme(): no Preferences write, no mutex,
// no sendConfigReply(). The egg is a toy, not operator state -- the headless
// persistence rule exists so a board wired into a car comes back doing its job,
// and a board that came back as a flashlight would be the exact opposite. Every
// call also re-arms the timeout, which is how the app's keepalive works.
void setEggScene(uint8_t scene) {
    if (scene >= EGG_COUNT) scene = EGG_OFF;
    eggUntil = millis() + EGG_TIMEOUT_MS;
    eggScene = scene;
}

uint8_t getEggScene() {
    return eggScene;
}

void triggerLedFlash(uint8_t r, uint8_t g, uint8_t b, uint32_t durationMs) {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
        flashActive = true;
        flashR = r;
        flashG = g;
        flashB = b;
        flashEndTime = millis() + durationMs;
        xSemaphoreGive(hwMutex);
    }
}

void triggerAlarm() {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
        // Only trigger if not already playing an alarm to prevent infinite sustain
        if (!alarmActive) {
            alarmActive = true;
            alarmEndTime = millis() + 1500; // 1.5 second alarm
        }
        xSemaphoreGive(hwMutex);
    }
}

void triggerWarning() {
    if (hwMutex != NULL && xSemaphoreTake(hwMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
        if (!alarmActive) { // Don't override a full alarm
            jingleIndex = 0;
            noteStartTime = 0;
            activeJingle[0] = {800, 150};
            activeJingle[1] = {600, 200};
            jingleLength = 2;
            jinglePlaying = true;
            flashActive = true;
            flashR = 255; flashG = 165; flashB = 0; // Orange
            flashEndTime = millis() + 500;
        }
        xSemaphoreGive(hwMutex);
    }
}

AlertCategory alertCategoryFromName(const char* category) {
    if (!category) return ALERT_GENERIC;
    String c = String(category);
    c.toLowerCase();
    // First: a follower's category is a tracker's, renamed on trip, and the
    // tracker test below would claim anything naming a tag or a tracker.
    if (c.indexOf("follow") >= 0) return ALERT_FOLLOW;
    if (c.indexOf("drone") >= 0 || c.indexOf("remote id") >= 0 || c.indexOf("uas") >= 0)
        return ALERT_DRONE;
    if (c.indexOf("track") >= 0 || c.indexOf("airtag") >= 0 || c.indexOf("tile") >= 0 ||
        c.indexOf("tag") >= 0 || c.indexOf("beacon") >= 0)
        return ALERT_TRACKER;
    // ALPR before body cam, because "cam" is a substring of the categories that
    // name BOTH -- "ALPR Camera", "Surveillance Camera". Tested the other way
    // round, those sounded the body-cam pattern and were silenced by the wrong
    // toggle in the app, which is indistinguishable from the mute not working.
    // The shipped defaults ("Flock Safety", "Axon", "Tracker") dodge it, but the
    // signature list is operator-editable and the UI calls this bucket
    // "ALPR / camera". Naming only one of the two still lands where it did.
    // SoundThinking and Fusus are named so they speak the ALPR word and sit under the
    // app's Cameras tab (strictly ALPR + mass surveillance): an unknown
    // category is GENERIC, which that tab's beep preset no longer includes.
    if (c.indexOf("flock") >= 0 || c.indexOf("alpr") >= 0 || c.indexOf("plate") >= 0 ||
        c.indexOf("surveil") >= 0 || c.indexOf("soundthinking") >= 0 || c.indexOf("shotspotter") >= 0 || c.indexOf("fusus") >= 0)
        return ALERT_ALPR;
    if (c.indexOf("body") >= 0 || c.indexOf("axon") >= 0 || c.indexOf("cam") >= 0 ||
        c.indexOf("glasses") >= 0)
        return ALERT_BODYCAM;
    return ALERT_GENERIC;
}

void triggerCategoryAlert(AlertCategory cat) {
    if (hwMutex == NULL) return;
    if (xSemaphoreTake(hwMutex, pdMS_TO_TICKS(10)) != pdTRUE) return;
    // One pattern at a time: the category pattern IS a jingle, so an in-flight
    // jingle (or full alarm) owns the buzzer until it finishes. The 1 Hz
    // detector task already rate-limits to one call/sec, so a dense area gets
    // one clear word per second, not an overlapping scream. Must NOT set
    // alarmActive — that flag drives the police-siren tone which runs after the
    // jingle block each loop and would stomp the pattern.
    if (!jinglePlaying && !alarmActive) {
        jingleIndex = 0;
        noteStartTime = 0;
        switch (cat) {
            case ALERT_ALPR:  // two long beeps
                activeJingle[0] = {1200, 250};
                activeJingle[1] = {0, 130};
                activeJingle[2] = {1200, 250};
                jingleLength = 3;
                break;
            case ALERT_BODYCAM:  // long-short-short
                activeJingle[0] = {900, 260};
                activeJingle[1] = {0, 80};
                activeJingle[2] = {900, 90};
                activeJingle[3] = {0, 70};
                activeJingle[4] = {900, 90};
                jingleLength = 5;
                break;
            case ALERT_DRONE:  // rising trill
                activeJingle[0] = {1000, 60};
                activeJingle[1] = {1400, 60};
                activeJingle[2] = {1800, 60};
                activeJingle[3] = {2300, 110};
                jingleLength = 4;
                break;
            case ALERT_TRACKER:  // fast ticking
                activeJingle[0] = {2000, 45};
                activeJingle[1] = {0, 55};
                activeJingle[2] = {2000, 45};
                activeJingle[3] = {0, 55};
                activeJingle[4] = {2000, 45};
                activeJingle[5] = {0, 55};
                activeJingle[6] = {2000, 45};
                jingleLength = 7;
                break;
            case ALERT_FOLLOW:  // three rising chirp pairs: not a word you hear in traffic
                activeJingle[0] = {1600, 70};
                activeJingle[1] = {2400, 90};
                activeJingle[2] = {0, 120};
                activeJingle[3] = {1600, 70};
                activeJingle[4] = {2400, 90};
                activeJingle[5] = {0, 120};
                activeJingle[6] = {1600, 70};
                activeJingle[7] = {2400, 90};
                jingleLength = 8;
                break;
            case ALERT_GENERIC:
            default:  // plain warning (matched, unknown category)
                activeJingle[0] = {800, 150};
                activeJingle[1] = {600, 200};
                jingleLength = 2;
                break;
        }
        jinglePlaying = true;
        // The bar plays this category's animation (drawAnimation), started with
        // the sound and outlasting it a little. Like the beep pattern, its
        // shape is the ID, so it still reads with the buzzer muted.
        animCat = cat;
        animStart = millis();
    }
    xSemaphoreGive(hwMutex);
}
