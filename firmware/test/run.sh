#!/usr/bin/env bash
# Host-side C++ tests for the attack-detector window logic, the Axon payload
# checks (v23) and the Lights + brightness rules. Pure functions, no ESP
# headers, so plain g++ compiles them. Runs locally (WSL) and in CI.
set -euo pipefail
cd "$(dirname "$0")"
CXX="${CXX:-g++}"
dir="$(mktemp -d)"
for t in attack_detectors_test axon_checks_test tracker_checks_test led_brightness_test capture_summary_test follow_detect_test battery_test pair_policy_test ota_header_test; do
    "$CXX" -std=c++17 -Wall -Wextra -O1 "$t.cpp" -o "$dir/$t"
    "$dir/$t"
done
