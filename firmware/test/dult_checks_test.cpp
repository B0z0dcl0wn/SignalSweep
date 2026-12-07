// Host-side test for the v26 DULT near-owner split (src/dult_checks.h).
// Layout from the IETF draft: service data after fcb2 = network ID, then a
// byte whose bit 0 is the near-owner flag.
#include "../src/dult_checks.h"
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
    puts("dult_checks: ok");
    return 0;
}
