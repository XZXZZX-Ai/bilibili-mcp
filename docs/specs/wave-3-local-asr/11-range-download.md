# Partial audio download decision · 2026-12-12

**Defer production support.** A byte range can save transfer on a stable,
indexed representation. A syntactically valid fragment can also decode to
the wrong samples. Keep the complete bounded download and the
[range recognition path](design.md#ticket-10--recognition-on-the-part-timeline).
This study changed no server, network or playback code.

## When an interval can be recovered

The question is whether the bytes produce the same audio on the same
Part timeline, including decoder history. Average bitrate cannot locate
a variable-size fragment. The current [playback candidate](../../../src/bilibili/playback.ts)
does not retain an index range or establish index availability.

1. Require one stable, bounded, unencrypted audio track. Obtain the
   initialization data and a complete, bounded, flat segment index
   (`sidx`). The [W3C ISO BMFF byte stream format, sections 3–4](https://www.w3.org/TR/mse-byte-stream-format-isobmff/)
   describes the `ftyp` and `moov` initialization, movie fragment
   (`moof`), media data (`mdat`), fragment-relative addressing and
   decode time (`tfdt`). This is a useful eligibility profile. It
   does not certify a particular content delivery network.
2. Validate track identity, index version, bounds, positive timescale
   and durations, count, sizes and overflow before allocating. For
   direct references the first byte is the exclusive end of `sidx`
   plus `first_offset` plus all previous referenced sizes. The last
   byte is that start plus size minus one. Add preceding durations to
   the earliest presentation time and divide by the index timescale.
   Reject hierarchical references. See [FFmpeg's index reader](https://ffmpeg.org/doxygen/8.0/mov_8c_source.html#l06048)
   and [DASH-IF timing model](https://dashif.org/Guidelines-TimingModel/).
3. Select complete fragments covering the padded request. Require
   independently addressable data, validated sample extents, no external
   references and no unresolved edit lists, composition or clock offsets.
   Check the presented samples against decode timestamps in their own
   timescale. Equality of these clocks was a fixture constraint.
   Decode enough prior audio for the codec and trim by original time.
   [Apple describes the overlapping AAC transforms and decoder delay](https://developer.apple.com/documentation/quicktime-file-format/background_aac_encoding.md).
   One previous fragment worked here. There is no universal one-fragment rule.

## Reproduction and measured costs

Windows x64, Node 26.12.1, FFmpeg 9.1, one job, two codec threads,
one filter thread. Generate a new file in an empty disposable directory.
The changing pitch makes a displacement audible and measurable.
[FFmpeg's MOV flags](https://ffmpeg.org/ffmpeg-formats.html#mov_002c-mp4_002c-ismv)
place an index before the fragments and allow relative addressing.

```powershell
ffmpeg -v error -nostdin -n -threads 2 -filter_threads 1 -f lavfi -i 'aevalsrc=0.18*sin(2*PI*(255*t+2*t*t))+0.04*sin(2*PI*1440*t):s=16000:d=180' -c:a aac -b:a 48k -movflags +empty_moov+default_base_moof+global_sidx -frag_duration 2000000 -f mp4 sample.mp4
```

The file spans 180.064 s on its encoded timeline. The request was
74.632–81.875 s. Both paths decoded 69.632–86.875 s including context.
The prefix request for bytes 0–2047 contained the 729-byte initialization
and a 1,096-byte version 1 index with 88 direct entries at 16,000 ticks/s.
Decode from the initialization plus bytes 409358–534334 (entries
33–42, zero-based) without the old index. A separate 24-byte `free`
insertion and `first_offset` change shifted both selected bounds by 24.
The fixture checked `tfhd` track and flags, `tfdt`, `trun` data offset
and paired box sizes at known locations. It is deliberately limited to
this generated layout.

Feed either byte stream to a fresh FFmpeg process with
`-copyts -protocol_whitelist pipe -f mov -i pipe:0 -map 0:a:0 -af atrim=start=69.632:end=86.875 -ar 16000 -c:a pcm_s16le -f s16le pipe:1`.
Compare the entire decoded pulse-code modulation (PCM) output.

- Both paths yielded the same 275,888 mono samples. SHA-256 was
  `76722db60cc4d3aecfbf974b171a669e64b2a1cedb8cbdf7c2d1107d74112ee9`.
- Omitting initialization produced a decoder error and no output.
  Starting exactly at fragment 34 (byte 421829) with initialization
  decoded the right length but **1,021 different samples**, last at
  index 1,023. Moving the trim start to 70.125 s hid that failure.
  The exact-boundary check matters even when the first fragment
  advertises random access.

Seven alternating pairs after correctness checks, fresh decoder per
call. Numbers are elapsed medians in milliseconds. Transfer includes
in-memory request handling, validation and assembly. Decoder time includes
process startup and exit. Totals are measured separately.

| Same padded interval | GETs | Body bytes read | Transfer | Decode | Total (min–max) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Full | 1 | 1,098,265 | 1.465 | 112.581 | 114.048 (96.343–120.194) |
| Indexed with preroll | 2 | 127,025 | 0.670 | 91.760 | 92.376 (83.361–104.858) |

The 88.43% body saving applies only to this file and interval. These
measurements exclude sockets, real server latency, disk writes, model
load and recognition. The extra round trip may dominate. No live
Bilibili or signed media URL was accessed.

## Transport, rejection and retry

Injected address answers and request streams into the built
[pinned client](../../../src/security/pinned-https.ts), retaining URL
validation and the pinned lookup. The fixture checked the TLS server
name argument. It opened no socket and performed no TLS handshake or
certificate validation. Each allowed hop used the resolver. An allowed
redirect cost a third GET and produced identical PCM. Both requests used
identity encoding and a known total. The second sent `If-Range` with the
fixture's strong entity tag. Require an exact single 206, byte interval,
total, validator, type and body length. [HTTP range semantics](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.2)
allow the server to ignore Range. [If-Range](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.5)
and [Content-Range](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.4)
explain why a stale or ambiguous representation must never be spliced.

All 28 negative scenarios stopped without a successful decode.

| Controlled response or input | Observed stop |
| --- | --- |
| 200, 416, wrong bounds, absent Content-Range, wrong length, gzip, weak tag | One request, discarded before any application body read |
| 200 after If-Range, changed total or tag | Two requests, only 2,048 bytes consumed |
| Absent initialization or index, oversized box, zero timescale, overflowing offset, nested reference, zero duration, oversized reference | Prefix only, no media GET |
| Altered decode time or addressing, short or extra byte | Two GETs, 127,025, 127,024 or 127,026 bytes consumed respectively, no decode |
| Cancel during body | 3,072 bytes read including prefix, no retry |
| Redirect loop, off-site, HTTP or private address | Loop stopped at four responses. Other cases stopped after one, before any disallowed connection |
| Aggregate cap lowered to 127,024 bytes | Second request refused before dispatch |

These are application reads. A remote server might have sent more data
before cancellation. In a separate cost exercise a fresh full GET after
an ignored range used two requests and 1,098,265 bytes total. After a
missing index it used two and 1,100,313 bytes. After a truncated fragment
it used three and 1,225,289 bytes. Each returned the same PCM. Setting
the remaining allowance one byte below the file prevented that extra
GET in each case.

A future implementation must share the existing 128 MiB, 120-second
download deadline, three-redirect ceiling, three-candidate limit, cancellation
and 7,200-second Part limit across all attempts. Permit at most one
fresh full restart for an unsupported layout or ignored range only when
the remaining budget permits. Discard partial bytes first. Never expand
on cancellation, invalid destinations, changed identity or exhaustion.
Keep recognition bounded even on fallback.

Reconsider only after separately authorized evidence establishes stable
index locations, strong validators, actual response behavior, decoder
equivalence across seeks and a net gain after extra round trips. Until
then the extra parser, attack surface and possible double transfer
outweigh a result from one controlled encoding.
