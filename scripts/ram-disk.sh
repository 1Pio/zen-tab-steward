#!/bin/sh
# Prints a new APFS memory disk for TMPDIR on macOS. The tests flush every small write, which a real disk makes them wait for.
set -eu
device=$(hdiutil attach -nomount "ram://$((2 * 1024 * 1024 * 1024 / 512))" 2>/dev/null | tr -d ' \t')
diskutil quiet eraseVolume APFS zts-test "$device" >/dev/null
echo /Volumes/zts-test/
