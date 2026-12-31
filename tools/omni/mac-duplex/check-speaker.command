#!/bin/bash
set -eu -o pipefail
cd "$(dirname "$0")/../../.."
mkdir -p build/duplex
if [[ $# -eq 0 ]]; then
    echo '第一遍请保持安静，第二遍数到三或四时插话。不会保存麦克风录音。'
    set -- echo human
fi
node tools/omni/mac-duplex/check-speaker.mjs "$@" 2>&1 | tee "build/duplex/probe-$(date +%Y%m%d-%H%M%S).log"
