# Wave 3 integrated acceptance · 2026-12-12

The branch implements local recognition with explicit user control.
The [ticket index](spec.md#delivery-order) records the dependency graph.
[Implementation notes](design.md) cover admission, coverage, cache keys
and failure recovery. This record covers the complete path. Nothing in
the measurements below required a real Bilibili account or a live video.

## What is available

| Ticket | Outcome | Evidence |
| --- | --- | --- |
| 01 | Selected bounded Mandarin small for Windows x64 CPU. Deferred SenseVoice distribution | [Matched hardware study](01-qualification.md) |
| 02 | Preserved existing device profiles and cancellable legacy migration | Provider and transcription tests |
| 03 | Added managed Mandarin setup, portable runtime and speech segments | [Isolated install and timeline](01-qualification.md#packaged-comparison--2026-12-12) |
| 04 | Verified known snapshots, import without copying, test, switch, repair, unlink and restricted removal | Real small import below and installer rollback fixtures |
| 05 | Added experimental original Nano environment adapter, fixed windows only | Real interpreter with offline fixture packages. Real checkpoint readiness failed |
| 06 | Trusted user-managed loopback transcription | IPv4, IPv6 and localhost service doubles, no cloud endpoint |
| 07 | Reuse before download, local preflight, device recommendation and consent | CLI fixture flows and Windows install |
| 08 | Eligible alternatives and evidence for both video tools | [Ordinary subtitle comparison](design.md#ticket-08-offline-comparison) |
| 09 | On demand by default, opt-in Smart and local first, cost and time limits | Preset, provider, cancellation and budget tests |
| 10 | Partial Whisper recognition after complete download | [Timeline and measured range](design.md#offline-range-check-on-2026-12-12) |
| 11 | Study complete, partial transfer deferred | [Fragment experiment](11-range-download.md) |
| 12 | Study complete, sampling and automatic repair withheld | [Agreement and gap controls](12-verification-and-repair.md) |
| 13 | Integrated client, regression coverage, bilingual setup and contracts | Evidence below and [handoff](../../../PROJECT_STATUS.md) |

## Compatibility and cost

| Path | Setup and devices | Output and supported operations | Tested boundary |
| --- | --- | --- | --- |
| Managed tiny, base, small | Compatible Python, CPU INT8 or verified CUDA FP16 | Language detection, speech segments, time links, search and ranges | Compatibility fixtures for all three. Real small on Windows x64 |
| Managed `zh` | Windows x64, private Python by default, small, Mandarin, CPU default | 24-second bounded input windows, silence-aware cuts, speech segments and original Part offsets | Verified CPU install. CUDA comparison with pre-existing libraries only |
| Imported small, base, tiny | Known Systran CTranslate2 snapshots and compatible local runtime | Auto language, same navigation as standard managed models | Real small CPU. No arbitrary checkpoints, additional preprocessors or linked paths |
| Existing Fun-ASR-Nano-2512 | Trusted Python plus original pinned weights and dependencies, selected CPU or CUDA | Text only in 30-second fixed windows. No ranges, timestamps or keyword links | Adapter verified with doubles. Real initialization timed out and a separate CUDA diagnostic ran out of memory |
| Loopback transcription | User-operated HTTP endpoint on numeric loopback or pinned localhost | Speech segments when supplied, otherwise text only. No new range inference. Cached speech segments can answer ranges | Offline server doubles. Provider accuracy, retention and actual service-side resource use unknown |

For two synthetic clips totaling 33.856 seconds, five fresh processes per
configuration on one i7-14650HX with a GeForce RTX 5060 Laptop yielded
the following medians. Peak refers to process working set, excluding
GPU memory. These measurements cover import through process exit.
The final pause-splitting change is evaluated separately on the longer
clip in the [qualification record](01-qualification.md).

| Profile | Median wall, s | Peak MiB | Mean anchor error, s |
| --- | ---: | ---: | ---: |
| SenseVoiceSmall INT8 CPU | 4.554 | 383 | 0.026 |
| Automatic language small CPU | 94.987 | 707 | 0.812 |
| Mandarin small CPU | 60.332 | 707 | 0.205 |
| Automatic language small CUDA | 48.084 | 830 | 0.812 |
| Mandarin small CUDA | 48.725 | 859 | 0.220 |

SenseVoice weight terms were unresolved. The selected configuration
keeps faster-whisper 1.2.1, CTranslate2 4.8.0 and compatible PyAV.
The staged Windows trial took 101.20 s with a local Python archive and
local weights plus package installation. Measured file lengths were
318,455,025 bytes for runtime, 486,212,372 for weights and 22,421,509
for the archive. Preflight allowed 1,988,821,780 bytes. A fresh weight
transfer would cost more. No system Python or graphics installation
was changed. On the 128.192-second repeated sample the final pause split
located 16/16 anchors, mean error 0.15 s, maximum 0.36 s, in 82.382 s.
These are anchor checks on synthetic speech, without a real-lecture
accuracy estimate. The baseline GPU failed with a missing library.
The study used an existing library directory only for the test process.
No clean CUDA setup or new macOS, Linux or ARM performance claim follows.

## Timed client path

An isolated Windows home held the managed small CPU installation. A
linked MCP SDK client called the compiled reusable server in memory.
The setup flow kept the verified model and saved each preset through
the local menu. The only upstream responses were deterministic fixtures
for identity, Part, subtitle, login and playback, plus one local media
stream. Reject unknown requests. Keep normal request pacing. The M4A
was 80,917 bytes and decoded to 18.304 seconds, with Part metadata of
19 seconds. The human fixture had two cues. No real account or CDN
was contacted. This test used the built-in SDK client, separate from
the two packaged stdio checks.

The initial connection and tool listing took 50.32 ms. The first
caption lookup, including bootstrap, took 1,516.09 ms, five requests
and 792 response-body bytes. Next, alternate on-demand and Smart first
across three pairs, clearing transcript entries before each pair of
miss and hit calls and leaving bootstrap caches warm. Remove captions,
request again in Smart, repeat, run a forced range search and then
restore captions. Each row below has three observations. Bytes exclude
headers, framing and the duplicate formatted text. Output bytes count
compact JSON for the structured result alone.

| Operation | Median ms (range) | Requests | Fixture bytes in | Output bytes | Model jobs |
| --- | ---: | ---: | ---: | ---: | ---: |
| On-demand human miss | 1,489.57 (1,480.35–1,503.90) | 3 | 551 | 501 | 0 |
| On-demand human hit | 2.82 (2.55–4.37) | 0 | 0 | 501 | 0 |
| Smart human miss | 1,480.54 (1,465.39–1,483.42) | 3 | 551 | 501 | 0 |
| Smart human hit | 4.30 (2.55–4.81) | 0 | 0 | 501 | 0 |
| Smart missing, fresh model | 18,961.65 (15,130.25–20,333.49) | 6 | 81,516 | 493 | 1 |
| Smart repeat | 1,014.86 (1,010.36–1,016.78) | 3 | 280 | 493 | 0 |
| Forced covered search, 0–9 s | 7.39 (2.57–13.16) | 0 | 0 | 867 | 0 |
| Human captions restored | 993.58 (985.43–999.21) | 2 | 419 | 501 | 0 |

The two presets returned identical human text, with three requests
on each warmed miss. The small time difference does not establish a
speedup. Smart rechecked caption availability on every absence and
returned human text on recovery. The timed search hit the original
timeline and produced a timestamp link. For each new model job the
client saw six increasing progress notifications ending at 100. The
temporary media directory was absent on return. The child had no
Bilibili session or service key. Both response representations agreed.

Median component times for the Smart recognition row were 2,530.68 ms
before child launch, 2,887.26 ms from launch until first child output,
13,535.06 ms from first output through exit, and 8.66 ms from exit to
client completion including cleanup. Each job started a fresh process.
Child lifetime was 16,422.32 ms median. First output includes startup
and model load. The remaining child time includes decoding, inference,
output and exit. No stage isolates pure compute. Cache hits do no
inference. A separate single-process study on the same short Chinese
input measured first and repeat Mandarin inference at 31.918 / 30.157 s
on CPU and 42.413 / 2.639 s on CUDA. Production has no persistent worker.
See the [study conditions](01-qualification.md#measurement-protocol).
The linked timing run includes the decoded input budget. The subsequent
Nano-only accounting change was checked with fixtures.

## Import, recovery and security

A separate single CPU trial chose `m` → `import` with the real physical
small snapshot directory, omitting a linked ancestor. It used the
isolated runtime. The local selection and readiness probe took 33.234 s,
including 32.246 s in the probe, with zero network requests. Forced
recognition of the same short clip took 52.774 s, four fixture requests
and 81,422 input bytes. Repeating used zero requests and took 14.90 ms.
Unlinking restored the Mandarin provider. A 1–9 s query then ran a
fresh job on 14 s including padding, in 29.999 s, two requests and
81,104 input bytes. File size, modification time and identity of the
original files were unchanged. The real import trial preceded the
additional automatic sample-budget check. It did not use automatic
recognition. Do not compare the single-trial times as speed rankings.

The two review passes covered repository standards and ticket contracts.
Failing fixtures reproduced cancellation and state races in migration,
incomplete runtime publication, external same-size file changes after
caching, partial whole-track evidence, misreported durations, and service
credential echoes. The same inputs passed after correction. New tests
exercise both Python adapters, budget and cache boundaries, service
schema rejection, selection changes, capped downloads and cleanup.
A 60-second label over 8 decoded seconds now fails before calibration.
A rounded 33-second label over 32 actual seconds records 32. An initially
unmeasured 128-second input is rejected under automatic recognition even
when metadata says 32. A separately authorized job can complete.

HTTP media remains HTTPS-only with address validation at every redirect.
Loopback endpoints are user configured, numeric, bounded, without
redirects or proxy discovery. The local service gets audio but no
Bilibili Cookie or media URL. A user-supplied runtime or service remains
a trust decision. The client cannot attest to the provider’s accuracy,
guarantee deletion there or terminate remote work inside a local daemon.
No MCP setter, automatic model installation, telemetry, package version
change or public model distribution was introduced.

## Deferred work and release evidence

- [Partial downloads](11-range-download.md) saved 88.43% of response
  bytes on one indexed fixture. Starting directly at a fragment boundary
  produced 1,021 differing samples. All 28 negative controls failed
  closed. Real representation and index coverage remain unknown. Full
  media is still downloaded for bounded recognition.
- [Sample verification and assisted repair](12-verification-and-repair.md)
  produced a false warning on translation and missed subtle or unsampled
  errors. A 610 s gap input and a 5,400 s full input copied the same
  25,876,002 bytes. Those are counting experiments. No 90-minute model
  throughput, automatic gap mixing or background listening is claimed.
- The three [live checks](../../agents/verify.md#4-pre-release-5-minute-manual-human-checklist-live-bilibili-boundary)
  are untested. They cover QR, preview, paste and live login, public
  Chinese guidance and evidence links, and a short real no-caption Part
  with progress and cleanup. The user deferred these checks and then
  authorized committing and pushing the feature branch. That exception
  is limited to this branch delivery. Keep the live checks open for
  release. No PR, merge, tag, registry or package publication.

## Reproduction and checks

From a clean checkout with project dependencies installed, use a
disposable home and temp directory. Clear all login and service variables.
Keep real installations and credentials inaccessible. The standard
suite uses local fixtures and requires no model download.

```sh
npm run verify:local
npm run test:fake-ip
node scripts/verify-runtime.mjs
```

For the linked regression see [the provider tests](../../../tests/asr-provider.test.ts).
[Window fixtures](../../../tests/asr-window.test.ts) and the
[Nano fixture](../../../tests/asr-nano.test.ts) use local Python doubles.
Reproducing the measured hardware rows additionally requires the
specified weights, packages and synthetic clips. None are included.

On Windows x64, Node 26.12.1, the final focused run passed 664 checks.
The first integrated run hit the existing 10 s build hook deadline in
`mcp-server-smoke.test.ts`. It recorded 10.604 s for the suite and did
not run its 12 cases. A separate build took 6.549 s and the 12 cases
passed alone. The cause of the time variance is unconfirmed. Running
the full suite with `VITEST_MAX_WORKERS=1` passed 63 files and 1,614
tests in 102.80 s. The two POSIX-only CLI tests (symlink entry point
and terminal echo) stayed skipped on Windows. No timeouts were raised.

TypeScript compilation and the 281-file package check passed. The
Fake-IP suite passed all 130 checks. Both stdio entries reported 12/12
annotated tools, 15,934 serialized bytes against the 16,000-byte
ceiling, and pure JSON-RPC stdout. A second isolated proof confirmed
the no-credential doctor exit and noninteractive setup failures.
The [handoff](../../../PROJECT_STATUS.md) identifies local evidence.
The trial weights, audio, downloads and isolated runtimes were removed.
Dated evidence stays outside version control.
