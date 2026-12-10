# Phase 0 — macOS dual-audio spike

Scope: isolated capture test, not the Phase 1 copilot. Branch feature/live-meeting-copilot. No coach, inbox, tracker, or production deployment.

## Build and launch

- `npm run spike:copilot` builds the universal helper and opens a development test window.
- `npm run spike:copilot:signed` builds a separate Developer ID signed app at `dist/ANNA Copilot Spike.app`. It requires the local signing identity. Move an existing bundle aside explicitly before rebuilding.
- `open "dist/ANNA Copilot Spike.app"` opens the signed test. It uses ANNA's installed Electron 33 runtime with isolated user data and does not run dictation.
- This signed diagnostic app intentionally reads the developer's local `/Users/brycechoquer/ANNA/.env` in the main process at runtime. No key is bundled or exposed to its renderer. This is not packaged production credential provisioning.
- Signature verification: `codesign --verify --deep --strict "dist/ANNA Copilot Spike.app"`. Signed does not mean notarized; notarization is not exercised here.

## Real call test

1. Wear headphones; get participants' agreement before capture. Join Meet in Chrome.
2. Choose Chrome audio (all Chrome tabs, not only Meet). Whole-system mode is an explicit alternative and includes other applications' playback.
3. Click Start capture. Allow microphone and Screen & System Audio Recording access in macOS settings. Restart the test app if macOS requires it.
4. Speak several full sentences and have the remote participant do the same, alternating and overlapping. With three people, check remote speaker IDs. Stop after 30–60 seconds.
5. Stop & save WAVs. The app displays the folder in `~/Library/Application Support/ANNA Copilot Spike/captures/`. Listen to `me.wav` and `them.wav` separately, with headphones.
6. Repeat in system mode, permission-denied mode, with remote silence, after a device disconnect, and after a network disconnect. Phase 0 reports stream failure and stops; automatic reconnection is not implemented yet.

ScreenCaptureKit is the first helper backend, rather than a CoreAudio process tap. It requests screen/system-audio permission but registers audio output and a discard-only screen callback to drain the framework queue; no pixel buffers are read or saved. Chrome app filtering must be verified against actual Chrome/Meet audio processes. A silent stream is not success. Failure of helper TCC attribution is a spike result, not grounds to bypass permissions.

## Measurements

`events.jsonl` preserves interim/final text, word times, diarization IDs, speech_final, utterance-end events and local receive times. `metrics.json` contains STT arrival minus last word end mapped onto each stream's sample clock. These are estimates, not manually annotated acoustic latency, coach latency, or a guarantee of sub-two-second suggestions. Mic batches are approximately 100 ms. Stream setup happens before mic PCM starts; no reconnect/replay timestamp continuity is claimed.

Two independent 16 kHz mono PCM streams feed two Nova-3 sockets; only Them enables diarization. KeepAlive is sent when no PCM is sent. Backpressure is bounded; errors are visible. Stopping closes sockets, helper, sleep blocker, and renderer mic resources. WAV headers are finalized on stop; an OS kill can leave an unfinished header. Files are private local artifacts (0600); no meeting sync, PostHog or Langfuse content logging.

## Validation status

- Universal arm64/x86_64 helper compilation: passed on macOS 15.6.1 / M1 Pro.
- Developer ID app and helper signing plus strict recursive signature verification: passed.
- Parser tests and existing meeting tests: passed.
- Main-process TypeScript and strict spike TypeScript: passed.
- Existing renderer project has unrelated type errors (feedback, settings API declarations, analytics process typing); not repaired in this spike.
- Real Meet audio quality, permission attribution, remote speaker separation, WAVs and measured latency: pending human-assisted signed capture. Do not treat Phase 0 as accepted until these results exist.

## First signed capture — 2026-12-04

The system-scope run started, received 1.86 seconds of zero-energy system PCM and 2.392 seconds of audible mic PCM, then ScreenCaptureKit stopped with systemStoppedStream (-3821). No speech events returned, so there is no valid latency sample. The native log also repeatedly reported an absent screen output callback. The next signed build drains that screen queue without reading pixels, reports the native error domain/code, and releases the renderer microphone on capture failure. This change is a candidate fix, not a verified root-cause resolution. The partial recordings are retained in the private capture folder.

## Diagnostic revision: capture-clock v2

Both Me and Them use endpointing=300 ms and utterance_end_ms=1000 ms. The 17:11:50 run contains 14 real Me speech_final Results and 6 distinct UtteranceEnd events. Previously UtteranceEnd was incorrectly labeled speechFinal=true internally; this is now fixed, and empty endpoint events appear in the UI too. no_delay=true is added to avoid smart-format entity-completion delays (potentially ~3 seconds); VAD events are requested. No silence/noise gate is applied, to preserve the diagnostic signal.

RMS per chunk, source sample range, capture time, arrival time and transport delay are saved in audio-levels.jsonl. Mic timestamps come from worklet frame positions mapped through AudioContext.getOutputTimestamp; this mapping is an estimate of capture time, not a calibrated hardware input latency. System packets include CoreMedia PTS mapped through the host clock. Main maps both to its monotonic clock and maps each provider word-end position through the specific PCM chunk sent, preserving callback gaps/delays. The helper protocol is framed, so pipe boundaries cannot split Int16 samples or lose timestamps. Provisional future word ends and negative lag are reported as invalid with a reason and excluded from metrics, never clamped to zero. Interim timings remain provisional. Old metrics.json runs are not rewritten or retrospectively corrected.

Duplicate transcripts alone cannot prove acoustic bleed vs system monitoring/loopback. The capture graph sends mic PCM only to Me, and helper output only to Them; it does not intentionally play mic audio. System audio can include mic monitoring by another app/device. Compare headphone reruns with controlled mic-only/remote-only/silent intervals before attributing direction. In the old duplicate window, raw RMS values are similar (~-25.7 dBFS Me and -25.8 dBFS Them over stream-relative 53.2–56.2s); this alone establishes neither direction nor exact acoustic alignment.
