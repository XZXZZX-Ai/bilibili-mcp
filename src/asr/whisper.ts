import { MAX_ASR_DURATION_SECONDS } from "../bilibili/playback.js";
import { ValidationError } from "../utils/errors.js";

export interface RecognitionRange {
  start_seconds: number;
  end_seconds: number;
}

export const WHISPER_SAMPLE_RATE = 16_000;
const PADDING_SECONDS = 5;
export const SEEK_PREROLL_SECONDS = 2;
export const MAX_PTS_JITTER_SAMPLES = 800;

export function recognitionWindow(range: RecognitionRange | undefined, durationSeconds: number) {
  const sample = (seconds: number) => Math.round(seconds * WHISPER_SAMPLE_RATE);
  if (!range) {
    return {
      first: 0, offsetSeconds: 0, seconds: durationSeconds,
      limit: sample(MAX_ASR_DURATION_SECONDS), required: sample(Math.max(0, durationSeconds - 1)),
    };
  }
  const { start_seconds: start, end_seconds: end } = range;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end ||
      !Number.isFinite(durationSeconds) || durationSeconds <= 0 || end > durationSeconds) {
    throw new ValidationError("The recognition interval must overlap the selected Part.");
  }
  const first = sample(Math.max(0, start - PADDING_SECONDS));
  const limit = sample(Math.min(durationSeconds, end + PADDING_SECONDS));
  return {
    first, limit, required: sample(end),
    offsetSeconds: first / WHISPER_SAMPLE_RATE,
    seconds: (limit - first) / WHISPER_SAMPLE_RATE,
  };
}

export const WHISPER_SCRIPT = String.raw`
import io
import av, numpy as np
from faster_whisper import WhisperModel

rate = ${WHISPER_SAMPLE_RATE}
seek_preroll = ${SEEK_PREROLL_SECONDS} * rate
max_pts_jitter = ${MAX_PTS_JITTER_SAMPLES}
first, limit = (int(sys.argv[5]), int(sys.argv[6])) if len(sys.argv) > 5 else (0, None)

class SeekFallback(Exception):
    pass

def decoded(allow_seek):
    with av.open(sys.argv[2], format="mov", options={"protocol_whitelist": "file"}) as source:
        if allow_seek and first > 0:
            target = max(0.0, (first - seek_preroll) / rate)
            streams = getattr(source, "streams", None)
            audio_streams = getattr(streams, "audio", None) if streams is not None else None
            stream = audio_streams[0] if audio_streams else None
            try:
                stream_tb = getattr(stream, "time_base", None) if stream is not None else None
                if stream is not None and stream_tb is not None and float(stream_tb) > 0:
                    source.seek(int(target / float(stream_tb)), backward=True, stream=stream)
                else:
                    av_tb = getattr(av, "time_base", 1_000_000)
                    source.seek(int(target * float(av_tb)), backward=True)
            except Exception as err:
                raise SeekFallback() from err
        resampler = av.AudioResampler(format="s16", layout="mono", rate=rate)
        for frame in source.decode(audio=0):
            for audio in resampler.resample(frame):
                yield audio, False
        for audio in resampler.resample(None):
            yield audio, True

def read_samples(allow_seek):
    cursor = None
    yielded = False
    for audio, is_flush in decoded(allow_seek):
        if audio.pts is None or audio.time_base is None:
            if is_flush and cursor is not None:
                at = cursor
            elif allow_seek and not yielded:
                raise SeekFallback()
            else:
                sys.exit(45)
        else:
            at = round(audio.pts * audio.time_base * rate)
        if cursor is None:
            if allow_seek and at > first:
                raise SeekFallback()
            if at > first + max_pts_jitter:
                sys.exit(45)
            cursor = first if at > first else at
        elif abs(at - cursor) > max_pts_jitter:
            if allow_seek and not yielded:
                raise SeekFallback()
            sys.exit(45)
        frame = audio.to_ndarray().ravel().astype("float32") / 32768.0
        if not len(frame):
            continue
        after = cursor + len(frame)
        if after > first:
            check_samples((after if limit is None else min(after, limit)) - first)
            chunk = frame[max(0, first - cursor):None if limit is None else limit - cursor]
            if len(chunk):
                yielded = True
                yield chunk
        if limit is not None and after >= limit:
            return
        cursor = after
    if allow_seek and not yielded:
        raise SeekFallback()

def samples():
    if first > 0:
        try:
            yield from read_samples(True)
            return
        except SeekFallback:
            pass
    yield from read_samples(False)

def emit(row):
    print(json.dumps(row, ensure_ascii=True), flush=True)

model = WhisperModel(
    sys.argv[1],
    device=sys.argv[3],
    compute_type=sys.argv[4],
    local_files_only=True,
    cpu_threads=4,
)
pcm = io.BytesIO()
for frame in samples():
    pcm.write(frame)
audio = np.frombuffer(pcm.getbuffer(), dtype=np.float32)
if not len(audio):
    sys.exit(44 if limit is None else 45)
segments, info = model.transcribe(
    audio,
    language=None,
    beam_size=5,
    vad_filter=True,
    vad_parameters={"min_silence_duration_ms": 500},
    condition_on_previous_text=False,
    compression_ratio_threshold=2.4,
    log_prob_threshold=-1.0,
    no_speech_threshold=0.6,
)
language = getattr(info, "language", None)
emit({"type": "meta", "language": language if isinstance(language, str) and language else None})
count = 0
max_end = (first + len(audio)) / rate
for segment in segments:
    text = segment.text.strip()
    if not text:
        continue
    start = (first + round(segment.start * rate)) / rate
    end = min(max_end, (first + round(segment.end * rate)) / rate)
    if end < start:
        end = start
    emit({"type": "segment", "start": start, "end": end, "text": text})
    count += 1
emit({"type": "done", "count": count, "samples": len(audio)})
`;
