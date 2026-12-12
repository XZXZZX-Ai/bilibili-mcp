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
