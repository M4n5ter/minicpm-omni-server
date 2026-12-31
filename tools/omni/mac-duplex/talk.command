#!/bin/bash
set -eu
cd "$(dirname "$0")/../../.."
echo '正在连接本机 MiniCPM，通话会打开麦克风。请使用 Mac 内置麦克风和扬声器。'
exec node tools/omni/mac-duplex/live-replay.mjs --mic
