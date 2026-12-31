// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors

// Public half of the key that signs board updates (ECDSA P-256, PEM). The
// private half is a GitHub secret and one offline copy. Empty = this build takes
// no release updates, and CI refuses to publish it (test_distribution.py). Bench builds also accept SWEEP_DEV_KEY (fw_version.py).
#ifndef OTA_KEY_H
#define OTA_KEY_H
#define OTA_RELEASE_KEY "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEpsRLxRUxhtXNXEVYGcqer/Q5FSNA\nbCJBX3iU/rnfz5LHVMDz2is0dOvaNtpy/BaE0pLnAUbpvq9eu8QvHcaKjw==\n-----END PUBLIC KEY-----\n"
#endif
