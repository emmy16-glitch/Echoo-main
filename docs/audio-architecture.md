# Echoo audio architecture

Echoo has one canonical browser Master Output: the Web Audio mixer combines Host,
Guest 1 (`channel2` internally), Guest 2 (`guest` internally), media and tab audio
at the browser's actual `AudioContext.sampleRate` (requested at 48 kHz). A
conservative -1 dBFS peak-protection AudioWorklet feeds the stereo program output,
meters, monitor, LiveKit and a separate PCM capture tap. The faders, source labels
and monitor-only solo routing remain shared by all outputs.

## Realtime

The web/mobile `livekit-client` dependency is pinned to 2.22.3. The recovery supervisor design is documented in [live-recovery-architecture.md](live-recovery-architecture.md). Its `TrackPublishOptions` supports
`audioPreset.maxBitrate`, `forceStereo`, `dtx`, and `red`, so Echoo publishes the
single master as stereo Opus with these explicit profiles:

| Profile | Requested max bitrate | Stereo | DTX | RED |
| --- | ---: | --- | --- | --- |
| Broadcast High | 192,000 bps | yes | off | on |
| Studio | 256,000 bps | yes | off | on |
| Studio Max | 384,000 bps | yes | off | on |

All three profiles request a 48 kHz stereo master. Broadcast High is the default.
Echoo deliberately keeps RED enabled at every realtime quality level and leaves
headroom below the SDK's theoretical maximum so brief packet loss or uplink
variation is less likely to turn into audible breakup. The requested bitrate is
a ceiling, not a claimed negotiated rate.
Changing this creator preference applies to the next publication/broadcast; Echoo
does not fake a hot quality switch for an already-published track.
`refreshLiveKitPublishingDiagnostics()` obtains current outbound sender stats
(bitrate, packets, loss, RTT and jitter where supplied by the browser). Verify
codec/channel count and actual bitrate in the browser's outbound WebRTC stats.

Raw Audio disables browser echo cancellation, noise suppression and AGC for source
capture, and requests stereo where a professional source supports it; Enhanced Audio
preserves Echoo's existing voice path. The Master Output is
always marked program/music audio and is not passed through speech processing.

Listener playback attaches only the named `echoo-studio-mix` LiveKit publication
to a native HTML audio element. A read-only analyser may observe the remote
`MediaStreamTrack` for UI metering, but playback is not routed through that
`AudioContext`; Echoo does not downmix to mono, apply speech enhancement, or
switch to the radio MP3 URL. WebRTC/LiveKit
therefore chooses the highest stereo Opus quality that the listener's negotiated
connection can sustain; listener volume/mute are native element controls only.

Both sides use explicit recovery state machines. A creator transport watchdog
checks outbound byte/packet progress and, after a sustained stall, replaces the
LiveKit room and republishes the same mixer track with a fresh token. Intentional
Pause is excluded from that watchdog and remains paused across reconnect. A
republished LiveKit track may get a new track SID; the server recorder performs
an intentional Egress handoff while keeping the same FFmpeg session open, and
fails closed to the browser recovery master if that replacement stream does not
arrive.

A listener validates the canonical publication, current track, DOM attachment,
and actual media-element playback. A late listener explicitly subscribes to an
already-published program track. Stale/ended attachments are detached and rebuilt;
non-autoplay playback failures trigger recovery, while a real browser autoplay
policy block remains an explicit Tap to hear action rather than a reconnect loop.
LiveKit owns short ICE/signalling recovery first; Echoo performs a fresh room join
only when the transport/attachment remains unhealthy. Creator recovery keeps retrying
with capped backoff through the normal 90-second disconnect-grace window rather than
permanently failing after the initial 0/1/2/4/8-second sequence.

LiveKit webhooks are treated as reorderable control-plane events: an old
`track_unpublished` may clear state only when its SID is still the canonical
`programTrackSid`, and a stale `participant_left` cannot overwrite a creator
who has already rejoined.

## Local recording durability and replay save

Echoo has two complementary recording durability paths.

### Browser recovery master

The preferred browser recorder writes 48 kHz stereo 24-bit PCM directly to
OPFS. It does not retain a long recording in JavaScript memory. Every 15 seconds
the writer checkpoints a valid WAV header and persists a recovery manifest.

This OPFS WAV is a **local recovery/lossless-export master**. It is not the
normal server replay upload.

On reload/crash recovery, Echoo can reopen the checkpointed file. The local
master remains available until the canonical server replay is confirmed safe or
the creator explicitly discards it.

### Canonical server replay

The creator publishes the protected master bus to LiveKit once. On a
recording-capable long-lived backend, LiveKit Track Egress sends that published
program track as raw PCM (`pcm_s16le`, normally 48 kHz for Echoo's program track)
to Echoo's signed recording WebSocket. Backend FFmpeg encodes the canonical MP3
while listeners continue receiving the normal LiveKit Opus stream. Text/event
WebSocket frames are ignored by the PCM encoder path.

The browser keeps a lossless OPFS master only for recovery. It uploads bounded
PCM/WAV chunks after the show only if the primary server recorder failed.

At End Broadcast:

1. the creator publication stops and the browser recovery master begins finalization
   immediately, so fallback audio cannot include post-off-air tail while backend
   cleanup is still running;
2. Echoo stops LiveKit recording egress before deleting the live room so backend
   FFmpeg can flush the canonical MP3;
3. the backend verifies that server MP3 rather than trusting a partial file;
4. exactly one replay Audio record is linked idempotently to the broadcast;
5. independently of the server, the closed OPFS master is immediately eligible
   for a WAV device save or post-live local MP3 encoding at 320 kbps; a slow,
   unavailable, or still-finalizing server must not block these actions;
6. the server MP3 remains on persistent local storage or is archived to configured
   S3-compatible storage;
7. only after canonical server persistence is confirmed may the browser recovery
   master be cleared; when an automatic device copy was requested, a failed device
   save keeps that master available for retry;
8. if the server recorder is incomplete or failed, Echoo then uploads the OPFS WAV
   in bounded recovery chunks and finalizes the server MP3 from those chunks.

The source broadcast ID/replay file key is the idempotency boundary. Retrying
completion must return/reconcile the existing replay rather than create a second
recording.

**FFmpeg and FFprobe are mandatory for this production recording path.** The
backend exposes `GET /api/health/recording`; a recording-capable deployment must
return HTTP 200 with `automaticServerMp3: true` and `trimming: true`.

A huge final WAV POST at End Broadcast is an architecture regression. Do not
solve it by increasing proxy/body limits.

### Server-independent device copy

Device saving and server replay finalization are separate state machines.

- **WAV:** the completed OPFS recovery master is already a valid 48 kHz stereo
  24-bit PCM WAV and can be saved without the server.
- **MP3:** after OFF AIR, Echoo dynamically loads the local WASM MP3 encoder and
  converts the OPFS WAV in bounded slices at 320 kbps. The encoder is never active
  while LiveKit is carrying the show.
- **Long recordings:** where OPFS is available, encoded MP3 output is staged in
  temporary origin-private storage rather than accumulating the entire output in
  JavaScript memory.
- **PC browser save authorization:** on browsers with File System Access support,
  the confirmed End Broadcast click requests the destination handle immediately,
  before any async server/LiveKit work. Echoo then streams the finished MP3/WAV
  into that already-authorized file when local finalization completes.
- **Failure isolation:** a failed server End/finalize request leaves both local
  save options available. A failed local save leaves the OPFS master intact. A
  server retry never silently creates a second device download or clears a still-
  required local master.
- **Backend restart safety:** an in-progress server recording is trusted only
  while the current Node process owns its Egress/session. After a process restart,
  an orphan recording socket is rejected and the complete OPFS master is used for
  recovery instead of accepting a tail-only MP3.

## Saved recording trims

Saved recordings are trimmed on the backend and trimming is non-destructive.

The browser sends only `startSeconds` and `endSeconds`. The backend obtains
the already-saved source recording (local disk or configured object storage),
runs FFmpeg, validates the output, and creates a **separate private trimmed Audio
record**. The original remains unchanged.

For MP3 source recordings, Echoo re-encodes only the **new trimmed copy** at
320 kbps so creator-selected start/end points are not limited to compressed MP3
frame boundaries. The source recording is never re-encoded or overwritten.

Invalid ranges, missing FFmpeg/FFprobe, object-storage read failures, or trim
errors leave the original untouched. The browser never creates and uploads a
large replacement WAV merely to trim a saved replay.


## Limiter and master metering

The normal master protection is an AudioWorklet, not a `DynamicsCompressorNode`.
It uses about 5 ms lookahead, linked sample-peak detection, a -1 dBFS ceiling, gain
hold, and a 120 ms release. The fallback is a conservative `DynamicsCompressorNode`
(-1 dB threshold, 20:1 ratio, 3 ms attack, 180 ms release) when AudioWorklet is
unavailable. Neither path claims oversampled inter-sample/true-peak protection; a
dedicated true-peak limiter requires follow-up evaluation. The real master meter
observes the protected final master.

## Secondary outputs and recovery chunks

The AudioWorklet tap is pre-Opus: it receives interleaved float PCM from the same
post-master bus before the WebRTC encoder. In the normal server-egress architecture,
that PCM is written only to the browser OPFS recovery master while the show is live;
it is **not** continuously uploaded to the backend.

If the primary server recorder fails, Echoo may convert the OPFS master into bounded
10-second authenticated WAV chunks **after the live WebRTC path has stopped**. The
backend validates each recovery WAV as 48 kHz, stereo, 24-bit PCM. The legacy
chunk-output path can also feed independent FFmpeg processes when explicitly used:

Recovery finalization also compares the contiguous uploaded timeline with the
broadcast's elapsed duration. A partial set of otherwise valid chunks must remain
incomplete; it must never be published as a short replay for a longer show.

```
Master PCM -> Opus / LiveKit (realtime)
           -> libmp3lame 320k CBR -> Icecast-compatible source (optional)
           -> FLAC level 5, 24-bit -> private archive storage (optional)
```

The MP3 and FLAC encoders never use decoded Opus or MP3 as input. Therefore a
completed FLAC generated by this configured path is `pre_opus_pcm` and is a
Lossless Master Capture of the Web Audio program bus. It does **not** prove the hardware
source was itself 24-bit. If AudioWorklet/OPFS capture is unavailable, Echoo falls
back to a local Opus recording marked `opus-fallback`; it is never called lossless.

Enable `MASTER_ARCHIVE_ENABLED=true` and set `MASTER_ARCHIVE_DIR` to a private,
persisted backend volume. The backend already requires FFmpeg + FFprobe for
canonical replay MP3 and trimming; use `FFMPEG_PATH` / `FFPROBE_PATH` only
when the binaries are not on PATH. Enable radio only with all `RADIO_STREAM_*`
settings present; `RADIO_PUBLIC_BASE_URL`
is optional and contains no secret. Archive files are not written under `/uploads`
and are not made public by this integration.

Radio/archive failures update their independent optional-output status and do not
stop LiveKit. The raw PCM browser-upload branch costs about 2.304 Mbps at
48 kHz/stereo/24-bit, which is exactly why it must stay out of the healthy live path.
Use it only as bounded post-live recovery/compatibility transport, never as a normal
parallel upload competing with WebRTC.

## Future work (not implemented)

Evaluate chunked browser-side FLAC capture with low-priority/resumable uploads only
after CPU, thermal, memory, and battery benchmarking. A possible design is Master
 PCM to FLAC chunks, bounded persistent local storage, then periodic resumable upload
to the backend. It needs crash recovery, capability detection, and must
never destabilize realtime audio; WASM FLAC is not production architecture today.

For large passive audiences, the current LiveKit path reduces control/media fanout:
listeners are hidden subscribe-only participants, `autoSubscribe` is disabled,
only `echoo-studio-mix` is subscribed, reconnects are jittered, presence events are
coalesced, token/public-card reads are burst-coalesced, and chat history is lazy-loaded.
These changes reduce application-side amplification but do **not** prove a specific
LiveKit plan or host can sustain 500 concurrent users. A staged production load test
is still required. A future master branch may use AAC/HLS/CDN for much larger passive
audiences while WebRTC/Opus remains the low-latency interactive path.

## Manual verification

1. Select Raw Audio for an interface/console or Enhanced Audio for a laptop mic;
   confirm the input device labels and real analyser meters still change.
2. Test Broadcast High (128 kbps, RED on), Studio (192 kbps, RED on), and Studio
   Max (256 kbps, RED on). For each, inspect `outbound-rtp` stats:
   codec must be Opus, channels stereo when supported, and bitrate is an observed
   value rather than an assumed profile value.
3. Before any recording test, call `GET /api/health/recording` and confirm
   FFmpeg + FFprobe are available. End a short broadcast and confirm exactly one
   canonical MP3 replay is created and remains playable after refresh. If the
   optional master archive is enabled, also inspect the private FLAC with
   `ffprobe`; it should report 48 kHz, two channels and 24-bit.
4. With Icecast configured, open only the external radio URL in a separate player;
   Listener UI continues using LiveKit and must not play both paths.
5. Stop Icecast and confirm the optional radio branch can fail without stopping
   creator/listener LiveKit audio. Separately, make FFmpeg unavailable in a test
   environment and confirm `/api/health/recording` returns 503 and Echoo clearly
   reports server recording/trimming unavailable instead of pretending the MP3
   will be saved.
6. During a live session, disable networking for 5–15 seconds. Confirm creator
   state moves through reconnecting/recovering, the same broadcast resumes, and
   the recording start timestamp does not change. Confirm listeners return to
   `playing` without duplicate `<audio>` elements.
7. Leave a recording active for at least 20 seconds, then simulate a page crash.
   Reload and confirm the OPFS recovery master reopens from the last committed
   checkpoint. Retry server replay completion after dropping one response and
   confirm only one replay exists for the broadcast.
8. Trim a saved replay and inspect the new trimmed copy. Confirm the original is
   unchanged. Repeat with an invalid range and with FFmpeg unavailable; in both
   failures, confirm the original stored file still plays and no giant browser
   WAV upload occurs.
