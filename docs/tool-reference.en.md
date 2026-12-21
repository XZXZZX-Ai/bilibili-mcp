# Bilibili MCP Tool Reference

[Back to English README](../README_EN.md) · [简体中文](./tool-reference.md) · [Client setup](./client-setup.en.md)

This page preserves detailed behavior, parameters, examples, error contracts, and runtime request controls for all twelve MCP tools. Start with the project README for installation and the first successful call.

All five video tools that accept `bvid_or_url` support BV IDs, full video URLs, and HTTPS `b23.tv` video share links. Short-link resolution makes at most three requests within a five-second deadline without login credentials. Use the explicit `page` argument to select a Part.

## Quick selection

| Goal | Recommended tool | What you get |
|---|---|---|
| Start from a topic without a video link | `search_bilibili_videos` | Up to 10 normal Video candidates with reusable BVIDs; no automatic subtitle or comment retrieval |
| Start from a topic and want Creator candidates | `search_bilibili_creators` | Up to 10 Creator candidates with stable numeric `mid`; display names are fuzzy and never auto-selected |
| Read a chosen creator's overview, video catalog, Collections, Series, or Dynamics | `get_bilibili_creator_content` | One live overview or bounded content page (at most 20 rows); follow `next_cursor`; no image download or automatic Video evidence fetch |
| Start from my Bilibili Favorites | `list_bilibili_favorite_videos` | One bounded page of videos from the current account's created Favorite Folders (at most 20 rows); follow `next_cursor` until absent; no subtitles, comments, or downloads |
| Summarize a video | `get_video_info` | Subtitles first; falls back to title, description, tags |
| Get clean transcript text or locate keywords | `get_video_transcript` | Choose captions or authorized recognition. Speech segments support ranges, keyword search and evidence links |
| See structured metadata | `get_video_metadata` | Title, author, duration, publish date, tags, stats, multi-Part listing |
| View audience reactions | `get_video_comments` | Popular comments, timestamped highlights, optional replies |
| See video Chapters | `get_video_chapters` | Chapter titles, start/end seconds; empty list when absent |
| Guide users through Cookie setup | `get_credential_setup_instructions` | Safe setup steps, recommended commands, security notes |
| Check credentials, login, and local ASR readiness | `check_bilibili_credentials` | `configured`, `source`, `logged_in`, `shadowed_sources`, `asr`, `next_steps`, `next_steps_zh` |
| Check whether the MCP package needs an update | `check_mcp_update` | current_version, latest_version, update_available, notes_zh, update commands |

## Tool capabilities and behavior

All 12 MCP tools declare `readOnlyHint: true` and `destructiveHint: false`. The local `get_credential_setup_instructions` tool declares `openWorldHint: false`. The other 11 tools can access the network and declare `openWorldHint: true`.

### 1. Video Summarization (`get_video_info`)
- Prioritizes retrieving CC or AI subtitles.
- Automatically falls back to video title, description, and tags if no subtitles are available.
- Supports multi-language subtitle selection (defaults to Simplified Chinese).
- Supports explicit subtitle languages `zh-Hans`, `zh-CN`, `zh-Hant`, `en`, `ja`, `ko`, and `ai-zh`; `ai-zh` reaches selection unchanged, while unsupported values return `VALIDATION_ERROR`.
- When any of Bilibili's AI tracks (`ai-zh`, `ai-en`, etc.) is selected, `data_source` is `ai_subtitle` (not `subtitle`); `ai_subtitle` is Bilibili AI transcription, may be inaccurate, and is not equivalent to a human-checked citation.
- Skip unusable tracks and return the first usable candidate with `verification`. If none remain, return an uncached description. This tool never starts ASR.
- Optional parameter `exclude_ai_subtitles`: filters out all Bilibili AI tracks (`ai-zh`, `ai-en`, etc.) so only human subtitles remain; AI-only results degrade to description (default `false`).

### 2. Comment Summarization (`get_video_comments`)
- Retrieves popular comments to help gauge video sentiment.
- Filters emoji placeholders (e.g., `[doge]`) for cleaner text.
- Hot mode prioritizes comments with video timestamps (e.g., `05:20`); time mode preserves the upstream chronological order of root comments.
- Supports two levels of detail:
  - `brief`: 10 popular comments summary.
  - `detailed`: 20 popular comments + high-quality replies.
- Optional parameters:
  - `limit`: Main-comment count, integer `1-50`; overrides the `detail_level` default. When replies are included, the flattened `comments[]` may contain more than `limit` items.
  - `sort`: Sort order `"hot"` (default) or `"time"`.
  - `include_replies`: Whether to include top replies (default `true`).

### 3. Video Transcript (`get_video_transcript`)

Supply `bvid_or_url`. `page` starts at 1. Success returns formatted JSON text and matching MCP `structuredContent` with `bvid`, `title`, `page`, `transcript`, `data_source` and the selected Part's `source_url`. `language` is optional. This section describes the Wave 3 branch and requires a matching server.

#### Selection and evidence

- `preferred_lang` accepts `zh-Hans` (default), `zh-CN`, `zh-Hant`, `en`, `ja`, `ko` or `ai-zh`. Other values return `VALIDATION_ERROR`. `exclude_ai_subtitles: true` removes all `ai-*` tracks first and defaults to false. Selection favors the exact language code, then the same language family, Chinese, English and other languages. Human tracks have priority within a group. Explicit `ai-zh` can prioritize Chinese AI captions.
- Check up to three distinct URLs, stopping at the first usable track. Read human subtitles once and Bilibili AI subtitles twice. Skip empty tracks, cues ending more than five seconds past a trusted duration and inconsistent reads. For `ai-zh` only, also skip a body with at least 80 Unicode letters and fewer than 10% Han letters. If unchecked candidates remain at the cap, an error asks for a language preference.
- `verification` may appear on captions, descriptions and `SUBTITLE_UNAVAILABLE`. `tracks_checked` counts candidates. `rejected` gives reasons for skips, `checks` lists completed checks and `limitations` states the gaps. `status` is `usable`, `uncertain`, `missing` or `unusable`. Sparse cues, too few letters or unknown duration can leave the text available with an uncertainty flag. `audio_not_checked` means there was no audio comparison. Stable text can still be off topic. `get_video_info` shares these rules and never starts recognition.

#### Authorization and source

Use the first applicable row. Presets saved through `setup --asr` → `p` only affect this tool and persist across provider changes.

| Request | Behavior |
|---|---|
| `force_asr: true` | Skip subtitle selection, even with `fallback_to_asr: false`. Reuse matching recognition if available |
| `fallback_to_asr: false` | Disable automatic transcription for this call |
| `fallback_to_asr: true` | Explicitly allow recognition for missing captions. Try subtitles first even under `local-first` |
| Only `force_asr: false` | Treat `local-first` as `smart` for this call. Other presets stay unchanged |
| Omit both | `on-demand` (default) never starts automatically. `smart` starts only after confirmed absence. `local-first` goes straight to local recognition |

If only excluded AI captions remain, there are no eligible candidates. An empty list requires a login check. Uncertainty, no keyword match, expired credentials, transport, parsing and risk-control errors never trigger Smart fallback. Errors such as `COOKIE_EXPIRED` stay visible. `fallback_to_description` defaults to false and only applies to plain text. A description is possible after subtitle absence without recognition authorization or when authorized playback explicitly returns an empty audio set. Recognition failures stay visible.

#### Navigation and cost

- `include_timestamps: true` prefixes lines with `[HH:MM:SS --> HH:MM:SS]`. `start_seconds` and `end_seconds` are nonnegative and can be used separately. End must be at least start. Keep whole cues overlapping the interval, including contact with either boundary.
- `query` is a case-insensitive literal search up to 100 characters. `max_matches` is 1–20, default 10. `context_segments` is 0–5 per side, default 1. Filter by time before selecting matches and context. Each `matches[]` entry includes a `timestamp_url` on the original Part timeline. Zero matches can be a successful result.
- `data_source` is `subtitle`, `ai_subtitle`, `description` or `asr`. Recognition includes `asr.provider`, `model` and `timing`, with optional `device`, `profile` or `ownership`. `speech_segment` gives cue boundaries without word alignment guarantees.

| `asr.provider` | Timing and limitations |
|---|---|
| `faster-whisper` | Managed or `ownership: "imported"`. Speech segments and range recognition. Mandarin segmentation adds `profile: "mandarin"`. `coverage` gives the original interval covered by a partial result. `processed_seconds` counts actual input audio, including up to five seconds per side. Cues solely in padding stay out of results |
| `funasr` | `ownership: "user"`. Experimental Nano with `fixed_window` and `window_seconds: 30`, text only |
| `local_service` | `ownership: "user"`. Trusted loopback with `speech_segment` or `untimed` according to the actual response. No range inference. An already cached complete track with speech segments can answer covered queries |

Range recognition still downloads the complete audio. Missing timestamps or required audio cause an error without retrying the whole Part. Fixed windows and untimed results cannot supply timestamps, ranges or keyword navigation. Configure a service locally. Tools do not accept paths, endpoints, credentials or install instructions.

Automatic recognition has a 120-second deadline excluding download. Initially admit at most 120 seconds of audio, including padding. After three valid measurements for the same configuration, estimate using the slowest ratio of elapsed time to audio duration among the last five. Count successful nonempty jobs processing at least ten seconds each. Python checks decoded sample counts. Loopback relies on duration metadata and a request deadline. Explicit authorization skips the automatic budget and keeps the hard limits below.

One Part per call and one active recognition per process, without a queue. Limits are 7,200 seconds per Part, 128 MiB of audio, three candidate URLs with three redirects each, 120 seconds for download and 30 minutes for explicit recognition. Python is limited to 4 GiB. Recognition output is capped at 2 MiB, 10,000 segments and 500,000 characters. Temporary files are cleaned up on cancellation, failure and timeout.

### 4. Video Metadata (`get_video_metadata`)
- Returns video title, author, duration, publish date, description, tags, and stats (views, likes, coins, etc.).
- Returns multi-Part listing (`pages`) with page number, CID, title, and duration.
- Does not fetch subtitles or comments.

### 5. Video Chapters (`get_video_chapters`)
- Returns Bilibili creator-defined Chapter intervals (view_points) with title, start, and end seconds.
- Returns empty `chapters` array when no Chapters exist; never infers Chapters.
- Accepts optional `page` parameter for multi-Part videos.

### 6. Video Discovery (`search_bilibili_videos`)

- Returns normal Video candidates in Bilibili's comprehensive order; 5 by default and at most 10.
- Candidate metadata is for selection and follow-up calls only; the tool does not fetch subtitles/comments or apply AI re-ranking.
- Requires configured, logged-in Bilibili Cookies; success returns formatted JSON text plus identical MCP `structuredContent`.

### 7. Creator Search (`search_bilibili_creators`)

- Returns Creator candidates in Bilibili's platform order; 5 by default and at most 10.
- Each candidate carries the stable numeric `mid` (the only identity), display name, bio, avatar URL, follower count, video count, level, and a locally derived `source_url`. A candidate is accepted only when `mid` is a positive safe integer and the bounded name is non-empty; malformed profile facts normalize to empty strings or non-negative integer zero.
- Display names are fuzzy and non-unique: duplicate or near-duplicate names remain separate candidates in Bilibili's original order. The tool never selects one Creator and never crawls candidate content.
- Requires configured, logged-in Bilibili Cookies; success returns formatted JSON text plus identical MCP `structuredContent`.

### 8. Favorites Discovery (`list_bilibili_favorite_videos`)

- Automatically discovers every created Favorite Folder of the currently logged-in account and walks Folder-by-Folder, page-by-page.
- Each call returns at most one upstream resource page (fixed at 20 rows). `next_cursor` is an opaque, stateless, versioned base64url token that encodes the next Folder ID, page number, and a checksum.
- The cursor is strictly validated before any network request: type, length (1-256), charset (base64url only), checksum for newly issued tokens, field structure, supported version, positive safe-integer Folder ID, and positive safe-integer page.
- Continuation rules: when the current Folder's `has_more=true`, the cursor points to the next page of the same Folder; when upstream returns an empty `medias` array (even if `has_more=true`) or when `has_more=false`, the cursor points to page 1 of the next Folder; the final Folder's terminal page omits `next_cursor`.
- The same BVID in two Folders is returned once in each Folder context (Favorite Membership semantics); the MCP does not deduplicate across Folders.
- `skipped_count` reports upstream rows that could not be safely normalized (for example, an invalid BVID or empty title); no replacement page is fetched.
- Upstream `media_count` is Bilibili's reported count and may exceed the rows currently visible or callable; the response only promises the current upstream page.
- Traversal is a best-effort read of Bilibili's live state, not a snapshot. Adding, removing, or moving memberships during continuation may change ordering or visible results.
- No persistence, cache, download, transcript/comment/chapter/search fetch, or anonymous fallback.
- Requires configured, logged-in Bilibili Cookies; success returns formatted JSON text plus identical MCP `structuredContent`.
- Optional parameters:
  - `cursor`: Opaque continuation token returned by the previous successful call. Omit on the first call.

### 9. Creator Content Discovery (`get_bilibili_creator_content`)

- Starts from one caller-selected, validated Creator `mid` and reads Bilibili space-page-visible content currently live; `section` is one of:
  - `overview`: returns one byte-bounded live profile reading (`name`, `bio`, `avatar_url`, `level`, `video_count`, and `live_state`; `follower_count` appears only when the upstream provides a valid `fans` fact — it is never fabricated as 0). `video_count` prefers the upstream `acc/info` value; only when the upstream profile does not provide it is one bounded `arc/search` count probe allowed (`pn=1, ps=1, order=pubdate`) — the tool never invents a count.
  - `videos`: returns one page of the currently listable video catalog (at most 20 BVID metadata rows); `next_cursor` is an opaque, stateless, versioned base64url token bound to the mid, section, and next page number.
  - `collections` / `series`: without `container_id`, separately lists Collection or Series containers; with the container ID returned by that section, reads one bounded `members` page from only the selected container. The families remain distinct and never reuse multi-Part Video or Favorite Folder semantics.
  - `dynamics`: returns one Creator Dynamic page (at most 20 rows) with bounded text, image URL and available dimensions, referenced BVIDs, publication time, and an explicit original relationship for reposts. An ordinary feed entry remains a Dynamic when its browser URL uses `/opus/`; dedicated long-form article/Opus-body extraction is not provided.
- The cursor is strictly validated before any network request and binds the requested mid and section plus either a positive safe-integer page/optional container ID or the opaque upstream Dynamic offset; a mismatch or out-of-range value returns `VALIDATION_ERROR` with no request sent.
- `continuationProven` decides `next_cursor`: when `videos_total` exists and `page * 20 < videos_total`, the next page is returned; when the total is absent but the raw upstream row count is exactly 20, the next page is also returned, so one malformed row never truncates the traversal; emitting `page + 1` is guarded by a safe-integer check on `(page + 1) * 20`.
- `skipped_count` reports upstream rows that could not be safely normalized (for example, an invalid BVID or an empty title); no replacement page is fetched. Collaboration rows whose in-row mid differs from the selected Creator remain listable Creator Videos and are kept with their in-row author.
- Each row carries only metadata that feeds the existing evidence tools: `bvid`, title, description, cover, category, duration, publish time, author, play/danmaku/reply counts, and `source_url`; duration parses the upstream `length` (minutes may exceed 59) with the numeric `duration` as compatibility fallback and publish time prefers `created`; under `arc/search` semantics `comment` is the reply count and `video_review` is the danmaku count; `is_charge_video` is set to `true` only on explicit upstream truthy evidence (`is_pay`/`is_charging_arc`/`elec_arc_type` or the compatibility field `is_charge_video`); `access` is always `"unknown"` (the tool never probes accessibility).
- Collection/Series lists and member pages preserve Bilibili order, contain at most 20 rows, and report target-family rows that cannot be normalized through `skipped_count`. The same BVID in different containers remains a separate Membership; no global deduplication occurs. Results are live, non-snapshot state.
- Dynamics preserve upstream order and explicitly type original, repost, text, image, Video-share, and unknown entries as `text`, `image`, `video`, `repost`, or `unknown`. Each row contains `dynamic_id`, `upstream_type`, `published_at`, bounded `text`, at most 9 `images[]`, at most 20 `referenced_bvids[]`, and `source_url`; a repost also contains bounded `original`. A referenced BVID records only a relationship and never proves that the Dynamic author owns the Video.
- No persistence, cache, image download/proxy, OCR, image captioning, vision inference, subtitle/comment/chapter/search fetch, referenced-Video detail fetch, automatic traversal of other containers, or full-catalog crawl.
- Requires configured, logged-in Bilibili Cookies; success returns formatted JSON text plus identical MCP `structuredContent`.
- Parameters:
  - `mid` (required): the Creator's numeric `mid` (positive safe integer).
  - `section` (required): `"overview"`, `"videos"`, `"collections"`, `"series"`, or `"dynamics"`.
  - `container_id` (optional): only for `collections` or `series`; omit to list containers, provide it to read the selected container's members.
  - `cursor` (optional): opaque token returned by a previous successful call with the same mid, section, and container mode. `overview` does not accept a cursor.

### 10. Credential Helper Tools

- `get_credential_setup_instructions` recommends `npx -y @xzxzzx/bilibili-mcp@latest setup` to sign in locally by QR with the mobile Bilibili App, with manual Cookie entry as an option. See the [QR preview and manual paste guide](./client-setup.en.md#credential-setup-and-verification).
- `check_bilibili_credentials` checks credentials, live login status, Credential Shadowing and the current local recognition configuration. See [response fields](#check_bilibili_credentials).
- `check_mcp_update` compares the installed version with npm latest and gives update guidance. Use `update_commands.npx_setup` to sign in. Existing workflows can still use `update_commands.npx_config`.

### 11. Behavior and Error Handling

- **Intelligent Cookie Expiration Detection**: Automatically verifies login status when subtitles are empty, distinguishing between "videos without subtitles" and "invalid credentials," and throwing a clear `COOKIE_EXPIRED` error to prevent silent degradation.

#### Without Cookie

- Some public video metadata (`get_video_metadata`) may work without authentication.
- Subtitles (`get_video_info`, `get_video_transcript`) may be unavailable, incomplete, or fail without authentication.
- Comments (`get_video_comments`) may be incomplete, empty, or rate-limited without authentication.
- Video discovery (`search_bilibili_videos`) requires configured, valid login credentials and never falls back to anonymous search.
- Creator search (`search_bilibili_creators`) likewise requires configured, valid login credentials and never falls back to anonymous search.
- Favorites discovery (`list_bilibili_favorite_videos`) must start from the currently logged-in account identity; it never falls back to anonymous access and never reads another user's public Favorites.
- Creator content discovery (`get_bilibili_creator_content`) requires configured, valid login credentials; it never falls back to anonymous access, `access` is always `"unknown"`, and it never probes whether a resource is accessible.
- Do not rely on cookie-less mode for reliable subtitle or comment access.

#### Credential Sources

- `setup` saves the login to `~/.bilibili-mcp/config.json` (`global_config`). When `env` doesn't shadow it, a running MCP server picks up changes the next time it reads credentials, with no client restart required.
- The MCP process's `env` credentials take priority, including variables loaded from a project `.env` by the source entry point or an explicit loader. If `shadowed_sources` includes `global_config`, update or remove the overriding credentials, reconnect, and check again.
- Supported environment variables: `BILIBILI_SESSDATA`, `BILIBILI_BILI_JCT`, `BILIBILI_DEDEUSERID`.
- **Never** hard-code Cookie values in source code, scripts, docs, tests, logs, or examples.
- If Cookie values were previously exposed in repository history, rotate them immediately via Bilibili account settings.

#### Expected Error Codes

For `get_video_transcript`, `SUBTITLE_UNAVAILABLE` provides bilingual `next_steps` based on local state.

- When credentials are missing, sign in locally with `setup`. For a ready or migratable installation, consider `fallback_to_asr: true`. Otherwise use `setup --asr` to configure, test or repair it. See [setup and reuse](./client-setup.en.md#optional-asr-speech-recognition-model).
- If `exclude_ai_subtitles: true` was set, the error notes that Bilibili AI Subtitles were excluded and suggests retrying with `false`.
- When description fallback is off and the request has no keyword search, timestamp output, or time-range filters, the error can also suggest `fallback_to_description: true` to retrieve the video description.

All MCP tool error responses use a unified structured payload. The backward-compatible `error`, `message`, `code`, and `next_steps` fields remain, alongside explicit bilingual fields:

```json
{
  "error": true,
  "message": "Network request failed.",
  "message_en": "Network request failed.",
  "message_zh": "网络请求失败。",
  "code": "NETWORK_ERROR",
  "category": "network",
  "retryable": true,
  "user_action_required": false,
  "next_steps": ["Retry later.", "Check local network, proxy, firewall, or VPN settings if the problem repeats."],
  "next_steps_en": ["Retry later.", "Check local network, proxy, firewall, or VPN settings if the problem repeats."],
  "next_steps_zh": ["稍后重试。", "如果问题反复出现，请检查本机网络、代理、防火墙或 VPN 设置。"],
  "details": {
    "status_code": 503
  }
}
```

Field meaning:

- `error` / `message` / `code` / `next_steps`: backward-compatible fields; `next_steps` mirrors `next_steps_en`.
- `message_en` / `message_zh` / `next_steps_en` / `next_steps_zh`: explicit English and Chinese copies for clients that render by language.
- `category`: classification (`validation` / `credentials` / `content` / `network` / `access` / `rate_limit` / `api` / `runtime` / `unknown`).
- `retryable`: whether automatic retry is reasonable.
- `user_action_required`: whether the user must act before the call can succeed.
- `details`: optional metadata such as HTTP status, timeout in milliseconds, or Bilibili API code; never includes Cookie values or full URLs.

Supported error codes:

| Code | Meaning | Caller Action |
|------|---------|---------------|
| `VALIDATION_ERROR` | Invalid input parameter | Fix the `bvid_or_url` or other parameter |
| `COOKIE_EXPIRED` | Cookie expired or not logged in | Sign in by QR with `npx -y @xzxzzx/bilibili-mcp@latest setup`. If you use `env`, update the credentials there |
| `SUBTITLE_UNAVAILABLE` | No usable subtitles for this video | Follow the `next_steps` for your current state |
| `ASR_NOT_READY` | Local provider unavailable or changed | Run `setup --asr`, then `m` → `test` |
| `ASR_AUDIO_UNAVAILABLE` | Unreliable duration, audio or timeline | Check the Part and interval before retrying |
| `ASR_BUDGET_EXCEEDED` | Automatic budget exceeded | Shorten the interval, use metadata or get explicit authorization to transcribe |
| `ASR_TIMING_UNSUPPORTED` | No reliable speech segments | Read plain text or choose a provider with speech timing |
| `ASR_RANGE_UNSUPPORTED` | No range recognition | Choose Whisper or explicitly request a full Part after considering cost |
| `ASR_FAKE_IP_DNS` | Automatic HTTPS connection to audio media through standard Fake-IP failed | Explain the three safe choices and wait for the user's explicit choice; do not retry automatically |
| `SHORT_LINK_FAKE_IP_DNS` | Automatic HTTPS connection to `b23.tv` through standard Fake-IP failed | Explain the `+.b23.tv` exception or use a BV ID or full video URL |
| `ASR_LIMIT_EXCEEDED` | Part, audio, or output exceeds a safety bound | Choose a shorter Part or use native subtitles |
| `ASR_BUSY` | One local ASR job is already active | Retry after it finishes; requests are not queued |
| `ASR_TRANSCRIPTION_TIMEOUT` | Local transcription exceeded 30 minutes | Retry later or choose a shorter Part |
| `ASR_TRANSCRIPTION_FAILED` | Worker or local service failed | Check the device or service and run `m` → `test` |
| `ASR_OUTPUT_INVALID` | Invalid or oversized result | Check format, timeline and size. Keep raw responses private |
| `NETWORK_ERROR` | Network request failed (HTTP 5xx, connection errors, etc.) | Retry later; check network/proxy/firewall if it keeps happening |
| `NETWORK_TIMEOUT` | Request to Bilibili timed out | Retry later; check network/proxy/firewall if it keeps happening |
| `API_RATE_LIMITED` | Bilibili API rate limit hit (HTTP 429) | Wait and retry; reduce request frequency or raise `BILIBILI_RATE_LIMIT_MS` |
| `UPSTREAM_RISK_CONTROL` | Bilibili `-352`, HTTP `412`, or an endpoint-family cooldown | Pause automatic retries and wait at least `details.retry_after_seconds` when present |
| `ACCESS_DENIED` | Bilibili denied access to a resource (permissions, private, region/account restrictions, removed) | Verify the resource and account access permissions; run the credential check if needed |
| `PAID_VIDEO` | Video may require payment, membership, or extra permissions | Confirm in Bilibili; this MCP will not bypass paid or restricted access |
| `COMMENTS_DISABLED` | Comments are disabled or restricted | Use transcript or metadata tools; confirm on the Bilibili page |
| `BILIBILI_API_ERROR` | Other Bilibili API errors | Retry if it looks temporary; include the code when reporting repeated issues |
| `UNKNOWN_ERROR` | Unknown failure | Retry later; never include Cookie values when reporting |

### ASR Fake-IP DNS troubleshooting

MCP supports standard IPv4 Fake-IP (`198.18.0.0/15`) by default. For approved `b23.tv` share links or Bilibili audio CDN hosts, an exclusively standard Fake-IP DNS answer set can be used through the local proxy with mandatory certificate and hostname verification. The proxy controls routing; MCP cannot independently establish the final public IP. Private addresses, mixed answers and other special-use addresses remain blocked.

`ASR_FAKE_IP_DNS` means automatic authenticated HTTPS connection through this mapping failed on every attempted audio path. This is normally not a Cookie, ASR model, BVID, or ordinary temporary playback failure.

The AI agent should explain the cause, list these choices, and wait for the user's explicit choice:

1. **Recommended: keep TUN and rule mode.** Edit the current active proxy config and add the exact rules `+.bilivideo.com` and `+.bilivideo.cn` to `fake-ip-filter`. Save and reload the config or restart the proxy kernel, then retry ASR. Only these domains will return a real IP; other TUN behavior and routing rules remain unchanged.
2. **Use real-public-IP DNS mode.** Switch to `redir-host` or an equivalent mode. This changes the proxy client's DNS behavior; apply and reload the setting, then retry ASR.
3. **Leave the network unchanged.** Use Human Subtitle, Bilibili AI Subtitle, or the video description. An ASR Transcript will be unavailable for this request.

For `SHORT_LINK_FAKE_IP_DNS`, use the exact `+.b23.tv` exception instead, or use a BV ID or full video URL.

The agent must not automatically close TUN, edit the proxy config, use public DoH to bypass the user's DNS policy, disable TLS certificate verification, or blindly retry without a settings change. Never allowlist `198.18.0.0/15` for arbitrary destinations.

## Call examples

> Your AI client will automatically turn your natural-language intent into the corresponding JSON call.

### `get_credential_setup_instructions`

**Best for**: letting an agent guide Cookie setup after installing the MCP server.

Request:

```json
{
  "name": "get_credential_setup_instructions",
  "arguments": {}
}
```

Returns: recommended setup commands, global-install commands, required Cookie fields, and bilingual `security_notes_en` / `security_notes_zh`; never returns Cookie values.

### `check_bilibili_credentials`

**Best for**: checking whether the current environment has Cookies configured and whether they are logged in.

Request:

```json
{
  "name": "check_bilibili_credentials",
  "arguments": {}
}
```

The response contains these fields and never includes Cookie values.

| Field | Meaning |
|---|---|
| `configured`, `source` | The Local Readiness Check reports the detected source (`env` / `global_config` / `none`). A source other than `none` sets `configured` to `true`, even if the credentials have expired. |
| `shadowed_sources` | Lists shadowed sources. It contains `["global_config"]` when `env` masks a loadable global config, and is otherwise empty. |
| `asr` | Read-only local summary. `doctor --json` also reports `preset` in automatic modes. Includes `status` (`not_installed` / `incomplete` / `ready`), `model`, `device`, `compute_type`, `device_readiness`, `migration_status` and `failure_category`. May include `provider`, `ownership`, `timing` or `profile`. No inference or service availability probe. |
| `logged_in` | When a source is detected, Live Session Verification calls Bilibili with the available credentials, if any. With no detected source, this is `false` and the online check is skipped. |
| `next_steps`, `next_steps_en`, `next_steps_zh` | The backward-compatible `next_steps` and bilingual guidance. Shadowing guidance can appear even when `logged_in: true`. |
| `security_notes`, `security_notes_en`, `security_notes_zh` | Credential security guidance. |

### `check_mcp_update`

**Best for**: checking whether the installed MCP package is behind npm latest and showing safe update commands.

Request:

```json
{
  "name": "check_mcp_update",
  "arguments": {}
}
```

Returns: `current_version`, `latest_version`, `update_available`, `recommended_mcp_config`, `update_commands`, and bilingual `notes_en` / `notes_zh`; never updates packages automatically.

### `search_bilibili_videos`

**Best for**: starting with a topic and finding a small candidate set on Bilibili.

Request:

```json
{
  "name": "search_bilibili_videos",
  "arguments": {
    "query": "MCP tutorial",
    "limit": 5
  }
}
```

Returns: normal Video candidates in comprehensive order with `bvid`, title, author, duration, publish time, view count, bounded description, and source URL. Search requires valid logged-in credentials and never fetches candidate subtitles or comments automatically.

### `search_bilibili_creators`

**Best for**: letting an Agent start from a topic and get Bilibili UP 主 candidates with stable numeric `mid` values for later Creator-identity steps. Display names are fuzzy and non-unique; every candidate is a candidate, not a resolved identity. This tool never selects one Creator and never crawls candidate content.

Request:

```json
{
  "name": "search_bilibili_creators",
  "arguments": {
    "query": "MCP",
    "limit": 5
  }
}
```

Parameters:

- `query` (required): search keyword. Must be non-empty after trimming, at most 100 characters.
- `limit` (optional): candidate Creator count, integer 1-10, default 5.

Returns: `query` and `results[]` in Bilibili's original order. Each entry carries the stable numeric `mid` (positive safe integer, the only identity), `name`, `bio`, `avatar_url`, `follower_count`, `video_count`, `level`, and a locally derived `source_url`. A candidate is accepted only when `mid` is a positive safe integer and the bounded name is non-empty; malformed profile facts normalize to empty strings or non-negative integer zero. Duplicate or near-duplicate names remain separate candidates. Search requires valid logged-in credentials and never fetches candidate Videos, Dynamics, subtitles, comments, or other per-candidate details.

### `list_bilibili_favorite_videos`

**Best for**: letting an Agent start from your already-logged-in Bilibili account and read every created Favorite Folder. The MCP protocol stays paginated: each call returns at most one upstream page of 20 rows, and the Agent follows the returned `next_cursor` until it is absent. **Do not assume a single response contains the full account's Favorites.**

Request (first call, omit `cursor`):

```json
{
  "name": "list_bilibili_favorite_videos",
  "arguments": {}
}
```

Returns: `folders_total`, `folder` (current Folder `id`, `title`, `media_count`), `page`, `videos[]` (each with `bvid`, `title`, `author`, `duration_seconds`, `published_at`, `favorited_at`, `source_url`), `skipped_count`, and optional `next_cursor`. An account with no valid created Folders returns only `folders_total: 0`, `videos: []`, `skipped_count: 0`.

Continuation:

```json
{
  "name": "list_bilibili_favorite_videos",
  "arguments": {
    "cursor": "<next_cursor from the previous response>"
  }
}
```

> When upstream returns an empty `medias` page, even with `has_more=true`, the tool treats the current Folder as complete and jumps to page 1 of the next Folder, preventing a cursor loop. If the cursor's Folder no longer belongs to the current account (deleted or transferred), the call returns `VALIDATION_ERROR` and instructs the caller to restart without a cursor.

### `get_bilibili_creator_content`

**Best for**: after `search_bilibili_creators` (or any source) yields one selected Creator's stable numeric `mid`, reading that creator's profile, video catalog, Collections, Series, or Dynamics. Each call returns at most one upstream page (at most 20 rows); the Agent follows the returned `next_cursor` until it is absent. **Do not assume a single response contains the full catalog, and do not crawl every page automatically.**

Overview request:

```json
{
  "name": "get_bilibili_creator_content",
  "arguments": {
    "mid": 2088259175,
    "section": "overview"
  }
}
```

Returns: `mid`, `section: "overview"`, `name`, `bio`, `avatar_url`, `level`, `video_count`, and `live_state`; `follower_count` is optional and appears only when the upstream provides a valid `fans` fact — it is never fabricated as 0. `video_count` prefers the upstream `acc/info` value; only when the upstream profile lacks it is one bounded count probe allowed — the tool never invents a count.

Video catalog request (first call, omit `cursor`):

```json
{
  "name": "get_bilibili_creator_content",
  "arguments": {
    "mid": 2088259175,
    "section": "videos"
  }
}
```

Returns: `mid`, `section: "videos"`, `page`, `videos_total` (when bounded), `videos[]` (each with `bvid`, `title`, `description`, `cover_url`, category, `duration_seconds`, `published_at`, `author`, play/danmaku/reply counts, `access: "unknown"`, `source_url`), `skipped_count`, `live_state`, and optional `next_cursor`.

Continuation:

```json
{
  "name": "get_bilibili_creator_content",
  "arguments": {
    "mid": 2088259175,
    "section": "videos",
    "cursor": "<next_cursor from the previous response>"
  }
}
```

> The cursor accepts only a token returned by a previous `videos` call for the same `mid`; a cross-mid or cross-section cursor, a cursor on `overview`, an out-of-range page, or a malformed token returns `VALIDATION_ERROR` before any network request.

Collection list and member examples:

```json
{"name":"get_bilibili_creator_content","arguments":{"mid":2088259175,"section":"collections"}}
```

```json
{"name":"get_bilibili_creator_content","arguments":{"mid":2088259175,"section":"collections","container_id":1903592}}
```

Series uses the same pattern with `section: "series"` and a `series_id` returned by the Series list. Container lists return `collections[]` or `series[]`; member pages return `selected_collection` or `selected_series` plus `members[]`. Member cursors bind mid, section, and `container_id` and cannot be reused across containers.

Dynamic request:

```json
{"name":"get_bilibili_creator_content","arguments":{"mid":2088259175,"section":"dynamics"}}
```

Returns `dynamics[]`, `skipped_count`, `live_state: "live"`, and optional `next_cursor`. Rows contain only bounded text, image URL/dimensions, referenced BVIDs, and repost relationships; the MCP neither downloads/interprets images nor fetches referenced Video evidence. Continue by passing the previous `next_cursor` unchanged to `dynamics` for the same mid. The cursor binds Creator and section; upstream changes during traversal can affect order and visibility.

### `get_video_transcript`

**Best for**: feeding video content into AI for summarization, note-taking, Q&A, or knowledge management.

Request:

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "https://www.bilibili.com/video/BV1xx411c7mD",
    "preferred_lang": "en",
    "fallback_to_description": false,
    "fallback_to_asr": false
  }
}
```

Returns: `bvid`, `title`, optional `language`, `transcript` (newline-joined), `data_source` (`subtitle`, `ai_subtitle`, `asr`, or `description`), `page`.

> This example disables automatic recognition via `fallback_to_asr: false`. Omit it to use the saved preset. With no usable subtitles and no authorized fallback, follow `next_steps` in `SUBTITLE_UNAVAILABLE`.

**Explicit ASR fallback example**:

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "page": 1,
    "fallback_to_asr": true,
    "include_timestamps": true
  }
}
```

The example allows recognition for missing captions. Timestamps require speech segments. Add `"start_seconds": 60, "end_seconds": 90` to focus on that interval. Use `force_asr: true` to work from audio regardless of subtitle availability.

**Excluding AI subtitles example**:

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "exclude_ai_subtitles": true
  }
}
```

With `exclude_ai_subtitles: true`, selection considers human subtitles only; AI-only results are treated as definitive absence and may combine with `fallback_to_asr` or `fallback_to_description`.

**Keyword search example**:

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "query": "machine learning",
    "max_matches": 5,
    "context_segments": 1
  }
}
```

Search mode returns: `query`, `total_matches`, `returned_matches`, `truncated`, `matches` (with `start_seconds`, `end_seconds`, `content`, `context`), and compact `transcript`.

**Timed range example**:

```json
{
  "name": "get_video_transcript",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "page": 1,
    "include_timestamps": true,
    "start_seconds": 120,
    "end_seconds": 300
  }
}
```

### `get_video_metadata`

**Best for**: quickly checking video basics without subtitles or comments.

Request:

```json
{
  "name": "get_video_metadata",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD"
  }
}
```

Returns: `bvid`, `title`, `author`, `duration`, `pubdate` / `pubdate_timestamp`, `description`, `tags`, `pages` (multi-Part listing), and `stats` (views, likes, coins, favorites, shares, replies, danmaku).

### `get_video_chapters`

**Best for**: getting Bilibili creator-defined Chapter intervals for navigation.

Request:

```json
{
  "name": "get_video_chapters",
  "arguments": {
    "bvid_or_url": "BV1vL411G7N7"
  }
}
```

Returns: `bvid`, `page`, `cid`, `title`, `chapters` (array with `title`, `start_seconds`, `end_seconds`). Empty array when no Chapters exist.

### `get_video_info`

**Best for**: letting AI summarize a video -- attempts subtitles first, falls back to description and tags.

Request:

```json
{
  "name": "get_video_info",
  "arguments": {
    "bvid_or_url": "https://www.bilibili.com/video/BV1xx411c7mD",
    "preferred_lang": "en"
  }
}
```

Returns: `data_source` (`subtitle`, `ai_subtitle`, or `description`), `video_info` (title, description, tags, subtitle text, publish date).

> `preferred_lang` accepts only `zh-Hans`, `zh-CN`, `zh-Hant`, `en`, `ja`, `ko`, or `ai-zh`. Explicit `ai-zh` is not rewritten to another language; unsupported values return `VALIDATION_ERROR`. Videos without subtitles automatically degrade to description and tags (`data_source: "description"`). `data_source: "ai_subtitle"` means Bilibili's AI track was selected — it is AI transcription, may be inaccurate, and is not equivalent to a human-checked citation. Pass `exclude_ai_subtitles: true` when only human subtitles are acceptable.

### `get_video_comments`

**Best for**: gauging audience sentiment and finding highlight timestamps.

Request:

```json
{
  "name": "get_video_comments",
  "arguments": {
    "bvid_or_url": "BV1xx411c7mD",
    "detail_level": "detailed",
    "limit": 10,
    "sort": "hot",
    "include_replies": true
  }
}
```

Returns: `comments[]` (author, content, likes, timestamp, has_timestamp), `summary` (total count, timestamp count).

`sort: "time"` preserves the upstream newest-first root order without reordering by likes or video timestamps in the text. Detailed output with replies places roots first, then appends up to three replies per root in root traversal order; it does not globally interleave roots and replies by creation time. `sort: "hot"` retains video-timestamp priority followed by descending likes.

> `limit` applies only to main comments. With `include_replies: true` and `detail_level: "detailed"`, the flattened `comments[]` also contains child replies and may therefore exceed `limit`. Expired or missing cookies may result in empty comments. Use `sort: "time"` for newest comments, `include_replies: false` to skip replies.

---

## Request controls and cache

### Session Transcript Cache and progress

The in-memory Session Transcript Cache is isolated by credentials, Part, language preference and AI exclusion. It evicts least recently used entries first, with limits of 32 entries, 8 MiB and 30 minutes. Recognition also distinguishes local source, model and device. Missing subtitles, errors and descriptions are never cached.

Both tools can share subtitles. Forced and local-first requests only look up recognition results. On-demand calls with explicit fallback can reuse a prior recognition when there is no cached subtitle. Smart checks for recovered captions first. A partial entry must cover the entire requested range. Entries cannot be stitched. Identical requests with matching authorization and interval can share work. The underlying job stops when the last waiter cancels.

Supply a string or numeric `progressToken` in MCP request `_meta` for `notifications/progress`. Actual stages can include download, loading, recognition and completion. Cache hits need no job. Notifications omit transcript text, credentials and temporary paths.

### Upstream Risk Cooldown

The video, subtitle, and comment endpoints keep their built-in fallbacks. A first Bilibili `-352` on a protected request refreshes fingerprint and signing caches and retries once within the original request deadline. A final `-352` or HTTP `412` returns bilingual `UPSTREAM_RISK_CONTROL` guidance with `retryable: false` and `user_action_required: true`. Details include `endpoint_family` and either `api_code` or `status_code`.

Two consecutive final risk failures within 60 seconds in the same endpoint family start a 15-second cooldown, followed by one recovery probe. A risk failure on that probe starts a 30-second cooldown. A successful probe resets the count. During cooldown, the response includes `details.retry_after_seconds`. Search, comments, creator content, favorites, video, and short links have independent counters. HTTP `412` on a short link uses the `short_link` family; direct BV IDs and full video URLs remain available. Cache hits, local credential setup instructions, login checks, and other endpoint families remain available. Reloading credentials clears the cooldowns.


Built-in request controls reduce the chance of triggering Bilibili risk checks or API rate limits:

- **Request start interval**: defaults to 500ms (0.5s), configurable with `BILIBILI_RATE_LIMIT_MS`.
- **Execution model**: throttles API request starts to avoid burst concurrency; intended for local single-user MCP usage.
- **Retry strategy**: retries 408, 429, 5xx, network errors, and timeouts up to 3 times with exponential backoff.
- **Timeout**: defaults to 10 seconds, configurable with `BILIBILI_REQUEST_TIMEOUT_MS`.
- **Cache capacity**: defaults to 100 entries, configurable with `BILIBILI_CACHE_SIZE`.
- **User-Agent**: overridable via `USER_AGENT`.

All three numeric variables must be complete decimal positive safe integers. Empty, partial, zero, negative, or unsafe-integer values raise a configuration error and prevent startup. The two millisecond variables must also not exceed the Node.js timer limit of `2147483647`; cache capacity has no additional arbitrary cap.

All of the above environment variables are read at MCP server process startup. After changing them, restart the MCP client or reconnect the MCP server for the new values to take effect.

---
