# Bilibili Content Extraction

This context defines the language used when reading navigable video content through the MCP server.

## Language

**MCP/CLI Capability Layer**:
The product surface that exposes Bilibili capabilities through MCP tools and a local CLI without owning an end-to-end notes, RAG, or Web application.
_Avoid_: Built-in knowledge app, all-in-one video workspace

**Reading Capability**:
An operation whose purpose is to retrieve and normalize Bilibili content, evidence, or account-visible state without intentionally changing platform state. Reading is the product's primary capability family.
_Avoid_: Passive automation, harmless API

**Local Source Export**:
A non-generative operation that persists retrieved Bilibili content and provenance as a user-local artifact without changing Bilibili account or platform state.
_Avoid_: Account Mutation, AI note, knowledge sync

**Account Mutation**:
An operation that intentionally changes Bilibili account or platform state, such as publishing, deleting, commenting, liking, following, or sending danmaku. It is a separate capability family, not an implied extension of Reading Capability.
_Avoid_: Ordinary write, engagement helper

**Evidence User**:
A student or other user who asks an Agent to discover, read, navigate, or cite Bilibili-origin content through the MCP server.
_Avoid_: Viewer persona, consumer only

**Workflow Integrator**:
A developer or advanced user who composes the MCP server's bounded capabilities into an Agent or automation workflow.
_Avoid_: Built-in workflow user, hosted-platform customer

**Public Adoption Signal**:
An aggregate external indicator such as GitHub Stars, npm downloads, forks, or voluntary issues and discussions. It does not include product telemetry or tracking an individual's MCP calls.
_Avoid_: User analytics, active-user tracking

**Bilibili-native**:
The product boundary in which every public content capability operates on Bilibili Videos and Bilibili-origin evidence. Supporting another media platform belongs outside this product.
_Avoid_: Universal video MCP, cross-platform media gateway

**Video Discovery**:
A bounded Bilibili-native lookup that turns one topic query into a small ordered set of candidate Videos. It does not automatically retrieve evidence from those Videos or search creators, series, and collections.
_Avoid_: Recommendation engine, cross-video research, global search

**Creator**:
A Bilibili account identified by one stable numeric `mid`. A display name is fuzzy and not unique; only the `mid` is identity.
_Avoid_: UP 主 display name, handle, author string

**Creator Search**:
A bounded Bilibili-native lookup that turns one query into a small ordered set of Creator candidates identified by `mid`. It never selects one candidate as the Creator and never crawls candidate Videos, Dynamics, transcripts, comments, or other per-candidate evidence.
_Avoid_: Creator resolution, auto-follow, per-candidate crawl

**Favorites Discovery**:
A read-only, bounded traversal of Favorite Memberships belonging to the currently authenticated Bilibili account. It discovers saved Videos but does not retrieve their evidence, synchronize a database, or generate knowledge notes.
_Avoid_: Favorites sync, knowledge base, batch transcript job

**Favorite Folder**:
A Bilibili Favorites container owned by the currently authenticated account.
_Avoid_: Playlist URL, knowledge collection, Watch Later

**Favorite Membership**:
The relationship between one Video and one Favorite Folder. The same Video in two Favorite Folders represents two Favorite Memberships.
_Avoid_: Unique Video, deduplicated result

**Favorites Cursor**:
An opaque continuation token that resumes a bounded Favorites Discovery traversal. It is not a Folder selector or account credential.
_Avoid_: Folder ID, page URL, sync checkpoint

**Creator Content Discovery**:
A bounded Bilibili-native lookup that turns one selected Creator `mid` into a live profile reading, a page of currently listable Video metadata, a Collection/Series container list, one selected container's Video Membership page, or one page of Creator Dynamics. It does not crawl the full catalog automatically and never fetches per-Video evidence.
_Avoid_: Creator crawl, full-catalog sync, per-video evidence fetch

**Creator Dynamic**:
A Bilibili Dynamic published or reposted by the selected Creator, identified by a decimal `dynamic_id`. Its bounded evidence may include text, image URLs and dimensions, referenced BVIDs, and an explicit original Dynamic relationship for reposts.
_Avoid_: Article extraction, downloaded image, OCR result, owned Video

**Dynamic Repost Relationship**:
The relationship between a reposting Creator Dynamic and its original Dynamic evidence. A referenced BVID records only a relationship visible in the Dynamic and does not prove Video ownership.
_Avoid_: Creator-owned Video, duplicate Dynamic, flattened repost text

**Collection**:
A Creator-organized Bilibili container identified by a `collection_id`. It is distinct from a Series, a multi-Part Video, and a Favorite Folder.
_Avoid_: Season, Favorite Folder, Part list

**Series**:
A Creator-organized Bilibili container identified by a `series_id`. It remains a separate upstream family from Collection even when both appear on one Bilibili space page.
_Avoid_: Collection alias, playlist, Favorite Folder

**Container Membership**:
The relationship between one Video and one Collection or Series. The same BVID in multiple containers represents multiple Memberships and is not globally deduplicated.
_Avoid_: Part, unique Video result, Favorite Membership

**Creator Content Cursor**:
An opaque continuation token that resumes a bounded Creator Video, container-list, selected-container Membership, or Dynamic traversal. A member cursor binds the Creator, section, and container identity; a Dynamic cursor binds the Creator and opaque upstream offset. It is not a selector or account credential.
_Avoid_: mid, container selector, page URL, sync checkpoint

**Video**:
A Bilibili work identified by one BVID. A Video may contain one or more Parts.
_Avoid_: Archive, post

**Part**:
One independently playable item within a Video, identified publicly by a one-based page number and internally by a CID.
_Avoid_: Episode, segment, P-video

**Subtitle Segment**:
One timed subtitle cue containing start time, end time, and text.
_Avoid_: Chapter, caption block

**Human Subtitle**:
A Bilibili-provided subtitle track that is not identified by Bilibili as an AI
recognition track. It remains distinct from both a Bilibili AI Subtitle and an
ASR Transcript.
_Avoid_: Native subtitle, trusted subtitle

**Bilibili AI Subtitle**:
A Bilibili-provided AI recognition track identified by an `ai-*` language code
(such as `ai-zh`, `ai-en`, `ai-ja`). It is Bilibili-origin evidence, but it is
not a Human Subtitle and is not assumed to be human-checked.
_Avoid_: Subtitle, ASR Transcript

**ASR Transcript**:
A transcript generated from the selected Part's audio by an automatic speech
recognition provider rather than retrieved from a Bilibili subtitle track. It is
produced either by Managed Local ASR or a Custom ASR Provider.
_Avoid_: Bilibili AI Subtitle, fallback subtitle, Local ASR Transcript

**Managed Local ASR**:
An offline speech recognition runtime installed and managed locally through the
user setup flow without sending Part audio to an external host. It may run
through a parent-bound Ephemeral ASR Worker.
_Avoid_: Cloud ASR, background transcription daemon

**Custom ASR Provider**:
A speech recognition resource the user supplies and configures locally: either a
compatible local model directory imported without copying weights, or a
user-operated loopback transcription service. Recognition must stay on the
user's machine, and MCP tools cannot change the provider.
_Avoid_: Managed Local ASR, MCP-configurable endpoint, private framework adapter

**Ephemeral ASR Worker**:
A short-lived, parent-bound local recognition child process with no listening
network port that stays warm only within one server session and exits
automatically after a brief idle TTL or parent exit.
_Avoid_: background transcription daemon, persistent service, global worker

**Metadata Contextual Biasing**:
A bounded, sanitized term hint derived only from Bilibili-native Video, Part,
and matching Chapter titles to improve speech recognition of proper nouns and
mixed-language terms without rewriting raw recognition output.
_Avoid_: transcript rewriting, prompt injection, description scraping

**Session Audio Staging**:
A strictly bounded, single-slot, credential-isolated temporary audio file kept
briefly during one server session so consecutive Transcript Range reads on the
same Part avoid repeated Bilibili downloads, and deleted immediately on
whole-Part completion, slot replacement, TTL expiry, credential reload, or
process exit.
_Avoid_: persistent audio cache, media library, download folder

**Automatic ASR**:
Local transcription initiated under a standing user preference when a transcript
request meets the user's conditions. Installing a model grants no such permission.
_Avoid_: Automatic installation, implicit consent

**On Demand**:
The default preference. Only an explicit transcription request authorizes
recognition. Installing a provider leaves this choice unchanged.

**Smart**:
An opt-in preference to use eligible subtitles first. Only confirmed
absence of usable subtitles permits Automatic ASR within budget.

**Automatic ASR Budget**:
The maximum recognition work a transcript request may initiate under a standing
preference, enforced through pre-download device-tier screening and post-download
Active Speech Budget checks. An explicit request still respects hard resource
limits.
_Avoid_: dynamic runtime calibration, silent unbounded fallback

**Active Speech Budget**:
Recognition cost accounting based on detected speech duration after Voice
Activity Detection rather than raw Part length alone, paired with pre-download
duration screening.
_Avoid_: raw media duration cap, silence billing

**Standard Verification**:
Checks of subtitle content and video metadata that do not require audio.
Passing these checks does not establish agreement with the spoken words.

**Local Readiness Check**:
An offline diagnostic inspection of local configuration, credential loadability,
and ASR artifacts that makes no network calls and never proves live Bilibili
login validity.
_Avoid_: Live login check, online health probe

**Live Session Verification**:
An online check against Bilibili using the effective credentials to confirm
whether the authenticated session is currently accepted, without exposing raw
Cookie values.
_Avoid_: Local config check, offline credential check

**Credential Shadowing**:
A state in which a higher-precedence credential source (such as process
environment variables) masks a lower-precedence source (such as the global
config file), causing newly saved logins not to take effect.
_Avoid_: Expired Cookie, missing config

**ASR Preflight**:
A read-only check run before creating a runtime environment or downloading
model files that verifies Python availability, total required disk space, and
target directory safety without mutating disk state.
_Avoid_: Post-install check, auto-repair

**Tool Schema Budget**:
A fixed serialized byte ceiling on the MCP `tools/list` catalog so tool
definitions stay compact and preserve Agent context headroom without breaking
existing tool names or contracts.
_Avoid_: Tool removal, arbitrary prompt trimming

**Session Transcript Cache**:
A strictly bounded, memory-only, credential-partitioned per-process cache of
normalized Part transcript segments and in-flight shared reads. It never writes
transcript content to disk and clears completely when the server process exits.
_Avoid_: Persistent transcript store, global cross-account cache, local database

**Upstream Risk Cooldown**:
A brief, bounded, endpoint-family-scoped pause applied only after repeated
unrecovered Bilibili anti-abuse signals (consecutive final `-352` or HTTP `412`
failures within a short window after built-in endpoint fallback, silent
`buvid`/WBI cache refresh, and an initial `retryable: false` warning) to stop
uncooperative Agent retry loops without penalizing isolated glitches, while
allowing local, cached, other-endpoint-family, and credential-check operations
to continue and resetting immediately on credential reload or a successful
recovery probe.
_Avoid_: Permanent ban lock, single-error global lockout, hiding `-101` login expiry

**ASR Fake-IP DNS Diagnosis**:
A user-actionable network diagnosis produced when every attempted Bilibili media path fails to establish an authenticated HTTPS connection through the standard `198.18.0.0/15` Fake-IP placeholder range.
_Avoid_: Generic DNS failure, proxy failure, CDN IP allowlist

**Bilibili Fake-IP Compatibility**:
The automatic use of the system's standard IPv4 Fake-IP mapping for approved Bilibili HTTPS short-link and audio media hosts, with certificate and hostname verification. The local proxy is trusted to route the connection behind that mapping; the MCP cannot establish the final public IP independently. A failed short-link connection has its own user-actionable diagnosis.
_Avoid_: Global private IP allowlist, DNS bypass

**Subtitle Integrity**:
Whether a selected subtitle is usable as transcript evidence. Mere presence of
a subtitle track does not establish Subtitle Integrity.
_Avoid_: Subtitle availability, transcript quality score

**Transcript Range**:
A requested time interval used to select overlapping Subtitle Segments from one Part.
_Avoid_: Chapter range, clip

**Transcript Match**:
A Subtitle Segment whose text contains a case-insensitive literal query after Transcript Range filtering. One Subtitle Segment counts as at most one match, even when the query occurs more than once.
_Avoid_: Semantic match, keyword occurrence

**Transcript Context**:
The bounded neighboring Subtitle Segments returned before and after one Transcript Match. Context stays inside the requested Transcript Range.
_Avoid_: Full transcript, Chapter

**Source URL**:
The canonical Bilibili browser URL for the selected Video Part. It preserves exact BVID casing and includes `p` only when Part identity must be explicit.
_Avoid_: Download URL, subtitle URL

**Timestamp URL**:
A Source URL with `t` set to a Transcript Match's start time, opening that evidence in its selected Part.
_Avoid_: Chapter link, inferred time

**Chapter**:
A named time interval supplied by Bilibili for one Part. Chapters are returned as provided and are never inferred by this server.
_Avoid_: Subtitle Segment, AI chapter
