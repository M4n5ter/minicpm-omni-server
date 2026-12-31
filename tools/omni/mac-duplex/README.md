# Optional Mac duplex client

The server API works without this client. Use this directory for local playback, microphone capture and barge-in, or import Duplex from duplex.mjs in a streaming client. Run these commands from the repository root with Node.js (tested on 26, including Node headers) and the Apple command line tools.

```sh
bash tools/omni/mac-duplex/build-audio
./tools/omni/mac-duplex/talk.command
```

Start the server first. The microphone command connects to 127.0.0.1:19095/backend, initializes a non-FC audio session and opens Apple VoiceProcessingIO. Choose built-in speakers and microphone and allow Terminal to use the microphone. Ctrl-C closes the session. Opening the server alone never opens audio devices.

- Capture and playback share a 24 kHz voice-processing unit. Capture is resampled to 16 kHz in 10 ms blocks. Playback uses a native queue. A barge-in clears the queue, discards late PCM and forwards force_listen. Acoustic detection uses 50 ms during speaker playback, 30 ms otherwise.
- The pure-audio scheduler pads an unfinished model unit at the detected endpoint. If the model keeps listening, one more decision can run before returning to the ordinary clock. Resumed speech cancels pending advancement. The protocol still takes complete one-second PCM units.
- For video, push the matching JPEG with the last 10 ms block of each second. The nearEnd flag distinguishes a microphone from a mixed soundtrack. Only the former initiates local cuts. Video carries the interrupt on the next actual frame. fc-replay.mjs exercises this mapping for FC spoken events.
- The offline renderer and microphone share the same playback function. Model response.done is per unit. The client associates asynchronous PCM with unit_index.

## Local tests

Run prepare.py with Python, NumPy, FFmpeg and the macOS Tingting voice to create synthetic test inputs in build/duplex/inputs. Raw inputs there can also be supplied in signed 16-bit mono PCM at 16 kHz. No private call recordings are needed.

```sh
python3 tools/omni/mac-duplex/prepare.py
node tools/omni/mac-duplex/check-audio.mjs
out=$(mktemp -d "$PWD/build/duplex/run.XXXXXX")
node tools/omni/mac-duplex/live-replay.mjs "$out" short > "$out/short.jsonl"
```

For barge-in or video, use barge or av in place of short. The replay writes .rendered mono 24 kHz float32 and event logs without opening hardware. To test physical echo cancellation run tools/omni/mac-duplex/check-speaker.command. Stay quiet on pass one and interrupt the second count. The test emits only level and timing summaries. The automated echo echo inject variant adds synthesized test speech after echo processing, so it cannot establish real acoustic double-talk performance.


## FC regression

After preparing the inputs, run the local launcher and the test from the same shell so both see the same temporary directory. Start with port 19095 free.

```sh
./start.command >build/duplex/server.log 2>&1 &
pid=$!
# Wait for /health to respond, then run the probe.
node tools/omni/mac-duplex/check-fc.mjs "$pid" cold hot fc live
kill -INT "$pid"
wait "$pid"
```

The cold/hot pair changes the system header, then reverses tool order to exercise cache reuse. Compare the two session.created events and check the server log for `O5 FC: prefix hit`. The fc case checks a standalone event, an add call, a tool result and the spoken verification code. The live case plays synthesized speech into a fixed video scene on a real-time clock and checks interruption and late audio through the native output queue. It does not open the microphone. The probe also checks for unexpected WAV or JPEG files in the server's temporary directory.
