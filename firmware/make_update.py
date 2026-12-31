# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
"""Pack a firmware.bin into a signed board update (.ssu). Layout: src/ota_header.h.

  python firmware/make_update.py s3|c5 firmware.bin private_key.pem out.ssu [--ver LABEL]

Needs only the openssl command. The key is ECDSA P-256.
"""
import argparse
import hashlib
import os
import re
import struct
import subprocess
import sys
import tempfile

from fw_version import fw_num, fw_version

CHIP = {'s3': 1, 'c5': 2}
SIGNED, HEAD = 80, 152


def openssl(*args, **kw):
    return subprocess.run(['openssl', *args], check=True, capture_output=True, **kw).stdout


def release_key(header):
    """The key ota_key.h compiles in, or None unless it is PEM exactly as openssl writes it."""
    m = re.search(r'^#define OTA_RELEASE_KEY "(.+)"\s*$', header, re.M)
    pem = m.group(1).replace('\\n', '\n') if m else ''
    try:
        same = pem and openssl('pkey', '-pubin', '-pubout', input=pem.encode()).decode().replace('\r', '') == pem
    except subprocess.CalledProcessError:
        same = False
    return pem if same else None


def make(chip, fw, key, ver):
    num = fw_num(ver)
    if not num:
        sys.exit(f'no version in {ver!r}: a board could not tell it from an older one')
    if ver.encode() not in fw:
        sys.exit(f'this firmware.bin was not built as {ver!r}')
    head = struct.pack('<4sB3xII32s32s', b'SSU1', CHIP[chip], len(fw), num,
                       hashlib.sha256(fw).digest(), ver.encode()[:32])
    assert len(head) == SIGNED
    sig = openssl('dgst', '-sha256', '-sign', key, input=head)
    # Check it now: a board refusing a bad signature is far too late to find out.
    with tempfile.TemporaryDirectory() as d:
        pub, sigf = os.path.join(d, 'pub'), os.path.join(d, 'sig')
        with open(pub, 'wb') as f:
            f.write(openssl('pkey', '-in', key, '-pubout'))
        with open(sigf, 'wb') as f:
            f.write(sig)
        openssl('dgst', '-sha256', '-verify', pub, '-signature', sigf, input=head)
    assert len(sig) <= HEAD - SIGNED, 'not a P-256 key?'
    return head + sig.ljust(HEAD - SIGNED, b'\0') + fw


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('chip', choices=CHIP)
    ap.add_argument('firmware')
    ap.add_argument('key')
    ap.add_argument('out')
    ap.add_argument('--release', action='store_true', help='refuse a key that shipped boards do not trust')
    ap.add_argument('--ver', default=fw_version(os.path.dirname(os.path.abspath(__file__))))
    a = ap.parse_args()
    if a.release:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'src', 'ota_key.h'), encoding='utf-8') as f:
            trusted = release_key(f.read())
        if openssl('pkey', '-in', a.key, '-pubout').decode().replace('\r', '') != trusted:
            sys.exit('this key does not match src/ota_key.h: every board would refuse the update')
    with open(a.firmware, 'rb') as f:
        data = make(a.chip, f.read(), a.key, a.ver)
    with open(a.out, 'wb') as f:
        f.write(data)
    print(f'{a.out}: {a.ver} for {a.chip}, {len(data)} bytes')
