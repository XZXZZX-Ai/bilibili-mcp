# Local recognition design

## One Part, one execution path

A caller asks for a transcript or a search result. `getVideoTranscriptData`
uses the authenticated Part and subtitle preferences first, except on an
authorized bypass. When recognition is allowed, it reads a local provider
snapshot. It uses that same snapshot to partition the session cache and
start shared work. For example, switching small on CPU to base on CUDA
must change both the next result and its reported source.

```ts
const provider = readAsrProvider()
const identity = providerIdentity(provider)
const result = await transcribeVideoPart(request, { provider }, signal, report)
```

The snapshot holds validated state and paths. The identity is an opaque
digest, never a public path or service secret. The public result adds
`asr` with provider, safe model label, device when known and timing.
Timed segments remain in Part seconds for formatting and literal search.
An absent audio representation is the only null result. Unavailable
providers, protocol errors and cancellation propagate separately.

## Ownership

The local installer owns the existing v1 and v2 state. Reading it performs
no migration. The first authorized transcription may run the existing v1
device probe and atomic upgrade under the installer lock. Pass cancellation
through the probe and recheck selection before publishing. The verified
profile rekeys its shared in-flight
read immediately after migration. No caller initiates installation through MCP.

Keep the one-job slot, pinned download, temporary directory, last-waiter
abort and final cleanup in the shared path. The provider owns only
readiness and conversion from a local audio file to bounded evidence.
A separate end-to-end pipeline for each backend would duplicate media
policy, cleanup and cancellation. A registry of arbitrary scripts would
hand executable policy to configuration. Neither is necessary.

Test at the local doctor, actual transcript tool, controlled process and
media boundaries. Recheck device changes, migration, cache misses,
concurrent readers, failure cleanup and both stdio entry points.

## Local ownership and model switching

`setup --asr` can select an installation or open management. Discover only
the exact pinned Hugging Face snapshot directories, or check a supplied
absolute directory. A compatible import must match all four files by size
and SHA-256, then pass local device inference. Only after success replace
the current association atomically. A separate owner-only file alongside
the managed root keeps v1/v2 installation state intact. Missing local
resources yield incomplete readiness. Never silently choose a different
runtime. The doctor checks layout without starting Python. Transcription
checks imported hashes before playback and after download. Include the
external files’ identities, sizes and file timestamps in the cache key so
same-size edits invalidate warm results. No directory scan executes code.

Use a single active external association and the existing managed slot.
Changing back to managed or unlinking forgets that association. Copying
weights into managed storage would lose ownership information. A recursive
uninstaller cannot prove ownership of arbitrary files in a Python environment.
Limit removal to explicit confirmation of the named model and its verified
unshared manifest. Keep the runtime and unknown files. Rebuilds retain
old environments under `.venv-backup-*` because the installation marker
cannot establish ownership of every file. This trades disk space for
recovery. Keep unverified model backups too. A valid marker with missing
runtime files can identify the model to repair, never a ready provider.
Stage a fresh runtime even when there is no old executable. Block a
runtime-only import over a stale managed marker until repair.

On Windows the trial snapshot's ancestor was a junction. Discovery
refused to follow it. Supplying the real directory explicitly verified
all four small files with no fetch calls. Do not canonicalize an
untrusted link on the user's behalf.

## Existing FunASR environment

Accept one explicitly trusted local Python interpreter and the original
[Fun-ASR-Nano-2512 snapshot](https://huggingface.co/FunAudioLLM/Fun-ASR-Nano-2512/tree/272c57b82523ada6fd87095e955f8e29100979ab).
Verify pinned model, configuration and tokenizer contents before use.
Never accept a command, script, downloaded code or ONNX substitution.
Keep the selected environment in the private association. Doctor checks
layout only. A local trial must complete before publishing a selection.
Unlink removes the association. No installation, conversion or copies.

Share playback, temp files, cancellation, process ceilings, offline
environment and bounded newline-delimited JSON with Whisper. The
[installed FunASR adapter](https://github.com/modelscope/FunASR/blob/main/funasr/auto/auto_model.py)
uses a local model directory with updates and remote code disabled.
Run with isolated imports and scratch-only caches. The user must trust
both interpreter and installed packages, which can execute native code.
Audio goes through PyAV into at most 30 s of samples per window.
A window is coarse evidence. Declare its source and width, reject
precise navigation before playback and on cache hits, and recommend
a speech-timed provider for those requests.

## Trusted loopback service

Use the [transcriptions request shape](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create)
with a fixed route and local model label. Allow only HTTP with an
explicit port on 127.0.0.1 or [::1]. Treat localhost as the literal
IPv4 loopback address. Never resolve DNS or share the global proxy
agent. Use a dedicated [Node HTTP agent](https://nodejs.org/api/http.html#class-httpagent)
with no proxy settings. Reject all redirects. This protects the first
hop. Setup requires confirmation that the service itself stays local.

The association holds a validated address, model, response preference
and an opt-in for a single dedicated environment variable. Never store
its value. Readiness checks configuration without IO to the service.
Explicit setup/test uses a generated silent WAV before committing a
change. A real request streams only audio with a generic filename,
the model, response format and optional service bearer token. The
overall timer, AbortSignal and byte limits cover upload and response.
Errors never relay response bodies. Include configuration and key
identity only in a one-way cache digest.

Validate timestamps in order within the Part. Preserve text-only
results as text with zero segments and no precise navigation. Refuse
partial requests before upload when the adapter cannot crop. Do not
retry with wider permissions, a different service or another model.

## Subtitle selection

Both video tools share one standard check per new track. Rank the
explicit language code first, then its language family, then Chinese,
English and the remaining tracks. Prefer human tracks within a family
unless an exact AI code was requested. Respect exclusions throughout.
Inspect up to three eligible tracks, once for humans and twice for
nonempty AI candidates. Only confirmed empty content, failed stability,
the existing Chinese AI script test or a Part-duration overrun permit a
retry. Hitting the cap with unexamined options is a resource error.
Never infer absence from an exception.

Store bounded verification metadata with a successful track. Mark a
missing duration or sparse cues (summed cue time below 10% of a Part
at least a minute long) as limitations, never proof of missing speech.
Return the track immediately. Preserve absence versus rejection on the
two description paths and the no-subtitle error. Checks use no audio.

### Ticket 08 offline comparison

On Windows x64, Node 26.12.1, `benchmark-transcript-cache.mjs 1`
ran against a68ce58 and the new build in five alternating pairs.
Both used 2,000 healthy cues, warm bootstrap metadata and the default
500 ms admission interval. Timings cover the tool handler including
formatting. All misses used three fixture requests and hits used zero.
No failures. A concurrent CPU study limits interpretation of small
timing differences. No media, network or ASR requests were made by
this fixture.

| Operation | Before median (min–max), ms | After median (min–max), ms |
| --- | ---: | ---: |
| Range miss | 1505.38 (1497.20–1514.03) | 1506.53 (1504.19–1519.81) |
| Range hit | 1.76 (1.54–2.53) | 2.86 (2.02–3.28) |
| Search miss | 1488.49 (1480.03–1493.63) | 1479.25 (1475.40–1487.31) |
| Search hit | 2.72 (2.19–2.96) | 2.39 (2.17–3.13) |

### Management milestone review

Reproduced a stale model label and an upload to a disconnected mock
service when setup changed during download. Compare the active provider
again before recognition, including for direct calls. Accept the known
v1 migration result. Hash external assets again at use time to catch
even same-size replacements. Reject credentials within and across text
segments. Ctrl+C reaches management probes and import installation.
Check POSIX ownership and group/other write bits on the association and
its parent. On Windows keep the association under a private user profile.
Node mode bits cannot attest Windows ACLs. Selecting an interpreter
still requires trust in that interpreter and its packages. The adapter
denies Python subprocess creation, including the optional FFmpeg probe,
and keeps the existing OS process and memory limits.

## Ticket 03 · Managed Mandarin

Keep `small` as the model identity. A validated optional
`profile: "mandarin"` in managed v2 state selects the measured
24-second speech-window algorithm. Absence keeps automatic language
detection. Include the profile in readiness, evidence and cache identity.
A new explicit interactive selection requests the profile. Keep existing
scripted commands and legacy markers. Decode one frame at a time with
PyAV, allow only the local MP4 container and restore Part seconds before
emitting the existing bounded segment protocol. Use four CPU threads.

For new Windows x64 Mandarin installs, fetch a fixed CPython archive
directly from Astral. Use the model download machinery for resume,
integrity and time limits. Extract only the verified archive with system
tar into a new private runtime under the existing staging slot. The
relocatable distribution becomes the interpreter root under Scripts,
so the existing entry point, backup and rollback work. No registry edits.
Honor an explicit local interpreter. Detect missing platform support,
tools and disk space at preflight. Reuse a verified existing small model
only after checking its manifest. Publish after device and VAD probes.
The time budget for a long request remains the existing subprocess limit.
The separate experimental Nano CPU load exited with code 3221226505 and
no cause in its traceback. Keep experimental loading changes out of the
adapter. No real Nano transcript is claimed.

Windows reconfiguration also needs the independent archive when a
portable deployment is already installed. A virtual environment created
from that interpreter stopped working (exit 103) when its parent moved
to backup. Never derive its replacement from a path that will move.
Keep validated profile intent if managed files go missing. Recheck
the VAD on local retest. Reuse verified read-only shared weights while
rejecting shared writable cache files. Split at one-second word gaps
only with complete text agreement, per the packaged comparison.

## Ticket 07 · A reversible first choice

The CLI reads the selected summary. Declining setup or keeping a working
selection costs no discovery or device probe. On a first or broken
installation, check the exact local snapshots before suggesting a
download. A local trial still precedes adoption. The confirmation
identifies runtime downloads separately from weights. Pressing Enter
accepts only the displayed action. Always retain an exit and explicit
model and device controls. Preserve scripted setup flags.

Use the measured Windows x64 small path where available. A successful
saved small CUDA probe and evidence of better repeated inference on
the measured model support keeping GPU for sustained work. The earlier
cold result for short Mandarin may favor CPU. Card detection alone
carries no speed claim. Respect explicit CPU or CUDA and ask before a
CPU retry of failed explicit CUDA. Explicit auto allows the existing
probe and fallback. Never provision GPU libraries. Display free RAM
and disk in the installation decision. Less than 1 GiB of available
memory merits a warning in view of the ~707 MiB short trial peak and
other client processes. This is advisory. Use the installer's disk
preflight and retain its hard failure. Do not guess transitive costs.

The recommendation also considers recoverable v1 profiles and an
inactive managed profile when an external selection is unavailable.
Recheck the weights and device before updating the managed marker.
Explicit CUDA reuse can retry on CPU with consent. An existing damaged
runtime blocks a runtime-only import until repair. With no local Python,
Windows x64 may use the same checked portable archive for an import.
The local NVIDIA detector needed ProgramFiles to initialize NVML here
(exit 255 without it, exit 0 with it). Only this process receives it.

## Ticket 09 · Permission before audio work

Local setup alone writes one of three strings to the sibling
`asr.policy.json` using the same private file checks as provider selection.
It persists across provider switches. A missing, unreadable, unsafe or
unrecognized setting selects on demand. Installing or testing does not
opt in. The setup menu and doctor expose the preference. A user can opt
out without uninstalling. No MCP request writes it.

Resolve flags in this order for get_video_transcript only.

1. Explicit force true bypasses subtitles. It authorizes recognition even
   if fallback is disabled, because no fallback is involved.
2. Explicit fallback false requires subtitles or the existing narrow
   description fallback. Explicit fallback true authorizes recognition
   after subtitle absence. Keep the on-demand explicit cache shortcut.
3. On demand otherwise stops at subtitles. Smart checks eligible tracks
   before any ASR cache hit. A failed fetch, uncertainty or an empty
   query result cannot establish absence.
4. Local first starts with ASR. An explicit force false requires the
   subtitle-first Smart path. Disabling fallback always rules out any
   automatic work. Recheck automatic consent before downloading and
   before recognizing. A changed preference cancels outstanding work
   at those boundaries.

Budget a maximum of 120 seconds of recognition wall time for automatic
work, with the same subprocess or HTTP deadline. Without three successful
samples of at least 10 seconds of audio each for that provider, profile
and device, admit at most 120 seconds of audio. This is a conservative
initial policy for short clips, not a speed claim. Otherwise use the
slowest elapsed-ms/audio-second ratio among the most recent five jobs.
Keep only ratios for eight hashed identities in memory. Time successful
nonempty recognition once per actual job from invocation through
completion, including startup, local decoding and inference. Exclude
media download, cache hits, probes, failures and cancelled work.
Budget the full Part until ticket 10 can supply a bounded padded interval.
The estimate cannot guarantee wall time. The existing full Part, media,
output, cancellation and one-job limits apply even after explicit
confirmation. No prompt, retry or install runs inside the server.

Only waiters with matching authorization may share active work. A
budgeted waiter cannot extend an explicit job after the explicit caller
cancels. A different authorization receives ASR_BUSY while the slot is
occupied. Completed entries remain reusable after source selection.
If playback supplies another duration, use the larger duration for
whole-Part admission. Enforce the audio allowance on decoded samples
before passing blocks to either Python model. Meter actual samples for
both adapters. Loopback has no trusted sample counter. Use the smaller
metadata duration to estimate its throughput and limit the HTTP request.
The server cannot stop work retained by a user-operated service.

Test the boundary and eviction with deterministic measurements. Exercise
opt-in, revocation, confirmed absence, explicit flags, cache isolation,
missing installations and bounded errors through the CLI and tool handler.

## Ticket 10 · Recognition on the Part timeline

The cost-saving boundary here is the input to inference. Fetch the full
selected audio with the current pinned client and enforce the existing
whole-Part metadata, bytes and child limits. The standard and Mandarin
Whisper adapters can decode through the end of the selected window and
discard the prefix. Do not seek by average bitrate. A long prefix may
still cost decoding time. Other adapters may answer from an already
cached speech-timed result. Without one, reject unsupported intervals
before acquiring audio. No implicit whole-Part retry.

Validate the public seconds once. Resolve one-sided or zero-width bounds
against the selected Part. A start beyond that Part is an input error.
Pad the interval by up to five seconds per side to reduce clipped speech.
Clamp to the Part and round to the nearest 16 kHz sample for admission
and progress. Add cue offsets as integer samples to avoid losing inclusive
endpoints to floating point. Decode and resample before cropping.
Require a continuous presentation timeline (within one sample) covering
the window start through the requested end. Reject missing timestamps,
gaps and early termination within the request, including overstated Part
ends. Allow a shorter trailing pad. Verify the child's consumed sample
count and every cue against decoded bounds. Use the actual duration for
calibration. A failed request adds neither cache entries nor measurements.
Run bounded Whisper windows on the retained samples. Restore the original
Part offset on every cue. Whole-Part Whisper also checks the decoded
timeline and reports consumed samples. Keep the single language-detecting
model call for classic full audio. Allow up to one second of difference
at the end of a whole Part for metadata rounding. A later range beyond
the decoded end still needs a fresh coverage check. Reuse the same
inclusive cue overlap filter before
literal search and context selection. Only complete overlapping cues
may cross a boundary. Never expose cues belonging only to padding.

Declare requested coverage and processed duration on newly recognized
partial tracks. Cache on the existing identity plus unpadded bounds.
A full result can answer a range within its coverage. A partial result can answer
only a contained interval. No stitching, rounding of evidence or use of
context as requested coverage. Coalesce identical work with matching
authorization, preserve selection identity through legacy migration and
keep independent cancellation. Size accounting includes all stored data.

Test the real Python adapter with synthetic frames in an isolated
interpreter and check the public tool with fixture audio and an observed
child. Include a five-minute request inside a two-hour Part, a no-match
search, overlapping cues, one-sided edges, changed models and refusal.
Recheck offsets with the isolated Windows installation on permitted
synthetic speech and record timings separately from network transfer.

### Offline range check on 2026-12-12

The two-hour generated frame stream sent 310 seconds to both Whisper
profiles for [3600,3900]. A separate public tool fixture observed one
complete audio GET without a Range header for two concurrent readers.
The stream used test doubles for the model. It does not measure throughput.

Two fresh Mandarin child processes on the [qualification machine](01-qualification.md)
used the same 128.192-second synthetic file, CPU INT8, four threads and
[41,64] request. Both processed [36,69], returned seven raw cues before
output filtering, reached all four progress stages and removed the
temporary media. All three known speech starts in the request were
found with absolute errors of 0.2931, 0.0419 and 0.3704 seconds.

| Check | Full local copy of 600,028 bytes | Transcribing stage reached | Total through cleanup |
| --- | ---: | ---: | ---: |
| Initial implementation | 3.31 ms | 11.797 s | 40.292 s |
| With timeline and sample checks | 1.89 ms | 2.608 s | 23.635 s |

These observations include model startup and prefix decoding. Neither
measures Internet download time. No speedup claim follows from two
different runs. Decimal edge tests independently cover exact sample
addition and the 120-second admission boundary.
