#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
for arch in arm64 x86_64; do
  swiftc -O -target "$arch-apple-macosx14.2" resources/anna-audio-tap.swift -o "resources/anna-audio-tap-$arch" -framework ScreenCaptureKit -framework CoreMedia -framework AudioToolbox
 done
lipo -create resources/anna-audio-tap-arm64 resources/anna-audio-tap-x86_64 -output resources/anna-audio-tap
rm resources/anna-audio-tap-arm64 resources/anna-audio-tap-x86_64
chmod +x resources/anna-audio-tap
