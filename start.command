#!/bin/bash
set -eu
cd "$(dirname "$0")"
export OMNI_GPU_LOCK="${OMNI_GPU_LOCK:-$PWD/../strata/gpu.lock}"
export OMNI_O5_DEFAULT_REF_AUDIO="$PWD/tools/omni/assets/default_ref_audio/default_ref_audio.wav"
export OMNI_TTS_RETRY_FIRST=1 LLAMA_MOE_KEEP_DECODE=1 LLAMA_MOE_LOOKAHEAD_PREFETCH=1 LLAMA_MOE_LOOKAHEAD_PREFETCH_DEPTH=8
export LLAMA_MOE_IO_THREADS=8 LLAMA_MOE_F_NOCACHE=0 OMNI_O5_WINDOW_MODE=capacity OMNI_O5_EAGER_PCM=1
export OMNI_O5_AUDIO_GRACE_MS=120 OMNI_O5_REQUIRE_PROMPT_CACHE=1 OMNI_P_ZEROCOPY=1 OMNI_VOC_DEVICE=gpu:0
model="$PWD/../models/minicpm-o-5_5-gguf/weights/LCO-MiniCPM-o-5_5-Q4_K_M.gguf"
# The parser accumulates aliases, so let an explicit CLI alias replace the default.
export LLAMA_ARG_ALIAS="${LLAMA_ARG_ALIAS:-MiniCPM-o-5.5}"
for arg in "$@"; do
  if [[ "$arg" == --alias || "$arg" == -a ]]; then
    unset LLAMA_ARG_ALIAS
    break
  fi
done
echo '本机全双工 ws://127.0.0.1:19095/backend，默认断开五分钟后卸载，Ctrl-C 退出'
exec ./build/bin/llama-omni-server -m "$model" --moe-slot-bank 256 --moe-decode-window 48 \
  -ngl 99 -c 16384 -b 2048 -ub 512 -t 4 --seed 123 --host 127.0.0.1 --port 19095 "$@"
