# Optional verification and gap repair · 2026-12-12

## Questions and controls

The two decisions are independent. Does audio disagreement justify a
warning about a passage, and does a caption gap justify inserting new
words? A sparse timeline, a translation and a failed audio request are
different observations. [Standard verification](../../../CONTEXT.md)
uses subtitle and metadata checks only. Keep the current uncertainty
signals and add no automatic download, background task or wait.

Use the [qualification](01-qualification.md) synthetic Mandarin and
mixed-language clips with their original prompts, a five-second
silence and ten synthesized notes over five seconds. Use the pinned
Mandarin small CPU profile. Compare the same recognized words against
correct subtitles and deliberately changed captions. Hold recognition
fixed while changing the captions. Limit the unsampled-error test to the
first spoken passage.

Predeclare two deliberately simple diagnostic rules.

- Compare normalized character sequences by edit distance divided by
  the longer length, zero for two empty sequences. Apply Unicode NFKC,
  case folding and keep letters and digits. Flag distances **above
  0.30**. Compare speech with no caption as distance 1. No translation
  or semantic equivalence model.
- Compare a missing caption with a simple energy flag (root mean square
  above 0.01 of full scale) and with detected speech. Check whether an
  instrumental passage fools either flag.

The cutoffs are counterexample probes. No claim about error rates on
ordinary videos follows from these cases.

## Cost question

For a 5,400-second synthetic Part with one gap at 2,400–3,000 seconds,
compare keeping a caveat, processing the gap and processing the Part.
Hypothesis to test: range recognition reduces inference input to 610 s
without reducing audio transfer. Count actual samples and measure
decoding with an instrumented substitute for recognition. Measure model
startup separately on the short synthetic controls. Do not extrapolate
recognition wall time to a lecture or claim that a missing caption means
missing speech.

## Decision 1 · Defer a dedicated Deep Verification feature

One detected difference is a reason to review the sampled passage.
The evidence cannot automatically reject or replace a caption. Today a
user can explicitly request a second rendering with `force_asr: true`
and bounds on a capable provider, then compare the results. This is
two independent readings. No tool reports a whole-video agreement score.

### Speech controls

All five earlier small Mandarin CPU trials produced identical segments
on the two short clips. Compare the first spoken cue separately and
concatenate both recognized cues for the second spoken passage. The
adjusted subtitles below are controlled inputs. A flag would be a
request for review.

| Subtitle presented to the rule | Edits / longer length | Flag | Interpretation |
| --- | ---: | --- | --- |
| Exact Mandarin prompts, first and second | 6/30 and 0/26 | Neither | The recognizer itself changed some words |
| Accurate mixed technical prompt | 8/29 | No | Different numeric and writing conventions nearly cross the cutoff |
| Unrelated API instructions over tree traversal | 29/30 | Yes | Obvious mismatch found |
| Faithful English translation of traversal | 70/70 | Yes | False alarm from literal comparison |
| Omit the last clause of the second passage | 10/26 | Yes | Partial omission found |
| No captions for that spoken passage | 26/26 | Yes | A candidate gap in this controlled sample |
| Replace root node with left node | 7/30 | No | A one-character change altered the instruction and escaped review |
| Sample the correct first passage, corrupt only the second | 6/30 sampled | No | The held-out control measured 26/26 only when separately inspected |

The last two failures are distinct. More samples can help find an
unsampled passage. They cannot ensure a literal rule will catch a
meaningful error inside a sample. Differences in recognition, names,
translations and intentional summaries require human interpretation.
The known sample boundaries were supplied by synthesis. No word-level
alignment was inferred.

### Missing captions over sound

Use PyAV at 16 kHz mono followed by the profile's speech detector
with 500 ms minimum silence. Both short controls decoded to 80,896
samples including codec padding. The ten notes change pitch every 0.5 s
and contain no voice. Values are measured on the decoded waveform.

| Control | RMS | Energy flag | Detected speech regions | Mandarin transcript cues |
| --- | ---: | --- | ---: | ---: |
| Silence | 0.0000 | No | 0 | 0 |
| Instrumental notes | 0.0642 | Yes | 0 | 0 |
| Mandarin | 0.0581 | Yes | 4 | 3 |

A volume rule would propose filling music with words. The speech detector
avoided this false alarm in one simple case. Quiet voices, vocals, noise
and detector omissions remain unqualified. A region without detected
speech cannot prove that silence was intentional. Treat insufficient
signal, unsupported language or an unavailable recognizer as inconclusive.

On Windows x64 with the same i7 CPU and four threads, this control run
spent 0.462 s importing and reading earlier results and 1.804 s loading
the actual model. Silence and music inference took 0.017 s and 0.008 s
after a separate speech check. The speech cue counts come from the
earlier recognition trials. No speech inference latency can be inferred
from a silent control. [Separate range checks](design.md#offline-range-check-on-2026-12-12)
with 33 s of speech input took 40.292 s initially and 23.635 s after
timeline validation, one observation per build including the full local
copy. This does not measure the effect of validation.
Every fresh sampled read still pays for the complete audio unless
sufficient session coverage already exists. Multiple disjoint reads
can repeat the entire transfer and startup.

Revisit only with explicit scope for user-chosen samples, separate
caption and speech language handling, per-passage evidence and an
inconclusive outcome. Language normalization, alignment, speech detection
and calibration for every provider are ongoing maintenance costs.

## Decision 2 · Reject automatic mixing and defer an assisted repair tool

Preserve the original source. Return available subtitles with their
limitations. Let the user request the missing portion separately if
desired. A mixed track would require a new provenance contract and a
policy for conflicting edits.

### What the current client sees

An isolated Smart fixture used one Part, 80 human cues, one per minute
outside minutes 40–50. Retrieve only the gap. Four alternating rounds
per density used the built transcript function, intercepted fetch and
the normal admission delay. Both returned empty text for that range,
`data_source: subtitle` and `audio_not_checked`. Neither initiated
playback or recognition. One initial request set included two bootstrap
calls (five total). All subsequent misses needed three requests and
hits zero. With the initial round excluded the medians were as follows.

| Cue length elsewhere | Status | Miss body bytes | Miss / hit elapsed |
| --- | --- | ---: | ---: |
| 55 seconds | usable | 4,037 | 1,493.96 / 1.60 ms |
| 4 seconds | uncertain with sparse_cues | 4,034 | 1,498.70 / 3.00 ms |

A dense track may have a long local gap. The sparse check applies to
the Part. The status never certifies agreement. Without an identifiable
Part duration the same fixture reported `duration_unknown`. The table
uses explicit Part metadata.

### Controlled range versus complete input

Repeat and re-encode permitted synthetic speech to 16 kHz mono AAC with
continuous presentation time. The generated file has 84,376 packets and
a declared duration of 5,400 s. An initial compressed stream copy had a
1,024-sample jump at sample 2,051,072 and was rejected by the actual
range adapter before reporting coverage.

Three alternating pairs used the same 25,876,002-byte local audio copy
per fresh job, the built Mandarin adapter, real PyAV decoding and NumPy
slicing. Substitute a sample counter for the model and return no cut
points from the speech detector. Windows therefore reached 24 s before
splitting. No recognized words, accuracy or real inference duration are
claimed for the long fixture. Every copy was removed.

| Path | Audio copies | Model input | Windows | Copy median | Decode and count median | Total through teardown, median (min–max) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Keep original with caveat | 0 | 0 | 0 | 0 | 0 | No additional audio work |
| Gap with 5 s on both sides | 1 | 610 s | 26 | 13.44 ms | 1.489 s | 1.778 s (1.758–1.913) |
| Entire Part | 1 | 5,400 s | 225 | 15.03 ms | 2.509 s | 2.811 s (2.457–3.615) |

Medians are per column. Times include a fresh counting process.
They exclude network latency and real model loading, speech detection
and recognition. The local copy stands in for a complete audio GET.
The range discards decoded audio before 2,395 s and stops at 3,005 s.
It uses 11.30% of the recognition input while still transferring the
same file and paying for decoder startup. Actual model startup is a
separate cost measured above. Neither path is a free repair.

A fresh [budget](../../../src/asr/policy.ts) rejected both durations.
In a simulated calibration, three 100 s jobs at 18 s each permitted
610 s (109.8 s estimated) and rejected 5,400 s (972 s estimated).
Adding a 20 s observation also rejected the gap (122 s). These values
exercise admission arithmetic only. Budget eligibility alone never
authorizes a repair. The hard duration, bytes, concurrency and time
limits still apply to any explicit recognition request.

### Requirements if assisted repair is reconsidered

- Keep each original human or platform AI cue, source language and
  original time range intact. Label each proposed local cue with the
  provider, model, timing precision, covered interval and provenance.
  Preserve alternatives separately for review. A global source label
  cannot describe this union.
- Use padding for recognition only. A cue spanning the edge of a gap
  can repeat existing speech. Keep both versions available, suppress
  padding-only proposals and surface conflicting overlaps. Do not
  invent word timings, slice a translated sentence by time or infer
  speaker identity. Untimed text and fixed windows cannot anchor repair.
- Never promote proposals to a complete cached transcript. Preserve
  provider, credential, language and interval isolation. Cancellation,
  changed sources or partial failure must leave the original intact.
  Conflict resolution, search, context, navigation, cache accounting,
  client compatibility and undo would all need dedicated tests.

No mixed output, new tool input, audio-only suspicion check or background
processing was introduced.
