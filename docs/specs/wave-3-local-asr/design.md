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
device probe and atomic upgrade. The verified profile rekeys its shared in-flight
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
validates imported content before using it. No directory scan executes code.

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
