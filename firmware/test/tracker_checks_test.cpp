// Host-side tests for the tracker checks (src/tracker_checks.h).
// Layout from the IETF draft: service data after fcb2 = network ID, then a
// byte whose bit 0 is the near-owner flag.
#include "../src/tracker_checks.h"
#include <cassert>
#include <cstdio>

int main() {
    const uint8_t separated[] = {0x01, 0x00, 0xAA, 0xBB};
    const uint8_t nearOwner[] = {0x01, 0x01, 0xAA, 0xBB};
    const uint8_t otherBits[] = {0x02, 0xFE};   // bit 0 clear, the rest set
    const uint8_t oneByte[]   = {0x01};
    assert(dultState(separated, sizeof(separated)) == DULT_SEPARATED);
    assert(dultState(nearOwner, sizeof(nearOwner)) == DULT_NEAR_OWNER);
    assert(dultState(otherBits, sizeof(otherBits)) == DULT_SEPARATED);
    assert(dultState(oneByte, sizeof(oneByte)) == DULT_SHORT);
    assert(dultState(nullptr, 0) == DULT_SHORT);

    // SmartTag: all eight states. The upper five bits must not matter.
    for (int state = 0; state < 8; state++) {
        const uint8_t plain[] = {(uint8_t)(0x10 | state), 0xAA};
        const uint8_t noisy[] = {(uint8_t)(0xF8 | state)};
        const bool away = state == 2 || state == 3;
        assert(smartTagAway(plain, sizeof(plain)) == away);
        assert(smartTagAway(noisy, sizeof(noisy)) == away);
    }
    const uint8_t offline[] = {0x12};
    assert(!smartTagAway(offline, 0));        // empty: nothing to read
    assert(!smartTagAway(nullptr, 0));

    // Google Find My: only a separated tag is away; a phone never is.
    assert(fmdnAway(0x41, 0x06));
    assert(fmdnAway(0x41, 0x00));             // no Flags AD: treat as a tag
    assert(!fmdnAway(0x41, 0x02));            // phone
    assert(!fmdnAway(0x40, 0x06));            // tag, not separated yet
    assert(!fmdnAway(0x40, 0x02));
    assert(fmdnPhone(0x02) && !fmdnPhone(0x06) && !fmdnPhone(0x00));

    // Invoxia: RF Sentinel's capture and its negative cases.
    assert(invoxiaName("LWT100_E7:24"));
    assert(!invoxiaName("MyLWT100_E7:24"));   // anchored
    assert(!invoxiaName("LWT10_E7:24"));      // two digits
    assert(!invoxiaName("LWT1000_E7"));       // four digits
    assert(!invoxiaName("LWT100"));           // no underscore
    assert(!invoxiaName("lwt100_E7:24"));     // case-sensitive, as upstream
    assert(!invoxiaName("LW"));
    assert(!invoxiaName(nullptr));
    puts("tracker_checks: ok");
    return 0;
}
