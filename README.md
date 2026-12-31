# minicpm-omni-server

Optimized full-duplex inference server (`llama-omni-server`) for MiniCPM-o 5.5, built on [tc-mb/llama.cpp-omni](https://github.com/tc-mb/llama.cpp-omni) (baseline commit `93d02467af82703d52682405d09729866b5119ed`, MIT License).

This repository preserves 100% wire compatibility with the official MiniCPM-o 5.5 FC (Function Calling) full-duplex WebSocket `/backend` protocol while eliminating major session-startup, disk I/O, and interruption bottlenecks in `llama-omni-server`.

## Key Server Optimizations (vs. Upstream `llama-omni-server`)

### 1. Static System Header KV Snapshot Cache (4.57 ms Restore)
- Serializes the full-sequence KV and recurrent state once after prefilling the static FC system header (text segments, optional audio segments, and canonicalized tool definitions).
- Subsequent sessions sharing the same static header restore the snapshot directly into the reused model context instead of re-prefilling the system prompt and tool schema.
- Tool matching is order-invariant; changing system text, system audio, or tool definitions misses cleanly and refreshes the single-slot cache.
- Measured on Apple M5 Pro (48 GiB, Metal, LCO Q4_K_M, 371 positions, 6 paired runs with warm model):
  - `session.created.metrics.prefill_ms`: **4.57 ms** median hit (3.83 to 26.44 ms) vs **1352.00 ms** median cold (1217.91 to 2570.11 ms).
  - End-to-end WebSocket `session.init` to `session.created`: **7.96 ms** median hit vs **1355.44 ms** median cold.
  - Memory overhead: ~70.25 MiB per cached 371-position snapshot, tied to the lifetime of the reused model context.

### 2. Zero-Disk In-Memory Audio/Video Prefill
- Replaces temporary WAV/JPEG file writes on the MiniCPM-o 5.5 full-duplex hot path with direct in-memory buffers (`omni_duplex_prefill` and in-memory FC system WAV segments).
- Eliminates temp-directory WAV/JPEG creation across FC audio+video, FC audio-only, and standard O5 full-duplex units.
- Set `OMNI_DUMP_DUPLEX_MEDIA=1` when you explicitly want per-unit input/output WAV and JPEG debug dumps.
- Legacy MiniCPM-o 4.5 and turn-based paths remain unchanged.

### 3. Native `force_listen` Barge-In on the FC Full-Duplex Branch (50 ms Class)
- Wires upstream `input.force_listen=true` directly into the FC full-duplex decoding loop.
- When triggered, the server forces a `Listen` token for the spoken slot and calls `interrupt_spoken_turn()`, closing only the active spoken turn while keeping non-spoken reasoning and open tool-call streams intact.
- Combined with client-side playback queue flush (~50 ms cut), the server transitions immediately to listening and handles the interrupting utterance cleanly without waiting for the previous turn to finish.

### Additional Realtime and Memory Improvements
- **Mixed-quantization MoE zero-copy grouping**: groups MoE experts by full projection layout when `OMNI_P_ZEROCOPY=1` is active, preventing slot-offset drift under mixed quantization.
- **Lean O5 vision warmup**: reserves a single 448x448 overview frame at startup and lets the ggml backend scheduler grow buffers on demand (reducing initial Metal vision compute buffer reservation from ~2381 MiB to ~238 MiB).
- **Lazy audio-only vision loading**: skips loading the vision encoder for audio-only O5 full-duplex sessions and loads/unloads it dynamically when switching idle sessions between `audio` and `omni`.

## FC Full-Duplex WebSocket Protocol

Connect via WebSocket to `ws://<host>:<port>/backend` using one JSON text frame per message. The protocol is 100% compatible with upstream `llama-omni-server` FC full-duplex mode.

1. Initialize a session (`session.init`) and wait for `session.created`:

```json
{
  "type": "session.init",
  "payload": {
    "mode": "full_duplex",
    "fc_duplex": true,
    "input_mode": "omni",
    "use_tts": true,
    "generate_audio": true,
    "system": {
      "segments": [
        { "kind": "text", "text": "Streaming Duplex Conversation! You are a helpful voice assistant.\n" }
      ],
      "tools": [
        {
          "type": "function",
          "function": {
            "name": "add",
            "description": "Add two integers.",
            "parameters": {
              "type": "object",
              "properties": {
                "a": { "type": "integer" },
                "b": { "type": "integer" }
              },
              "required": ["a", "b"]
            }
          }
        }
      ]
    },
    "config": {
      "seed": 123,
      "decode_mode": "greedy",
      "decoding_policy": "constrained_decoding"
    }
  }
}
```

2. Stream 1-second media units (`input.append`), optional dynamic context (`standalone_event`), and tool outputs (`tool_result`):

```json
{"type":"standalone_event","event_id":"m1","content":"Keep responses concise."}
{"type":"input.append","input":{"input_id":"u0","audio_base64":"<16000 float32 LE samples at 16 kHz mono, no WAV header>","video_frames":["<base64 JPEG>"],"force_listen":false}}
{"type":"tool_result","tool_call_id":"tc_000001","content":"{\"sum\":15}"}
```

- For `input_mode: "audio"`, omit `video_frames`. For `input_mode: "omni"`, pass one JPEG frame per unit.
- During user barge-in, flush local playback and set `input.force_listen: true` on the interrupting unit(s); the server closes the spoken turn and emits `listen`.
- Server events follow upstream schemas: `response.unit.started`, `response.spoken.delta` (text steps and 24 kHz float32 LE mono PCM audio keyed by `unit_index`), `response.tool_call.done`, `response.unit.committed`, and `session.closed` after `{"type":"session.close"}`.

## Build

### macOS (Apple Silicon / Metal)

```bash
cmake -S . -B build -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DGGML_METAL=ON \
  -DGGML_METAL_EMBED_LIBRARY=ON \
  -DGGML_ACCELERATE=ON \
  -DLLAMA_BUILD_UI=OFF \
  -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=OFF \
  -DLLAMA_BUILD_APP=OFF \
  -DLLAMA_OPENSSL=OFF \
  -DENABLE_COREML=OFF

cmake --build build --target llama-omni-server -j
```

### Linux / Windows (CUDA)

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=ON -DLLAMA_BUILD_TESTS=OFF
cmake --build build --target llama-omni-server -j
```

## Idle unloading and the local launcher

On macOS, use `./start.command` after the build above. It expects the LCO weights at `../models/minicpm-o-5_5-gguf/weights` and shares the local GPU lock at `../strata/gpu.lock`. The executable and this launcher run independently of the optional [Mac audio client](tools/omni/mac-duplex/README.md). API callers only need the server.

The default `--sleep-idle-seconds 300` starts counting after the last session finishes. A connected, initialized session stays loaded through silence. An unopened session, health probes and an uninitialized socket do not keep weights resident. Use `./start.command --sleep-idle-seconds 0` to unload at release, or `-1` to retain a warm model until shutdown. For legacy HTTP streaming the timer applies between requests, including completion of streamed responses. After idle unload, HTTP clients must initialize again.

The process keeps listening while the model sleeps. The next WebSocket `session.init` acquires the lock and loads a fresh model. Wait for `session.created` before sending input. The first FC session after unload rebuilds its static header cache. A POSIX binary launched directly uses the shared lock when `OMNI_GPU_LOCK` specifies a file. If another owner holds the lock, the new session closes with `gpu_busy`. The listener remains available.

### Model discovery

`GET /v1/models` returns an OpenAI-compatible list of the configured model. The list is fixed at startup and remains available while the model sleeps. Queries never load weights, acquire the GPU lock or extend the idle timeout. The `created` timestamp is the time the entry was registered at startup.

```sh
curl http://127.0.0.1:19095/v1/models
```

The launcher advertises `MiniCPM-o-5.5` by default. Use `./start.command --alias my-model` to change the ID. The standalone binary uses the first configured alias, then the model name or local filename. Without a configured model it returns an empty list.

For realtime clients, use the native `ws://127.0.0.1:19095/backend` WebSocket. Model discovery does not imply support for `/v1/realtime` or `/v1/chat/completions`.

## Run

Point `-m` at the MiniCPM-o 5.5 GGUF model (or LES-repacked LCO GGUF). Sibling component directories (`audio/`, `vision/`, `tts/`, `token2wav-gguf/`) are resolved automatically from the model directory.

### Apple Silicon (LES Streaming + Metal HiFT)

```bash
export OMNI_TTS_RETRY_FIRST=1
export LLAMA_MOE_KEEP_DECODE=1
export LLAMA_MOE_LOOKAHEAD_PREFETCH=1
export LLAMA_MOE_LOOKAHEAD_PREFETCH_DEPTH=8
export LLAMA_MOE_IO_THREADS=8
export LLAMA_MOE_F_NOCACHE=0
export OMNI_O5_WINDOW_MODE=capacity
export OMNI_O5_EAGER_PCM=1
export OMNI_O5_AUDIO_GRACE_MS=120
export OMNI_O5_REQUIRE_PROMPT_CACHE=1
export OMNI_P_ZEROCOPY=1
export OMNI_VOC_DEVICE=gpu:0

./build/bin/llama-omni-server \
  -m /path/to/MiniCPM-o-5_5-gguf/LCO-MiniCPM-o-5_5-Q4_K_M.gguf \
  --moe-slot-bank 256 \
  --moe-decode-window 48 \
  -ngl 99 -c 16384 -b 2048 -ub 512 -t 4 \
  --seed 123 \
  --host 127.0.0.1 --port 19095
```

Optional environment variables:
- `OMNI_DUMP_DUPLEX_MEDIA=1`: re-enable per-unit WAV/JPEG dumps in the temp directory for debugging.
- `OMNI_O5_DEFAULT_REF_AUDIO=/path/to/default_ref_audio.wav`: override default reference audio for non-FC O5 sessions.

## Upstream & License

- Upstream engine: [tc-mb/llama.cpp-omni](https://github.com/tc-mb/llama.cpp-omni) (based on [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp))
- Models: [openbmb/MiniCPM-o-5_5-gguf](https://huggingface.co/openbmb/MiniCPM-o-5_5-gguf)
- License: [MIT](LICENSE)
